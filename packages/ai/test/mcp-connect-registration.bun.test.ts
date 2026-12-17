import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  authorityOf,
  craft,
  credentialsPlugin,
  direct,
  MemoryCredentialStore,
  noop,
  type CredentialLoginIO,
  type CredentialStore,
  type Principal,
} from "@routecraft/routecraft";
import { testContext, type TestContext } from "@routecraft/testing";
import {
  connect,
  consentUrlOf,
  fixedBrowserIdentity,
  mcpPlugin,
  type McpBrowserPerson,
  type McpConnectionSource,
  type McpOAuthConnectOptions,
} from "../src/index.ts";
import { MCP, type McpService } from "../src/mcp/port.ts";
import { dispatchMcpCall, dispatchMcpCallRaw } from "../src/mcp/dispatch.ts";
import {
  connectLogin,
  connectOwner,
  connectRegistrationOwner,
  StoreOAuthProvider,
} from "../src/mcp/connect.ts";
import { lockTools, serializeLockfile } from "../src/mcp/pins.ts";
import { oauthRemote } from "./helpers/oauth-remote.ts";
import { useRealMcpSdk } from "./helpers/real-mcp-sdk.ts";

const URL_ = "https://remote.test/mcp";
const GATEWAY = "https://gw.test/mcp";
const CALLBACK = `${GATEWAY}/connect/callback`;
const DOCUMENT = `${GATEWAY}/connect/client.json`;
const PLAIN = "http://127.0.0.1:4010/mcp";
const IDP = "https://idp.test";
const REGISTRATION = connectRegistrationOwner("drive");
const ALICE: McpBrowserPerson = { issuer: IDP, subject: "alice" };
const BOB: McpBrowserPerson = { issuer: IDP, subject: "bob" };

await useRealMcpSdk();

const scratch = mkdtempSync(join(tmpdir(), "rc-registration-"));
const LOCKFILE = join(scratch, "mcp.lock");
writeFileSync(
  LOCKFILE,
  serializeLockfile({
    version: 1,
    clients: {
      drive: {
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

describe("connect() without a clientId: per-caller clients", () => {
  let t: TestContext | undefined;
  let server: ReturnType<typeof oauthRemote> | undefined;
  let sources: readonly McpConnectionSource[] = [];

  afterEach(async () => {
    if (t) await t.stop();
    t = undefined;
    server?.restore();
    server = undefined;
    sources = [];
  });

  async function start(
    store: CredentialStore,
    options: McpOAuthConnectOptions = {},
    gateway = GATEWAY,
  ): Promise<McpService> {
    const identity = fixedBrowserIdentity({
      person: () => undefined,
      origin: new URL(gateway).origin,
    });
    sources = identity.sources;
    t = await testContext()
      .with({
        servers: { default: { host: "127.0.0.1", port: 0 } },
        plugins: [
          identity.plugin,
          credentialsPlugin({ store }),
          mcpPlugin({
            transport: "http",
            title: "Acme Gateway",
            resource: { url: gateway },
            lockfile: LOCKFILE,
            clients: {
              drive: {
                url: URL_,
                auth: connect({ scopes: ["drive"], ...options }),
                pins: {},
              },
            },
          }),
        ],
      })
      .routes([craft().id("idle").from(direct()).to(noop())])
      .build();
    await t.startAndWaitReady();
    return t.ctx.lookup(MCP)!;
  }

  function principalOf(person: McpBrowserPerson): Principal {
    return authorityOf(t!.ctx).mint({
      scheme: "test",
      subject: person.subject,
      issuer: person.issuer,
    });
  }

  function call(service: McpService, person: McpBrowserPerson) {
    return dispatchMcpCallRaw(service, "drive", "echo", {}, undefined, {
      principal: principalOf(person),
      authority: authorityOf(t!.ctx),
    });
  }

  /** Every line the context and the plugins logged, as one text. */
  function logged(context: TestContext): string {
    return JSON.stringify(
      [context.logger, context.contextLogger].flatMap((logger) => [
        ...logger.warn.mock.calls,
        ...logger.error.mock.calls,
        ...logger.info.mock.calls,
      ]),
    );
  }

  /** Confirm the ticket a call hands `person`, the way the confirm screen does. */
  async function begin(service: McpService, person: McpBrowserPerson) {
    const error = await call(service, person).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(error).toMatchObject({ rc: "AI2005" });
    const ticket = new URL(consentUrlOf(error)!).searchParams.get("ticket")!;
    return sources[0]!.begin(person, ticket);
  }

  /** The whole sign-in: confirm, consent at the vendor, return. */
  async function signIn(
    service: McpService,
    person: McpBrowserPerson,
  ): Promise<{ status: string | null; authorize: URL }> {
    const started = await begin(service, person);
    if (!("location" in started)) {
      throw new Error(`begin answered ${started.status}`);
    }
    const callback = new URL(
      started.location.searchParams.get("redirect_uri")!,
    );
    callback.search = server!.consent(started.location).toString();
    const done = (await service.grants!.handle(
      new Request(callback, {
        headers: { cookie: started.setCookie.split(";")[0]! },
      }),
    ))!;
    return {
      status: new URL(done.headers.get("location")!).searchParams.get("status"),
      authorize: started.location,
    };
  }

  /**
   * @case The vendor takes a client by its metadata document
   * @preconditions No clientId; the authorization server advertises client ID metadata documents and no registration endpoint
   * @expectedResult The sign-in names the gateway's document URL as the client id, registers nothing, connects, and the call reaches the remote; the gateway serves that document with its callback and its title
   */
  test("uses the gateway's client metadata document where the vendor accepts one", async () => {
    server = oauthRemote(URL_, undefined, "document");
    const store = new MemoryCredentialStore();
    const service = await start(store);
    const { status, authorize } = await signIn(service, ALICE);
    expect(status).toBe("connected");
    expect(authorize.searchParams.get("client_id")).toBe(DOCUMENT);
    expect(server.registered.size).toBe(0);
    await call(service, ALICE);
    expect(server.bearers.length).toBeGreaterThan(0);

    const served = (await service.grants!.handle(new Request(DOCUMENT)))!;
    expect(served.status).toBe(200);
    expect(await served.json()).toEqual({
      client_id: DOCUMENT,
      client_name: "Acme Gateway",
      redirect_uris: [CALLBACK],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
    expect(served.headers.get("access-control-allow-origin")).toBeNull();
  });

  /**
   * @case A request for the client metadata document under another host name
   * @preconditions The gateway's resource.url is https; the request names a different Host and forwarded host
   * @expectedResult The document still names the configured address as its client id and callback; a POST is answered 405
   */
  test("the served document is built from configuration, not from the request", async () => {
    server = oauthRemote(URL_, undefined, "document");
    const service = await start(new MemoryCredentialStore());
    const served = (await service.grants!.handle(
      new Request("https://evil.test/mcp/connect/client.json", {
        headers: { host: "evil.test", "x-forwarded-host": "evil.test" },
      }),
    ))!;
    expect(await served.json()).toMatchObject({
      client_id: DOCUMENT,
      redirect_uris: [CALLBACK],
    });
    const posted = (await service.grants!.handle(
      new Request(DOCUMENT, { method: "POST" }),
    ))!;
    expect(posted.status).toBe(405);
  });

  /**
   * @case A gateway with no public https address
   * @preconditions resource.url is http; the vendor offers both ways to register
   * @expectedResult No document is served, and the sign-in registers dynamically instead
   */
  test("without https no document is served and dynamic registration is used", async () => {
    server = oauthRemote(URL_, undefined, "both");
    const service = await start(new MemoryCredentialStore(), {}, PLAIN);
    const served = (await service.grants!.handle(
      new Request(`${PLAIN}/connect/client.json`),
    ))!;
    expect(served.status).toBe(404);
    const { status, authorize } = await signIn(service, ALICE);
    expect(status).toBe("connected");
    expect(authorize.searchParams.get("client_id")).toBe("registered-1");
  });

  /**
   * @case The vendor offers dynamic client registration only
   * @preconditions No clientId; two callers sign in one after the other
   * @expectedResult The gateway registers once, as a public client with its callback and title; both sign-ins use that client; the registration is kept in the credential store
   */
  test("registers once dynamically and reuses the client for every caller", async () => {
    server = oauthRemote(URL_, undefined, "dynamic");
    const store = new MemoryCredentialStore();
    const service = await start(store);
    const alice = await signIn(service, ALICE);
    const bob = await signIn(service, BOB);
    expect([alice.status, bob.status]).toEqual(["connected", "connected"]);
    expect(server.registered.size).toBe(1);
    expect(server.registered.get("registered-1")).toMatchObject({
      client_name: "Acme Gateway",
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: "none",
    });
    expect(alice.authorize.searchParams.get("client_id")).toBe("registered-1");
    expect(bob.authorize.searchParams.get("client_id")).toBe("registered-1");
    expect((await store.get(REGISTRATION))?.value).toMatchObject({
      client: { client_id: "registered-1" },
      redirectUrl: CALLBACK,
    });
    await call(service, ALICE);
    await call(service, BOB);
    expect(new Set(server.bearers).size).toBe(2);
  });

  /**
   * @case A stored registration outlives the process
   * @preconditions A first gateway registered dynamically; a second starts on the same store
   * @expectedResult The second gateway's sign-in registers nothing new
   */
  test("a restart reuses the stored registration", async () => {
    server = oauthRemote(URL_, undefined, "dynamic");
    const store = new MemoryCredentialStore();
    await signIn(await start(store), ALICE);
    await t!.stop();
    const again = await signIn(await start(store), BOB);
    expect(again.status).toBe("connected");
    expect(server.registered.size).toBe(1);
  });

  /**
   * @case The vendor offers both ways
   * @preconditions No clientId; the authorization server advertises a registration endpoint and metadata documents
   * @expectedResult The metadata document is used and nothing is registered
   */
  test("prefers the metadata document over dynamic registration", async () => {
    server = oauthRemote(URL_, undefined, "both");
    const service = await start(new MemoryCredentialStore());
    const { authorize } = await signIn(service, ALICE);
    expect(authorize.searchParams.get("client_id")).toBe(DOCUMENT);
    expect(server.registered.size).toBe(0);
  });

  /**
   * @case A clientId registered by hand
   * @preconditions clientId set; the authorization server offers both ways to register
   * @expectedResult The configured client is used; nothing is registered or stored for a registration
   */
  test("a configured clientId always wins", async () => {
    server = oauthRemote(URL_, undefined, "both");
    const store = new MemoryCredentialStore();
    const service = await start(store, { clientId: "app-1" });
    server.registered.set("app-1", {});
    const { status, authorize } = await signIn(service, ALICE);
    expect(status).toBe("connected");
    expect(authorize.searchParams.get("client_id")).toBe("app-1");
    expect(server.registered.size).toBe(1);
    expect(await store.get(REGISTRATION)).toBeUndefined();
  });

  /**
   * @case The vendor offers no way to register
   * @preconditions No clientId; the authorization server advertises neither a registration endpoint nor metadata documents
   * @expectedResult The sign-in is refused before the person is sent anywhere, and nothing is stored
   */
  test("refuses the sign-in at a vendor that needs a manual app", async () => {
    server = oauthRemote(URL_);
    const store = new MemoryCredentialStore();
    const service = await start(store);
    expect(await begin(service, ALICE)).toEqual({ status: "failed" });
    expect(await store.list()).toEqual([]);
    expect(server.requested.some((url) => url.endsWith("/authorize"))).toBe(
      false,
    );
    expect(logged(t!)).toContain("connect({ clientId })");
  });

  /**
   * @case The vendor names a registration endpoint on plain http
   * @preconditions No clientId; the authorization server's metadata names an http registration endpoint on a host that is not loopback
   * @expectedResult The sign-in is refused, nothing is posted to that endpoint and nothing is stored
   */
  test("refuses a registration endpoint that is not https", async () => {
    server = oauthRemote(URL_, undefined, "dynamic", {
      registrationEndpoint: "http://internal.test/register",
    });
    const store = new MemoryCredentialStore();
    const service = await start(store);
    expect(await begin(service, ALICE)).toEqual({ status: "failed" });
    expect(await store.list()).toEqual([]);
    expect(server.requested.some((url) => url.includes("internal.test"))).toBe(
      false,
    );
    expect(logged(t!)).toContain("registration endpoint");
  });

  /**
   * @case A remote authorization server names a registration endpoint on this machine
   * @preconditions No clientId; the authorization server is remote and its metadata names an http registration endpoint on 127.0.0.1
   * @expectedResult The sign-in is refused and nothing is posted to that endpoint
   */
  test("refuses a loopback registration endpoint from a remote authorization server", async () => {
    server = oauthRemote(URL_, undefined, "dynamic", {
      registrationEndpoint: "http://127.0.0.1:9/register",
    });
    const store = new MemoryCredentialStore();
    const service = await start(store);
    expect(await begin(service, ALICE)).toEqual({ status: "failed" });
    expect(await store.list()).toEqual([]);
    expect(server.requested.some((url) => url.includes("127.0.0.1:9"))).toBe(
      false,
    );
  });

  /**
   * @case The gateway's public address changes
   * @preconditions A first gateway registered dynamically; a second starts on the same store behind another address
   * @expectedResult The second gateway's sign-in registers again, with its own callback
   */
  test("a gateway on another address registers again", async () => {
    server = oauthRemote(URL_, undefined, "dynamic");
    const store = new MemoryCredentialStore();
    await signIn(await start(store), ALICE);
    await t!.stop();
    const moved = await signIn(
      await start(store, {}, "https://moved.test/mcp"),
      BOB,
    );
    expect(moved.status).toBe("connected");
    expect(moved.authorize.searchParams.get("client_id")).toBe("registered-2");
    expect(server.registered.get("registered-2")!["redirect_uris"]).toEqual([
      moved.authorize.searchParams.get("redirect_uri"),
    ]);
  });

  /**
   * @case A vendor that issues no refresh token
   * @preconditions Alice signed in through a dynamically registered client at a vendor that issues access tokens only; her access token expires
   * @expectedResult Her call hands her a new sign-in link, and signing in again reuses the registration and her call works
   */
  test("a vendor without refresh tokens asks for a new sign-in on the same registration", async () => {
    server = oauthRemote(URL_, undefined, "dynamic", { refreshTokens: false });
    const store = new MemoryCredentialStore();
    const service = await start(store);
    expect((await signIn(service, ALICE)).status).toBe("connected");
    await call(service, ALICE);
    server.expireAccess();

    const again = await signIn(service, ALICE);
    expect(again.status).toBe("connected");
    expect(again.authorize.searchParams.get("client_id")).toBe("registered-1");
    expect(server.registered.size).toBe(1);
    await call(service, ALICE);
  });

  /**
   * @case The vendor dropped the gateway's registration
   * @preconditions Alice signed in through a dynamically registered client; her access token expired and the authorization server forgot every client
   * @expectedResult Her call hands her a new sign-in link, the stale registration is removed and the client stays enabled; signing in again registers anew and her call works
   */
  test("a dropped registration is renewed at the next sign-in", async () => {
    server = oauthRemote(URL_, undefined, "dynamic");
    const store = new MemoryCredentialStore();
    const service = await start(store);
    await signIn(service, ALICE);
    await call(service, ALICE);
    server.expireAccess();
    server.forgetClients();

    const error = await call(service, ALICE).catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ rc: "AI2005" });
    expect(await store.get(REGISTRATION)).toBeUndefined();
    expect(service.disabledClients.has("drive")).toBe(false);

    const again = await signIn(service, ALICE);
    expect(again.status).toBe("connected");
    expect(server.registered.size).toBe(1);
    const before = server.bearers.length;
    await call(service, ALICE);
    expect(server.bearers.length).toBeGreaterThan(before);
  });

  /**
   * @case Two callers whose sign-ins ended up on different registered clients
   * @preconditions Alice signed in through one registered client; the stored registration was then replaced by a second sign-in's; both access tokens expire
   * @expectedResult Each caller's refresh presents the client their own tokens were issued to, and both calls work
   */
  test("a caller refreshes with the client their own grant was issued to", async () => {
    server = oauthRemote(URL_, undefined, "dynamic");
    const store = new MemoryCredentialStore();
    const service = await start(store);
    await signIn(service, ALICE);
    await store.delete(REGISTRATION);
    const bob = await signIn(service, BOB);
    expect(bob.authorize.searchParams.get("client_id")).toBe("registered-2");
    await call(service, ALICE);
    await call(service, BOB);
    server.expireAccess();

    await call(service, ALICE);
    expect(server.tokenRequests.at(-1)!.get("client_id")).toBe("registered-1");
    await call(service, BOB);
    expect(server.tokenRequests.at(-1)!.get("client_id")).toBe("registered-2");
    expect(server.counts.refreshed).toBe(2);
  });

  /**
   * @case One caller's client is refused while the stored registration is another client
   * @preconditions Alice holds tokens of a first registered client; the stored registration is a second client's, used by Bob; the authorization server forgets only the first client
   * @expectedResult Alice is handed a new sign-in link; the stored registration and Bob's credential are untouched, and Bob's call still works
   */
  test("a refused client removes only the registration it is", async () => {
    server = oauthRemote(URL_, undefined, "dynamic");
    const store = new MemoryCredentialStore();
    const service = await start(store);
    await signIn(service, ALICE);
    await store.delete(REGISTRATION);
    await signIn(service, BOB);
    await call(service, ALICE);
    await call(service, BOB);
    server.expireAccess();
    server.registered.delete("registered-1");

    const error = await call(service, ALICE).catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ rc: "AI2005" });
    expect((await store.get(REGISTRATION))?.value).toMatchObject({
      client: { client_id: "registered-2" },
    });
    await call(service, BOB);
    expect(server.tokenRequests.at(-1)!.get("client_id")).toBe("registered-2");
  });
});

describe("connect() without a clientId: a shared client through craft connect", () => {
  let t: TestContext | undefined;
  let server: ReturnType<typeof oauthRemote> | undefined;
  const auth = connect({ scopes: ["drive"], owner: "client" });

  afterEach(async () => {
    if (t) await t.stop();
    t = undefined;
    server?.restore();
    server = undefined;
  });

  function login(store: CredentialStore, redirectUrl: string): Promise<void> {
    let back: URLSearchParams | undefined;
    const io: CredentialLoginIO = {
      redirectUrl,
      openUrl: async (url) => {
        back = server!.consent(url);
      },
      waitForCallback: async () => back!,
    };
    return connectLogin("drive", URL_, auth, {
      clientName: "Acme Gateway",
    }).login(store, io);
  }

  async function application(store: CredentialStore): Promise<McpService> {
    t = await testContext()
      .with({
        plugins: [
          credentialsPlugin({ store }),
          mcpPlugin({
            clients: { drive: { url: URL_, auth } },
            toolRefreshInterval: 0,
          }),
        ],
      })
      .routes([craft().id("idle").from(direct()).to(noop())])
      .build();
    await t.startAndWaitReady();
    return t.ctx.lookup(MCP)!;
  }

  /**
   * @case craft connect at a vendor with dynamic registration
   * @preconditions No clientId, owner "client"; the login runs on a loopback redirect; the application then starts and its access token expires
   * @expectedResult The login registers under the gateway's name with the loopback redirect, port left out, and stores the registration beside the credential; the application's call refreshes through the registered client
   */
  test("registers dynamically and the application refreshes with that client", async () => {
    server = oauthRemote(URL_, undefined, "dynamic");
    const store = new MemoryCredentialStore();
    await login(store, "http://127.0.0.1:53682/callback");
    expect(server.registered.get("registered-1")).toMatchObject({
      client_name: "Acme Gateway",
      redirect_uris: ["http://127.0.0.1/callback"],
    });
    expect(connectLogin("drive", URL_, auth).keeps).toEqual([REGISTRATION]);

    const service = await application(store);
    server.expireAccess();
    await dispatchMcpCall(service, "drive", "echo", {});
    expect(server.counts.refreshed).toBe(1);
    expect(server.tokenRequests.at(-1)!.get("client_id")).toBe("registered-1");
  });

  /**
   * @case A second craft connect on another loopback port
   * @preconditions A registration exists from a login on one port; the next login listens on a different port
   * @expectedResult The second login reuses the registration and registers nothing new
   */
  test("a login on another loopback port reuses the registration", async () => {
    server = oauthRemote(URL_, undefined, "dynamic");
    const store = new MemoryCredentialStore();
    await login(store, "http://127.0.0.1:53682/callback");
    await login(store, "http://127.0.0.1:40000/callback");
    expect(server.registered.size).toBe(1);
    expect((await store.get(REGISTRATION))?.value).toMatchObject({
      client: { client_id: "registered-1" },
      redirectUrl: "http://127.0.0.1/callback",
    });
  });

  /**
   * @case The credential is carried to a server without the registration record
   * @preconditions A login registered dynamically; only the credential record is copied to the server's store, as a seed does; the access token expires
   * @expectedResult The application refreshes with the registered client and stays enabled
   */
  test("a credential moved to another store still refreshes with its client", async () => {
    server = oauthRemote(URL_, undefined, "dynamic");
    const local = new MemoryCredentialStore();
    await login(local, "http://127.0.0.1:53682/callback");
    const held = (await local.get(connectOwner("drive")))!;
    const remote = new MemoryCredentialStore();
    await remote.put(connectOwner("drive"), held.value, { ifVersion: null });

    const service = await application(remote);
    server.expireAccess();
    await dispatchMcpCall(service, "drive", "echo", {});
    expect(server.tokenRequests.at(-1)!.get("client_id")).toBe("registered-1");
    expect(service.disabledClients.has("drive")).toBe(false);
  });

  /**
   * @case The vendor dropped the registration a shared client's tokens belong to
   * @preconditions A login registered dynamically; the application runs; the access token expires and the authorization server forgets every client
   * @expectedResult The call fails, the client is disabled with the craft connect hint and the stale registration is removed; the next login registers again
   */
  test("a dropped registration disables a shared client until the next login", async () => {
    server = oauthRemote(URL_, undefined, "dynamic");
    const store = new MemoryCredentialStore();
    await login(store, "http://127.0.0.1:53682/callback");
    const service = await application(store);
    server.expireAccess();
    server.forgetClients();

    await expect(
      dispatchMcpCall(service, "drive", "echo", {}),
    ).rejects.toThrow();
    expect(service.disabledClients.get("drive")).toContain(
      "craft connect drive",
    );
    expect(await store.get(REGISTRATION)).toBeUndefined();
    await login(store, "http://127.0.0.1:53682/callback");
    expect(server.registered.size).toBe(1);
  });

  /**
   * @case craft connect at a vendor that only takes metadata documents
   * @preconditions No clientId; the command line has no public address to serve a document from
   * @expectedResult The login fails with an error that tells the operator to set clientId
   */
  test("fails with a clear error where only a metadata document would do", async () => {
    server = oauthRemote(URL_, undefined, "document");
    const failure = await login(
      new MemoryCredentialStore(),
      "http://127.0.0.1:53682/callback",
    ).catch((thrown: unknown) => thrown);
    expect(failure).toMatchObject({ rc: "RC5003" });
    expect((failure as Error).message).toContain("connect({ clientId })");
  });
});

describe("connect() options for a self-registered client", () => {
  /**
   * @case connect() with no clientId
   * @preconditions Only scopes are given
   * @expectedResult A declaration with no clientId, owned by the caller
   */
  test("clientId may be left out", () => {
    const auth = connect({ scopes: ["drive"] });
    expect(auth.options.clientId).toBeUndefined();
    expect(auth.options.owner).toBe("caller");
  });

  /**
   * @case A client secret without the client it belongs to
   * @preconditions clientSecret set, clientId left out; and an empty clientId
   * @expectedResult Both are refused with RC5003
   */
  test("refuses a secret without a clientId, and an empty clientId", () => {
    expect(() => connect({ clientSecret: "s" })).toThrow(
      expect.objectContaining({ rc: "RC5003" }),
    );
    expect(() => connect({ clientId: " " })).toThrow(
      expect.objectContaining({ rc: "RC5003" }),
    );
  });

  /**
   * @case A client secret with no authorization server named
   * @preconditions clientId and clientSecret set, authorizationServer left out
   * @expectedResult Refused with RC5003; naming the authorization server is accepted
   */
  test("refuses a secret the MCP server could send to an authorization server of its choosing", () => {
    expect(() => connect({ clientId: "app", clientSecret: "s" })).toThrow(
      expect.objectContaining({ rc: "RC5003" }),
    );
    expect(() =>
      connect({
        clientId: "app",
        clientSecret: "s",
        authorizationServer: "https://auth.example.com",
      }),
    ).not.toThrow();
  });
});

describe("a self-registered client's credential under a concurrent sign-in", () => {
  const OWNER = "caller:test";
  const credential = (name: string) => ({
    tokens: {
      access_token: `access-${name}`,
      refresh_token: `refresh-${name}`,
    },
    client: { client_id: `client-${name}` },
  });

  /** A store that replaces the owner's record right after its first read. */
  function replacedAfterFirstRead(
    store: MemoryCredentialStore,
    replacement: unknown,
  ): CredentialStore {
    let reads = 0;
    return {
      get: async (owner) => {
        const found = await store.get(owner);
        if (owner === OWNER && ++reads === 1) {
          await store.put(owner, replacement, {
            ifVersion: found?.version ?? null,
          });
        }
        return found;
      },
      put: (owner, value, options) => store.put(owner, value, options),
      delete: (owner, options) => store.delete(owner, options),
      list: (options) => store.list(options),
      close: () => store.close(),
    };
  }

  /**
   * @case A sign-in replaces the credential in the middle of a refresh run
   * @preconditions The stored credential names client a; a new one naming client b is stored after the run read its client and before it reads its tokens
   * @expectedResult The run presents client a with a's refresh token, never a's client with b's token
   */
  test("one refresh run reads its client and its tokens from one record", async () => {
    const store = new MemoryCredentialStore();
    await store.put(OWNER, credential("a"), { ifVersion: null });
    const provider = new StoreOAuthProvider({
      serverId: "drive",
      owner: OWNER,
      options: connect({ scopes: ["drive"] }).options,
      store: replacedAfterFirstRead(store, credential("b")),
    });
    expect((await provider.clientInformation())?.client_id).toBe("client-a");
    expect((await provider.tokens({}))?.refresh_token).toBe("refresh-a");
  });

  /**
   * @case A per-request read that lands late, during a refresh of a newer credential
   * @preconditions The store holds b; a refresh run read b's client and tokens; a per-request read then answers the older credential a
   * @expectedResult The refreshed tokens are stored with client b
   */
  test("a late per-request read does not change the client a refresh saves", async () => {
    const store = new MemoryCredentialStore();
    await store.put(OWNER, credential("a"), { ifVersion: null });
    const stale = (await store.get(OWNER))!;
    await store.put(OWNER, credential("b"), { ifVersion: stale.version });
    let reads = 0;
    const provider = new StoreOAuthProvider({
      serverId: "drive",
      owner: OWNER,
      options: connect({ scopes: ["drive"] }).options,
      store: {
        get: async (owner) => (++reads === 2 ? stale : store.get(owner)),
        put: (owner, value, options) => store.put(owner, value, options),
        delete: (owner, options) => store.delete(owner, options),
        list: (options) => store.list(options),
        close: () => store.close(),
      },
    });
    await provider.clientInformation();
    await provider.tokens({});
    await provider.tokens();
    await provider.saveTokens({ access_token: "new", token_type: "Bearer" });
    expect((await store.get(OWNER))?.value).toMatchObject({
      tokens: { access_token: "new" },
      client: { client_id: "client-b" },
    });
  });

  /**
   * @case A sign-in replaces a credential that was just found unusable
   * @preconditions The stored credential names no client; a usable one is stored right after the provider read the old one
   * @expectedResult The call is refused, the new credential is kept and the caller is not reported as having lost their grant
   */
  test("giving up on a credential does not remove the one that replaced it", async () => {
    const store = new MemoryCredentialStore();
    await store.put(
      OWNER,
      { tokens: { access_token: "old" } },
      { ifVersion: null },
    );
    const lost: string[] = [];
    const provider = new StoreOAuthProvider({
      serverId: "drive",
      owner: OWNER,
      options: connect({ scopes: ["drive"] }).options,
      store: replacedAfterFirstRead(store, credential("b")),
      onLoginRequired: (reason) => lost.push(reason),
    });
    await expect(provider.clientInformation()).rejects.toMatchObject({
      rc: "RC5003",
    });
    expect((await store.get(OWNER))?.value).toMatchObject(credential("b"));
    expect(lost).toEqual([]);
  });
});
