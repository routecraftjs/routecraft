import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const { connectCommand, disconnectCommand } = await import("../src/connect");
const core = await import("@routecraft/routecraft");

/**
 * A project whose plugin declares one login, `demo`, without any protocol:
 * it plays the browser by requesting the loopback redirect itself, and
 * stores what came back. That drives the CLI's listener end to end.
 */
const CONFIG = (dbPath: string) => `
import { defineProject, definePlugin } from "@routecraft/routecraft";

const logins = () => [
  {
    id: "demo",
    owner: "test:demo",
    description: "https://demo.test/mcp",
    keeps: ["test-registration:demo"],
    async revoke(value) {
      return value?.code === "c-1"
        ? { status: "failed", reason: "timeout" }
        : { status: "unsupported" };
    },
    async login(store, io) {
      await io.openUrl(new URL("https://as.test/authorize"));
      // A request without an authorization response must not end the wait.
      const stray = await fetch(io.redirectUrl);
      if (stray.status !== 400) throw new Error("a stray request settled the login");
      void fetch(io.redirectUrl + "?code=c-1&state=s-1");
      const back = await io.waitForCallback();
      const current = await store.get("test:demo");
      await store.put("test:demo", { code: back.get("code") }, {
        ifVersion: current?.version ?? null,
        issuedAt: Date.now(),
      });
    },
  },
];

export default defineProject({
  credentials: { store: ${JSON.stringify(dbPath)} },
  plugins: [definePlugin({ id: "test.connect", tooling: { logins } })],
});
`;

/** Swallows the login instructions instead of touching process.stderr. */
const quiet = (): void => undefined;

describe("craft connect", () => {
  let root: string;
  let cwd: string;
  let savedKey: string | undefined;
  let counter = 0;

  beforeEach(() => {
    counter += 1;
    root = join(import.meta.dir, `tmp-connect-${Date.now()}-${counter}`);
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, "craft.config.ts"),
      CONFIG(join(root, "creds.db")),
    );
    cwd = process.cwd();
    process.chdir(root);
    savedKey = process.env[core.CREDENTIALS_KEY_ENV];
    delete process.env[core.CREDENTIALS_KEY_ENV];
  });

  afterEach(() => {
    process.chdir(cwd);
    rmSync(root, { recursive: true, force: true });
    if (savedKey === undefined) delete process.env[core.CREDENTIALS_KEY_ENV];
    else process.env[core.CREDENTIALS_KEY_ENV] = savedKey;
  });

  async function stored(): Promise<unknown> {
    const store = await core.SqliteCredentialStore.open({
      path: join(root, "creds.db"),
    });
    try {
      return (await store.get("test:demo"))?.value;
    } finally {
      await store.close();
    }
  }

  /**
   * @case Logging a client in through the loopback listener
   * @preconditions A config declaring the login "demo"; the browser is not opened
   * @expectedResult Exit 0, and the store at the configured path holds what the redirect carried
   */
  test("logs a client in and stores the credential", async () => {
    const result = await connectCommand("demo", { open: false, stderr: quiet });
    expect(result).toMatchObject({ code: 0, output: 'Connected "demo".' });
    expect(await stored()).toEqual({ code: "c-1" });
  });

  /**
   * @case Listing before and after a login
   * @preconditions The login "demo", not yet run, then run
   * @expectedResult The list says not connected with the command to run, then connected
   */
  test("lists what each client holds", async () => {
    const before = await connectCommand(undefined, { list: true });
    expect(before.output).toContain("not connected; run `craft connect demo`");
    await connectCommand("demo", { open: false, stderr: quiet });
    const after = await connectCommand(undefined, { list: true });
    expect(after.output).toContain("demo  https://demo.test/mcp  connected");
  });

  /**
   * @case --all skips a client that already holds a credential
   * @preconditions demo already connected
   * @expectedResult Exit 0 with nothing to do
   */
  test("--all skips what is already held", async () => {
    await connectCommand("demo", { open: false, stderr: quiet });
    const result = await connectCommand(undefined, {
      all: true,
      open: false,
      stderr: quiet,
    });
    expect(result).toMatchObject({
      code: 0,
      output: "Every client already holds a credential.",
    });
  });

  /**
   * @case --all logs in a client that holds nothing
   * @preconditions demo not yet connected
   * @expectedResult Exit 0 reporting demo connected, and the store holds its credential
   */
  test("--all logs in what holds nothing", async () => {
    const result = await connectCommand(undefined, {
      all: true,
      open: false,
      stderr: quiet,
    });
    expect(result).toMatchObject({ code: 0, output: 'Connected "demo".' });
    expect(await stored()).toEqual({ code: "c-1" });
  });

  /**
   * @case Naming a client that is already connected
   * @preconditions demo connected once
   * @expectedResult A second craft connect demo logs in again and replaces the credential
   */
  test("a named client is logged in again", async () => {
    await connectCommand("demo", { open: false, stderr: quiet });
    const again = await connectCommand("demo", { open: false, stderr: quiet });
    expect(again).toMatchObject({ code: 0, output: 'Connected "demo".' });
    const store = await core.SqliteCredentialStore.open({
      path: join(root, "creds.db"),
    });
    try {
      expect((await store.get("test:demo"))?.version).toBe(2);
    } finally {
      await store.close();
    }
  });

  /**
   * @case craft connect with neither a client nor --all
   * @preconditions demo declared, not connected
   * @expectedResult Exit 1 asking for a client or --all, and nothing is logged in
   */
  test("needs a client or --all", async () => {
    const result = await connectCommand(undefined, {
      open: false,
      stderr: quiet,
    });
    expect(result.code).toBe(1);
    expect(result.error).toContain("--all");
    expect(await stored()).toBeUndefined();
  });

  /**
   * @case A record a declared login keeps beside its credential
   * @preconditions The store holds test-registration:demo, which the login "demo" names in keeps
   * @expectedResult --list shows it under its login with the command that removes it, not as left behind
   */
  test("lists a record a login keeps with its remove command", async () => {
    const store = await core.SqliteCredentialStore.open({
      path: join(root, "creds.db"),
    });
    try {
      await store.put(
        "test-registration:demo",
        { id: "c" },
        { ifVersion: null },
      );
    } finally {
      await store.close();
    }
    const listed = await connectCommand(undefined, { list: true });
    expect(listed.output).toContain(
      'test-registration:demo  kept for "demo" since',
    );
    expect(listed.output).toContain("craft disconnect test-registration:demo");
    expect(listed.output).not.toContain("no longer declared");

    const removed = await disconnectCommand("test-registration:demo");
    expect(removed.code).toBe(0);
    expect(removed.output).toContain('which "demo" kept beside');
    expect(removed.output).not.toContain("Disconnected");
    const after = await connectCommand(undefined, { list: true });
    expect(after.output).not.toContain("test-registration:demo");
  });

  /**
   * @case Disconnecting a client whose login keeps a second record
   * @preconditions demo connected; the store also holds test-registration:demo, which the login names in keeps
   * @expectedResult craft disconnect demo removes both records
   */
  test("disconnect removes what the login keeps beside the credential", async () => {
    await connectCommand("demo", { open: false, stderr: quiet });
    const store = await core.SqliteCredentialStore.open({
      path: join(root, "creds.db"),
    });
    try {
      await store.put(
        "test-registration:demo",
        { id: "c" },
        { ifVersion: null },
      );
    } finally {
      await store.close();
    }
    expect((await disconnectCommand("demo")).code).toBe(0);
    const after = await core.SqliteCredentialStore.open({
      path: join(root, "creds.db"),
    });
    try {
      expect(await after.list()).toEqual([]);
    } finally {
      await after.close();
    }
  });

  /**
   * @case A credential whose client is no longer declared
   * @preconditions The store holds test:gone, which no login claims
   * @expectedResult --list names it with the command to remove it, and craft disconnect test:gone removes it
   */
  test("lists and removes a credential no client claims", async () => {
    const store = await core.SqliteCredentialStore.open({
      path: join(root, "creds.db"),
    });
    try {
      await store.put("test:gone", { code: "old" }, { ifVersion: null });
    } finally {
      await store.close();
    }
    const listed = await connectCommand(undefined, { list: true });
    expect(listed.output).toContain(
      "test:gone  no longer declared; remove with `craft disconnect test:gone`",
    );
    expect((await disconnectCommand("test:gone")).code).toBe(0);
    const after = await connectCommand(undefined, { list: true });
    expect(after.output).not.toContain("test:gone");
  });

  /**
   * @case --export without a key
   * @preconditions ROUTECRAFT_CREDENTIALS_KEY unset
   * @expectedResult Exit 1 naming the variable, before any login runs
   */
  test("--export refuses without a key", async () => {
    const result = await connectCommand("demo", {
      export: true,
      open: false,
      stderr: quiet,
    });
    expect(result.code).toBe(1);
    expect(result.error).toContain(core.CREDENTIALS_KEY_ENV);
    expect(await stored()).toBeUndefined();
  });

  /**
   * @case --export with a key prints a seed a server can import
   * @preconditions A key set; demo not yet connected
   * @expectedResult demo is logged in, and the printed seed decodes under the key to its credential
   */
  test("--export prints a sealed seed", async () => {
    process.env[core.CREDENTIALS_KEY_ENV] =
      "test-key-0123456789abcdef0123456789abcdef";
    const result = await connectCommand("demo", {
      export: true,
      open: false,
      stderr: quiet,
    });
    expect(result.code).toBe(0);
    const entries = core.decodeCredentialSeed(
      result.output!,
      core.createSealer("test-key-0123456789abcdef0123456789abcdef"),
    );
    expect(entries).toMatchObject([
      { owner: "test:demo", value: { code: "c-1" } },
    ]);
  });

  /**
   * @case Disconnecting removes the credential
   * @preconditions demo connected
   * @expectedResult Exit 0, the store no longer holds it, the vendor's unconfirmed revocation is reported, and a second disconnect says nothing was held
   */
  test("disconnect removes the credential", async () => {
    await connectCommand("demo", { open: false, stderr: quiet });
    const result = await disconnectCommand("demo");
    expect(result.code).toBe(0);
    expect(result.output).toContain(
      'The vendor of "demo" did not confirm it ended the grant (timeout)',
    );
    expect(await stored()).toBeUndefined();
    expect((await disconnectCommand("demo")).output).toContain(
      "held no credential",
    );
  });

  /**
   * @case Disconnecting locally after an export
   * @preconditions demo connected; its login's revoke reports a timeout
   * @expectedResult --local removes the credential and never asks the vendor, so no unconfirmed grant is reported
   */
  test("disconnect --local leaves the vendor alone", async () => {
    await connectCommand("demo", { open: false, stderr: quiet });
    const result = await disconnectCommand("demo", { local: true });
    expect(result.code).toBe(0);
    expect(await stored()).toBeUndefined();
    expect(result.output).not.toContain("did not confirm");
  });

  /**
   * @case --all is passed to disconnect without a caller
   * @preconditions demo connected
   * @expectedResult Exit 1 naming --subject, and the shared credential stays
   */
  test("disconnect --all without --subject refuses", async () => {
    await connectCommand("demo", { open: false, stderr: quiet });
    const result = await disconnectCommand("demo", { all: true });
    expect(result.code).toBe(1);
    expect(result.error).toContain("--subject");
    expect(await stored()).toBeDefined();
  });

  /**
   * @case A project whose credential store is memory
   * @preconditions credentials.store set to "memory"
   * @expectedResult Exit 1 saying a login there cannot reach the application, and no login runs
   */
  test("refuses a memory store", async () => {
    writeFileSync(
      join(root, "craft.config.ts"),
      CONFIG(join(root, "creds.db")).replace(
        /credentials: \{ store: .* \},/,
        'credentials: { store: "memory" },',
      ),
    );
    const result = await connectCommand("demo", { open: false, stderr: quiet });
    expect(result.code).toBe(1);
    expect(result.error).toContain("configured as memory");
  });

  /**
   * @case An unknown client name
   * @preconditions Only demo is declared
   * @expectedResult Exit 1 naming the clients that do log in
   */
  test("names the known clients for an unknown one", async () => {
    const result = await connectCommand("nope", { open: false, stderr: quiet });
    expect(result.code).toBe(1);
    expect(result.error).toContain("Those that do: demo.");
  });
});

/** A project whose plugin declares one per-caller login, `team`. */
const CALLERS_CONFIG = (dbPath: string) => `
import { defineProject, definePlugin } from "@routecraft/routecraft";

const logins = () => [
  {
    id: "team",
    owner: "test:team",
    description: "https://team.test/mcp",
    callers: true,
    async revoke(value) {
      return value.token === "alice"
        ? { status: "revoked" }
        : { status: "failed", reason: "503" };
    },
    async login() {
      throw new Error("a per-caller login must never run from the CLI");
    },
  },
];

export default defineProject({
  credentials: { store: ${JSON.stringify(dbPath)} },
  plugins: [definePlugin({ id: "test.callers", tooling: { logins } })],
});
`;

describe("craft connect: per-caller clients", () => {
  const IDP = "https://idp.test";
  let root: string;
  let cwd: string;
  let counter = 0;

  beforeEach(async () => {
    counter += 1;
    root = join(import.meta.dir, `tmp-callers-${Date.now()}-${counter}`);
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, "craft.config.ts"),
      CALLERS_CONFIG(join(root, "creds.db")),
    );
    cwd = process.cwd();
    process.chdir(root);
    const store = await core.SqliteCredentialStore.open({
      path: join(root, "creds.db"),
    });
    try {
      for (const subject of ["alice", "bob"]) {
        await store.put(
          core.callerCredentialOwner("test:team", {
            kind: "jwt",
            scheme: "bearer",
            subject,
            issuer: IDP,
          }),
          { token: subject },
          { ifVersion: null, issuedAt: Date.now() },
        );
      }
    } finally {
      await store.close();
    }
  });

  afterEach(() => {
    process.chdir(cwd);
    rmSync(root, { recursive: true, force: true });
  });

  async function owners(): Promise<string[]> {
    const store = await core.SqliteCredentialStore.open({
      path: join(root, "creds.db"),
    });
    try {
      return (await store.list()).map((held) => held.owner);
    } finally {
      await store.close();
    }
  }

  /**
   * @case Listing a per-caller client
   * @preconditions Alice and Bob each hold a grant for "team"
   * @expectedResult One line for the client with the count, and one line per caller naming their subject
   */
  test("--list shows who signed in", async () => {
    const result = await connectCommand(undefined, { list: true });
    expect(result.code).toBe(0);
    expect(result.output).toContain("per caller, 2 signed in");
    expect(result.output).toContain("alice");
    expect(result.output).toContain("bob");
    expect(result.output).not.toContain("no longer declared");
  });

  /**
   * @case Logging a per-caller client in from the CLI
   * @preconditions The login "team" is marked callers
   * @expectedResult Exit 1 explaining there is no shared login; the login never runs
   */
  test("refuses a shared login for a per-caller client", async () => {
    const result = await connectCommand("team", { open: false, stderr: quiet });
    expect(result.code).toBe(1);
    expect(result.error).toContain("There is no shared login");
  });

  /**
   * @case Offboarding one person from one client
   * @preconditions Alice and Bob each hold a grant for "team"
   * @expectedResult --subject alice removes Alice's grant and leaves Bob's
   */
  test("disconnect --subject removes one caller's grant", async () => {
    const result = await disconnectCommand("team", { subject: "alice" });
    expect(result.code).toBe(0);
    expect(result.output).not.toContain("did not confirm");
    const left = await owners();
    expect(left.length).toBe(1);
    expect(left[0]).toContain("bob");
  });

  /**
   * @case Offboarding one person everywhere
   * @preconditions Alice and Bob each hold a grant for "team"
   * @expectedResult --subject bob --all removes Bob's grant with no client named
   */
  test("disconnect --subject --all removes a caller's grants for every client", async () => {
    const result = await disconnectCommand(undefined, {
      subject: "bob",
      all: true,
    });
    expect(result.code).toBe(0);
    const left = await owners();
    expect(left.length).toBe(1);
    expect(left[0]).toContain("alice");
  });

  /**
   * @case Removing every caller's grant for a client
   * @preconditions Alice and Bob each hold a grant for "team"
   * @expectedResult --all-callers empties the store, and names the one grant the vendor did not confirm it ended
   */
  test("disconnect --all-callers removes every grant", async () => {
    const result = await disconnectCommand("team", { allCallers: true });
    expect(result.code).toBe(0);
    expect(await owners()).toEqual([]);
    expect(result.output).toContain(
      'The vendor of "team" did not confirm it ended the grant (503)',
    );
  });

  /**
   * @case Disconnecting a per-caller client without saying whose grant
   * @preconditions Alice and Bob each hold a grant for "team"
   * @expectedResult Exit 1 naming --subject and --all-callers; nothing is removed
   */
  test("disconnect without a caller refuses", async () => {
    const result = await disconnectCommand("team");
    expect(result.code).toBe(1);
    expect(result.error).toContain("--all-callers");
    expect((await owners()).length).toBe(2);
  });
});
