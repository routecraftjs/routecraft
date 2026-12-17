import { afterAll, afterEach, describe, expect, test } from "bun:test";
import FakeTimers from "@sinonjs/fake-timers";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  authorityOf,
  callerCredentialOwner,
  callerCredentialPrefix,
  craft,
  credentialsPlugin,
  direct,
  jwt,
  MemoryCredentialStore,
  noop,
  pluginTooling,
  type CredentialStore,
  type Principal,
  type RouteDefinition,
} from "@routecraft/routecraft";
import {
  bootServer,
  signHs256,
  testContext,
  type TestContext,
} from "@routecraft/testing";
import {
  connect,
  consentUrlOf,
  fixedBrowserIdentity,
  mcp,
  mcpPlugin,
  sameEmail,
  type McpBrowserPerson,
  type McpConnectAuth,
  type McpConnectionSource,
  type McpOAuthConnectOptions,
} from "../src/index.ts";
import { MCP, type McpService } from "../src/mcp/port.ts";
import { dispatchMcpCallRaw, readRemoteResource } from "../src/mcp/dispatch.ts";
import { consentFor } from "../src/mcp/consent.ts";
import { StoreOAuthProvider } from "../src/mcp/connect.ts";
import { lockTools, serializeLockfile } from "../src/mcp/pins.ts";
import { oauthRemote, type RemoteAccount } from "./helpers/oauth-remote.ts";
import {
  REMOTE_VIEW_HTML,
  REMOTE_VIEW_URI,
} from "./helpers/stateful-remote.ts";
import { useRealMcpSdk } from "./helpers/real-mcp-sdk.ts";
import { rpcBody } from "./fixtures/rpc-body.ts";
import { agentHostOf } from "./helpers/hosts.ts";
import { agentPlugin, tools } from "../src/index.ts";
import { makeFnHandlerContext } from "../src/fn/handler-context.ts";
import { pinMcpClients } from "../src/mcp/pin-command.ts";

const URL_ = "https://remote.test/mcp";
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
  /** Who the sign-in plugin stand-in says the browser is. */
  let browser: McpBrowserPerson | undefined;
  let sources: readonly McpConnectionSource[] = [];
  /** Whether the stand-in fails to say who the browser is. */
  let browserDown = false;

  afterEach(async () => {
    browserDown = false;
    if (t) await t.stop();
    t = undefined;
    server?.restore();
    server = undefined;
    events = [];
    browser = undefined;
    sources = [];
  });

  /** The connections the gateway registered with the sign-in plugin. */
  function source(): McpConnectionSource {
    expect(sources).toHaveLength(1);
    return sources[0]!;
  }

  async function start(
    store: CredentialStore,
    options: McpOAuthConnectOptions = {},
    signInPlugin = true,
  ): Promise<McpService> {
    const identity = fixedBrowserIdentity({
      person: () => {
        if (browserDown) throw new Error("session store down");
        return browser;
      },
      origin: ORIGIN,
    });
    sources = identity.sources;
    t = await testContext()
      .with({
        servers: { default: { host: "127.0.0.1", port: 0 } },
        plugins: [
          ...(signInPlugin ? [identity.plugin] : []),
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
      "plugin:mcp:grant:unrevoked",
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

  function ticketOf(link: string): string {
    return new URL(link).searchParams.get("ticket")!;
  }

  /** Confirm a ticket as `as`, the way the sign-in plugin's confirm screen does. */
  async function begin(
    link: string,
    as: McpBrowserPerson,
  ): Promise<{ authorize: URL; cookie: string }> {
    const started = await source().begin(as, ticketOf(link));
    if (!("location" in started)) {
      throw new Error(`begin answered ${started.status}`);
    }
    return {
      authorize: started.location,
      cookie: started.setCookie.split(";")[0]!,
    };
  }

  /** Consent at the vendor as `account` and follow the redirect back. */
  async function comeBack(
    service: McpService,
    started: { authorize: URL; cookie: string },
    account: RemoteAccount,
    cookie = started.cookie,
  ): Promise<string | null> {
    const callback = new URL(
      started.authorize.searchParams.get("redirect_uri")!,
    );
    callback.search = server!.consent(started.authorize, account).toString();
    const done = (await service.grants!.handle(
      new Request(callback, { headers: { cookie } }),
    ))!;
    expect(done.status).toBe(303);
    const result = new URL(done.headers.get("location")!);
    expect(result.pathname).toBe("/sign-in/result");
    return result.searchParams.get("status");
  }

  /** The whole sign-in for the person in the browser: confirm, consent, return. */
  async function signIn(
    service: McpService,
    link: string,
    as: McpBrowserPerson,
    account: RemoteAccount,
  ): Promise<string | null> {
    browser = as;
    return comeBack(service, await begin(link, as), account);
  }

  /**
   * @case A caller with no credential is handed a sign-in link
   * @preconditions A per-caller client; Alice has never signed in
   * @expectedResult AI2005 whose link is the sign-in plugin's confirm screen for one ticket, and the link is not in the message
   */
  test("a caller with no credential gets a sign-in link", async () => {
    server = oauthRemote(URL_);
    const service = await start(new MemoryCredentialStore());
    const alice = person("alice", "alice@acme.test");
    const error = await call(service, alice).catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ rc: "AI2005" });
    const link = consentUrlOf(error)!;
    expect(link.startsWith(`${ORIGIN}/sign-in/connect?ticket=`)).toBe(true);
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
   * @preconditions Alice confirms her own ticket and consents at the vendor
   * @expectedResult The confirm screen is told what it connects; the grant is stored under Alice's owner key with the vendor account's name; her next call reaches the remote with the token issued to her
   */
  test("signing in stores the caller's own grant and the call uses it", async () => {
    server = oauthRemote(URL_);
    const store = new MemoryCredentialStore();
    const service = await start(store);
    const alice = person("alice", "alice@acme.test");
    const link = await signInLink(service, alice);
    expect(await source().describe(ALICE, ticketOf(link))).toEqual({
      serverId: "drive",
      method: "oauth",
      holder: { issuer: IDP, subject: "alice", email: "alice@acme.test" },
      via: [],
      anyAccount: true,
    });
    expect(
      await signIn(service, link, ALICE, { email: "alice@acme.test" }),
    ).toBe("connected");
    const held = await store.get(callerCredentialOwner("mcp:drive", alice));
    expect(held?.value).toMatchObject({ account: "alice@acme.test" });
    await call(service, alice);
    expect(server.accountOf(server.bearers.at(-1)!)).toEqual({
      email: "alice@acme.test",
    });
    expect(events.map((each) => each.event)).toContain(
      "plugin:mcp:grant:stored",
    );
  });

  /**
   * @case A view is read on the caller's own credential, as a call is
   * @preconditions A per-caller client; Alice reads the remote's view before and after she signs in
   * @expectedResult Before: AI2005 with a sign-in link bound to Alice and no other caller. After: the view's HTML, read over HTTP with the token issued to her
   */
  test("a view read uses the caller's own credential", async () => {
    server = oauthRemote(URL_);
    const service = await start(new MemoryCredentialStore());
    const alice = person("alice", "alice@acme.test");
    const bob = person("bob", "bob@acme.test");
    const read = () =>
      readRemoteResource(service, "drive", REMOTE_VIEW_URI, {
        principal: alice,
        authority: authorityOf(t!.ctx),
      });

    const refused = await read().catch((thrown: unknown) => thrown);
    expect(refused).toMatchObject({ rc: "AI2005" });
    const link = consentFor(refused, alice)?.url;
    expect(link?.startsWith(`${ORIGIN}/sign-in/connect?ticket=`)).toBe(true);
    expect(consentFor(refused, bob)).toBeUndefined();

    expect(
      await signIn(service, link!, ALICE, { email: "alice@acme.test" }),
    ).toBe("connected");
    const view = await read();
    expect(view.contents).toEqual([
      expect.objectContaining({
        uri: REMOTE_VIEW_URI,
        text: REMOTE_VIEW_HTML,
      }),
    ]);
    expect(server.accountOf(server.bearers.at(-1)!)).toEqual({
      email: "alice@acme.test",
    });
  });

  /**
   * @case A sign-in link is forwarded to someone else
   * @preconditions Alice's link is opened by Bob, who is signed in to the gateway as himself
   * @expectedResult Bob is told the ticket is not his and can start nothing; nothing is stored; Alice can still use her ticket afterwards
   */
  test("a forwarded link connects nothing, and stays usable for its owner", async () => {
    server = oauthRemote(URL_);
    const store = new MemoryCredentialStore();
    const service = await start(store);
    const link = await signInLink(service, person("alice", "alice@acme.test"));
    expect(await source().describe(BOB, ticketOf(link))).toEqual({
      status: "not-you",
    });
    expect(await source().begin(BOB, ticketOf(link))).toEqual({
      status: "not-you",
    });
    expect(await store.list()).toEqual([]);
    expect(events.at(-1)).toMatchObject({
      event: "plugin:mcp:grant:refused",
      details: { reason: "other-person" },
    });
    expect(
      await signIn(service, link, ALICE, { email: "alice@acme.test" }),
    ).toBe("connected");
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
    await signIn(service, await signInLink(service, alice), ALICE, {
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
   * @case A vendor account unrelated to the gateway login, with no account rule
   * @preconditions connect() with no account option; Alice consents with a private vendor account
   * @expectedResult The grant is stored, and the row on her connections screen names the account that was connected
   */
  test("by default any vendor account is kept and the row names it", async () => {
    server = oauthRemote(URL_);
    const store = new MemoryCredentialStore();
    const service = await start(store);
    const alice = person("alice", "alice@acme.test");
    expect(
      await signIn(service, await signInLink(service, alice), ALICE, {
        email: "alice@home.test",
      }),
    ).toBe("connected");
    expect(await source().list(ALICE)).toEqual([
      {
        id: expect.any(String),
        serverId: "drive",
        method: "oauth",
        connected: true,
        holder: expect.objectContaining({ issuer: IDP, subject: "alice" }),
        via: [],
        account: "alice@home.test",
        scopes: ["drive"],
      },
    ]);
    await call(service, alice);
  });

  /**
   * @case The vendor account's name survives a token refresh
   * @preconditions Alice signed in; her access token then expires and the next call refreshes it
   * @expectedResult The refreshed credential still carries the account name
   */
  test("a refresh keeps the connected account's name", async () => {
    server = oauthRemote(URL_);
    const store = new MemoryCredentialStore();
    const service = await start(store);
    const alice = person("alice", "alice@acme.test");
    await signIn(service, await signInLink(service, alice), ALICE, {
      email: "alice@home.test",
    });
    await call(service, alice);
    server.expireAccess();
    await call(service, alice);
    const held = await store.get(callerCredentialOwner("mcp:drive", alice));
    expect(held?.version).toBeGreaterThan(1);
    expect(held?.value).toMatchObject({ account: "alice@home.test" });
  });

  /**
   * @case A client that opts in to the email rule
   * @preconditions account: sameEmail(); Alice's link is completed with Bob's vendor account, then with her own unverified email
   * @expectedResult Both end as wrong-account with nothing stored, a refused event names the account rule, and the confirm screen was told an account rule applies
   */
  test("an opted-in account rule refuses another or unverified account", async () => {
    server = oauthRemote(URL_);
    const store = new MemoryCredentialStore();
    const service = await start(store, { account: sameEmail() });
    const alice = person("alice", "alice@acme.test");
    const link = await signInLink(service, alice);
    expect(await source().describe(ALICE, ticketOf(link))).toMatchObject({
      anyAccount: false,
    });
    expect(await signIn(service, link, ALICE, { email: "bob@acme.test" })).toBe(
      "wrong-account",
    );
    expect(events.at(-1)).toMatchObject({
      event: "plugin:mcp:grant:refused",
      details: { reason: "account" },
    });
    expect(
      await signIn(service, await signInLink(service, alice), ALICE, {
        email: "alice@acme.test",
        verified: false,
      }),
    ).toBe("wrong-account");
    expect(await store.list()).toEqual([]);
  });

  /**
   * @case A custom account rule reading the vendor's API, as GitHub needs
   * @preconditions The rule compares GET /user's login with the caller's subject; accountName reads the same login
   * @expectedResult The matching login is stored under its login as the account name, a different one is refused
   */
  test("an account rule can read the vendor's API with the new token", async () => {
    server = oauthRemote(URL_);
    const store = new MemoryCredentialStore();
    const login = async (upstream: {
      json(url: string): Promise<unknown>;
    }): Promise<string | undefined> => {
      const me = (await upstream.json("https://as.test/user")) as {
        login?: unknown;
      };
      return typeof me.login === "string" ? me.login : undefined;
    };
    const service = await start(store, {
      account: async (caller, upstream) =>
        (await login(upstream)) === caller.subject,
      accountName: login,
    });
    const alice = person("alice", "alice@acme.test");
    expect(
      await signIn(service, await signInLink(service, alice), ALICE, {
        login: "mallory",
      }),
    ).toBe("wrong-account");
    expect(
      await signIn(service, await signInLink(service, alice), ALICE, {
        login: "alice",
      }),
    ).toBe("connected");
    const [listed] = await store.list();
    expect((await store.get(listed!.owner))?.value).toMatchObject({
      account: "alice",
    });
  });

  /**
   * @case The vendor's redirect arrives in another browser
   * @preconditions The cookie set when the sign-in began is replaced; then the right browser returns
   * @expectedResult The other browser is told not-you and stores nothing; the browser that began still completes
   */
  test("a return without the starting browser's cookie is refused", async () => {
    server = oauthRemote(URL_);
    const store = new MemoryCredentialStore();
    const service = await start(store);
    const alice = person("alice", "alice@acme.test");
    browser = ALICE;
    const started = await begin(await signInLink(service, alice), ALICE);
    const callback = new URL(
      started.authorize.searchParams.get("redirect_uri")!,
    );
    callback.search = server
      .consent(started.authorize, { email: "alice@acme.test" })
      .toString();
    const forged = (await service.grants!.handle(
      new Request(callback, { headers: { cookie: "rc-connect=forged" } }),
    ))!;
    expect(
      new URL(forged.headers.get("location")!).searchParams.get("status"),
    ).toBe("not-you");
    expect(await store.list()).toEqual([]);
    const own = (await service.grants!.handle(
      new Request(callback, { headers: { cookie: started.cookie } }),
    ))!;
    expect(
      new URL(own.headers.get("location")!).searchParams.get("status"),
    ).toBe("connected");
  });

  /**
   * @case Who the browser is when the vendor sends it back
   * @preconditions Alice begins; on return the browser is signed in as nobody, then (a second sign-in) as Bob
   * @expectedResult A lapsed gateway sign-in still stores Alice's grant; a browser that is now Bob's stores nothing and is told not-you
   */
  test("the return leg refuses only another person", async () => {
    server = oauthRemote(URL_);
    const store = new MemoryCredentialStore();
    const service = await start(store);
    const alice = person("alice", "alice@acme.test");
    const lapsed = await begin(await signInLink(service, alice), ALICE);
    browser = undefined;
    expect(await comeBack(service, lapsed, { email: "alice@acme.test" })).toBe(
      "connected",
    );
    await source().disconnect(ALICE, (await source().list(ALICE))[0]!.id);
    expect(await store.list()).toEqual([]);

    const swapped = await begin(await signInLink(service, alice), ALICE);
    browser = BOB;
    expect(await comeBack(service, swapped, { email: "alice@acme.test" })).toBe(
      "not-you",
    );
    expect(await store.list()).toEqual([]);
  });

  /**
   * @case Alice disconnects from a vendor that offers RFC 7009 revocation
   * @preconditions The vendor advertises a revocation endpoint and answers 200
   * @expectedResult Her grant is removed locally and her refresh token is revoked at the vendor, presented by the client it was issued to
   */
  test("a disconnect revokes the grant at the vendor", async () => {
    server = oauthRemote(URL_, undefined, undefined, { revocation: 200 });
    const store = new MemoryCredentialStore();
    const service = await start(store);
    const alice = person("alice", "alice@acme.test");
    await signIn(service, await signInLink(service, alice), ALICE, {
      email: "alice@acme.test",
    });
    events = [];
    await source().disconnect(ALICE, (await source().list(ALICE))[0]!.id);
    expect(await store.list()).toEqual([]);
    expect(server.revocations).toHaveLength(1);
    const { form } = server.revocations[0]!;
    expect(form.get("token")).toStartWith("refresh-");
    expect(form.get("token_type_hint")).toBe("refresh_token");
    expect(form.get("client_id")).not.toBeNull();
    expect(events.map((each) => each.event)).toEqual(["plugin:mcp:grant:lost"]);
  });

  /**
   * @case The vendor's revocation endpoint fails, and a vendor without one
   * @preconditions One vendor answers revocation with 503; another advertises no endpoint
   * @expectedResult Both disconnects remove the grant; the failure is reported as grant:unrevoked with the status and no token, the vendor without an endpoint gets no call and no event
   */
  test("a failed or unsupported revocation still disconnects", async () => {
    server = oauthRemote(URL_, undefined, undefined, { revocation: 503 });
    const store = new MemoryCredentialStore();
    const service = await start(store);
    const alice = person("alice", "alice@acme.test");
    await signIn(service, await signInLink(service, alice), ALICE, {
      email: "alice@acme.test",
    });
    events = [];
    expect(
      await source().disconnect(ALICE, (await source().list(ALICE))[0]!.id),
    ).toBe(true);
    expect(await store.list()).toEqual([]);
    expect(events.map((each) => each.event)).toEqual([
      "plugin:mcp:grant:lost",
      "plugin:mcp:grant:unrevoked",
    ]);
    expect(events[1]!.details).toMatchObject({ reason: "503" });
    expect(JSON.stringify(events[1]!.details)).not.toContain("refresh-");

    await t!.stop();
    t = undefined;
    server.restore();
    server = oauthRemote(URL_);
    const plain = new MemoryCredentialStore();
    const again = await start(plain);
    sources = sources.slice(-1);
    await signIn(again, await signInLink(again, alice), ALICE, {
      email: "alice@acme.test",
    });
    events = [];
    await source().disconnect(ALICE, (await source().list(ALICE))[0]!.id);
    expect(await plain.list()).toEqual([]);
    expect(server.requested.some((url) => url.endsWith("/revoke"))).toBe(false);
    expect(events.map((each) => each.event)).toEqual(["plugin:mcp:grant:lost"]);
  });

  /**
   * @case A ticket is used twice
   * @preconditions Alice completed the sign-in; then a fresh ticket is confirmed twice at once
   * @expectedResult The spent ticket is expired; of two confirms of one ticket exactly one starts a sign-in
   */
  test("a ticket works once", async () => {
    server = oauthRemote(URL_);
    const service = await start(new MemoryCredentialStore());
    const alice = person("alice", "alice@acme.test");
    const link = await signInLink(service, alice);
    await signIn(service, link, ALICE, { email: "alice@acme.test" });
    expect(await source().describe(ALICE, ticketOf(link))).toEqual({
      status: "expired",
    });
    expect(await source().begin(ALICE, ticketOf(link))).toEqual({
      status: "expired",
    });

    await source().disconnect(ALICE, (await source().list(ALICE))[0]!.id);
    const again = ticketOf(await signInLink(service, alice));
    const both = await Promise.all([
      source().begin(ALICE, again),
      source().begin(ALICE, again),
    ]);
    expect(both.filter((each) => "location" in each)).toHaveLength(1);
    expect(both.filter((each) => "status" in each)).toEqual([
      { status: "expired" },
    ]);
  });

  /**
   * @case The gateway's only browser address
   * @preconditions A per-caller client with a sign-in plugin
   * @expectedResult The vendor's return address answers GET only, and no other address under the mount is the gateway's
   */
  test("serves nothing to a browser but the vendor's return address", async () => {
    server = oauthRemote(URL_);
    const service = await start(new MemoryCredentialStore());
    const grants = service.grants!;
    const posted = await grants.handle(
      new Request(`${GATEWAY}/connect/callback`, { method: "POST" }),
    );
    expect(posted?.status).toBe(405);
    for (const path of ["/connect", "/connect/disconnect", "/connect/start"]) {
      expect(
        await grants.handle(new Request(`${GATEWAY}${path}?flow=x`)),
      ).toBeUndefined();
    }
    const stray = (await grants.handle(
      new Request(`${GATEWAY}/connect/callback?state=nope&code=x`),
    ))!;
    expect(stray.status).toBe(303);
    expect(stray.headers.get("location")).toBe(
      `${ORIGIN}/sign-in/result?status=expired`,
    );
  });

  /**
   * @case Two sign-ins are open in one browser at once
   * @preconditions Alice's and Bob's tickets are both begun, so the browser holds both cookies; each return carries both, with the gateway sign-in lapsed
   * @expectedResult Both sign-ins complete: one does not overwrite the other's cookie
   */
  test("two sign-ins in one browser do not collide", async () => {
    server = oauthRemote(URL_);
    const service = await start(new MemoryCredentialStore());
    const alice = await begin(
      await signInLink(service, person("alice", "alice@acme.test")),
      ALICE,
    );
    const bob = await begin(
      await signInLink(service, person("bob", "bob@acme.test")),
      BOB,
    );
    expect(alice.cookie.split("=")[0]).not.toBe(bob.cookie.split("=")[0]);
    const jar = `${alice.cookie}; ${bob.cookie}`;
    browser = undefined;
    expect(
      await comeBack(service, alice, { email: "alice@acme.test" }, jar),
    ).toBe("connected");
    expect(await comeBack(service, bob, { email: "bob@acme.test" }, jar)).toBe(
      "connected",
    );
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
    expect(mine?.message).toContain(`${ORIGIN}/sign-in/connect?ticket=`);
    expect(events[0]!.details).toMatchObject({ correlationId: "corr-1" });
    const nobody = await run(undefined);
    expect(nobody?.rc).toBe("AI2005");
    expect(nobody?.message).not.toContain("/sign-in/connect");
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
    await signIn(service, await signInLink(service, alice), ALICE, {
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
   * @case An agent acting for a person holds its own grant, which that person connects
   * @preconditions Alice signed in herself; an agent calls on her behalf and gets a ticket
   * @expectedResult The agent's call needs its own sign-in; Alice sees the row with the agent it is used through and may connect it, Bob may not; once she does, the agent's call goes through
   */
  test("an agent acting for a person needs its own grant, which she connects", async () => {
    server = oauthRemote(URL_);
    const service = await start(new MemoryCredentialStore());
    const alice = person("alice", "alice@acme.test");
    await signIn(service, await signInLink(service, alice), ALICE, {
      email: "alice@acme.test",
    });
    const agent = person("agent-1", "agent-1@agents.acme.test");
    const delegated = authorityOf(t!.ctx).brand({ ...alice, actor: agent });
    const link = await signInLink(service, delegated);
    expect(await source().describe(BOB, ticketOf(link))).toEqual({
      status: "not-you",
    });
    const rows = await source().list(ALICE);
    expect(
      rows.map((row) => [row.connected, row.via.map((hop) => hop.subject)]),
    ).toEqual([
      [true, []],
      [false, ["agent-1"]],
    ]);
    expect(await source().list(BOB)).toEqual([
      expect.objectContaining({ connected: false, via: [] }),
    ]);
    expect(
      await signIn(service, link, ALICE, { email: "alice@acme.test" }),
    ).toBe("connected");
    await call(service, delegated);
  });

  /**
   * @case A mayConnect rule that never answers
   * @preconditions The agent calls as itself; mayConnect never settles; timers are faked after the ticket exists
   * @expectedResult Once the rule time has passed, Carol's confirm screen answers not-you instead of waiting on the rule
   */
  test("a rule that never answers counts as a refusal", async () => {
    server = oauthRemote(URL_);
    const service = await start(new MemoryCredentialStore(), {
      mayConnect: () => new Promise<boolean>(() => undefined),
    });
    const link = await signInLink(
      service,
      person("agent-1", "agent-1@agents.acme.test"),
    );
    const clock = FakeTimers.install({
      toFake: ["setTimeout", "clearTimeout"],
    });
    try {
      const answer = source().describe(
        { issuer: IDP, subject: "carol" },
        ticketOf(link),
      );
      await clock.tickAsync(15_000);
      expect(await answer).toEqual({ status: "not-you" });
    } finally {
      clock.uninstall();
    }
  });

  /**
   * @case An account rule that never answers on the vendor's return
   * @preconditions account never settles; Alice confirmed her ticket and consented at the vendor; timers are faked before the return
   * @expectedResult Once the rule time has passed the return ends as wrong-account and nothing is stored
   */
  test("an account rule that never answers refuses the sign-in", async () => {
    server = oauthRemote(URL_);
    const store = new MemoryCredentialStore();
    const service = await start(store, {
      account: () => new Promise<boolean>(() => undefined),
    });
    const link = await signInLink(service, person("alice", "alice@acme.test"));
    browser = ALICE;
    const started = await begin(link, ALICE);
    const clock = FakeTimers.install({
      toFake: ["setTimeout", "clearTimeout"],
    });
    try {
      const status = comeBack(service, started, { email: "alice@acme.test" });
      await clock.tickAsync(15_000);
      expect(await status).toBe("wrong-account");
    } finally {
      clock.uninstall();
    }
    expect(await store.list()).toEqual([]);
  });

  /**
   * @case A strict sameEmail rule from the connections screen
   * @preconditions account: sameEmail({ strict: true }); Alice has never called; the sign-in plugin says her email is verified, or does not say so
   * @expectedResult Her own row connects with her verified vendor account when the plugin says verified, and is refused as wrong-account when it does not
   */
  test("a strict sameEmail rule works from the screen", async () => {
    server = oauthRemote(URL_);
    await start(new MemoryCredentialStore(), {
      account: sameEmail({ strict: true }),
    });
    const service = t!.ctx.lookup(MCP)!;
    const unverified = ALICE;
    const verified: McpBrowserPerson = { ...ALICE, emailVerified: true };
    for (const [as, status] of [
      [unverified, "wrong-account"],
      [verified, "connected"],
    ] as const) {
      const row = (await source().list(as))[0]!;
      const ticket = await source().ticket(as, row.id);
      expect(
        await signIn(service, `${ORIGIN}/?ticket=${ticket}`, as, {
          email: "alice@acme.test",
        }),
      ).toBe(status);
    }
  });

  /**
   * @case Reconnecting an agent's grant for its person from the screen, under a strict sameEmail rule
   * @preconditions account: sameEmail({ strict: true }); an agent acting for Alice holds a grant; the row is read back from the store, where the owner key keeps issuer and subject only
   * @expectedResult The holder is Alice as the sign-in plugin proved her, so her verified vendor account reconnects the row
   */
  test("a stored row of the person's own is reconnected as that person", async () => {
    server = oauthRemote(URL_);
    const service = await start(new MemoryCredentialStore(), {
      account: sameEmail({ strict: true }),
    });
    const alice = authorityOf(t!.ctx).mint({
      scheme: "test",
      subject: "alice",
      issuer: IDP,
      email: "alice@acme.test",
      claims: { email_verified: true },
    });
    const agent = person("agent-1", "agent-1@agents.acme.test");
    const delegated = authorityOf(t!.ctx).brand({ ...alice, actor: agent });
    const verified: McpBrowserPerson = { ...ALICE, emailVerified: true };
    expect(
      await signIn(service, await signInLink(service, delegated), verified, {
        email: "alice@acme.test",
      }),
    ).toBe("connected");
    const row = (await source().list(verified)).find(
      (each) => each.via.length === 1,
    )!;
    expect(row.connected).toBe(true);
    const ticket = await source().ticket(verified, row.id);
    expect(
      await signIn(service, `${ORIGIN}/?ticket=${ticket}`, verified, {
        email: "alice@acme.test",
      }),
    ).toBe("connected");
  });

  /**
   * @case A grant lost during a call, with an owner function
   * @preconditions owner is a function that counts its runs; Alice signed in; her tokens then expire and her refresh token is revoked
   * @expectedResult The failing call is AI2005 with a link, and the owner function ran once for it
   */
  test("losing a grant during a call asks the owner function once", async () => {
    server = oauthRemote(URL_);
    let runs = 0;
    const service = await start(new MemoryCredentialStore(), {
      owner: (caller) => {
        runs++;
        return caller;
      },
    });
    const alice = person("alice", "alice@acme.test");
    await signIn(service, await signInLink(service, alice), ALICE, {
      email: "alice@acme.test",
    });
    await call(service, alice);
    server.expireAccess();
    server.revokeRefresh();
    runs = 0;
    const error = await call(service, alice).catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ rc: "AI2005" });
    expect(consentUrlOf(error)).toBeDefined();
    expect(runs).toBe(1);
  });

  /**
   * @case The connections screen reads only the asking person's records
   * @preconditions Alice and Bob are connected; an agent acting for Alice holds its own grant; the client has no mayConnect rule; the store records what is listed and read
   * @expectedResult Alice's screen shows her own row and the agent's, both connected; every listing is limited to her, and no value of Bob's is read
   */
  test("the screen reads only the asking person's records", async () => {
    server = oauthRemote(URL_);
    const inner = new MemoryCredentialStore();
    const listed: Array<string | undefined> = [];
    const read: string[] = [];
    const store: CredentialStore = {
      get: (owner) => {
        read.push(owner);
        return inner.get(owner);
      },
      put: (owner, value, options) => inner.put(owner, value, options),
      delete: (owner, options) => inner.delete(owner, options),
      list: (options) => {
        listed.push(options?.prefix);
        return inner.list(options);
      },
      close: () => inner.close(),
    };
    const service = await start(store);
    const alice = person("alice", "alice@acme.test");
    const bob = person("bob", "bob@acme.test");
    await signIn(service, await signInLink(service, alice), ALICE, {
      email: "alice@acme.test",
    });
    await signIn(service, await signInLink(service, bob), BOB, {
      email: "bob@acme.test",
    });
    const delegated = authorityOf(t!.ctx).brand({
      ...alice,
      actor: person("agent-1", "agent-1@agents.acme.test"),
    });
    await signIn(service, await signInLink(service, delegated), ALICE, {
      email: "alice@acme.test",
    });
    listed.length = 0;
    read.length = 0;
    const rows = await source().list(ALICE);
    expect(
      rows.map((row) => [row.connected, row.via.map((hop) => hop.subject)]),
    ).toEqual([
      [true, []],
      [true, ["agent-1"]],
    ]);
    expect(listed).toEqual([
      callerCredentialPrefix("mcp:drive", { issuer: IDP, subject: "alice" }),
    ]);
    expect(read.some((owner) => owner.includes('"bob"'))).toBe(false);
  });

  /**
   * @case An agent that calls as itself with its own vendor account
   * @preconditions The agent is the caller; mayConnect admits a person with the role "admin"
   * @expectedResult Alice, without the role, cannot use the agent's ticket and does not see its row; Carol, an admin, sees the row, connects it, and can disconnect it
   */
  test("mayConnect lets an admitted person connect an agent's own account", async () => {
    server = oauthRemote(URL_);
    const store = new MemoryCredentialStore();
    const service = await start(store, {
      mayConnect: (who) => who.roles?.includes("admin") === true,
    });
    const agent = person("agent-1", "agent-1@agents.acme.test");
    const link = await signInLink(service, agent);
    expect(await source().describe(ALICE, ticketOf(link))).toEqual({
      status: "not-you",
    });
    expect(
      (await source().list(ALICE)).map((row) => row.holder.subject),
    ).toEqual(["alice"]);
    const carol: McpBrowserPerson = {
      issuer: IDP,
      subject: "carol",
      roles: ["admin"],
    };
    const pending = (await source().list(carol)).find(
      (row) => row.holder.subject === "agent-1",
    );
    expect(pending).toMatchObject({ connected: false, via: [] });
    expect(await source().ticket(carol, pending!.id)).toBe(ticketOf(link));
    expect(
      await signIn(service, link, carol, { email: "bot@vendor.test" }),
    ).toBe("connected");
    await call(service, agent);
    const row = (await source().list(carol)).find(
      (each) => each.holder.subject === "agent-1",
    );
    expect(row).toMatchObject({ connected: true, account: "bot@vendor.test" });
    expect(await source().disconnect(ALICE, row!.id)).toBe(false);
    expect(await source().disconnect(carol, row!.id)).toBe(true);
    await expect(call(service, agent)).rejects.toMatchObject({ rc: "AI2005" });
  });

  /**
   * @case A person connects and disconnects from their connections screen, with no failed call first
   * @preconditions Alice has never called the client
   * @expectedResult Her row is listed as not connected; its ticket starts a sign-in; after it the row is connected; disconnect removes the stored grant, emits a lost event, and a second disconnect removes nothing
   */
  test("a row can be connected and disconnected from the screen", async () => {
    server = oauthRemote(URL_);
    const store = new MemoryCredentialStore();
    const service = await start(store);
    const [row] = await source().list(ALICE);
    expect(row).toMatchObject({ serverId: "drive", connected: false });
    expect(await source().ticket(ALICE, "no-such-row")).toBeUndefined();
    const ticket = (await source().ticket(ALICE, row!.id))!;
    browser = ALICE;
    const started = await source().begin(ALICE, ticket);
    if (!("location" in started)) throw new Error(started.status);
    expect(
      await comeBack(
        service,
        {
          authorize: started.location,
          cookie: started.setCookie.split(";")[0]!,
        },
        { email: "alice@acme.test" },
      ),
    ).toBe("connected");
    const [connected] = await source().list(ALICE);
    expect(connected).toMatchObject({ id: row!.id, connected: true });
    expect(await source().disconnect(BOB, row!.id)).toBe(false);
    expect(await source().disconnect(ALICE, row!.id)).toBe(true);
    expect(await store.list()).toEqual([]);
    expect(events.at(-1)).toMatchObject({
      event: "plugin:mcp:grant:lost",
      details: { reason: "signed-out" },
    });
    expect(await source().disconnect(ALICE, row!.id)).toBe(false);
  });

  /**
   * @case A sign-in started before a disconnect comes back after it
   * @preconditions Alice is connected, starts a second sign-in from her screen, and disconnects while at the vendor
   * @expectedResult The vendor's return finds no sign-in under way and nothing is stored
   */
  test("a disconnect ends the sign-ins under way for that account", async () => {
    server = oauthRemote(URL_);
    const store = new MemoryCredentialStore();
    const service = await start(store);
    const [row] = await source().list(ALICE);
    browser = ALICE;
    const first = await source().begin(
      ALICE,
      (await source().ticket(ALICE, row!.id))!,
    );
    if (!("location" in first)) throw new Error(first.status);
    await comeBack(
      service,
      { authorize: first.location, cookie: first.setCookie.split(";")[0]! },
      { email: "alice@acme.test" },
    );
    const second = await source().begin(
      ALICE,
      (await source().ticket(ALICE, row!.id))!,
    );
    if (!("location" in second)) throw new Error(second.status);
    expect(await source().disconnect(ALICE, row!.id)).toBe(true);
    expect(
      await comeBack(
        service,
        { authorize: second.location, cookie: second.setCookie.split(";")[0]! },
        { email: "alice@acme.test" },
      ),
    ).toBe("expired");
    expect(await store.list()).toEqual([]);
  });

  /**
   * @case A disconnect lands while the vendor's return is being answered
   * @preconditions Alice is connected and signs in again; her row is disconnected while the return reads the account's name
   * @expectedResult The return stores nothing and reports no connection
   */
  test("a disconnect during the vendor's return wins over it", async () => {
    server = oauthRemote(URL_);
    const store = new MemoryCredentialStore();
    const during: { run?: () => Promise<unknown> } = {};
    const service = await start(store, {
      accountName: async () => {
        await during.run?.();
        return "alice";
      },
    });
    const alice = person("alice", "alice@acme.test");
    expect(
      await signIn(service, await signInLink(service, alice), ALICE, {
        email: "alice@acme.test",
      }),
    ).toBe("connected");
    const [row] = await source().list(ALICE);
    const again = await source().begin(
      ALICE,
      (await source().ticket(ALICE, row!.id))!,
    );
    if (!("location" in again)) throw new Error(again.status);
    during.run = () => source().disconnect(ALICE, row!.id);
    expect(
      await comeBack(
        service,
        { authorize: again.location, cookie: again.setCookie.split(";")[0]! },
        { email: "alice@acme.test" },
      ),
    ).toBe("expired");
    expect(await store.list()).toEqual([]);
  });

  /**
   * @case A caller's grant is revoked at the vendor
   * @preconditions Alice signed in; every token then expires and every refresh token is revoked
   * @expectedResult Alice's call is AI2005 with a new link and a lost event; the client stays enabled for everyone
   */
  test("a revoked grant asks only that caller to sign in again", async () => {
    server = oauthRemote(URL_);
    const service = await start(new MemoryCredentialStore());
    const alice = person("alice", "alice@acme.test");
    await signIn(service, await signInLink(service, alice), ALICE, {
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
   * @case The call is retried while the person is at the vendor
   * @preconditions Alice confirmed her ticket and is at the vendor; her client then repeats the call
   * @expectedResult The repeat is handed a new ticket, and the sign-in already under way still connects her
   */
  test("a retried call does not end a sign-in under way", async () => {
    server = oauthRemote(URL_);
    const store = new MemoryCredentialStore();
    const service = await start(store);
    const alice = person("alice", "alice@acme.test");
    const link = await signInLink(service, alice);
    browser = ALICE;
    const started = await begin(link, ALICE);

    const retried = await signInLink(service, alice);
    expect(ticketOf(retried)).not.toBe(ticketOf(link));

    expect(await comeBack(service, started, { email: "alice@acme.test" })).toBe(
      "connected",
    );
    expect(await store.list()).toHaveLength(1);
    await call(service, alice);
  });

  /**
   * @case A stored grant that cannot be renewed stops working
   * @preconditions Alice's stored credential holds no refresh token, as from a vendor that issues none; its access token then expires
   * @expectedResult The dead credential is removed, and Alice's call is AI2005 with a new link
   */
  test("a grant with no refresh token asks the caller to sign in again once it is refused", async () => {
    server = oauthRemote(URL_);
    const store = new MemoryCredentialStore();
    const service = await start(store);
    const alice = person("alice", "alice@acme.test");
    await signIn(service, await signInLink(service, alice), ALICE, {
      email: "alice@acme.test",
    });
    const [listed] = await store.list();
    const held = await store.get(listed!.owner);
    const value = structuredClone(held!.value) as {
      tokens: Record<string, unknown>;
    };
    delete value.tokens["refresh_token"];
    await store.put(listed!.owner, value, { ifVersion: held!.version });
    server.expireAccess();

    await call(service, alice).catch(() => undefined);
    expect(await store.list()).toEqual([]);
    const error = await call(service, alice).catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ rc: "AI2005" });
    expect(consentUrlOf(error)).toBeDefined();
    expect(service.disabledClients.has("drive")).toBe(false);
  });

  /**
   * @case The sign-in plugin cannot say who the browser is on the return
   * @preconditions Alice began a sign-in; identify() then throws when the vendor sends her back
   * @expectedResult The return still answers a redirect, and her grant is stored: the cookie is the binding
   */
  test("a sign-in plugin that fails on the return does not lose the grant", async () => {
    server = oauthRemote(URL_);
    const store = new MemoryCredentialStore();
    const service = await start(store);
    const alice = person("alice", "alice@acme.test");
    browser = ALICE;
    const started = await begin(await signInLink(service, alice), ALICE);
    browserDown = true;
    expect(await comeBack(service, started, { email: "alice@acme.test" })).toBe(
      "connected",
    );
    expect(await store.list()).toHaveLength(1);
  });

  /**
   * @case One caller starts sign-in after sign-in
   * @preconditions Bob is at the vendor; Mallory then begins ten sign-ins of her own
   * @expectedResult Mallory's repeats replace only her own sign-ins, and Bob's return connects him
   */
  test("one caller's repeated sign-ins do not end another person's", async () => {
    server = oauthRemote(URL_);
    const store = new MemoryCredentialStore();
    const service = await start(store);
    const bob = await begin(
      await signInLink(service, person("bob", "bob@acme.test")),
      BOB,
    );
    const mallory = person("mallory", "mallory@acme.test");
    const asMallory: McpBrowserPerson = { issuer: IDP, subject: "mallory" };
    const hers: Array<{ authorize: URL; cookie: string }> = [];
    for (let round = 0; round < 10; round++) {
      hers.push(await begin(await signInLink(service, mallory), asMallory));
    }
    browser = asMallory;
    expect(
      await comeBack(service, hers[0]!, { email: "mallory@acme.test" }),
    ).toBe("expired");

    browser = BOB;
    expect(await comeBack(service, bob, { email: "bob@acme.test" })).toBe(
      "connected",
    );
  });

  /**
   * @case A refresh lands after the account was disconnected
   * @preconditions A refresh read the stored credential; the record is then removed, and another call on the same connection reads its tokens before the refresh saves
   * @expectedResult The refreshed tokens are not stored: nothing comes back for the owner
   */
  test("a refresh that began before a disconnect stores nothing after it", async () => {
    const store = new MemoryCredentialStore();
    const owner = "caller:probe";
    const tokens = (n: number) => ({
      access_token: `access-${n}`,
      refresh_token: `refresh-${n}`,
      token_type: "Bearer",
    });
    await store.put(owner, { tokens: tokens(1) }, { ifVersion: null });
    const provider = new StoreOAuthProvider({
      serverId: "drive",
      owner,
      options: { clientId: "app-1" },
      store,
    });
    await provider.tokens({});
    await store.delete(owner);
    await provider.tokens();
    await provider.saveTokens(tokens(2));
    expect(await store.get(owner)).toBeUndefined();

    const next = await store.put(
      owner,
      { tokens: tokens(3), account: "new@vendor.test" },
      { ifVersion: null },
    );
    expect(next.written).toBe(true);
    await provider.saveTokens(tokens(4));
    expect((await store.get(owner))?.value).toMatchObject({
      account: "new@vendor.test",
      tokens: { access_token: "access-3" },
    });
  });

  /**
   * @case A sign-in link reaches a caller it was not made for
   * @preconditions Alice's call failed with AI2005 and its link
   * @expectedResult The link is read for Alice and for no other caller, the unauthenticated one included
   */
  test("a sign-in link is handed only to the caller it was made for", async () => {
    server = oauthRemote(URL_);
    const service = await start(new MemoryCredentialStore());
    const alice = person("alice", "alice@acme.test");
    const error = await call(service, alice).catch((thrown: unknown) => thrown);
    expect(consentFor(error, alice)?.url).toBe(consentUrlOf(error));
    expect(consentFor(error, person("bob", "bob@acme.test"))).toBeUndefined();
    expect(consentFor(error, undefined)).toBeUndefined();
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

  /**
   * @case A gateway with no sign-in plugin
   * @preconditions A per-caller client and a shared one; nothing provides the browser identity
   * @expectedResult The gateway starts; the per-caller client is switched off with a reason naming what is missing, and serves no browser address
   */
  test("without a sign-in plugin the per-caller client is switched off", async () => {
    server = oauthRemote(URL_);
    const service = await start(new MemoryCredentialStore(), {}, false);
    expect(service.grants).toBeUndefined();
    expect(service.clients.has("drive")).toBe(false);
    expect(service.disabledClients.get("drive")).toContain(
      "routecraft.ai.mcp.browser-identity",
    );
  });
});

describe("connect() options for per-caller credentials", () => {
  /**
   * @case The default owner
   * @preconditions connect() with no owner
   * @expectedResult "caller", with no account rule and the scopes as given; account: false means the same, and sameEmail() adds openid email
   */
  test("defaults to the caller, with no account rule", () => {
    const auth = connect({
      clientId: "a",
      scopes: ["drive"],
    }) as McpConnectAuth;
    expect(auth.options.owner).toBe("caller");
    expect(auth.options.account).toBeUndefined();
    expect(auth.options.scopes).toEqual(["drive"]);
    const off = connect({ clientId: "a", account: false }) as McpConnectAuth;
    expect(off.options.account).toBeUndefined();
    const checked = connect({
      clientId: "a",
      scopes: ["drive"],
      account: sameEmail(),
    }) as McpConnectAuth;
    expect(checked.options.scopes).toEqual(["drive", "openid", "email"]);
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
   * @preconditions No http transport
   * @expectedResult RC5003 at plugin construction
   */
  test("the plugin refuses a per-caller client it cannot sign callers in for", () => {
    const auth = connect({ clientId: "a" });
    expect(() =>
      mcpPlugin({ clients: { drive: { url: URL_, auth, pins: {} } } }),
    ).toThrow(expect.objectContaining({ rc: "RC5003" }));
  });

  /**
   * @case A per-caller client without pins
   * @preconditions http transport and resource.url; no pins and no lockfile
   * @expectedResult The plugin is built, since the client's tools are listed live
   */
  test("accepts a per-caller client without pins", () => {
    const auth = connect({ clientId: "a" });
    expect(() =>
      mcpPlugin({
        transport: "http",
        resource: { url: GATEWAY },
        clients: { drive: { url: URL_, auth } },
      }),
    ).not.toThrow();
  });

  /**
   * @case The stand-in identity outside a development or test environment
   * @preconditions NODE_ENV is production, then unset
   * @expectedResult Its plugin refuses to bind with RC5003 each time, before it provides anything
   */
  test("fixedBrowserIdentity binds only in development or test", () => {
    const { plugin } = fixedBrowserIdentity({ person: ALICE, origin: ORIGIN });
    const before = process.env["NODE_ENV"];
    try {
      for (const env of ["production", undefined]) {
        if (env === undefined) delete process.env["NODE_ENV"];
        else process.env["NODE_ENV"] = env;
        expect(() => plugin.bind?.({} as never)).toThrow(
          expect.objectContaining({ rc: "RC5003" }),
        );
      }
    } finally {
      if (before === undefined) delete process.env["NODE_ENV"];
      else process.env["NODE_ENV"] = before;
    }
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
  let sources: readonly McpConnectionSource[] = [];

  afterEach(async () => {
    if (t) await t.stop();
    t = undefined;
    server?.restore();
    server = undefined;
    sources = [];
  });

  function source(): McpConnectionSource {
    expect(sources).toHaveLength(1);
    return sources[0]!;
  }

  /** Confirm a ticket as Alice, consent at the vendor, and return. */
  async function signIn(service: McpService, ticket: string): Promise<void> {
    const started = await source().begin(ALICE, ticket);
    if (!("location" in started)) throw new Error(started.status);
    const callback = new URL(
      started.location.searchParams.get("redirect_uri")!,
    );
    callback.search = server!
      .consent(started.location, { email: "alice@acme.test" })
      .toString();
    const done = await service.grants!.handle(
      new Request(callback, {
        headers: { cookie: started.setCookie.split(";")[0]! },
      }),
    );
    expect(done?.headers.get("location")).toBe(
      `${ORIGIN}/sign-in/result?client=drive&status=connected`,
    );
  }

  function token(subject: string, email: string): string {
    return signHs256({
      secret: SECRET,
      claims: { sub: subject, email, iss: ISSUER, aud: AUDIENCE },
    });
  }

  async function start(
    extra: {
      routes?: RouteDefinition[];
      tools?: string[];
      live?: boolean;
      refresh?: number;
    } = {},
  ): Promise<{ port: number; service: McpService }> {
    const identity = fixedBrowserIdentity({
      person: () => ALICE,
      origin: ORIGIN,
    });
    sources = identity.sources;
    const booted = await bootServer((builder) =>
      builder
        .with({
          servers: { default: { host: "127.0.0.1", port: 0 } },
          plugins: [
            identity.plugin,
            credentialsPlugin({ store: new MemoryCredentialStore() }),
            mcpPlugin({
              transport: "http",
              auth: jwt({ secret: SECRET, issuer: ISSUER, audience: AUDIENCE }),
              resource: { url: AUDIENCE },
              ...(extra.live === true ? {} : { lockfile: LOCKFILE }),
              ...(extra.refresh !== undefined
                ? { toolRefreshInterval: extra.refresh }
                : {}),
              ...(extra.tools !== undefined ? { tools: extra.tools } : {}),
              clients: {
                drive: {
                  url: URL_,
                  auth: connect({ clientId: "app-1", scopes: ["drive"] }),
                  ...(extra.live === true ? {} : { pins: {} }),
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
          ...(extra.routes ?? []),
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
   * @expectedResult An input-required result whose URL elicitation points at the sign-in plugin's confirm screen
   */
  test("asks a client that supports URL elicitation to open the sign-in link", async () => {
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
    expect(request?.params.url).toStartWith(
      `${ORIGIN}/sign-in/connect?ticket=`,
    );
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
    expect(result.content[0]!.text).toContain(
      `${ORIGIN}/sign-in/connect?ticket=`,
    );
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
    const link = /(https:\/\/\S+\/sign-in\/connect\?ticket=\S+)/
      .exec(failed.content[0]!.text)![1]!
      .replace(/[.,]$/, "");
    await signIn(service, new URL(link).searchParams.get("ticket")!);

    const second = await callTool(port, inbound);
    expect((second["result"] as { isError?: boolean }).isError).not.toBe(true);
    expect(server.bearers.length).toBeGreaterThan(0);
    expect(server.bearers).not.toContain(inbound);
    for (const bearer of server.bearers) expect(bearer).toStartWith("access-");
  });

  /** The text of the built-in connections tool for a caller. */
  async function connections(port: number, bearer: string): Promise<string> {
    const answer = await callTool(port, bearer, {}, "connections");
    return (answer["result"] as { content: Array<{ text: string }> })
      .content[0]!.text;
  }

  /**
   * @case The connections tool points at the sign-in plugin's screen and reports each client
   * @preconditions A per-caller client; Alice asks the built-in tool before and after connecting from the screen, then after disconnecting there
   * @expectedResult The tool names the connections screen with nothing secret in the address, and reports "not signed in", "signed in", then "not signed in"
   */
  test("the connections tool follows what the screen does", async () => {
    server = oauthRemote(URL_);
    const { port, service } = await start();
    const bearer = token("alice", "alice@acme.test");
    const before = await connections(port, bearer);
    expect(before).toContain("- drive: not signed in");
    expect(before).toContain(`${ORIGIN}/sign-in/connections`);
    expect(before).not.toContain("session=");

    const [row] = await source().list(ALICE);
    await signIn(service, (await source().ticket(ALICE, row!.id))!);
    expect(await connections(port, bearer)).toContain("- drive: signed in");
    expect(
      ((await callTool(port, bearer))["result"] as { isError?: boolean })
        .isError,
    ).not.toBe(true);

    expect(await source().disconnect(ALICE, row!.id)).toBe(true);
    expect(await connections(port, bearer)).toContain("- drive: not signed in");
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

  /** The tool names a mount lists to a caller. */
  async function listed(
    port: number,
    bearer: string,
    path = "/mcp",
  ): Promise<string[]> {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "mcp-protocol-version": "2026-07-28",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${bearer}`,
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
    const body = JSON.parse(rpcBody(await response.text())) as {
      result: { tools: Array<{ name: string }> };
    };
    return body.result.tools.map((tool) => tool.name).sort();
  }

  /**
   * @case A per-caller client without pins lists its tools live
   * @preconditions No pins and no lockfile; Alice lists before and after connecting, then Bob, who never connected, lists
   * @expectedResult Before any credential only the connections tool is listed; after Alice connects her listing carries the vendor's tools, read on her own credential, and the vendor saw no inbound token; Bob, who holds no credential, still sees only the connections tool, never Alice's list
   */
  test("a client without pins lists its tools on the caller's credential", async () => {
    server = oauthRemote(URL_);
    const { port, service } = await start({ live: true });
    const alice = token("alice", "alice@acme.test");
    expect(await listed(port, alice)).toEqual(["connections"]);
    expect(server.bearers).toEqual([]);

    const [row] = await source().list(ALICE);
    await signIn(service, (await source().ticket(ALICE, row!.id))!);
    expect(await listed(port, alice)).toEqual([
      "connections",
      "drive_echo",
      "drive_slow",
    ]);
    expect(server.bearers.length).toBeGreaterThan(0);
    for (const bearer of server.bearers) expect(bearer).toStartWith("access-");

    const bob = token("bob", "bob@acme.test");
    expect(await listed(port, bob)).toEqual(["connections"]);
  });

  /** Counts the live listings of the drive client from now on. */
  function listings(): { count: number } {
    const seen = { count: 0 };
    t!.ctx.on("plugin:mcp:client:drive:tools:listed" as never, () => {
      seen.count++;
    });
    return seen;
  }

  /** Signs Alice in to drive from the connections screen. */
  async function connectAlice(service: McpService): Promise<void> {
    const [row] = await source().list(ALICE);
    await signIn(service, (await source().ticket(ALICE, row!.id))!);
  }

  /**
   * @case Two listings by a connected caller arrive at once before the first live listing
   * @preconditions No pins; Alice holds a credential; nothing listed yet
   * @expectedResult Both see the vendor's tools, and the vendor is listed once
   */
  test("callers listing at once share one live listing", async () => {
    server = oauthRemote(URL_);
    const { port, service } = await start({ live: true });
    await connectAlice(service);
    const seen = listings();
    const alice = token("alice", "alice@acme.test");
    const [first, second] = await Promise.all([
      listed(port, alice),
      listed(port, alice),
    ]);
    expect(first).toContain("drive_echo");
    expect(second).toContain("drive_echo");
    expect(seen.count).toBe(1);
  });

  /**
   * @case toolRefreshInterval is 0 for a live client
   * @preconditions No pins; Alice holds a credential and lists twice
   * @expectedResult The vendor is listed once, and the second listing serves the same tools
   */
  test("with toolRefreshInterval 0 a live client is listed once", async () => {
    server = oauthRemote(URL_);
    const { port, service } = await start({ live: true, refresh: 0 });
    await connectAlice(service);
    const seen = listings();
    const alice = token("alice", "alice@acme.test");
    await listed(port, alice);
    expect(await listed(port, alice)).toContain("drive_echo");
    expect(seen.count).toBe(1);
  });

  /**
   * @case A listing after toolRefreshInterval has passed
   * @preconditions No pins; interval 40 ms; Alice lists, waits past the interval, lists again
   * @expectedResult The second listing answers from the list it has and the vendor is listed again in the background
   */
  test("a live list is refreshed after the interval without holding the caller", async () => {
    server = oauthRemote(URL_);
    const { port, service } = await start({ live: true, refresh: 40 });
    await connectAlice(service);
    const seen = listings();
    const alice = token("alice", "alice@acme.test");
    await listed(port, alice);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(await listed(port, alice)).toContain("drive_echo");
    for (let i = 0; i < 50 && seen.count < 2; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(seen.count).toBe(2);
  });

  /**
   * @case The first live listing fails
   * @preconditions No pins; interval one hour; Alice's access token expired and the vendor's token endpoint answers 503 once
   * @expectedResult The listing still answers with the connections tool; the next listing does not ask the vendor again before the interval
   */
  test("a failed live listing is not retried on every listing", async () => {
    server = oauthRemote(URL_);
    const { port, service } = await start({ live: true, refresh: 3_600_000 });
    await connectAlice(service);
    server.expireAccess();
    server.tokenEndpointDown();
    const alice = token("alice", "alice@acme.test");
    expect(await listed(port, alice)).toEqual(["connections"]);
    const asked = server.tokenRequests.length;
    expect(await listed(port, alice)).toEqual(["connections"]);
    expect(server.tokenRequests.length).toBe(asked);
  });

  /**
   * @case The connections tool is a route the MCP plugin registers
   * @preconditions A per-caller client and no route of the application's named "connections"
   * @expectedResult The context holds a hidden route "connections" registered by the MCP plugin, so the route chain (authorize, throttle, telemetry) applies to it like any tool
   */
  test("the connections tool is a plugin route", async () => {
    server = oauthRemote(URL_);
    await start();
    const route = t!.ctx
      .getRoutes()
      .find((candidate) => candidate.definition.id === "connections");
    expect(route?.definition.registeredBy).toEqual({
      kind: "plugin",
      plugin: "routecraft.ai.mcp",
    });
    expect(route?.definition.visibility).toBe("hidden");
  });

  /**
   * @case An application route named "connections" replaces the built-in tool
   * @preconditions A per-caller client and an application mcp() route with id "connections"
   * @expectedResult The tool is listed once on the root and on the client mount, and a call answers the application's text, not the built-in report
   */
  test("an application route named connections replaces it", async () => {
    server = oauthRemote(URL_);
    const { port } = await start({
      routes: craft()
        .id("connections")
        .description("The application's own connections tool")
        .from(mcp())
        .transform(() => "the application's answer")
        .build(),
    });
    const bearer = token("alice", "alice@acme.test");
    expect(await listed(port, bearer)).toEqual(["connections", "drive_echo"]);
    expect(await listed(port, bearer, "/mcp/drive")).toEqual([
      "connections",
      "echo",
    ]);
    expect(await connections(port, bearer)).toBe("the application's answer");
  });

  /**
   * @case The tools filter hides an application replacement on every mount
   * @preconditions A per-caller client, an application mcp() route with id "connections", and a tools filter naming only the proxied tool
   * @expectedResult Neither the root nor the client mount lists "connections": the filter exempts only the plugin's own tool, so a mount cannot serve what the root hides
   */
  test("the tools filter hides an application replacement", async () => {
    server = oauthRemote(URL_);
    const { port } = await start({
      tools: ["drive_echo"],
      routes: craft()
        .id("connections")
        .description("The application's own connections tool")
        .from(mcp())
        .transform(() => "the application's answer")
        .build(),
    });
    const bearer = token("alice", "alice@acme.test");
    expect(await listed(port, bearer)).toEqual(["drive_echo"]);
    expect(await listed(port, bearer, "/mcp/drive")).toEqual(["echo"]);
  });

  /**
   * @case The tools filter and a client mount still carry the connections tool
   * @preconditions A per-caller client, a tools filter naming only the proxied tool, and a listing on the client's own mount
   * @expectedResult Both the root and the client mount list "connections" beside the proxied tool: it belongs to per-caller sign-in, not to the capabilities the filter selects
   */
  test("the tools filter and a client mount keep the connections tool", async () => {
    server = oauthRemote(URL_);
    const { port } = await start({ tools: ["drive_echo"] });
    const bearer = token("alice", "alice@acme.test");
    expect(await listed(port, bearer)).toEqual(["connections", "drive_echo"]);
    expect(await listed(port, bearer, "/mcp/drive")).toEqual([
      "connections",
      "echo",
    ]);
  });

  /**
   * @case The running server answers a browser only at the vendor's return address
   * @preconditions A per-caller client behind the HTTP door
   * @expectedResult The return address redirects a stray visit to the result screen without a bearer token; no other address under the mount serves a page
   */
  test("the server serves the return address and no page", async () => {
    server = oauthRemote(URL_);
    const { port } = await start();
    const stray = await fetch(
      `http://127.0.0.1:${port}/mcp/connect/callback?state=nope&code=x`,
      { redirect: "manual" },
    );
    expect(stray.status).toBe(303);
    expect(stray.headers.get("location")).toBe(
      `${ORIGIN}/sign-in/result?status=expired`,
    );
    for (const path of ["/mcp/connect?flow=x", "/mcp/connect?session=x"]) {
      const page = await fetch(`http://127.0.0.1:${port}${path}`, {
        redirect: "manual",
      });
      expect(page.status).not.toBe(200);
      expect(page.headers.get("content-type") ?? "").not.toContain("text/html");
    }
  });
});
