import { createHash, randomBytes } from "node:crypto";
import {
  isRoutecraftError,
  MemoryCredentialStore,
  parseCallerCredentialOwner,
  rcError,
  timingSafeStringEqual,
  type Authority,
  type CredentialStore,
  type EventDetailsMap,
  type Logger,
  type PathClaim,
  type Principal,
} from "@routecraft/routecraft";
import { principalIdentity } from "@routecraft/routecraft/internal";
import "../errors.ts";
import type { McpGrantEvent } from "../errors.ts";
import {
  asConnectCredential,
  callerOwner,
  chooseCaller,
  connectOwner,
  StoreOAuthProvider,
  type ConnectCredential,
  type McpConnectAuth,
  type McpUpstreamAccount,
} from "./connect.ts";
import {
  connectionsPage,
  noticePage,
  redirectTo,
  signInPage,
  type ConnectionRow,
} from "./consent-pages.ts";
import { assertRemoteUrl, loadMcpClientSdk } from "./sdk.ts";
import type { McpCallerGrants } from "./port.ts";
import type { McpClientHttpConfig } from "./types.ts";

const CALLBACK = "/callback";
const DISCONNECT = "/disconnect";

/** How long a sign-in link stays usable. */
const FLOW_TTL_MS = 10 * 60_000;

/** The most sign-ins pending at once; the oldest is dropped past it. */
const MAX_FLOWS = 1_000;

/** The most connections pages open at once; the oldest is dropped past it. */
const MAX_SESSIONS = 1_000;

/** How long the account rule's `json()` waits for the vendor. */
const ACCOUNT_LOOKUP_TIMEOUT_MS = 10_000;

/** The most of the vendor's answer `json()` reads. */
const ACCOUNT_LOOKUP_MAX_BYTES = 1_000_000;

/**
 * The caller of a call to a per-caller client: who they are, and the
 * authority that admitted them, which alone can say they are live.
 */
export interface McpCaller {
  readonly principal: Principal | undefined;
  readonly authority: Authority;
  /** The correlation id of the call, carried onto the grant events it causes. */
  readonly correlationId?: string | undefined;
}

/** What a sign-in link is bound to on the AI2005 it rides on. */
interface ConsentBinding {
  readonly url: string;
  /** Who the call was made for, so only that caller is shown the link. */
  readonly caller: string;
}

/** The sign-in link of each AI2005, beside the error and never in its message. */
const CONSENT = new WeakMap<Error, ConsentBinding>();

/**
 * The sign-in link an `AI2005` carries: where the caller signs in at the
 * vendor so the call works when it runs again. The link stays off the
 * error's message, which reaches logs and events.
 *
 * @param error - What the call threw, or an error wrapping it
 * @returns The link, or `undefined` when the error carries none
 *
 * @example
 * ```ts
 * craft()
 *   .id("summarise-drive")
 *   .error((error) => {
 *     const link = consentUrlOf(error);
 *     if (link !== undefined) return { signIn: link };
 *     throw error;
 *   })
 *   .from(direct())
 *   .to(mcp("drive:search"));
 * ```
 */
export function consentUrlOf(error: unknown): string | undefined {
  return consentOf(error)?.url;
}

/**
 * The binding {@link consentUrlOf} reads, walked through causes.
 *
 * @internal
 */
export function consentOf(error: unknown): ConsentBinding | undefined {
  let current = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth++) {
    const found = CONSENT.get(current);
    if (found !== undefined) return found;
    current = current.cause;
  }
  return undefined;
}

/**
 * The binding on `error`, only when its link was made for `caller`: a
 * route that called on someone else's behalf must not hand that person's
 * sign-in to this caller.
 *
 * @internal
 */
export function consentFor(
  error: unknown,
  caller: Principal | undefined,
): ConsentBinding | undefined {
  const consent = consentOf(error);
  return consent !== undefined && consent.caller === callerIdentity(caller)
    ? consent
    : undefined;
}

function callerIdentity(principal: Principal | undefined): string {
  return JSON.stringify(principalIdentity(principal));
}

/** The grant events the sign-in emits. */
type GrantEvent =
  | "plugin:mcp:grant:required"
  | "plugin:mcp:grant:stored"
  | "plugin:mcp:grant:refused"
  | "plugin:mcp:grant:lost";

/** What the grants need from the plugin that owns them. */
export interface CallerGrantsHost {
  readonly logger: Pick<Logger, "info" | "warn">;
  emit<K extends GrantEvent>(event: K, details: EventDetailsMap[K]): void;
  /** The credential store, or `undefined` when none is installed. */
  store(): CredentialStore | undefined;
  /** A configured HTTP client declared with `connect()`, by id. */
  client(
    serverId: string,
  ): (McpClientHttpConfig & { auth: McpConnectAuth }) | undefined;
  /** The ids of the clients that call as their caller, in declaration order. */
  callerClients(): readonly string[];
  /** Drop the connection a caller's grant is open on, so the next call reads the store again. */
  evict(owner: string): void;
}

/** One per-caller client as its caller sees it. */
export interface McpConnection {
  readonly serverId: string;
  /** `undefined` when the gateway could not work out whose credential applies. */
  readonly connected: boolean | undefined;
}

/** One client on a caller's connections page, with the store owner behind it. */
interface ConnectionState extends McpConnection {
  readonly holder: Principal | undefined;
  readonly owner: string | undefined;
}

/** A caller's connections page: who it is for, open for ten minutes. */
interface Session {
  readonly id: string;
  readonly caller: Principal;
  readonly expires: number;
}

interface Flow {
  readonly id: string;
  readonly serverId: string;
  readonly owner: string;
  /** Whose grant it is: the caller, or the hop the client's `owner` picked. */
  readonly holder: Principal;
  readonly expires: number;
  /** The connections page the sign-in was started from, to return to. */
  session?: string;
  started?: {
    readonly cookie: string;
    readonly state: string;
    readonly provider: StoreOAuthProvider;
    readonly memory: MemoryCredentialStore;
    readonly serverUrl: URL;
  };
}

/**
 * The per-caller credentials of the clients that call as their caller: the
 * owner key each call uses, and the sign-in pages a caller without one is
 * sent to.
 *
 * A call finds its caller's credential or fails with `AI2005` and a sign-in
 * link; it never falls back to another credential. The link opens a page on
 * the gateway (`{path}/connect`), which starts the vendor's own login; the
 * vendor redirects back to `{path}/connect/callback`, where the grant is
 * checked against the client's account rule and stored.
 *
 * Pending sign-ins live in this process's memory: an application run as
 * several replicas must route a caller's sign-in back to the replica that
 * started it.
 *
 * @internal
 */
export class CallerGrants implements McpCallerGrants {
  readonly #host: CallerGrantsHost;
  readonly #base: URL;
  readonly #flows = new Map<string, Flow>();
  readonly #byOwner = new Map<string, string>();
  readonly #byState = new Map<string, string>();
  readonly #sessions = new Map<string, Session>();
  readonly #byCaller = new Map<string, string>();

  /**
   * @param host - The plugin's side: events, the store, the clients
   * @param base - The absolute URL of the sign-in page, `{resource}{path}/connect`
   */
  constructor(host: CallerGrantsHost, base: URL) {
    this.#host = host;
    this.#base = base;
  }

  /** Where the vendor redirects once the caller signed in. */
  get redirectUrl(): string {
    return `${this.#base.href}${CALLBACK}`;
  }

  /** The origin the sign-in pages post their own forms from. */
  get origin(): string {
    return this.#base.origin;
  }

  /** The paths and methods {@link handle} answers, for the ingress to route. */
  get claims(): readonly PathClaim[] {
    const base = this.#base.pathname;
    return [
      { kind: "exact", path: base, methods: ["GET", "POST"] },
      { kind: "exact", path: `${base}${CALLBACK}`, methods: ["GET"] },
      { kind: "exact", path: `${base}${DISCONNECT}`, methods: ["POST"] },
    ];
  }

  /**
   * The store owner a call to a per-caller client uses.
   *
   * @throws AI2005 when the call has no admitted caller (with no link), or
   *   the caller holds no credential (with a sign-in link bound to it)
   * @throws RC5003 when a hop of the caller has no issuer, or no credential
   *   store is installed
   */
  async ownerFor(
    serverId: string,
    auth: McpConnectAuth,
    caller: McpCaller | undefined,
  ): Promise<string> {
    const principal = caller?.principal;
    if (principal === undefined || !caller!.authority.isAuthentic(principal)) {
      throw rcError("AI2005", undefined, {
        message: `MCP client "${serverId}" calls with each caller's own credential, and this call has no caller the application admitted, so there is no one to sign in.`,
      });
    }
    const holder = chooseCaller(serverId, auth, principal);
    const owner = callerOwner(serverId, holder);
    const store = this.#requireStore(serverId);
    if ((await store.get(owner)) !== undefined) return owner;
    throw this.signInRequired(
      serverId,
      owner,
      holder,
      principal,
      caller!.correlationId,
    );
  }

  /**
   * The AI2005 for a caller who holds no credential, with a fresh or
   * still-pending sign-in link bound to it. Drops the connection the caller
   * had, whose provider read a credential that is gone.
   *
   * @internal
   */
  signInRequired(
    serverId: string,
    owner: string,
    holder: Principal,
    caller: Principal,
    correlationId?: string,
  ): Error {
    this.#host.evict(owner);
    const flow = this.#pendingFlow(serverId, owner, holder);
    const url = new URL(this.#base.href);
    url.searchParams.set("flow", flow.id);
    this.#host.emit("plugin:mcp:grant:required", {
      ...grantOf(serverId, owner),
      ...(correlationId !== undefined ? { correlationId } : {}),
    });
    const error = rcError("AI2005", undefined, {
      message: `MCP client "${serverId}" holds no credential for this caller; they are handed a link to sign in at the vendor.`,
    });
    CONSENT.set(error, {
      url: url.href,
      caller: callerIdentity(caller),
    });
    return error;
  }

  /**
   * After a failed call on a caller's credential: the AI2005 to throw when
   * the failure removed the credential (the vendor refused its refresh),
   * so the caller is handed a link instead of a bare failure.
   */
  async lostDuring(
    serverId: string,
    auth: McpConnectAuth,
    caller: McpCaller | undefined,
    owner: string,
  ): Promise<Error | undefined> {
    const principal = caller?.principal;
    if (principal === undefined) return undefined;
    const store = this.#host.store();
    try {
      if (store === undefined || (await store.get(owner)) !== undefined) {
        return undefined;
      }
    } catch {
      return undefined;
    }
    return this.signInRequired(
      serverId,
      owner,
      chooseCaller(serverId, auth, principal),
      principal,
      caller!.correlationId,
    );
  }

  /** A caller's credential stopped working: tell the operator, drop its connection. */
  lost(serverId: string, owner: string, reason: string): void {
    this.#host.evict(owner);
    this.#host.logger.info(
      { serverId, reason },
      "MCP caller credential is no longer usable; the caller signs in again on their next call",
    );
    this.#host.emit("plugin:mcp:grant:lost", {
      ...grantOf(serverId, owner),
      reason,
    });
  }

  /**
   * A caller's per-caller clients, whether they are signed in to each, and
   * a personal link to the page where they sign in and out.
   *
   * @returns `undefined` when the call has no caller the application admitted
   */
  async connections(
    caller: McpCaller | undefined,
  ): Promise<{ url: string; clients: McpConnection[] } | undefined> {
    const principal = caller?.principal;
    if (principal === undefined || !caller!.authority.isAuthentic(principal)) {
      return undefined;
    }
    const session = this.#sessionFor(principal);
    const url = new URL(this.#base.href);
    url.searchParams.set("session", session.id);
    const rows = await this.#rows(session);
    return {
      url: url.href,
      clients: rows.map(({ serverId, connected }) => ({ serverId, connected })),
    };
  }

  /** Forget every pending sign-in. */
  clear(): void {
    this.#flows.clear();
    this.#byOwner.clear();
    this.#byState.clear();
    this.#sessions.clear();
    this.#byCaller.clear();
  }

  /**
   * Answer a request to the sign-in page or its callback, or `undefined`
   * when the path is neither.
   */
  async handle(request: Request): Promise<Response | undefined> {
    const url = new URL(request.url);
    const base = this.#base.pathname;
    if (url.pathname === base) {
      const session = this.#liveSession(url.searchParams.get("session"));
      if (request.method === "GET") {
        if (url.searchParams.has("session")) {
          return session === undefined
            ? expired()
            : this.#overview(session, url.searchParams.get("done"));
        }
        return this.#page(url);
      }
      if (request.method !== "POST") return notAllowed();
      if (!this.#sameOrigin(request)) return foreign();
      if (!url.searchParams.has("session")) {
        return this.#start(this.#live(url.searchParams.get("flow")));
      }
      if (session === undefined) return expired();
      const row = await this.#row(session, url.searchParams.get("client"));
      if (row?.owner === undefined) return expired();
      const flow = this.#pendingFlow(row.serverId, row.owner, row.holder!);
      flow.session = session.id;
      return this.#start(flow);
    }
    if (url.pathname === `${base}${CALLBACK}`) {
      if (request.method !== "GET") return notAllowed();
      return this.#callback(request, url);
    }
    if (url.pathname === `${base}${DISCONNECT}`) {
      if (request.method !== "POST") return notAllowed();
      if (!this.#sameOrigin(request)) return foreign();
      const session = this.#liveSession(url.searchParams.get("session"));
      if (session === undefined) return expired();
      return this.#signOut(session, url.searchParams.get("client"));
    }
    return undefined;
  }

  /** A form post names its origin; one from another site is not this page's. */
  #sameOrigin(request: Request): boolean {
    const origin = request.headers.get("origin");
    return origin === null || origin === this.#base.origin;
  }

  #page(url: URL): Response {
    const flow = this.#live(url.searchParams.get("flow"));
    if (flow === undefined || flow.started !== undefined) return expired();
    const action = new URL(this.#base.href);
    action.searchParams.set("flow", flow.id);
    return signInPage({
      serverId: flow.serverId,
      who: describe(flow.holder),
      action: action.pathname + action.search,
    });
  }

  async #overview(session: Session, done: string | null): Promise<Response> {
    const rows = await this.#rows(session);
    const link = (path: string, serverId: string): string => {
      const action = new URL(`${this.#base.href}${path}`);
      action.searchParams.set("session", session.id);
      action.searchParams.set("client", serverId);
      return action.pathname + action.search;
    };
    const view: ConnectionRow[] = rows.map((row) => ({
      serverId: row.serverId,
      who: row.holder === undefined ? "" : describe(row.holder),
      connected: row.connected,
      action: link(row.connected === true ? DISCONNECT : "", row.serverId),
    }));
    const known = done !== null && rows.some((row) => row.serverId === done);
    return connectionsPage({
      who: describe(session.caller),
      rows: view,
      ...(known ? { notice: `Your account at ${done} is connected.` } : {}),
    });
  }

  async #signOut(session: Session, serverId: string | null): Promise<Response> {
    const row = await this.#row(session, serverId);
    if (row?.owner === undefined) return expired();
    await this.#requireStore(row.serverId).delete(row.owner);
    this.#host.evict(row.owner);
    this.#host.logger.info(
      { serverId: row.serverId },
      "MCP caller signed out of a client",
    );
    this.#host.emit("plugin:mcp:grant:lost", {
      ...grantOf(row.serverId, row.owner),
      reason: "signed-out",
    });
    return redirectTo(this.#sessionPath(session.id));
  }

  async #start(flow: Flow | undefined): Promise<Response> {
    if (flow === undefined || flow.started !== undefined) return expired();
    const client = this.#host.client(flow.serverId);
    if (client === undefined) return expired();
    let redirect: URL | undefined;
    const memory = new MemoryCredentialStore();
    const provider = new StoreOAuthProvider({
      serverId: flow.serverId,
      options: client.auth.options,
      store: memory,
      login: {
        redirectUrl: this.redirectUrl,
        onAuthorizationUrl: (authorizationUrl) => {
          redirect = authorizationUrl;
        },
      },
    });
    try {
      const sdk = await loadMcpClientSdk("mcp (sign-in)");
      const serverUrl = assertRemoteUrl(
        client.url,
        client.allowHttp === true,
        `mcpPlugin: clients.${flow.serverId}.url`,
      );
      await sdk.auth(provider, { serverUrl });
      const state = provider.expectedState;
      if (redirect === undefined || state === undefined) {
        throw new Error("the authorization server asked for no sign-in");
      }
      const cookie = randomBytes(32).toString("base64url");
      flow.started = { cookie, state, provider, memory, serverUrl };
      this.#byState.set(state, flow.id);
      return redirectTo(
        redirect.href,
        `${this.#cookieName(flow)}=${cookie}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${FLOW_TTL_MS / 1000}${this.#secure ? "; Secure" : ""}`,
      );
    } catch (error) {
      this.#host.logger.warn(
        { err: error, serverId: flow.serverId, phase: "start" },
        reasonOf(error),
      );
      this.#drop(flow);
      return noticePage(
        502,
        "Sign-in could not start",
        "The vendor's sign-in could not be reached. Try again from a new link.",
        this.#backOf(flow),
      );
    }
  }

  async #callback(request: Request, url: URL): Promise<Response> {
    const id = this.#byState.get(url.searchParams.get("state") ?? "");
    const flow = this.#live(id ?? null);
    const started = flow?.started;
    if (flow === undefined || started === undefined) return expired();
    const presented = cookieOf(request, this.#cookieName(flow));
    if (
      presented === undefined ||
      !timingSafeStringEqual(presented, started.cookie)
    ) {
      return noticePage(
        403,
        "Refused",
        "This sign-in was started in another browser. Open the link you were given in this one.",
      );
    }
    // One use: whatever happens next, this flow is spent.
    this.#drop(flow);
    const back = this.#backOf(flow);
    const refused = url.searchParams.get("error");
    if (refused !== null) {
      this.#host.emit("plugin:mcp:grant:refused", {
        ...grantOf(flow.serverId, flow.owner),
        reason: "denied",
      });
      return noticePage(
        400,
        "Sign-in declined",
        "The vendor did not grant access. Try again from a new link.",
        back,
      );
    }
    const code = url.searchParams.get("code");
    const client = this.#host.client(flow.serverId);
    let credential: ConnectCredential | undefined;
    try {
      if (code === null || client === undefined) {
        throw new Error("no authorization code came back");
      }
      const sdk = await loadMcpClientSdk("mcp (sign-in)");
      const iss = url.searchParams.get("iss");
      await sdk.auth(started.provider, {
        serverUrl: started.serverUrl,
        authorizationCode: code,
        ...(iss !== null ? { iss } : {}),
      });
      const held = await started.memory.get(connectOwner(flow.serverId));
      credential = asConnectCredential(held?.value);
      if (credential === undefined) throw new Error("no tokens came back");
    } catch (error) {
      this.#host.logger.warn(
        { err: error, serverId: flow.serverId, phase: "exchange" },
        reasonOf(error),
      );
      this.#host.emit("plugin:mcp:grant:refused", {
        ...grantOf(flow.serverId, flow.owner),
        reason: "exchange",
      });
      return noticePage(
        502,
        "Sign-in failed",
        "The vendor did not complete the sign-in. Try again from a new link.",
        back,
      );
    }
    const rule = client!.auth.options.account;
    const upstream = upstreamAccount(
      credential,
      client!.auth.options.clientId,
      started.provider.discoveryState()?.authorizationServerMetadata?.issuer,
      client!.allowHttp === true,
    );
    let accepted = false;
    try {
      accepted =
        rule === false ||
        (rule !== undefined && (await rule(flow.holder, upstream)) === true);
    } catch (error) {
      this.#host.logger.warn(
        { err: error, serverId: flow.serverId, phase: "account-rule" },
        reasonOf(error),
      );
    }
    if (!accepted) {
      if (upstream.claims === undefined) {
        this.#host.logger.warn(
          { serverId: flow.serverId, phase: "account-rule" },
          "The vendor returned no usable ID token, so an account rule that reads its claims refuses every sign-in; ask for the openid and email scopes, or set connect({ account })",
        );
      }
      this.#host.emit("plugin:mcp:grant:refused", {
        ...grantOf(flow.serverId, flow.owner),
        reason: "account",
      });
      return noticePage(
        403,
        "Wrong account",
        `The account you signed in with at ${flow.serverId} is not yours by this gateway's rule, so it was not kept. Sign out there, then sign in again with your own account.`,
        back,
      );
    }
    try {
      await this.#store(flow, credential);
    } catch (error) {
      this.#host.logger.warn(
        { err: error, serverId: flow.serverId, phase: "store" },
        reasonOf(error),
      );
      return noticePage(
        500,
        "Sign-in not saved",
        "The credential could not be saved. Try again from a new link.",
        back,
      );
    }
    this.#host.evict(flow.owner);
    this.#host.emit(
      "plugin:mcp:grant:stored",
      grantOf(flow.serverId, flow.owner),
    );
    if (back !== undefined)
      return redirectTo(`${back}&done=${encodeURIComponent(flow.serverId)}`);
    return noticePage(
      200,
      "Signed in",
      `Your account at ${flow.serverId} is connected. Return to your client and run the call again.`,
      back,
    );
  }

  async #store(flow: Flow, credential: ConnectCredential): Promise<void> {
    const store = this.#requireStore(flow.serverId);
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = await store.get(flow.owner);
      const write = await store.put(flow.owner, credential, {
        ifVersion: current?.version ?? null,
        issuedAt: Date.now(),
      });
      if (write.written) return;
    }
    throw rcError("RC5070", undefined, {
      message: `The credential of a caller of MCP client "${flow.serverId}" kept changing while it was stored.`,
    });
  }

  /** The connections page a sign-in returns to, while that page is still open. */
  #backOf(flow: Flow): string | undefined {
    const session = this.#liveSession(flow.session ?? null);
    return session === undefined ? undefined : this.#sessionPath(session.id);
  }

  #sessionPath(id: string): string {
    return `${this.#base.pathname}?session=${encodeURIComponent(id)}`;
  }

  #sessionFor(caller: Principal): Session {
    this.#sweep();
    const identity = callerIdentity(caller);
    const existing = this.#liveSession(this.#byCaller.get(identity) ?? null);
    // A page handed out now must stay open long enough to be used.
    if (
      existing !== undefined &&
      existing.expires - Date.now() > FLOW_TTL_MS / 2
    ) {
      return existing;
    }
    while (this.#sessions.size >= MAX_SESSIONS) {
      const oldest = this.#sessions.values().next().value;
      if (oldest === undefined) break;
      this.#dropSession(oldest);
    }
    const session: Session = {
      id: randomBytes(32).toString("base64url"),
      caller,
      expires: Date.now() + FLOW_TTL_MS,
    };
    this.#sessions.set(session.id, session);
    this.#byCaller.set(identity, session.id);
    return session;
  }

  #liveSession(id: string | null): Session | undefined {
    if (id === null) return undefined;
    const session = this.#sessions.get(id);
    if (session === undefined) return undefined;
    if (session.expires > Date.now()) return session;
    this.#dropSession(session);
    return undefined;
  }

  #dropSession(session: Session): void {
    this.#sessions.delete(session.id);
    const identity = callerIdentity(session.caller);
    if (this.#byCaller.get(identity) === session.id) {
      this.#byCaller.delete(identity);
    }
  }

  /** Every per-caller client as the session's caller stands with it. */
  async #rows(session: Session): Promise<ConnectionState[]> {
    const rows: ConnectionState[] = [];
    for (const serverId of this.#host.callerClients()) {
      const row = await this.#row(session, serverId);
      if (row !== undefined) rows.push(row);
    }
    return rows;
  }

  /**
   * One client for the session's caller. A client whose `owner` cannot be
   * worked out for this caller, or a store that cannot be read, leaves the
   * row without an owner: the page shows it and offers nothing.
   */
  async #row(
    session: Session,
    serverId: string | null,
  ): Promise<ConnectionState | undefined> {
    if (serverId === null || !this.#host.callerClients().includes(serverId)) {
      return undefined;
    }
    const client = this.#host.client(serverId);
    if (client === undefined) return undefined;
    try {
      const holder = chooseCaller(serverId, client.auth, session.caller);
      const owner = callerOwner(serverId, holder);
      const held = await this.#requireStore(serverId).get(owner);
      return { serverId, holder, owner, connected: held !== undefined };
    } catch (error) {
      this.#host.logger.warn(
        { err: error, serverId, phase: "read" },
        reasonOf(error),
      );
      return {
        serverId,
        holder: undefined,
        owner: undefined,
        connected: undefined,
      };
    }
  }

  #pendingFlow(serverId: string, owner: string, holder: Principal): Flow {
    this.#sweep();
    const existing = this.#live(this.#byOwner.get(owner) ?? null);
    if (existing !== undefined && existing.started === undefined) {
      return existing;
    }
    if (existing !== undefined) this.#drop(existing);
    while (this.#flows.size >= MAX_FLOWS) {
      const oldest = this.#flows.values().next().value;
      if (oldest === undefined) break;
      this.#drop(oldest);
    }
    const flow: Flow = {
      id: randomBytes(32).toString("base64url"),
      serverId,
      owner,
      holder,
      expires: Date.now() + FLOW_TTL_MS,
    };
    this.#flows.set(flow.id, flow);
    this.#byOwner.set(owner, flow.id);
    return flow;
  }

  #live(id: string | null): Flow | undefined {
    if (id === null) return undefined;
    const flow = this.#flows.get(id);
    if (flow === undefined) return undefined;
    if (flow.expires > Date.now()) return flow;
    this.#drop(flow);
    return undefined;
  }

  #sweep(): void {
    const now = Date.now();
    for (const flow of this.#flows.values()) {
      if (flow.expires <= now) this.#drop(flow);
    }
    for (const session of this.#sessions.values()) {
      if (session.expires <= now) this.#dropSession(session);
    }
  }

  #drop(flow: Flow): void {
    this.#flows.delete(flow.id);
    if (this.#byOwner.get(flow.owner) === flow.id)
      this.#byOwner.delete(flow.owner);
    if (flow.started !== undefined) this.#byState.delete(flow.started.state);
  }

  #requireStore(serverId: string): CredentialStore {
    const store = this.#host.store();
    if (store === undefined) {
      throw rcError("RC5003", undefined, {
        message: `MCP client "${serverId}" keeps each caller's credential in the credential store, and none is installed.`,
      });
    }
    return store;
  }

  get #secure(): boolean {
    return this.#base.protocol === "https:";
  }

  /**
   * One cookie per sign-in, so two sign-ins open in one browser do not
   * overwrite each other. `__Host-` binds it to this origin, and needs
   * https to be set at all.
   */
  #cookieName(flow: Flow): string {
    const tag = createHash("sha256")
      .update(flow.id)
      .digest("base64url")
      .slice(0, 16);
    return `${this.#secure ? "__Host-" : ""}rc-connect-${tag}`;
  }
}

/**
 * The vendor account behind tokens that were just issued: the ID token's
 * claims when they hold up, and a lookup on the vendor's API.
 */
function upstreamAccount(
  credential: ConnectCredential,
  clientId: string,
  issuer: string | undefined,
  allowHttp: boolean,
): McpUpstreamAccount {
  return {
    claims: idTokenClaims(credential.tokens.id_token, clientId, issuer),
    async json(target) {
      const url = assertRemoteUrl(
        target,
        allowHttp,
        "connect({ account }): the URL given to upstream.json()",
      );
      const response = await fetch(url, {
        headers: {
          accept: "application/json",
          authorization: `Bearer ${credential.tokens.access_token}`,
          "user-agent": "Routecraft",
        },
        redirect: "error",
        signal: AbortSignal.timeout(ACCOUNT_LOOKUP_TIMEOUT_MS),
      });
      if (!response.ok) {
        throw rcError("RC5003", undefined, {
          message: `The account rule's lookup at "${url.origin}" answered ${response.status}.`,
        });
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      const reader = response.body?.getReader();
      for (;;) {
        const { done, value: chunk } = (await reader?.read()) ?? { done: true };
        if (done || chunk === undefined) break;
        size += chunk.byteLength;
        if (size > ACCOUNT_LOOKUP_MAX_BYTES) {
          throw rcError("RC5003", undefined, {
            message: `The account rule's lookup at "${url.origin}" answered more than the rule reads.`,
          });
        }
        chunks.push(chunk);
      }
      return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    },
  };
}

/**
 * The claims of an ID token from the token endpoint's own answer, or
 * `undefined` when there is none or it is not for this client. Its
 * signature is not checked: it came over TLS straight from the token
 * endpoint this client called (OpenID Connect Core 3.1.3.7).
 */
function idTokenClaims(
  token: unknown,
  clientId: string,
  issuer: string | undefined,
): Readonly<Record<string, unknown>> | undefined {
  if (typeof token !== "string") return undefined;
  const payload = token.split(".")[1];
  if (payload === undefined) return undefined;
  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  if (typeof claims !== "object" || claims === null) return undefined;
  const record = claims as Record<string, unknown>;
  const aud = record["aud"];
  const audiences = Array.isArray(aud) ? aud : [aud];
  if (!audiences.includes(clientId)) return undefined;
  const exp = record["exp"];
  if (typeof exp === "number" && exp * 1000 < Date.now()) return undefined;
  if (issuer !== undefined && record["iss"] !== issuer) return undefined;
  return Object.freeze({ ...record });
}

function grantOf(serverId: string, owner: string): McpGrantEvent {
  return { serverId, holder: parseCallerCredentialOwner(owner)?.chain ?? [] };
}

function cookieOf(request: Request, name: string): string | undefined {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return undefined;
}

/** What went wrong, as the boundary's log line. */
function reasonOf(error: unknown): string {
  if (isRoutecraftError(error)) return error.meta.message;
  return error instanceof Error ? error.message : String(error);
}

/**
 * Who a page is for. The email alone can be a claim the issuer never
 * checked, so the subject and issuer that key the credential stand beside it.
 */
function describe(principal: Principal): string {
  const id =
    principal.issuer === undefined
      ? principal.subject
      : `${principal.subject} at ${principal.issuer}`;
  return typeof principal.email === "string" && principal.email !== ""
    ? `${principal.email} (${id})`
    : id;
}

function expired(): Response {
  return noticePage(
    410,
    "Link expired",
    "This link was used or has expired. Run your call again for a new one.",
  );
}

function notAllowed(): Response {
  return noticePage(405, "Method not allowed", "Open the link you were given.");
}

function foreign(): Response {
  return noticePage(
    403,
    "Refused",
    "This sign-in can only start from its own page.",
  );
}
