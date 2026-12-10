import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHmac } from "node:crypto";
import { join } from "node:path";
import {
  authorityOf,
  callerCredentialOwner,
  craft,
  credentialsPlugin,
  direct,
  jwt,
  MemoryCredentialStore,
  noop,
  pluginTooling,
  type CredentialStore,
  type Principal,
} from "@routecraft/routecraft";
import { bootServer, testContext, type TestContext } from "@routecraft/testing";
import {
  connect,
  consentUrlOf,
  mcp,
  mcpPlugin,
  sameEmail,
  type McpConnectAuth,
  type McpConnectOptions,
} from "../src/index.ts";
import { MCP, type McpService } from "../src/mcp/port.ts";
import { dispatchMcpCallRaw } from "../src/mcp/dispatch.ts";
import { lockTools, serializeLockfile } from "../src/mcp/pins.ts";
import { oauthRemote, type RemoteAccount } from "./helpers/oauth-remote.ts";
import { useRealMcpSdk } from "./helpers/real-mcp-sdk.ts";
import { rpcBody } from "./fixtures/rpc-body.ts";
import { agentHostOf } from "./helpers/hosts.ts";
import { agentPlugin, tools } from "../src/index.ts";
import { makeFnHandlerContext } from "../src/fn/handler-context.ts";
import { pinMcpClients } from "../src/mcp/pin-command.ts";

const URL_ = "https://remote.test/mcp";
const GATEWAY = "https://gw.test/mcp";
const IDP = "https://idp.test";

await useRealMcpSdk();

const scratch = mkdtempSync(join(tmpdir(), "rc-caller-creds-"));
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

describe("connect(): per-caller credentials", () => {
  let t: TestContext | undefined;
  let server: ReturnType<typeof oauthRemote> | undefined;
  let events: Array<{ event: string; details: Record<string, unknown> }> = [];

  afterEach(async () => {
    if (t) await t.stop();
    t = undefined;
    server?.restore();
    server = undefined;
    events = [];
  });

  async function start(
    store: CredentialStore,
    options: Partial<McpConnectOptions> = {},
  ): Promise<McpService> {
    t = await testContext()
      .with({
        servers: { default: { host: "127.0.0.1", port: 0 } },
        plugins: [
          credentialsPlugin({ store }),
          agentPlugin(),
          mcpPlugin({
            transport: "http",
            resource: { url: GATEWAY },
            lockfile: LOCKFILE,
            clients: {
              drive: {
                url: URL_,
                auth: connect({
                  clientId: "app-1",
                  scopes: ["drive"],
                  ...options,
                }),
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

  function call(service: McpService, principal: Principal | undefined) {
    return dispatchMcpCallRaw(service, "drive", "echo", {}, undefined, {
      principal,
      authority: authorityOf(t!.ctx),
    });
  }

  /** The AI2005 a call throws, with its sign-in link. */
  async function signInLink(
    service: McpService,
    principal: Principal,
  ): Promise<string> {
    const error = await call(service, principal).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(error).toMatchObject({ rc: "AI2005" });
    const url = consentUrlOf(error);
    expect(url).toBeDefined();
    return url!;
  }

  /**
   * Play the person's browser through the sign-in: open the page, press
   * continue, consent at the vendor as `account`, and come back.
   */
  async function signIn(
    service: McpService,
    link: string,
    account: RemoteAccount,
    tamper: { cookie?: string } = {},
  ): Promise<Response> {
    const grants = service.grants!;
    const page = await grants.handle(new Request(link));
    expect(page?.status).toBe(200);
    const started = await grants.handle(
      new Request(link, {
        method: "POST",
        headers: { origin: "https://gw.test" },
      }),
    );
    expect(started?.status).toBe(303);
    const cookie = started!.headers.get("set-cookie")!.split(";")[0]!;
    const authorize = new URL(started!.headers.get("location")!);
    const back = server!.consent(authorize, account);
    const callback = new URL(authorize.searchParams.get("redirect_uri")!);
    callback.search = back.toString();
    return (await grants.handle(
      new Request(callback, { headers: { cookie: tamper.cookie ?? cookie } }),
    ))!;
  }

  /**
   * @case A caller with no credential is handed a sign-in link
   * @preconditions A per-caller client; Alice has never signed in
   * @expectedResult AI2005 whose link opens the gateway's sign-in page, and the link is not in the message
   */
  test("a caller with no credential gets a sign-in link", async () => {
    server = oauthRemote(URL_);
    const service = await start(new MemoryCredentialStore());
    const alice = person("alice", "alice@acme.test");
    const error = await call(service, alice).catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ rc: "AI2005" });
    const link = consentUrlOf(error)!;
    expect(link.startsWith(`${GATEWAY}/connect?flow=`)).toBe(true);
    expect((error as Error).message).not.toContain(link);
    expect(events.map((each) => each.event)).toEqual([
      "plugin:mcp:grant:required",
    ]);
    expect(events[0]!.details).toEqual({
      serverId: "drive",
      holder: [[IDP, "alice"]],
    });
  });

  /**
   * @case A caller signs in and their calls use their own token
   * @preconditions Alice signs in with her own verified email
   * @expectedResult The grant is stored under Alice's owner key, and her next call reaches the remote with the token issued to her
   */
  test("signing in stores the caller's own grant and the call uses it", async () => {
    server = oauthRemote(URL_);
    const store = new MemoryCredentialStore();
    const service = await start(store);
    const alice = person("alice", "alice@acme.test");
    const done = await signIn(service, await signInLink(service, alice), {
      email: "alice@acme.test",
    });
    expect(done.status).toBe(200);
    expect(
      await store.get(callerCredentialOwner("mcp:drive", alice)),
    ).toBeDefined();
    await call(service, alice);
    expect(server.accountOf(server.bearers.at(-1)!)).toEqual({
      email: "alice@acme.test",
    });
    expect(events.map((each) => each.event)).toContain(
      "plugin:mcp:grant:stored",
    );
  });

  /**
   * @case A second caller never falls back to another caller's or the shared credential
   * @preconditions Alice signed in; a shared credential is stored under mcp:drive
   * @expectedResult Bob's call is AI2005 and never reaches the remote
   */
  test("never falls back to another credential", async () => {
    server = oauthRemote(URL_);
    const store = new MemoryCredentialStore();
    await store.put(
      "mcp:drive",
      { tokens: { access_token: "shared", token_type: "Bearer" } },
      { ifVersion: null },
    );
    const service = await start(store);
    const alice = person("alice", "alice@acme.test");
    await signIn(service, await signInLink(service, alice), {
      email: "alice@acme.test",
    });
    const before = server.bearers.length;
    const bob = person("bob", "bob@acme.test");
    await expect(call(service, bob)).rejects.toMatchObject({ rc: "AI2005" });
    expect(server.bearers.length).toBe(before);
  });

  /**
   * @case A call with no admitted caller
   * @preconditions No principal, then a plain object no authority branded
   * @expectedResult AI2005 without a link, both times
   */
  test("refuses a call with no admitted caller", async () => {
    server = oauthRemote(URL_);
    const service = await start(new MemoryCredentialStore());
    for (const principal of [
      undefined,
      { kind: "user", subject: "alice", issuer: IDP } as Principal,
    ]) {
      const error = await call(service, principal).catch(
        (thrown: unknown) => thrown,
      );
      expect(error).toMatchObject({ rc: "AI2005" });
      expect(consentUrlOf(error)).toBeUndefined();
    }
  });

  /**
   * @case The vendor account is someone else's
   * @preconditions Alice's link is completed with Bob's vendor account
   * @expectedResult 403, nothing stored, and a refused event naming the account rule
   */
  test("the default account rule refuses another person's account", async () => {
    server = oauthRemote(URL_);
    const store = new MemoryCredentialStore();
    const service = await start(store);
    const alice = person("alice", "alice@acme.test");
    const done = await signIn(service, await signInLink(service, alice), {
      email: "bob@acme.test",
    });
    expect(done.status).toBe(403);
    expect(await store.list()).toEqual([]);
    expect(events.at(-1)).toMatchObject({
      event: "plugin:mcp:grant:refused",
      details: { reason: "account" },
    });
  });

  /**
   * @case A client whose vendor accounts are unrelated to the gateway's logins turns the rule off
   * @preconditions account: false; Alice's link is completed with a private vendor account
   * @expectedResult The grant is stored and her calls use it
   */
  test("account: false keeps whichever account the caller signed in with", async () => {
    server = oauthRemote(URL_);
    const store = new MemoryCredentialStore();
    const service = await start(store, { account: false });
    const alice = person("alice", "alice@acme.test");
    const done = await signIn(service, await signInLink(service, alice), {
      email: "alice@home.test",
    });
    expect(done.status).toBe(200);
    expect((await store.list()).length).toBe(1);
    await call(service, alice);
  });

  /**
   * @case An unverified vendor email
   * @preconditions Alice's own email, but the ID token says email_verified false
   * @expectedResult 403 and nothing stored
   */
  test("the default account rule refuses an unverified email", async () => {
    server = oauthRemote(URL_);
    const store = new MemoryCredentialStore();
    const service = await start(store);
    const alice = person("alice", "alice@acme.test");
    const done = await signIn(service, await signInLink(service, alice), {
      email: "alice@acme.test",
      verified: false,
    });
    expect(done.status).toBe(403);
    expect(await store.list()).toEqual([]);
  });

  /**
   * @case A custom account rule reading the vendor's API, as GitHub needs
   * @preconditions The rule compares GET /user's login with the caller's subject
   * @expectedResult The matching login is stored, a different one is refused
   */
  test("an account rule can read the vendor's API with the new token", async () => {
    server = oauthRemote(URL_);
    const store = new MemoryCredentialStore();
    const service = await start(store, {
      account: async (caller, upstream) => {
        const me = (await upstream.json("https://as.test/user")) as {
          login?: unknown;
        };
        return me.login === caller.subject;
      },
    });
    const alice = person("alice", "alice@acme.test");
    const wrong = await signIn(service, await signInLink(service, alice), {
      login: "mallory",
    });
    expect(wrong.status).toBe(403);
    const right = await signIn(service, await signInLink(service, alice), {
      login: "alice",
    });
    expect(right.status).toBe(200);
    expect(await store.list()).toHaveLength(1);
  });

  /**
   * @case The callback arrives in another browser
   * @preconditions The cookie set when the sign-in started is replaced
   * @expectedResult 403 and nothing stored
   */
  test("a callback without the starting browser's cookie is refused", async () => {
    server = oauthRemote(URL_);
    const store = new MemoryCredentialStore();
    const service = await start(store);
    const alice = person("alice", "alice@acme.test");
    const done = await signIn(
      service,
      await signInLink(service, alice),
      { email: "alice@acme.test" },
      { cookie: "rc-connect=forged" },
    );
    expect(done.status).toBe(403);
    expect(await store.list()).toEqual([]);
  });

  /**
   * @case A sign-in link is used twice
   * @preconditions Alice completed the sign-in
   * @expectedResult The page answers 410 afterwards
   */
  test("a link works once", async () => {
    server = oauthRemote(URL_);
    const service = await start(new MemoryCredentialStore());
    const alice = person("alice", "alice@acme.test");
    const link = await signInLink(service, alice);
    await signIn(service, link, { email: "alice@acme.test" });
    expect((await service.grants!.handle(new Request(link)))?.status).toBe(410);
  });

  /**
   * @case A start posted from another site
   * @preconditions A POST to the sign-in page with a foreign Origin
   * @expectedResult 403, and the flow is still usable from its own page
   */
  test("refuses a start posted from another origin", async () => {
    server = oauthRemote(URL_);
    const service = await start(new MemoryCredentialStore());
    const link = await signInLink(service, person("alice", "alice@acme.test"));
    const refused = await service.grants!.handle(
      new Request(link, {
        method: "POST",
        headers: { origin: "https://evil.test" },
      }),
    );
    expect(refused?.status).toBe(403);
    expect((await service.grants!.handle(new Request(link)))?.status).toBe(200);
  });

  /**
   * @case Two sign-ins are open in one browser at once
   * @preconditions Alice's and Bob's links are both started, so the browser holds both cookies; each callback carries both
   * @expectedResult Both sign-ins complete: one does not overwrite the other's cookie
   */
  test("two sign-ins in one browser do not collide", async () => {
    server = oauthRemote(URL_);
    const service = await start(new MemoryCredentialStore());
    const grants = service.grants!;
    const begin = async (subject: string) => {
      const email = `${subject}@acme.test`;
      const link = await signInLink(service, person(subject, email));
      const started = (await grants.handle(
        new Request(link, { method: "POST" }),
      ))!;
      const authorize = new URL(started.headers.get("location")!);
      const callback = new URL(authorize.searchParams.get("redirect_uri")!);
      callback.search = server!.consent(authorize, { email }).toString();
      return {
        callback,
        cookie: started.headers.get("set-cookie")!.split(";")[0]!,
      };
    };
    const alice = await begin("alice");
    const bob = await begin("bob");
    expect(alice.cookie.split("=")[0]).not.toBe(bob.cookie.split("=")[0]);
    const jar = { cookie: `${alice.cookie}; ${bob.cookie}` };
    for (const each of [alice, bob]) {
      const done = await grants.handle(
        new Request(each.callback, { headers: jar }),
      );
      expect(done?.status).toBe(200);
    }
  });

  /**
   * @case An agent's tool call reaches a per-caller client the caller never signed in to
   * @preconditions An agent lists MCP(drive:echo); the call carries Alice, then carries no principal
   * @expectedResult For Alice the error is AI2005 with her sign-in link in the text the model reads; with no caller it is AI2005 with no link
   */
  test("an agent is handed its caller's link, and no one else's", async () => {
    server = oauthRemote(URL_);
    await start(new MemoryCredentialStore());
    const [tool] = tools(["MCP(drive:echo)"]).resolve(agentHostOf(t!.ctx));
    const run = (principal: Principal | undefined) =>
      Promise.resolve()
        .then(() =>
          tool!.handler(
            {},
            makeFnHandlerContext(
              tool!.name,
              new AbortController().signal,
              principal,
              undefined,
              undefined,
              "corr-1",
              authorityOf(t!.ctx),
            ),
          ),
        )
        .then(
          () => undefined,
          (thrown: unknown) => thrown as Error & { rc: string },
        );
    const mine = await run(person("alice", "alice@acme.test"));
    expect(mine?.rc).toBe("AI2005");
    expect(mine?.message).toContain(`${GATEWAY}/connect?flow=`);
    expect(events[0]!.details).toMatchObject({ correlationId: "corr-1" });
    const nobody = await run(undefined);
    expect(nobody?.rc).toBe("AI2005");
    expect(nobody?.message).not.toContain("/connect?flow=");
  });

  /**
   * @case craft mcp pin lists a per-caller client
   * @preconditions A per-caller client; pin runs with no way to sign in, then with a sign-in that records what it was given
   * @expectedResult Without a sign-in the client is reported failed; with one, the login is marked per caller and is handed a throwaway store, never the application's
   */
  test("pin signs in for the listing into a store nothing keeps", async () => {
    server = oauthRemote(URL_);
    const config = {
      lockfile: LOCKFILE,
      clients: {
        drive: {
          url: URL_,
          auth: connect({ clientId: "app-1", scopes: ["drive"] }),
          pins: {},
        },
      },
    };
    const kept = new MemoryCredentialStore();
    const credentials = async () => kept;
    const blind = await pinMcpClients(config, { credentials });
    expect(JSON.stringify(blind)).toContain("no browser is reachable");
    const seen: Array<{ callers: unknown; store: CredentialStore }> = [];
    await pinMcpClients(config, {
      credentials,
      signIn: async (login, store) => {
        seen.push({ callers: login.callers, store });
      },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.callers).toBe(true);
    expect(seen[0]!.store).not.toBe(kept);
    expect(await kept.list()).toEqual([]);
  });

  /**
   * @case An agent acting for a person, with owner picking the person
   * @preconditions owner drops the actor; Alice signed in herself
   * @expectedResult The agent's call on Alice's behalf uses Alice's grant
   */
  test("an owner function can pick the person an agent acts for", async () => {
    server = oauthRemote(URL_);
    const service = await start(new MemoryCredentialStore(), {
      owner: (caller) => {
        const { actor, ...alone } = caller;
        void actor;
        return alone;
      },
    });
    const alice = person("alice", "alice@acme.test");
    await signIn(service, await signInLink(service, alice), {
      email: "alice@acme.test",
    });
    const agent = person("agent-1", "agent-1@agents.acme.test");
    const delegated = authorityOf(t!.ctx).brand({ ...alice, actor: agent });
    await call(service, delegated);
    expect(server.accountOf(server.bearers.at(-1)!)?.email).toBe(
      "alice@acme.test",
    );
  });

  /**
   * @case The default owner keys on the whole actor chain
   * @preconditions Alice signed in herself; an agent calls on her behalf
   * @expectedResult The agent's call needs its own sign-in
   */
  test("by default an agent acting for a person needs its own grant", async () => {
    server = oauthRemote(URL_);
    const service = await start(new MemoryCredentialStore());
    const alice = person("alice", "alice@acme.test");
    await signIn(service, await signInLink(service, alice), {
      email: "alice@acme.test",
    });
    const agent = person("agent-1", "agent-1@agents.acme.test");
    const delegated = authorityOf(t!.ctx).brand({ ...alice, actor: agent });
    await expect(call(service, delegated)).rejects.toMatchObject({
      rc: "AI2005",
    });
  });

  /**
   * @case A caller's grant is revoked at the vendor
   * @preconditions Alice and Bob signed in; every token then expires and every refresh token is revoked
   * @expectedResult Alice's call is AI2005 with a new link and a lost event; the client stays enabled for everyone
   */
  test("a revoked grant asks only that caller to sign in again", async () => {
    server = oauthRemote(URL_);
    const service = await start(new MemoryCredentialStore());
    const alice = person("alice", "alice@acme.test");
    await signIn(service, await signInLink(service, alice), {
      email: "alice@acme.test",
    });
    await call(service, alice);
    server.expireAccess();
    server.revokeRefresh();
    const error = await call(service, alice).catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ rc: "AI2005" });
    expect(consentUrlOf(error)).toBeDefined();
    expect(events.map((each) => each.event)).toContain("plugin:mcp:grant:lost");
    expect(service.disabledClients.has("drive")).toBe(false);
    expect(service.clients.has("drive")).toBe(true);
  });

  /**
   * @case The tools of a per-caller client come from the lockfile
   * @preconditions No caller has signed in
   * @expectedResult The registry serves the locked tool without the remote being asked
   */
  test("lists its tools from the lockfile", async () => {
    server = oauthRemote(URL_);
    const service = await start(new MemoryCredentialStore());
    expect(service.tools.getTools().map((tool) => tool.name)).toEqual(["echo"]);
    expect(server.bearers).toEqual([]);
  });
});

describe("connect() options for per-caller credentials", () => {
  /**
   * @case The default owner
   * @preconditions connect() with no owner
   * @expectedResult "caller", with sameEmail as the account rule and openid email added to the scopes
   */
  test("defaults to the caller, with the email rule", () => {
    const auth = connect({
      clientId: "a",
      scopes: ["drive"],
    }) as McpConnectAuth;
    expect(auth.options.owner).toBe("caller");
    expect(typeof auth.options.account).toBe("function");
    expect(auth.options.scopes).toEqual(["drive", "openid", "email"]);
  });

  /**
   * @case An account rule on a shared client
   * @preconditions owner "client" with account set
   * @expectedResult RC5003
   */
  test("refuses an account rule on a shared client", () => {
    expect(() =>
      connect({ clientId: "a", owner: "client", account: () => true }),
    ).toThrow(expect.objectContaining({ rc: "RC5003" }));
  });

  /**
   * @case sameEmail against callers with and without a verified email
   * @preconditions Upstream claims with a verified email
   * @expectedResult Accepts the same email in any case, refuses a different or missing one, and under strict a caller not marked verified
   */
  test("sameEmail compares verified emails", async () => {
    const upstream = {
      claims: { email: "Alice@Acme.test", email_verified: true },
      json: async () => ({}),
    };
    const caller = (email: string | undefined, claims = {}) =>
      ({ kind: "user", subject: "a", email, claims }) as unknown as Principal;
    expect(await sameEmail()(caller("alice@acme.test"), upstream)).toBe(true);
    expect(await sameEmail()(caller("bob@acme.test"), upstream)).toBe(false);
    expect(await sameEmail()(caller(undefined), upstream)).toBe(false);
    expect(
      await sameEmail()(
        caller("alice@acme.test", { email_verified: false }),
        upstream,
      ),
    ).toBe(false);
    expect(
      await sameEmail({ strict: true })(caller("alice@acme.test"), upstream),
    ).toBe(false);
    expect(
      await sameEmail()(caller("alice@acme.test"), {
        ...upstream,
        claims: undefined,
      }),
    ).toBe(false);
  });

  /**
   * @case A per-caller client without what its sign-in needs
   * @preconditions No http transport, then no pins
   * @expectedResult RC5003 at plugin construction each time
   */
  test("the plugin refuses a per-caller client it cannot sign callers in for", () => {
    const auth = connect({ clientId: "a" });
    expect(() =>
      mcpPlugin({ clients: { drive: { url: URL_, auth, pins: {} } } }),
    ).toThrow(expect.objectContaining({ rc: "RC5003" }));
    expect(() =>
      mcpPlugin({
        transport: "http",
        resource: { url: GATEWAY },
        clients: { drive: { url: URL_, auth } },
      }),
    ).toThrow(expect.objectContaining({ rc: "RC5003" }));
  });

  /**
   * @case The login a per-caller client declares for the command line
   * @preconditions A per-caller client in the plugin's options
   * @expectedResult Its login is marked callers, so craft connect does not log it in
   */
  test("declares its login as per caller", () => {
    const [tooling] = pluginTooling({
      plugins: [
        mcpPlugin({
          transport: "http",
          resource: { url: GATEWAY },
          clients: {
            drive: { url: URL_, auth: connect({ clientId: "a" }), pins: {} },
          },
        }),
      ],
    });
    expect(tooling?.logins).toEqual([
      expect.objectContaining({
        id: "drive",
        owner: "mcp:drive",
        callers: true,
      }),
    ]);
  });
});

describe("per-caller credentials over the MCP door", () => {
  const SECRET = "caller-credentials-secret";
  const ISSUER = "https://idp.test";
  const AUDIENCE = "http://127.0.0.1/mcp";
  let t: TestContext | undefined;
  let server: ReturnType<typeof oauthRemote> | undefined;

  afterEach(async () => {
    if (t) await t.stop();
    t = undefined;
    server?.restore();
    server = undefined;
  });

  function token(subject: string, email: string): string {
    const part = (value: unknown) =>
      Buffer.from(JSON.stringify(value)).toString("base64url");
    const input = `${part({ alg: "HS256", typ: "JWT" })}.${part({
      sub: subject,
      email,
      iss: ISSUER,
      aud: AUDIENCE,
      exp: Math.floor(Date.now() / 1000) + 300,
    })}`;
    return `${input}.${createHmac("sha256", SECRET).update(input).digest("base64url")}`;
  }

  async function start(): Promise<{ port: number; service: McpService }> {
    const booted = await bootServer((builder) =>
      builder
        .with({
          servers: { default: { host: "127.0.0.1", port: 0 } },
          plugins: [
            credentialsPlugin({ store: new MemoryCredentialStore() }),
            mcpPlugin({
              transport: "http",
              auth: jwt({ secret: SECRET, issuer: ISSUER, audience: AUDIENCE }),
              resource: { url: AUDIENCE },
              lockfile: LOCKFILE,
              clients: {
                drive: {
                  url: URL_,
                  auth: connect({ clientId: "app-1", scopes: ["drive"] }),
                  pins: {},
                },
              },
            }),
          ],
        })
        .routes([
          craft()
            .id("drive")
            .from(mcp({ proxy: "drive:*" }))
            .to(mcp("drive:*")),
        ]),
    );
    t = booted.ctx;
    return { port: booted.port, service: t.ctx.lookup(MCP)! };
  }

  async function callTool(
    port: number,
    bearer: string,
    capabilities: Record<string, unknown> = {},
    name = "drive_echo",
  ): Promise<Record<string, unknown>> {
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "mcp-protocol-version": "2026-07-28",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${bearer}`,
        "mcp-method": "tools/call",
        "mcp-name": name,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name,
          arguments: {},
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": {
              name: "test",
              version: "1",
            },
            "io.modelcontextprotocol/clientCapabilities": capabilities,
          },
        },
      }),
    });
    return JSON.parse(rpcBody(await response.text())) as Record<
      string,
      unknown
    >;
  }

  /**
   * @case A client on revision 2026-07-28 that declared URL elicitation calls without a grant
   * @preconditions The caller's token admits them; the request declares elicitation.url
   * @expectedResult An input-required result whose URL elicitation points at the gateway's sign-in page
   */
  test("asks a client that supports URL elicitation to open the sign-in page", async () => {
    server = oauthRemote(URL_);
    const { port } = await start();
    const answer = await callTool(port, token("alice", "alice@acme.test"), {
      elicitation: { url: {} },
    });
    const result = answer["result"] as {
      resultType: string;
      inputRequests: Record<
        string,
        { method: string; params: { mode: string; url: string } }
      >;
    };
    expect(result.resultType).toBe("input_required");
    const request = result.inputRequests["signIn"];
    expect(request?.method).toBe("elicitation/create");
    expect(request?.params.mode).toBe("url");
    expect(request?.params.url).toStartWith(`${AUDIENCE}/connect?flow=`);
  });

  /**
   * @case A client on an earlier revision that declared URL elicitation calls without a grant
   * @preconditions A client initialises on revision 2025-11-25 with elicitation.url, then calls; the door keeps no session, so the declaration is gone by the call
   * @expectedResult The call fails with the sign-in link in its text, never an input-required result the client could not read
   */
  test("an earlier revision reads the link in the text", async () => {
    server = oauthRemote(URL_);
    const { port } = await start();
    const post = (body: unknown, session?: string) =>
      fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token("alice", "alice@acme.test")}`,
          "mcp-protocol-version": "2025-11-25",
          ...(session !== undefined ? { "mcp-session-id": session } : {}),
        },
        body: JSON.stringify(body),
      });
    const opened = await post({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: { elicitation: { url: {} } },
        clientInfo: { name: "test", version: "1" },
      },
    });
    const session = opened.headers.get("mcp-session-id") ?? undefined;
    await opened.text();
    const called = await post(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "drive_echo", arguments: {} },
      },
      session,
    );
    const result = (
      JSON.parse(rpcBody(await called.text())) as {
        result: { isError?: boolean; content: Array<{ text: string }> };
      }
    ).result;
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain(`${AUDIENCE}/connect?flow=`);
  });

  /**
   * @case A client without URL elicitation calls without a grant, signs in, and calls again
   * @preconditions No elicitation capability; Alice completes the sign-in from the link in the text
   * @expectedResult The first call fails with the link in its text; the second succeeds, and the remote only ever saw tokens it issued, never the gateway's inbound token
   */
  test("hands the link in the text, and never forwards the inbound token", async () => {
    server = oauthRemote(URL_);
    const { port, service } = await start();
    const inbound = token("alice", "alice@acme.test");
    const first = await callTool(port, inbound);
    const failed = first["result"] as {
      isError: boolean;
      content: Array<{ text: string }>;
    };
    expect(failed.isError).toBe(true);
    const link = /(http:\/\/\S+\/connect\?flow=\S+)/
      .exec(failed.content[0]!.text)![1]!
      .replace(/[.,]$/, "");

    const grants = service.grants!;
    expect((await grants.handle(new Request(link)))?.status).toBe(200);
    const started = (await grants.handle(
      new Request(link, { method: "POST" }),
    ))!;
    const authorize = new URL(started.headers.get("location")!);
    const back = server.consent(authorize, { email: "alice@acme.test" });
    const callback = new URL(authorize.searchParams.get("redirect_uri")!);
    callback.search = back.toString();
    const cookie = started.headers.get("set-cookie")!.split(";")[0]!;
    const done = await grants.handle(
      new Request(callback, { headers: { cookie } }),
    );
    expect(done?.status).toBe(200);

    const second = await callTool(port, inbound);
    expect((second["result"] as { isError?: boolean }).isError).not.toBe(true);
    expect(server.bearers.length).toBeGreaterThan(0);
    expect(server.bearers).not.toContain(inbound);
    for (const bearer of server.bearers) expect(bearer).toStartWith("access-");
  });

  /** The text of the built-in connections tool for a caller, and the page link in it. */
  async function connections(
    port: number,
    bearer: string,
  ): Promise<{ text: string; link: string }> {
    const answer = await callTool(port, bearer, {}, "connections");
    const text = (answer["result"] as { content: Array<{ text: string }> })
      .content[0]!.text;
    return {
      text,
      link: /(http:\/\/\S+\/connect\?session=\S+)/.exec(text)![1]!,
    };
  }

  /**
   * @case A caller connects a service from the connections page, then signs out there
   * @preconditions A per-caller client; Alice asks the built-in tool for her page
   * @expectedResult The tool and the page show "not signed in"; signing in from the page returns to it and both show "signed in"; signing out returns to it and the tool shows "not signed in"
   */
  test("the connections page signs a caller in and out", async () => {
    server = oauthRemote(URL_);
    const { port, service } = await start();
    const grants = service.grants!;
    const bearer = token("alice", "alice@acme.test");
    const before = await connections(port, bearer);
    expect(before.text).toContain("- drive: not signed in");

    const page = (await grants.handle(new Request(before.link)))!;
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("alice@acme.test");
    expect(html).toContain("Not signed in");
    const action = /action="([^"]+)"/.exec(html)![1]!.replaceAll("&amp;", "&");

    const started = (await grants.handle(
      new Request(new URL(action, before.link), { method: "POST" }),
    ))!;
    expect(started.status).toBe(303);
    const authorize = new URL(started.headers.get("location")!);
    const callback = new URL(authorize.searchParams.get("redirect_uri")!);
    callback.search = server
      .consent(authorize, { email: "alice@acme.test" })
      .toString();
    const cookie = started.headers.get("set-cookie")!.split(";")[0]!;
    const returned = (await grants.handle(
      new Request(callback, { headers: { cookie } }),
    ))!;
    expect(returned.status).toBe(303);
    const overview = new URL(returned.headers.get("location")!, before.link);
    expect(overview.searchParams.get("done")).toBe("drive");
    const after = await (await grants.handle(new Request(overview)))!.text();
    expect(after).toContain("Your account at drive is connected.");
    expect(after).toContain("Sign out");
    expect((await connections(port, bearer)).text).toContain(
      "- drive: signed in",
    );
    expect(
      ((await callTool(port, bearer))["result"] as { isError?: boolean })
        .isError,
    ).not.toBe(true);

    const signOut = /action="([^"]+)"/
      .exec(after)![1]!
      .replaceAll("&amp;", "&");
    expect(signOut).toContain("/connect/disconnect?");
    const out = (await grants.handle(
      new Request(new URL(signOut, before.link), { method: "POST" }),
    ))!;
    expect(out.status).toBe(303);
    expect((await connections(port, bearer)).text).toContain(
      "- drive: not signed in",
    );
  });

  /**
   * @case The connections tool is offered only where it has a caller to answer
   * @preconditions A per-caller client; one listing with Alice's token
   * @expectedResult tools/list carries the built-in "connections" tool beside the proxied one
   */
  test("lists the connections tool to an admitted caller", async () => {
    server = oauthRemote(URL_);
    const { port } = await start();
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "mcp-protocol-version": "2026-07-28",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token("alice", "alice@acme.test")}`,
        "mcp-method": "tools/list",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": {
              name: "test",
              version: "1",
            },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    const listed = JSON.parse(rpcBody(await response.text())) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(listed.result.tools.map((tool) => tool.name).sort()).toEqual([
      "connections",
      "drive_echo",
    ]);
  });

  /**
   * @case The page's actions refuse a post from another site and a link that is not live
   * @preconditions Alice's connections page is open
   * @expectedResult A sign-out posted with a foreign Origin answers 403 and removes nothing; an unknown session answers 410
   */
  test("the connections page refuses a foreign post and a dead link", async () => {
    server = oauthRemote(URL_);
    const { port, service } = await start();
    const grants = service.grants!;
    const { link } = await connections(port, token("alice", "alice@acme.test"));
    const disconnect = new URL(link);
    disconnect.pathname += "/disconnect";
    disconnect.searchParams.set("client", "drive");
    const foreign = await grants.handle(
      new Request(disconnect, {
        method: "POST",
        headers: { origin: "https://evil.test" },
      }),
    );
    expect(foreign?.status).toBe(403);
    const dead = new URL(link);
    dead.searchParams.set("session", "nope");
    expect((await grants.handle(new Request(dead)))?.status).toBe(410);
  });

  /**
   * @case A person's browser presses the sign-in page's button on the running server
   * @preconditions The link from a failed call; the page is fetched and its form posted over HTTP with the gateway's own Origin, then with a foreign one
   * @expectedResult The page is served, the gateway's own post is redirected to the vendor, and the foreign post is refused before it starts anything
   */
  test("a browser can post the page's form through the server", async () => {
    server = oauthRemote(URL_);
    const { port } = await start();
    const first = await callTool(port, token("alice", "alice@acme.test"));
    const text = (first["result"] as { content: Array<{ text: string }> })
      .content[0]!.text;
    const link = new URL(
      /(http:\/\/\S+\/connect\?flow=\S+)/.exec(text)![1]!.replace(/[.,]$/, ""),
    );
    const local = `http://127.0.0.1:${port}${link.pathname}${link.search}`;
    expect((await fetch(local)).status).toBe(200);
    const foreign = await fetch(local, {
      method: "POST",
      redirect: "manual",
      headers: { origin: "https://evil.test" },
    });
    expect(foreign.status).toBe(403);
    const own = await fetch(local, {
      method: "POST",
      redirect: "manual",
      headers: { origin: link.origin },
    });
    expect(own.status).toBe(303);
    expect(own.headers.get("location")).toStartWith("https://as.test/");
  });
});
