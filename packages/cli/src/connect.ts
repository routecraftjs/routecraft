import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type {
  CredentialLogin,
  CredentialLoginIO,
  CredentialRevocation,
  CredentialStore,
} from "@routecraft/routecraft";
import type { ExecResult } from "./exec.js";
import { loadProjectConfig } from "./project-config.js";
import { messageOf } from "./util.js";

/** What a credential command prints and exits with, as `settle` takes it. */
export type CommandResult = ExecResult;

/** Options of `craft connect`. */
export interface ConnectOptions {
  /** Log in every declared client that has no stored credential. */
  all?: boolean;
  /** Print a sealed seed of the credentials instead of only storing them. */
  export?: boolean;
  /** Show each declared client and whether it holds a credential. */
  list?: boolean;
  /** Print the authorization URL without opening a browser. */
  open?: boolean;
  /** Loopback port for the redirect; any free port when unset. */
  port?: string;
  /**
   * Where the login instructions go; standard error when unset. Tests pass
   * their own, because touching `process.stderr` under Bun switches the
   * shared output pipe to non-blocking for the rest of the run.
   */
  stderr?: (text: string) => void;
}

/** How long a login waits for the person to come back from the browser. */
const CALLBACK_TIMEOUT_MS = 5 * 60_000;

/** The path the authorization server redirects to on the loopback listener. */
const CALLBACK_PATH = "/callback";

/**
 * Log a configured client in and store its credential, where the
 * application will read it.
 *
 * - `craft connect <client>` logs in one client, replacing what it held.
 * - `craft connect --all` logs in every client that holds nothing.
 * - `--export` prints a seed of the credentials for a server to import,
 *   logging in first only a client that holds nothing.
 * - `--list` shows every declared client and what it holds.
 */
export async function connectCommand(
  client: string | undefined,
  options: ConnectOptions = {},
): Promise<CommandResult> {
  let session: Session;
  try {
    session = await openSession();
  } catch (error: unknown) {
    return { code: 1, error: messageOf(error) };
  }
  try {
    if (options.list) return await list(session);
    const core = await import("@routecraft/routecraft");
    const sealer = core.sealerFromEnv(process.env);
    if (options.export && sealer === undefined) {
      return {
        code: 1,
        error: `--export seals the credentials, and ${core.CREDENTIALS_KEY_ENV} is not set. Set it here and on the server that imports the seed.`,
      };
    }

    const targets = selectTargets(
      session.logins,
      client,
      options.all,
      options.export,
    );
    if (typeof targets === "string") return { code: 1, error: targets };

    const notes: string[] = [];
    const failed: string[] = [];
    for (const login of targets) {
      const held = await session.store.get(login.owner);
      // A named client is logged in again on request; an export or --all
      // keeps what is held, which is the point of exporting it.
      const relogin = client !== undefined && !options.export;
      if (held !== undefined && !relogin) continue;
      try {
        await runLogin(session.store, login, options);
        notes.push(`Connected "${login.id}".`);
      } catch (error: unknown) {
        // One refused login does not cost the others in the same run.
        if (targets.length === 1) throw error;
        failed.push(`"${login.id}" did not connect: ${messageOf(error)}`);
      }
    }
    if (failed.length > 0) {
      return {
        code: 1,
        ...(notes.length > 0 ? { output: notes.join("\n") } : {}),
        error: failed.join("\n"),
      };
    }

    if (options.export && sealer !== undefined) {
      const entries = [];
      for (const login of targets) {
        const held = await session.store.get(login.owner);
        if (held === undefined) continue;
        entries.push({
          owner: login.owner,
          value: held.value,
          issuedAt: held.issuedAt,
        });
      }
      if (entries.length === 0) {
        return { code: 1, error: "No stored credential to export." };
      }
      return {
        code: 0,
        output: core.encodeCredentialSeed(entries, sealer),
        error: [
          ...notes,
          `Set ${core.CREDENTIALS_SEED_ENV} on the server to the line above, with the same ${core.CREDENTIALS_KEY_ENV}.`,
        ].join("\n"),
      };
    }
    if (notes.length === 0) {
      return { code: 0, output: "Every client already holds a credential." };
    }
    return { code: 0, output: notes.join("\n") };
  } catch (error: unknown) {
    return { code: 1, error: messageOf(error) };
  } finally {
    await session.close();
  }
}

/** Options of `craft disconnect`. */
export interface DisconnectOptions {
  /** Remove the grants of the caller with this subject, at any issuer and on any hop. */
  subject?: string;
  /** With `subject`: across every client, not one. */
  all?: boolean;
  /** Remove the grants of every caller of the named client. */
  allCallers?: boolean;
  /** Remove only the stored copy and leave the grant at the vendor. */
  local?: boolean;
}

/** How many grants `craft disconnect` revokes at the vendor at once. */
const REVOKE_CONCURRENCY = 8;

/**
 * Remove stored credentials.
 *
 * - `craft disconnect <client>` removes a shared client's credential, so the
 *   application disables the client.
 * - `craft disconnect <client> --subject <sub>` removes one caller's grant
 *   for a per-caller client; `--subject <sub> --all` removes their grants
 *   for every client, which is what offboarding a person takes.
 * - `craft disconnect <client> --all-callers` removes every caller's grant.
 *
 * A caller whose grant is gone is handed a new sign-in link on their next
 * call.
 */
export async function disconnectCommand(
  client: string | undefined,
  options: DisconnectOptions = {},
): Promise<CommandResult> {
  let session: Session;
  try {
    session = await openSession();
  } catch (error: unknown) {
    return { code: 1, error: messageOf(error) };
  }
  try {
    if (options.all && options.subject === undefined) {
      return {
        code: 1,
        error:
          "--all goes with --subject <sub>: it removes that caller's grants on every client.",
      };
    }
    if (options.subject !== undefined || options.allCallers) {
      return await disconnectCallers(session, client, options);
    }
    if (client === undefined) {
      return {
        code: 1,
        error:
          "Name a client to disconnect, or pass --subject <sub> --all to remove one caller's grants everywhere.",
      };
    }
    const login = session.logins.find((each) => each.id === client);
    if (login?.callers) {
      return {
        code: 1,
        error: `"${client}" holds one credential per caller. Remove one caller's with --subject <sub>, or every caller's with --all-callers.`,
      };
    }
    // A client removed from the config leaves its credential behind;
    // naming the stored owner, as --list shows it, still reaches it.
    const owner =
      login?.owner ??
      (await session.store.list()).find((each) => each.owner === client)?.owner;
    if (owner === undefined) {
      return { code: 1, error: unknownClient(session.logins, client) };
    }
    const { takeCredential } = await import("@routecraft/routecraft");
    const { removed, value } = await takeCredential(session.store, owner);
    const unrevoked =
      removed && !options.local
        ? await revokeRemoved(login, [value], session.store)
        : "";
    // What the login kept beside the credential goes with it, so the next
    // login starts from nothing.
    for (const kept of login?.keeps ?? []) await session.store.delete(kept);
    const keeper = session.logins.find((each) => each.keeps?.includes(owner));
    if (removed && login === undefined && keeper !== undefined) {
      return {
        code: 0,
        output: `Removed "${client}", which "${keeper.id}" kept beside its credentials. Those credentials are untouched.`,
      };
    }
    return {
      code: 0,
      output: removed
        ? `Disconnected "${client}". A running application finds the credential gone on its next call to the client and disables it.${unrevoked}`
        : `"${client}" held no credential.`,
    };
  } catch (error: unknown) {
    return { code: 1, error: messageOf(error) };
  } finally {
    await session.close();
  }
}

async function disconnectCallers(
  session: Session,
  client: string | undefined,
  options: DisconnectOptions,
): Promise<CommandResult> {
  const { parseCallerCredentialOwner, takeCredential } =
    await import("@routecraft/routecraft");
  if (options.subject !== undefined && options.allCallers) {
    return { code: 1, error: "Pass --subject or --all-callers, not both." };
  }
  if (options.allCallers && client === undefined) {
    return { code: 1, error: "Name the client whose callers to disconnect." };
  }
  if (
    options.subject !== undefined &&
    (client === undefined) !== (options.all === true)
  ) {
    return {
      code: 1,
      error: "Name a client, or pass --all for every client, with --subject.",
    };
  }
  let base: string | undefined;
  if (client !== undefined) {
    const login = session.logins.find((each) => each.id === client);
    if (login === undefined) {
      return { code: 1, error: unknownClient(session.logins, client) };
    }
    if (!login.callers) {
      return {
        code: 1,
        error: `"${client}" holds one shared credential, not one per caller; craft disconnect ${client} removes it.`,
      };
    }
    base = login.owner;
  }
  let removed = 0;
  const revoked = new Map<CredentialLogin | undefined, unknown[]>();
  for (const held of await session.store.list()) {
    const parsed = parseCallerCredentialOwner(held.owner);
    if (parsed === undefined) continue;
    if (base !== undefined && parsed.base !== base) continue;
    if (
      options.subject !== undefined &&
      !parsed.chain.some(([, subject]) => subject === options.subject)
    ) {
      continue;
    }
    const taken = await takeCredential(session.store, held.owner);
    if (!taken.removed) continue;
    removed++;
    if (options.local) continue;
    const login = session.logins.find((each) => each.owner === parsed.base);
    revoked.set(login, [...(revoked.get(login) ?? []), taken.value]);
  }
  let unrevoked = "";
  for (const [login, values] of revoked) {
    unrevoked += await revokeRemoved(login, values, session.store);
  }
  const scope = client === undefined ? "every client" : `"${client}"`;
  const who =
    options.subject === undefined
      ? "every caller"
      : `the caller "${options.subject}"`;
  return {
    code: 0,
    output:
      removed === 0
        ? `No grant of ${who} for ${scope} was stored.`
        : `Removed ${removed} grant${removed === 1 ? "" : "s"} of ${who} for ${scope}. Each is asked to sign in again on their next call.${unrevoked}`,
  };
}

/**
 * End at the vendor the grants behind removed credentials, and say which
 * the vendor did not confirm: those stay listed there until the person
 * removes them or they expire. Empty when there is nothing to say.
 */
async function revokeRemoved(
  login: CredentialLogin | undefined,
  values: readonly unknown[],
  remaining: CredentialStore,
): Promise<string> {
  if (login?.revoke === undefined) return "";
  const revoke = login.revoke.bind(login);
  const reasons: string[] = [];
  let shared = 0;
  for (let at = 0; at < values.length; at += REVOKE_CONCURRENCY) {
    const batch = values.slice(at, at + REVOKE_CONCURRENCY);
    for (const revocation of await Promise.all(
      batch.map((value): Promise<CredentialRevocation> =>
        value === undefined
          ? Promise.resolve({ status: "failed", reason: "unread" })
          : revoke(value, remaining),
      ),
    )) {
      if (revocation.status === "failed") reasons.push(revocation.reason);
      if (revocation.status === "shared") shared++;
    }
  }
  const kept =
    shared === 0
      ? ""
      : `\n${shared === 1 ? "One grant was" : `${shared} grants were`} left at the vendor of "${login.id}": another stored credential holds the same vendor account, and ending the grant there would end theirs too.`;
  if (reasons.length === 0) return kept;
  return `${kept}\nThe vendor of "${login.id}" did not confirm it ended ${reasons.length === 1 ? "the grant" : `${reasons.length} grants`} (${[...new Set(reasons)].join(", ")}); ${reasons.length === 1 ? "it stays" : "they stay"} listed there until removed at the vendor or expired.`;
}

interface Session {
  logins: CredentialLogin[];
  store: CredentialStore;
  close(): Promise<void>;
}

/**
 * The project's declared logins and its credential store, opened the way
 * the application opens it so a login writes where the application reads.
 */
async function openSession(): Promise<Session> {
  const { config } = await loadProjectConfig(
    "craft connect",
    "the clients to log in",
  );
  const { credentialsConfigOf, openCredentialStore } =
    await import("@routecraft/routecraft");
  const { toolingOf } = await import("./tooling.js");
  const logins = (await toolingOf(config)).flatMap((each) => each.logins);
  const opened = await openCredentialStore(credentialsConfigOf(config));
  if (opened.backend === "memory") {
    await closeIf(opened);
    throw new Error(
      "The credential store is configured as memory, which a login cannot hand to the application. Point credentials.store at a file.",
    );
  }
  return {
    logins,
    store: opened.store,
    close: () => closeIf(opened),
  };
}

async function closeIf(opened: {
  store: CredentialStore;
  owned: boolean;
}): Promise<void> {
  if (opened.owned) await opened.store.close();
}

/** The logins a command acts on, or the reason there are none. */
function selectTargets(
  logins: readonly CredentialLogin[],
  client: string | undefined,
  all: boolean | undefined,
  exporting: boolean | undefined,
): CredentialLogin[] | string {
  if (logins.length === 0) {
    return "No client in craft.config.ts logs in. Declare one with auth: connect({ clientId }).";
  }
  if (client !== undefined) {
    if (all) return "Name a client or pass --all, not both.";
    const login = logins.find((each) => each.id === client);
    if (login?.callers === true) {
      return `"${client}" calls with each caller's own credential: every caller signs in themselves, from the link their first call hands them or from the sign-in plugin's connections screen. There is no shared login. craft connect --list shows who signed in.`;
    }
    return login === undefined ? unknownClient(logins, client) : [login];
  }
  if (!all && !exporting) {
    return "Name a client to log in, or pass --all for every client that holds nothing.";
  }
  const shared = logins.filter((login) => login.callers !== true);
  if (shared.length === 0) {
    return "Every client that logs in signs in each caller for themselves; there is nothing to log in here.";
  }
  return shared;
}

function unknownClient(
  logins: readonly CredentialLogin[],
  client: string,
): string {
  const known = logins.map((each) => each.id).join(", ");
  return `No client named "${client}" logs in. ${known === "" ? "None does." : `Those that do: ${known}.`}`;
}

async function list(session: Session): Promise<CommandResult> {
  const { parseCallerCredentialOwner } = await import("@routecraft/routecraft");
  const lines: string[] = [];
  const stored = await session.store.list();
  const perCaller = new Set(
    session.logins.filter((login) => login.callers).map((login) => login.owner),
  );
  for (const login of session.logins) {
    if (login.callers) {
      const grants = stored.flatMap((held) => {
        const parsed = parseCallerCredentialOwner(held.owner);
        return parsed?.base === login.owner
          ? [{ held, chain: parsed.chain }]
          : [];
      });
      lines.push(
        `${login.id}  ${login.description}  per caller, ${grants.length} signed in`,
      );
      for (const { held, chain } of grants) {
        lines.push(
          `  ${describeChain(chain)}  signed in ${new Date(held.issuedAt).toISOString()}, last refreshed ${new Date(held.updatedAt).toISOString()}`,
        );
      }
      continue;
    }
    const held = await session.store.get(login.owner);
    const state =
      held === undefined
        ? `not connected; run \`craft connect ${login.id}\``
        : `connected, logged in ${new Date(held.issuedAt).toISOString()}, last refreshed ${new Date(held.updatedAt).toISOString()}`;
    lines.push(`${login.id}  ${login.description}  ${state}`);
  }
  for (const login of session.logins) {
    for (const kept of login.keeps ?? []) {
      const held = stored.find((each) => each.owner === kept);
      if (held === undefined) continue;
      lines.push(
        `  ${kept}  kept for "${login.id}" since ${new Date(held.issuedAt).toISOString()}; remove with \`craft disconnect ${kept}\``,
      );
    }
  }
  // Credentials no declared client claims any more, so they can be removed.
  const claimed = new Set(
    session.logins.flatMap((login) => [login.owner, ...(login.keeps ?? [])]),
  );
  for (const held of stored) {
    if (claimed.has(held.owner)) continue;
    const base = parseCallerCredentialOwner(held.owner)?.base;
    if (base !== undefined && perCaller.has(base)) continue;
    lines.push(
      `${held.owner}  no longer declared; remove with \`craft disconnect ${held.owner}\``,
    );
  }
  if (lines.length === 0) {
    return { code: 0, output: "No client in craft.config.ts logs in." };
  }
  return { code: 0, output: lines.join("\n") };
}

/**
 * A caller's grant as a listing shows it: the subject and its issuer, and
 * each actor it was made through.
 */
function describeChain(
  chain: ReadonlyArray<readonly [string, string]>,
): string {
  // A subject is the identity provider's text, printed on an operator's terminal.
  const hop = ([issuer, subject]: readonly [string, string]): string =>
    `${subject} (${issuer})`.replace(/\p{Cc}/gu, "?");
  const [first, ...actors] = chain;
  const who = first === undefined ? "?" : hop(first);
  return actors.length === 0
    ? who
    : `${who} via ${actors.map(hop).join(" via ")}`;
}

/** Run one login against a loopback listener for the redirect. */
export async function runLogin(
  store: CredentialStore,
  login: CredentialLogin,
  options: ConnectOptions,
): Promise<void> {
  const listener = await listen(parsePort(options.port));
  try {
    const io: CredentialLoginIO = {
      redirectUrl: listener.redirectUrl,
      openUrl: async (url) => {
        const write = options.stderr ?? ((text) => process.stderr.write(text));
        write(`Log in to "${login.id}" at:\n\n  ${url.href}\n\n`);
        if (options.open !== false) openBrowser(url);
      },
      waitForCallback: () => listener.callback,
    };
    await login.login(store, io);
  } finally {
    await listener.close();
  }
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined) return 0;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`--port must be a port number, got "${raw}".`);
  }
  return port;
}

interface Listener {
  redirectUrl: string;
  callback: Promise<URLSearchParams>;
  close(): Promise<void>;
}

/**
 * Listen on the loopback interface for the authorization server's redirect.
 * Bound to 127.0.0.1 alone, so nothing else on the network can deliver one.
 */
async function listen(port: number): Promise<Listener> {
  let settle!: (params: URLSearchParams) => void;
  let fail!: (error: Error) => void;
  const callback = new Promise<URLSearchParams>((done, refuse) => {
    settle = done;
    fail = refuse;
  });
  // Unhandled until the login waits on it; a timeout before then is
  // reported through the wait.
  callback.catch(() => undefined);
  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== CALLBACK_PATH) {
      response.writeHead(404).end();
      return;
    }
    // Only an authorization response ends the wait: a stray request (a
    // favicon, a reload without the query) must not be taken for one.
    if (!url.searchParams.has("code") && !url.searchParams.has("error")) {
      response
        .writeHead(400, { "content-type": "text/plain; charset=utf-8" })
        .end("Not an authorization response.\n");
      return;
    }
    response
      .writeHead(200, { "content-type": "text/plain; charset=utf-8" })
      .end(
        url.searchParams.has("error")
          ? "The login was refused. Return to the terminal for the reason.\n"
          : "Login received. Return to the terminal to see whether it completed.\n",
      );
    settle(url.searchParams);
  });
  await new Promise<void>((done, refuse) => {
    server.once("error", refuse);
    server.listen(port, "127.0.0.1", () => done());
  });
  const address = server.address();
  const bound = typeof address === "object" && address ? address.port : port;
  const timer = setTimeout(() => {
    fail(
      new Error(
        `No login came back within ${CALLBACK_TIMEOUT_MS / 60_000} minutes; run craft connect again.`,
      ),
    );
  }, CALLBACK_TIMEOUT_MS);
  return {
    redirectUrl: `http://127.0.0.1:${bound}${CALLBACK_PATH}`,
    callback,
    close: () =>
      new Promise<void>((done) => {
        clearTimeout(timer);
        server.close(() => done());
        server.closeAllConnections();
      }),
  };
}

/**
 * Open a URL in the system browser, best effort: the URL is also printed.
 *
 * Never through a shell: the URL comes from the authorization server's
 * metadata, and `cmd /c start` would read its `&` as command separators.
 */
function openBrowser(url: URL): void {
  if (url.protocol !== "https:" && url.protocol !== "http:") return;
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [url.href]]
      : process.platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", url.href]]
        : ["xdg-open", [url.href]];
  try {
    const child = spawn(command, args, { stdio: "ignore", detached: true });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    // No browser to open; the printed URL is the way in.
  }
}
