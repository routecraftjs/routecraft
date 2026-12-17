import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  authorityOf,
  callerCredentialOwner,
  craft,
  credentialsPlugin,
  direct,
  MemoryCredentialStore,
  noop,
  type CredentialStore,
  type Principal,
} from "@routecraft/routecraft";
import { testContext, type TestContext } from "@routecraft/testing";
import {
  connect,
  consentUrlOf,
  fixedBrowserIdentity,
  mcpPlugin,
  sameEmail,
  type McpBrowserPerson,
  type McpConnectionSource,
  type McpConnectOptions,
  type McpKeyConnectOptions,
} from "../src/index.ts";
import { MCP, type McpService } from "../src/mcp/port.ts";
import { dispatchMcpCallRaw } from "../src/mcp/dispatch.ts";
import { PendingSignIns } from "../src/mcp/pending-sign-ins.ts";
import { pinMcpClients } from "../src/mcp/pin-command.ts";
import { lockTools, serializeLockfile } from "../src/mcp/pins.ts";
import { keyRemote } from "./helpers/key-remote.ts";
import { useRealMcpSdk } from "./helpers/real-mcp-sdk.ts";

const URL_ = "https://remote.test/mcp";
const ME = "https://remote.test/me";
const GATEWAY = "https://gw.test/mcp";
const IDP = "https://idp.test";
const ORIGIN = "https://gw.test";
const ALICE: McpBrowserPerson = {
  issuer: IDP,
  subject: "alice",
  email: "alice@acme.test",
};
const BOB: McpBrowserPerson = {
  issuer: IDP,
  subject: "bob",
  email: "bob@acme.test",
};

await useRealMcpSdk();

const scratch = mkdtempSync(join(tmpdir(), "rc-caller-keys-"));
const LOCKFILE = join(scratch, "mcp.lock");
writeFileSync(
  LOCKFILE,
  serializeLockfile({
    version: 1,
    clients: {
      vendor: {
        tools: lockTools(
          [
            {
              name: "echo",
              description: "Echo",
              inputSchema: { type: "object" },
            },
          ],
          undefined,
        ),
      },
    },
  }),
);

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

describe("connect({ key }): declaration", () => {
  /**
   * @case A key client is declared with OAuth options, a shared owner, sameEmail, or an unusable header
   * @preconditions None
   * @expectedResult Each throws RC5003 naming what does not apply
   */
  test("refuses what a pasted key cannot use", () => {
    // Combinations the type refuses too, as JavaScript could still pass them.
    const refused = [
      [{ key: true, clientId: "app" }, "clientId"],
      [{ key: true, scopes: ["read"] }, "scopes"],
      [{ key: true, owner: "client" }, "auth: { token }"],
      [{ key: true, account: sameEmail() }, "upstream.json()"],
      [{ key: { header: "x key" } }, "{ header }"],
      [{ key: { header: "Authorization" } }, "Bearer"],
      [{ key: false }, "{ header }"],
      [{ key: {} }, "{ header }"],
      [{ key: { header: true } }, "{ header }"],
      [{ key: { header: "User-Agent" } }, "{ header }"],
    ] as unknown as Array<[McpConnectOptions, string]>;
    for (const [options, named] of refused) {
      let thrown: unknown;
      try {
        connect(options);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toMatchObject({ rc: "RC5003" });
      expect((thrown as Error).message).toContain(named);
    }
  });

  /**
   * @case A key client is declared with its own header and per-caller rules
   * @preconditions None
   * @expectedResult The declaration keeps the key and the per-caller owner
   */
  test("takes a header and the per-caller rules", () => {
    const auth = connect({
      key: { header: "x-api-key" },
      owner: (caller) => caller,
      mayConnect: () => false,
      accountName: () => "me",
    });
    expect(auth.options.key).toEqual({ header: "x-api-key" });
    expect(typeof auth.options.owner).toBe("function");
  });
});

describe("connect({ key }): per-caller keys", () => {
  let t: TestContext | undefined;
  let server: ReturnType<typeof keyRemote> | undefined;
  let events: Array<{ event: string; details: Record<string, unknown> }> = [];
  let sources: readonly McpConnectionSource[] = [];

  afterEach(async () => {
    if (t) await t.stop();
    t = undefined;
    server?.restore();
    server = undefined;
    events = [];
    sources = [];
  });

  function source(): McpConnectionSource {
    expect(sources).toHaveLength(1);
    return sources[0]!;
  }

  async function start(
    store: CredentialStore,
    options: Partial<McpKeyConnectOptions> = {},
  ): Promise<McpService> {
    const identity = fixedBrowserIdentity({ person: ALICE, origin: ORIGIN });
    sources = identity.sources;
    t = await testContext()
      .with({
        servers: { default: { host: "127.0.0.1", port: 0 } },
        plugins: [
          identity.plugin,
          credentialsPlugin({ store }),
          mcpPlugin({
            transport: "http",
            resource: { url: GATEWAY },
            lockfile: LOCKFILE,
            clients: {
              vendor: {
                url: URL_,
                auth: connect({ key: true, ...options }),
                pins: {},
              },
            },
          }),
        ],
      })
      .routes([craft().id("idle").from(direct()).to(noop())])
      .build();
    for (const event of [
      "plugin:mcp:grant:required",
      "plugin:mcp:grant:stored",
      "plugin:mcp:grant:refused",
      "plugin:mcp:grant:lost",
    ] as const) {
      t.ctx.on(event, (payload) => {
        events.push({
          event,
          details: payload.details as Record<string, unknown>,
        });
      });
    }
    await t.startAndWaitReady();
    return t.ctx.lookup(MCP)!;
  }

  function person(subject: string, email: string): Principal {
    return authorityOf(t!.ctx).mint({
      scheme: "test",
      subject,
      issuer: IDP,
      email,
    });
  }

  function call(service: McpService, principal: Principal) {
    return dispatchMcpCallRaw(service, "vendor", "echo", {}, undefined, {
      principal,
      authority: authorityOf(t!.ctx),
    });
  }

  /** The ticket of the AI2005 link a call without a key throws. */
  async function ticket(
    service: McpService,
    principal: Principal,
  ): Promise<string> {
    const error = await call(service, principal).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(error).toMatchObject({ rc: "AI2005" });
    return new URL(consentUrlOf(error)!).searchParams.get("ticket")!;
  }

  /**
   * @case A caller with no key pastes one on the confirm screen and calls
   * @preconditions A key client with an accountName lookup; Alice has no key
   * @expectedResult The call hands her a link; the screen is told to ask for a secret; the key is stored under her owner key with the account name; her next call carries the key; the row reports method secret and connected; no event or row holds the key
   */
  test("a pasted key is stored and the call uses it", async () => {
    server = keyRemote(URL_);
    server.issue("alice-key", "alice-at-vendor");
    const store = new MemoryCredentialStore();
    const service = await start(store, {
      accountName: async (upstream) =>
        ((await upstream.json(ME)) as { name?: string }).name,
    });
    const alice = person("alice", "alice@acme.test");
    const pending = await ticket(service, alice);
    expect(await source().describe(ALICE, pending)).toEqual({
      serverId: "vendor",
      method: "secret",
      holder: { issuer: IDP, subject: "alice", email: "alice@acme.test" },
      via: [],
      anyAccount: true,
    });
    expect(await source().enter(ALICE, pending, "alice-key")).toEqual({
      status: "connected",
    });
    const owner = callerCredentialOwner("mcp:vendor", alice);
    expect((await store.get(owner))?.value).toEqual({
      key: "alice-key",
      account: "alice-at-vendor",
    });
    await call(service, alice);
    expect(server.used.at(-1)).toBe("alice-key");
    const rows = await source().list(ALICE);
    expect(rows).toEqual([
      expect.objectContaining({
        serverId: "vendor",
        method: "secret",
        connected: true,
        account: "alice-at-vendor",
      }),
    ]);
    expect(JSON.stringify(rows)).not.toContain("alice-key");
    expect(JSON.stringify(events)).not.toContain("alice-key");
    expect(events.map((each) => each.event)).toEqual([
      "plugin:mcp:grant:required",
      "plugin:mcp:grant:stored",
    ]);
  });

  /**
   * @case A key client sends the key in its own header
   * @preconditions key: { header: "x-api-key" }; Alice pasted a key
   * @expectedResult The vendor reads the key from x-api-key, and no request follows a redirect, since fetch would carry that header to another origin
   */
  test("the key travels in the declared header", async () => {
    server = keyRemote(URL_, "x-api-key");
    server.issue("alice-key", "alice-at-vendor");
    const service = await start(new MemoryCredentialStore(), {
      key: { header: "x-api-key" },
    });
    const alice = person("alice", "alice@acme.test");
    await source().enter(ALICE, await ticket(service, alice), "alice-key");
    await call(service, alice);
    expect(server.used.at(-1)).toBe("alice-key");
    expect(new Set(server.redirects)).toEqual(new Set(["error"]));
  });

  /**
   * @case The account rule refuses a key, or the vendor refuses its lookup
   * @preconditions An account rule that reads the vendor's /me with the key
   * @expectedResult A key of another account is wrong-account, an unknown key is invalid; nothing is stored either way
   */
  test("the account rule checks a key before it is stored", async () => {
    server = keyRemote(URL_);
    server.issue("bobs-key", "bob-at-vendor");
    const store = new MemoryCredentialStore();
    const service = await start(store, {
      account: async (_caller, upstream) =>
        ((await upstream.json(ME)) as { name?: string }).name ===
        "alice-at-vendor",
    });
    const alice = person("alice", "alice@acme.test");
    expect(
      await source().enter(ALICE, await ticket(service, alice), "bobs-key"),
    ).toEqual({ status: "wrong-account" });
    expect(
      await source().enter(ALICE, await ticket(service, alice), "made-up"),
    ).toEqual({ status: "invalid" });
    expect(await store.list({})).toEqual([]);
    expect(
      events
        .filter((each) => each.event === "plugin:mcp:grant:refused")
        .map((each) => each.details["reason"]),
    ).toEqual(["account", "key"]);
  });

  /**
   * @case The vendor's account lookup is down, or answers no JSON, while a key is pasted
   * @preconditions A key client whose account rule reads an endpoint answering 503, then one answering a malformed body
   * @expectedResult failed each time, not invalid or wrong-account; nothing stored, no refusal reported, and the key echoed in the malformed body reaches no warning
   */
  test("a vendor outage at paste time keeps nothing and blames no key", async () => {
    server = keyRemote(URL_);
    server.issue("alice-key", "alice-at-vendor");
    const store = new MemoryCredentialStore();
    let path = "/down";
    const service = await start(store, {
      account: async (_caller, upstream) =>
        (await upstream.json(`https://remote.test${path}`)) !== undefined,
    });
    const alice = person("alice", "alice@acme.test");
    expect(
      await source().enter(ALICE, await ticket(service, alice), "alice-key"),
    ).toEqual({ status: "failed" });
    path = "/garbled";
    expect(
      await source().enter(ALICE, await ticket(service, alice), "alice-key"),
    ).toEqual({ status: "failed" });
    expect(await store.list({})).toEqual([]);
    expect(
      events.filter((each) => each.event === "plugin:mcp:grant:refused"),
    ).toEqual([]);
    const warned = JSON.stringify(t!.contextLogger.warn.mock.calls, (_, v) =>
      v instanceof Error ? { message: v.message, cause: v.cause } : v,
    );
    expect(warned).toContain("lookup");
    expect(warned).not.toContain("alice-key");
  });

  /**
   * @case A caller holds a record that is no key, as after a client moved from OAuth sign-ins to keys
   * @preconditions An OAuth-shaped credential stored under Alice's owner key for a key client
   * @expectedResult Her call fails with AI2005 and a link, and the record is removed
   */
  test("a stored record that is no key is replaced by a link", async () => {
    server = keyRemote(URL_);
    const store = new MemoryCredentialStore();
    const service = await start(store);
    const alice = person("alice", "alice@acme.test");
    await store.put(
      callerCredentialOwner("mcp:vendor", alice),
      { tokens: { access_token: "old-oauth", token_type: "Bearer" } },
      { ifVersion: null, issuedAt: Date.now() },
    );
    expect(await ticket(service, alice)).not.toBe("");
    expect(await store.list({})).toEqual([]);
  });

  /**
   * @case A person pastes a key no header can carry
   * @preconditions A key client; Alice's ticket
   * @expectedResult invalid, nothing stored, and the ticket stays usable
   */
  test("an unusable key is refused and the ticket stays", async () => {
    server = keyRemote(URL_);
    server.issue("alice-key", "alice-at-vendor");
    const store = new MemoryCredentialStore();
    const service = await start(store);
    const pending = await ticket(service, person("alice", "alice@acme.test"));
    for (const bad of [
      "",
      " padded ",
      "line\nbreak",
      "x".repeat(5_000),
      "abc\u6f22",
    ]) {
      expect(await source().enter(ALICE, pending, bad)).toEqual({
        status: "invalid",
      });
    }
    expect(await store.list({})).toEqual([]);
    expect(await source().enter(ALICE, pending, "alice-key")).toEqual({
      status: "connected",
    });
  });

  /**
   * @case Someone other than the holder's person, or a vendor sign-in, is tried on a key ticket
   * @preconditions Alice's ticket for a key client
   * @expectedResult Bob gets not-you; begin answers failed; a spent ticket is expired
   */
  test("only the holder's person enters a key, and once", async () => {
    server = keyRemote(URL_);
    server.issue("alice-key", "alice-at-vendor");
    const service = await start(new MemoryCredentialStore());
    const pending = await ticket(service, person("alice", "alice@acme.test"));
    expect(await source().enter(BOB, pending, "alice-key")).toEqual({
      status: "not-you",
    });
    expect(await source().begin(ALICE, pending)).toEqual({ status: "failed" });
    expect(await source().enter(ALICE, pending, "alice-key")).toEqual({
      status: "connected",
    });
    expect(await source().enter(ALICE, pending, "alice-key")).toEqual({
      status: "expired",
    });
  });

  /**
   * @case The vendor revokes one person's key
   * @preconditions Alice and Bob each pasted a key; Alice's is revoked at the vendor
   * @expectedResult The failing call removes Alice's key and hands her a link to paste a new one; Bob's calls keep working
   */
  test("a refused key affects only its own person", async () => {
    server = keyRemote(URL_);
    server.issue("alice-key", "alice-at-vendor");
    server.issue("bob-key", "bob-at-vendor");
    const store = new MemoryCredentialStore();
    const service = await start(store);
    const alice = person("alice", "alice@acme.test");
    const bob = person("bob", "bob@acme.test");
    await source().enter(ALICE, await ticket(service, alice), "alice-key");
    await source().enter(BOB, await ticket(service, bob), "bob-key");
    await call(service, alice);
    server.revoke("alice-key");
    const refused = await call(service, alice).catch((error: unknown) => error);
    expect(refused).toMatchObject({ rc: "AI2005" });
    expect(consentUrlOf(refused)).toBeDefined();
    expect(await store.get(callerCredentialOwner("mcp:vendor", alice))).toBe(
      undefined,
    );
    expect(events.slice(-2)).toMatchObject([
      {
        event: "plugin:mcp:grant:lost",
        details: { serverId: "vendor", reason: "key-refused" },
      },
      { event: "plugin:mcp:grant:required" },
    ]);
    await call(service, bob);
    expect(server.used.at(-1)).toBe("bob-key");
  });

  /**
   * @case A person replaces their key from the connections screen
   * @preconditions Alice's first key is stored and used; she enters a second through a ticket of her row
   * @expectedResult The next call carries the new key
   */
  test("a new key replaces the old one", async () => {
    server = keyRemote(URL_);
    server.issue("first", "alice-at-vendor");
    server.issue("second", "alice-at-vendor");
    const service = await start(new MemoryCredentialStore());
    const alice = person("alice", "alice@acme.test");
    await source().enter(ALICE, await ticket(service, alice), "first");
    await call(service, alice);
    const [row] = await source().list(ALICE);
    const again = await source().ticket(ALICE, row!.id);
    expect(await source().enter(ALICE, again!, "second")).toEqual({
      status: "connected",
    });
    await call(service, alice);
    expect(server.used.at(-1)).toBe("second");
  });

  /**
   * @case A person disconnects a key client
   * @preconditions Alice's key is stored
   * @expectedResult The key is removed and the row reports not connected
   */
  test("disconnect removes the key", async () => {
    server = keyRemote(URL_);
    server.issue("alice-key", "alice-at-vendor");
    const store = new MemoryCredentialStore();
    const service = await start(store);
    const alice = person("alice", "alice@acme.test");
    await source().enter(ALICE, await ticket(service, alice), "alice-key");
    const [row] = await source().list(ALICE);
    expect(await source().disconnect(ALICE, row!.id)).toBe(true);
    expect(await store.list({})).toEqual([]);
    expect((await source().list(ALICE))[0]).toMatchObject({
      method: "secret",
      connected: false,
    });
  });
});

describe("connect({ key }): craft mcp pin", () => {
  /**
   * @case craft mcp pin is run for a key client
   * @preconditions A client declared with connect({ key: true }) and pins set
   * @expectedResult The client is reported unlistable with the reason, and no credential is read or kept
   */
  test("a key client cannot be pinned", async () => {
    const kept = new MemoryCredentialStore();
    const result = await pinMcpClients(
      {
        lockfile: join(scratch, "pin.lock"),
        clients: {
          vendor: { url: URL_, auth: connect({ key: true }), pins: {} },
        },
      },
      { credentials: async () => kept },
    );
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]!.id).toBe("vendor");
    expect(result.failed[0]!.reason).toContain(
      "has none to list its tools with",
    );
    expect(await kept.list()).toEqual([]);
  });
});

describe("pending tickets", () => {
  /**
   * @case A ticket is being used while the connections screen lists rows
   * @preconditions A ticket spent on a use that has not settled
   * @expectedResult It is still listed, so its row can be disconnected, and cancel reaches it; once the use settles it is gone
   */
  test("a ticket being used stays listed until its use settles", async () => {
    const pending = new PendingSignIns();
    const holder = { issuer: "https://idp.test", subject: "agent" } as never;
    const flow = pending.open("vendor", "owner-1", holder);
    let release: () => void = () => undefined;
    const use = pending.spend(
      flow,
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    expect(pending.live(flow.id)).toBeUndefined();
    expect(pending.waiting()).toContain(flow);
    pending.cancel("owner-1");
    expect(flow.cancelled).toBe(true);
    release();
    await use;
    expect(pending.waiting()).not.toContain(flow);
  });
});
