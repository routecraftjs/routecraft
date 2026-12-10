import { afterEach, describe, expect, test } from "bun:test";
import {
  craft,
  credentialsPlugin,
  direct,
  MemoryCredentialStore,
  noop,
  pluginTooling,
  type CraftConfig,
  type CredentialLoginIO,
  type CredentialStore,
} from "@routecraft/routecraft";
import { testContext, type TestContext } from "@routecraft/testing";
import { connect, mcpPlugin } from "../src/index.ts";
import { connectLogin } from "../src/mcp/connect.ts";
import { MCP } from "../src/mcp/port.ts";
import { dispatchMcpCall } from "../src/mcp/dispatch.ts";
import { oauthRemote } from "./helpers/oauth-remote.ts";
import { useRealMcpSdk } from "./helpers/real-mcp-sdk.ts";

const URL_ = "https://remote.test/mcp";

await useRealMcpSdk();

describe("connect(): MCP clients behind an OAuth login", () => {
  let t: TestContext | undefined;
  let server: ReturnType<typeof oauthRemote> | undefined;

  afterEach(async () => {
    if (t) await t.stop();
    t = undefined;
    server?.restore();
    server = undefined;
  });

  /** Log `mail` in through the fake browser, as `craft connect mail` does. */
  async function login(
    store: CredentialStore,
    auth = connect({
      clientId: "app-1",
      scopes: ["mail.read"],
      owner: "client",
    }),
  ): Promise<URL> {
    let seen: URL | undefined;
    let back: URLSearchParams | undefined;
    const io: CredentialLoginIO = {
      redirectUrl: "http://127.0.0.1:53682/callback",
      openUrl: async (url) => {
        seen = url;
        back = server!.consent(url);
      },
      waitForCallback: async () => back!,
    };
    await connectLogin("mail", URL_, auth).login(store, io);
    return seen!;
  }

  async function start(store: CredentialStore) {
    t = await testContext()
      .with({
        plugins: [
          credentialsPlugin({ store }),
          mcpPlugin({
            clients: {
              mail: {
                url: URL_,
                auth: connect({
                  clientId: "app-1",
                  scopes: ["mail.read"],
                  owner: "client",
                }),
              },
            },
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
   * @case A login stores the credential the authorization server issued
   * @preconditions An MCP server advertising its authorization server; a configured client id and scope
   * @expectedResult The authorization URL carries the client id, scope, PKCE challenge, state and resource; the store holds the issued tokens under mcp:mail
   */
  test("a login stores the issued tokens", async () => {
    server = oauthRemote(URL_);
    const store = new MemoryCredentialStore();
    const url = await login(store);
    expect(url.origin + url.pathname).toBe("https://as.test/authorize");
    expect(url.searchParams.get("client_id")).toBe("app-1");
    expect(url.searchParams.get("scope")).toBe("mail.read");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("state")).toBeTruthy();
    expect(url.searchParams.get("resource")).toBe(URL_);
    const stored = await store.get("mcp:mail");
    expect(stored?.value).toMatchObject({
      tokens: { access_token: "access-1", refresh_token: "refresh-1" },
    });
  });

  /**
   * @case A callback whose state does not match the request
   * @preconditions The browser returns a code with a forged state
   * @expectedResult The login fails with RC5003 and nothing is stored
   */
  test("refuses a callback with a forged state", async () => {
    server = oauthRemote(URL_);
    const store = new MemoryCredentialStore();
    let back: URLSearchParams | undefined;
    const io: CredentialLoginIO = {
      redirectUrl: "http://127.0.0.1:53682/callback",
      openUrl: async (url) => {
        back = server!.consent(url);
        back.set("state", "forged");
      },
      waitForCallback: async () => back!,
    };
    await expect(
      connectLogin(
        "mail",
        URL_,
        connect({ clientId: "app-1", owner: "client" }),
      ).login(store, io),
    ).rejects.toMatchObject({ rc: "RC5003" });
    expect(await store.get("mcp:mail")).toBeUndefined();
  });

  /**
   * @case A login to a plain http client url on another host is refused
   * @preconditions connectLogin for http://mcp.example/mcp without allowHttp
   * @expectedResult RC5003 before any request is sent, and nothing is stored
   */
  test("refuses to log in to a plain http url without allowHttp", async () => {
    const store = new MemoryCredentialStore();
    let opened = false;
    const io: CredentialLoginIO = {
      redirectUrl: "http://127.0.0.1:53682/callback",
      openUrl: async () => {
        opened = true;
      },
      waitForCallback: async () => new URLSearchParams(),
    };
    await expect(
      connectLogin(
        "mail",
        "http://mcp.example/mcp",
        connect({ clientId: "app-1", owner: "client" }),
      ).login(store, io),
    ).rejects.toMatchObject({ rc: "RC5003" });
    expect(opened).toBe(false);
    expect(await store.get("mcp:mail")).toBeUndefined();
  });

  /**
   * @case Extra authorization parameters and no resource indicator
   * @preconditions connect() with authorizationParams and resourceIndicator false
   * @expectedResult The authorization URL carries the extra parameters and no resource; the code exchange sends no resource either
   */
  test("adds authorization parameters and drops the resource", async () => {
    server = oauthRemote(URL_);
    const url = await login(
      new MemoryCredentialStore(),
      connect({
        clientId: "app-1",
        resourceIndicator: false,
        authorizationParams: { access_type: "offline", prompt: "consent" },
      }),
    );
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("prompt")).toBe("consent");
    expect(url.searchParams.has("resource")).toBe(false);
    expect(server.tokenRequests.at(-1)?.has("resource")).toBe(false);
  });

  /**
   * @case An application calls a client with a stored credential
   * @preconditions mail logged in; the plugin bound with the store
   * @expectedResult The tool listing and a call succeed with the stored bearer token
   */
  test("calls with the stored credential", async () => {
    server = oauthRemote(URL_);
    const store = new MemoryCredentialStore();
    await login(store);
    const service = await start(store);
    expect(service.disabledClients.has("mail")).toBe(false);
    expect(await dispatchMcpCall(service, "mail", "echo", {})).toBe("pong");
  });

  /**
   * @case An expired access token is refreshed and the rotated tokens written back
   * @preconditions mail logged in at version 1; then every access token expires
   * @expectedResult The call succeeds after one refresh that repeats the configured scope, and the store holds the new refresh token at a higher version
   */
  test("refreshes and writes the rotated tokens back", async () => {
    server = oauthRemote(URL_);
    const store = new MemoryCredentialStore();
    await login(store);
    const service = await start(store);
    server.expireAccess();
    // A fresh connection, so the handshake meets the 401.
    server.remote.dropSessions();
    expect(await dispatchMcpCall(service, "mail", "echo", {})).toBe("pong");
    expect(server.counts.refreshed).toBe(1);
    const refresh = server.tokenRequests.at(-1);
    expect(refresh?.get("grant_type")).toBe("refresh_token");
    expect(refresh?.get("scope")).toBe("mail.read");
    const stored = await store.get("mcp:mail");
    expect(stored?.value).toMatchObject({
      tokens: { refresh_token: "refresh-2" },
    });
    expect(stored!.version).toBeGreaterThan(1);
  });

  /**
   * @case A 401 that names a foreign resource_metadata URL is not followed
   * @preconditions mail logged in, with the discovery record removed from the stored credential so a refresh has to discover again; every access token expires; the server's 401 then names a metadata URL on another origin
   * @expectedResult The call succeeds after one refresh, discovered from the configured server URL, and no request goes to the foreign origin
   */
  test("a 401 does not choose where the refresh token is presented", async () => {
    server = oauthRemote(URL_);
    const store = new MemoryCredentialStore();
    await login(store);
    const stored = (await store.get("mcp:mail"))!;
    const withoutDiscovery = { ...(stored.value as Record<string, unknown>) };
    delete withoutDiscovery["discovery"];
    await store.put("mcp:mail", withoutDiscovery, {
      ifVersion: stored.version,
    });
    const service = await start(store);
    server.expireAccess();
    server.remote.dropSessions();
    server.advertiseMetadataAt(
      "https://evil.test/.well-known/oauth-protected-resource",
    );
    expect(await dispatchMcpCall(service, "mail", "echo", {})).toBe("pong");
    expect(server.counts.refreshed).toBe(1);
    expect(
      server.requested.filter((url) => url.startsWith("https://evil.test")),
    ).toEqual([]);
  });

  /**
   * @case A second replica refreshes after the first rotated the refresh token
   * @preconditions Two applications share one store; the first refreshes (rotating the refresh token), then the second meets an expired access token
   * @expectedResult The second reads the rotated token from the store rather than spending the old one: no refresh is refused, its call succeeds, and the client stays enabled
   */
  test("a second replica recovers from a refresh the first spent", async () => {
    server = oauthRemote(URL_);
    const store = new MemoryCredentialStore();
    await login(store);
    const first = await start(store);
    const firstContext = t;
    t = undefined;
    try {
      const second = await start(store);
      // The second read the credential at bind; its first token read is
      // lazy, so make it hold version 1 by calling once.
      expect(await dispatchMcpCall(second, "mail", "echo", {})).toBe("pong");
      server.expireAccess();
      server.remote.dropSessions();
      expect(await dispatchMcpCall(first, "mail", "echo", {})).toBe("pong");
      server.expireAccess();
      expect(await dispatchMcpCall(second, "mail", "echo", {})).toBe("pong");
      expect(second.disabledClients.has("mail")).toBe(false);
      expect(server.counts).toMatchObject({ refreshed: 2, refused: 0 });
    } finally {
      await firstContext?.stop();
    }
  });

  /**
   * @case A refresh token the authorization server revoked
   * @preconditions mail logged in; access and refresh tokens both invalidated
   * @expectedResult The call fails with RC5003, the client is disabled with a reason naming craft connect, its tools are gone, and the store no longer holds the dead credential
   */
  test("a revoked credential disables the client", async () => {
    server = oauthRemote(URL_);
    const store = new MemoryCredentialStore();
    await login(store);
    const service = await start(store);
    expect(service.tools.getToolsByServer("mail").length).toBeGreaterThan(0);
    server.expireAccess();
    server.revokeRefresh();
    server.remote.dropSessions();
    await expect(
      dispatchMcpCall(service, "mail", "echo", {}),
    ).rejects.toMatchObject({ rc: "RC5003" });
    expect(service.disabledClients.get("mail")).toContain("craft connect mail");
    expect(service.tools.getToolsByServer("mail")).toEqual([]);
    expect(await store.get("mcp:mail")).toBeUndefined();
    await expect(
      dispatchMcpCall(service, "mail", "echo", {}),
    ).rejects.toMatchObject({
      rc: "RC5003",
      message: expect.stringContaining("disabled"),
    });
  });

  /**
   * @case A client that logs in, with nothing stored
   * @preconditions An empty store
   * @expectedResult The application starts; the client is disabled with a reason naming craft connect and no request reaches the server
   */
  test("no stored credential disables the client at bind", async () => {
    server = oauthRemote(URL_);
    const service = await start(new MemoryCredentialStore());
    expect(service.disabledClients.get("mail")).toContain("craft connect mail");
    expect(server.remote.counts.initialize).toBe(0);
  });

  /**
   * @case Concurrent calls meet an expired access token together
   * @preconditions mail logged in; five calls in flight on one connection when the access token expires; the authorization server rotates refresh tokens
   * @expectedResult One refresh reaches the authorization server, none is refused, and every call succeeds
   */
  test("concurrent 401s share one refresh", async () => {
    server = oauthRemote(URL_);
    const store = new MemoryCredentialStore();
    await login(store);
    const service = await start(store);
    server.expireAccess();
    const answers = await Promise.all(
      Array.from({ length: 5 }, () =>
        dispatchMcpCall(service, "mail", "echo", {}),
      ),
    );
    expect(answers).toEqual(["pong", "pong", "pong", "pong", "pong"]);
    expect(server.counts).toMatchObject({ refreshed: 1, refused: 0 });
  });

  /**
   * @case The authorization server is down when a refresh is needed
   * @preconditions mail logged in; the access token expired; the token endpoint answers 503 once
   * @expectedResult That call fails with RC5003 saying the server did not answer; the client stays enabled with its credential, and the next call refreshes and succeeds
   */
  test("a token endpoint outage does not disable the client", async () => {
    server = oauthRemote(URL_);
    const store = new MemoryCredentialStore();
    await login(store);
    const service = await start(store);
    server.expireAccess();
    server.tokenEndpointDown();
    await expect(
      dispatchMcpCall(service, "mail", "echo", {}),
    ).rejects.toMatchObject({ rc: "RC5003" });
    expect(service.disabledClients.has("mail")).toBe(false);
    expect(await store.get("mcp:mail")).toBeDefined();
    expect(await dispatchMcpCall(service, "mail", "echo", {})).toBe("pong");
  });

  /**
   * @case A stored value that is not a credential
   * @preconditions mcp:mail holds { foo: 1 }, as a damaged seed or a foreign build could leave
   * @expectedResult The first call fails with RC5003 and the client is disabled with a reason saying the credential cannot be read
   */
  test("a malformed stored credential disables the client", async () => {
    server = oauthRemote(URL_);
    const store = new MemoryCredentialStore();
    await store.put("mcp:mail", { foo: 1 }, { ifVersion: null });
    const service = await start(store);
    await expect(
      dispatchMcpCall(service, "mail", "echo", {}),
    ).rejects.toMatchObject({ rc: "RC5003" });
    expect(service.disabledClients.get("mail")).toContain(
      "not one this build can read",
    );
  });

  /**
   * @case craft connect finds the clients declared with connect()
   * @preconditions Three configurations: clients under the mcp key (one with a static token), an mcpPlugin() in plugins, and a spread mcpPlugin() in plugins
   * @expectedResult Each configuration's plugin tooling declares its connect() clients under their names; the static one is not a login
   */
  test("the mcp plugin's tooling declares its logins in every config form", () => {
    const auth = connect({ clientId: "app-1", owner: "client" });
    const logins = (config: CraftConfig): string[] =>
      pluginTooling(config).flatMap((tooling) =>
        tooling.logins.map((login) => `${login.id}=${login.owner}`),
      );
    expect(
      logins({
        mcp: {
          clients: {
            a: { url: URL_, auth },
            plain: { url: URL_, auth: { token: "t" } },
          },
        },
      }),
    ).toEqual(["a=mcp:a"]);
    expect(
      logins({ plugins: [mcpPlugin({ clients: { b: { url: URL_, auth } } })] }),
    ).toEqual(["b=mcp:b"]);
    expect(
      logins({
        plugins: [{ ...mcpPlugin({ clients: { c: { url: URL_, auth } } }) }],
      }),
    ).toEqual(["c=mcp:c"]);
  });

  /**
   * @case connect() without a client id
   * @preconditions clientId is an empty string
   * @expectedResult connect() throws RC5003
   */
  test("connect() requires a client id", () => {
    expect(() => connect({ clientId: " " })).toThrow(
      expect.objectContaining({ rc: "RC5003" }),
    );
  });

  /**
   * @case connect() options that would weaken the login
   * @preconditions authorizationParams naming state or redirect_uri; an http authorization server on a remote host
   * @expectedResult Each throws RC5003; extra parameters the flow does not own, and http on loopback, are accepted
   */
  test("connect() refuses options that would weaken the login", () => {
    for (const name of ["state", "redirect_uri", "code_challenge", "scope"]) {
      expect(() =>
        connect({ clientId: "a", authorizationParams: { [name]: "x" } }),
      ).toThrow(expect.objectContaining({ rc: "RC5003" }));
    }
    expect(() =>
      connect({ clientId: "a", authorizationServer: "http://as.example" }),
    ).toThrow(expect.objectContaining({ rc: "RC5003" }));
    expect(() =>
      connect({
        clientId: "a",
        authorizationServer: "http://127.0.0.1:9000",
        authorizationParams: { access_type: "offline", prompt: "consent" },
      }),
    ).not.toThrow();
  });
});
