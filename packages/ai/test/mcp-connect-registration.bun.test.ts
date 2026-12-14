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
  type McpConnectOptions,
} from "../src/index.ts";
import { MCP, type McpService } from "../src/mcp/port.ts";
import { dispatchMcpCall, dispatchMcpCallRaw } from "../src/mcp/dispatch.ts";
import { connectLogin, connectRegistrationOwner } from "../src/mcp/connect.ts";
import { lockTools, serializeLockfile } from "../src/mcp/pins.ts";
import { oauthRemote } from "./helpers/oauth-remote.ts";
import { useRealMcpSdk } from "./helpers/real-mcp-sdk.ts";

const URL_ = "https://remote.test/mcp";
const GATEWAY = "https://gw.test/mcp";
const CALLBACK = `${GATEWAY}/connect/callback`;
const DOCUMENT = `${GATEWAY}/connect/client.json`;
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
    options: McpConnectOptions = {},
  ): Promise<McpService> {
    const identity = fixedBrowserIdentity({
      person: () => undefined,
      origin: "https://gw.test",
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
            resource: { url: GATEWAY },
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
    return connectLogin("drive", URL_, auth).login(store, io);
  }

  /**
   * @case craft connect at a vendor with dynamic registration
   * @preconditions No clientId, owner "client"; the login runs on a loopback redirect; the application then starts and its access token expires
   * @expectedResult The login registers with that redirect and stores the registration beside the credential; the application's call refreshes through the registered client
   */
  test("registers dynamically and the application refreshes with that client", async () => {
    server = oauthRemote(URL_, undefined, "dynamic");
    const store = new MemoryCredentialStore();
    await login(store, "http://127.0.0.1:53682/callback");
    expect(server.registered.get("registered-1")).toMatchObject({
      redirect_uris: ["http://127.0.0.1:53682/callback"],
    });
    expect(connectLogin("drive", URL_, auth).keeps).toEqual([REGISTRATION]);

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
    server.expireAccess();
    await dispatchMcpCall(t.ctx.lookup(MCP)!, "drive", "echo", {});
    expect(server.counts.refreshed).toBe(1);
    expect(server.tokenRequests.at(-1)!.get("client_id")).toBe("registered-1");
  });

  /**
   * @case A second craft connect on another loopback port
   * @preconditions A registration exists for one redirect; the next login runs on a different one
   * @expectedResult The login registers again for its own redirect, since the authorization server refuses a redirect the client did not name
   */
  test("a login on another redirect registers for that redirect", async () => {
    server = oauthRemote(URL_, undefined, "dynamic");
    const store = new MemoryCredentialStore();
    await login(store, "http://127.0.0.1:53682/callback");
    await login(store, "http://127.0.0.1:40000/callback");
    expect(server.registered.size).toBe(2);
    expect((await store.get(REGISTRATION))?.value).toMatchObject({
      client: { client_id: "registered-2" },
      redirectUrl: "http://127.0.0.1:40000/callback",
    });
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
});
