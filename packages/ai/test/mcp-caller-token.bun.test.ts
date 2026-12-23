import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import {
  authorityOf,
  delegate,
  craft,
  direct,
  HeadersKeys,
  noop,
  rcError,
  type Principal,
} from "@routecraft/routecraft";
import { testContext, type TestContext } from "@routecraft/testing";
import {
  agent,
  agentPlugin,
  callerToken,
  consentUrlOf,
  fixedBrowserIdentity,
  llmPlugin,
  mcp,
  mcpPlugin,
  type McpCallerTokenSource,
  type McpConnectionSource,
  tools,
} from "../src/index.ts";
import { MCP, type McpService } from "../src/mcp/port.ts";
import { dispatchMcpCallRaw } from "../src/mcp/dispatch.ts";
import { callerTokenKey } from "../src/mcp/caller-token.ts";
import { pinMcpClients } from "../src/mcp/pin-command.ts";
import { keyRemote } from "./helpers/key-remote.ts";
import { useRealMcpSdk } from "./helpers/real-mcp-sdk.ts";

const URL_ = "https://remote.test/mcp";
const IDP = "https://idp.test";

await useRealMcpSdk();

describe("callerToken(): declaration", () => {
  /**
   * @case callerToken() is given something other than a function
   * @preconditions None
   * @expectedResult It throws RC5003 asking for a function of the caller
   */
  test("refuses a source that is not a function", () => {
    expect(() =>
      callerToken("token" as unknown as McpCallerTokenSource),
    ).toThrow(expect.objectContaining({ rc: "RC5003" }));
  });
});

describe("callerToken(): per-caller tokens", () => {
  let t: TestContext | undefined;
  let server: ReturnType<typeof keyRemote> | undefined;
  let sources: readonly McpConnectionSource[] = [];
  let seen: string[] = [];

  afterEach(async () => {
    if (t) await t.stop();
    t = undefined;
    server?.restore();
    server = undefined;
    sources = [];
    seen = [];
    tokens.clear();
  });

  /** The token each caller holds, by subject, as a sign-in provider would keep it. */
  const tokens = new Map<string, string>();

  async function start(
    source: McpCallerTokenSource = (caller) => {
      seen.push(caller.subject);
      return tokens.get(caller.subject) ?? { signIn: `${IDP}/sign-in` };
    },
  ): Promise<McpService> {
    const identity = fixedBrowserIdentity({
      person: { issuer: IDP, subject: "alice" },
      origin: "https://gw.test",
    });
    sources = identity.sources;
    t = await testContext()
      .with({
        plugins: [
          identity.plugin,
          mcpPlugin({
            clients: { vendor: { url: URL_, auth: callerToken(source) } },
          }),
        ],
      })
      .routes([craft().id("idle").from(direct()).to(noop())])
      .build();
    await t.startAndWaitReady();
    return t.ctx.lookup(MCP)!;
  }

  function person(subject: string): Principal {
    return authorityOf(t!.ctx).mint({ scheme: "test", subject, issuer: IDP });
  }

  function call(service: McpService, principal: Principal | undefined) {
    return dispatchMcpCallRaw(service, "vendor", "echo", {}, undefined, {
      principal,
      authority: authorityOf(t!.ctx),
    });
  }

  function failure(promise: Promise<unknown>): Promise<unknown> {
    return promise.then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
  }

  /**
   * @case Alice and Bob each call a callerToken client
   * @preconditions A vendor that accepts each person's token; no credential store and no connect() client
   * @expectedResult The client registers; each call runs the source once with its caller and reaches the vendor with that caller's token; the gateway offers no connection row
   */
  test("each call carries its own caller's token", async () => {
    server = keyRemote(URL_);
    server.issue("alice-token", "alice");
    server.issue("bob-token", "bob");
    tokens.set("alice", "alice-token");
    tokens.set("bob", "bob-token");
    const service = await start();
    expect(service.disabledClients.size).toBe(0);
    for (const subject of ["alice", "bob", "alice"]) {
      await call(service, person(subject));
      expect(server.used.at(-1)).toBe(`${subject}-token`);
    }
    expect(seen).toEqual(["alice", "bob", "alice"]);
    expect(sources).toHaveLength(0);
  });

  /**
   * @case A caller's token changes between two calls
   * @preconditions Alice's first token is accepted; her source then answers a second one
   * @expectedResult The second call carries the new token on her connection
   */
  test("a new token from the source is used on the next call", async () => {
    server = keyRemote(URL_);
    server.issue("alice-1", "alice");
    server.issue("alice-2", "alice");
    tokens.set("alice", "alice-1");
    const service = await start();
    await call(service, person("alice"));
    tokens.set("alice", "alice-2");
    await call(service, person("alice"));
    expect(server.used.at(-1)).toBe("alice-2");
  });

  /**
   * @case Alice's source answers a new token while her earlier call is still in flight
   * @preconditions A slow call on her first token is waiting at the vendor
   * @expectedResult The second call waits for the first to settle, so neither request carries the other's token
   */
  test("a new token waits for the caller's requests on the old one", async () => {
    server = keyRemote(URL_);
    server.issue("alice-1", "alice");
    server.issue("alice-2", "alice");
    tokens.set("alice", "alice-1");
    const service = await start();
    const slow = dispatchMcpCallRaw(service, "vendor", "slow", {}, undefined, {
      principal: person("alice"),
      authority: authorityOf(t!.ctx),
    });
    while (server.remote.counts.call === 0) await sleep(5);
    tokens.set("alice", "alice-2");
    const echo = call(service, person("alice"));
    await sleep(50);
    expect(server.used.at(-1)).toBe("alice-1");
    server.remote.releaseSlow();
    await Promise.all([slow, echo]);
    expect(server.used.at(-1)).toBe("alice-2");
  });

  /**
   * @case Alice's connection is evicted while a call still runs on it, a new one opens, and her token then changes
   * @preconditions The evicted connection closes only after its replacement opened
   * @expectedResult The replacement carries her new token: the old connection closing does not take the token away from it
   */
  test("a retiring connection leaves its replacement the caller's token", async () => {
    server = keyRemote(URL_);
    server.issue("alice-1", "alice");
    server.issue("alice-2", "alice");
    tokens.set("alice", "alice-1");
    const service = await start();
    const slow = dispatchMcpCallRaw(service, "vendor", "slow", {}, undefined, {
      principal: person("alice"),
      authority: authorityOf(t!.ctx),
    });
    while (server.remote.counts.call === 0) await sleep(5);
    service.http.evictOwner(callerTokenKey("vendor", person("alice")));
    await call(service, person("alice"));
    server.remote.releaseSlow();
    await slow;
    await sleep(20);
    tokens.set("alice", "alice-2");
    await call(service, person("alice"));
    expect(server.used.at(-1)).toBe("alice-2");
  });

  /**
   * @case A call with no caller, and one whose principal the application did not admit
   * @preconditions A callerToken client
   * @expectedResult Both fail with AI2005 carrying no link, and the source never runs
   */
  test("a call with no admitted caller fails closed", async () => {
    server = keyRemote(URL_);
    const service = await start();
    const forged = { scheme: "test", subject: "alice", issuer: IDP };
    for (const principal of [undefined, forged as Principal]) {
      const error = await failure(call(service, principal));
      expect(error).toMatchObject({ rc: "AI2005" });
      expect(consentUrlOf(error)).toBeUndefined();
    }
    expect(seen).toEqual([]);
  });

  /**
   * @case An agent acting for Alice calls a callerToken client
   * @preconditions A principal for the agent whose actor chain names Alice; Alice holds a token
   * @expectedResult The call fails with AI2005 carrying no link, and the source never runs
   */
  test("an agent acting for someone is never handed their token", async () => {
    server = keyRemote(URL_);
    tokens.set("alice", "alice-token");
    const service = await start();
    const authority = authorityOf(t!.ctx);
    const acting = delegate(
      person("alice"),
      { scheme: "test", subject: "agent-7", issuer: IDP },
      {},
      authority,
    );
    const error = await failure(call(service, acting));
    expect(error).toMatchObject({ rc: "AI2005" });
    expect(consentUrlOf(error)).toBeUndefined();
    expect(seen).toEqual([]);
    expect(server.used).toEqual([]);
  });

  /**
   * @case The source answers the bearer that admitted the caller to the gateway
   * @preconditions Alice was admitted under audience https://gw.test/mcp; the source answers a JWT with that audience, then one for the vendor
   * @expectedResult The first call fails with RC5003 and reaches no vendor; the vendor's own token is sent
   */
  test("a token issued for the gateway is refused, not forwarded", async () => {
    server = keyRemote(URL_);
    const jwt = (aud: string | string[]) =>
      [
        Buffer.from('{"alg":"none"}').toString("base64url"),
        Buffer.from(JSON.stringify({ aud, sub: "alice" })).toString(
          "base64url",
        ),
        "sig",
      ].join(".");
    const forwarded = jwt(["https://gw.test/mcp", "other"]);
    const vendor = jwt("https://remote.test/mcp");
    server.issue(vendor, "alice");
    let answer = forwarded;
    const service = await start(() => answer);
    const alice = authorityOf(t!.ctx).mint({
      scheme: "test",
      subject: "alice",
      issuer: IDP,
      audience: ["https://gw.test/mcp"],
    });
    expect(await failure(call(service, alice))).toMatchObject({
      rc: "RC5003",
    });
    expect(server.used).toEqual([]);
    answer = vendor;
    await call(service, alice);
    expect(server.used.at(-1)).toBe(vendor);
  });

  /**
   * @case The source answers { signIn } for one caller and { moreAccess } for another
   * @preconditions A callerToken client
   * @expectedResult The first call fails with AI2005, the second with AI2006, each carrying the link the source gave
   */
  test("a link from the source reaches the caller as AI2005 or AI2006", async () => {
    server = keyRemote(URL_);
    const service = await start((caller) =>
      caller.subject === "alice"
        ? { signIn: `${IDP}/sign-in` }
        : { moreAccess: `${IDP}/consent?scope=write` },
    );
    const signIn = await failure(call(service, person("alice")));
    expect(signIn).toMatchObject({ rc: "AI2005" });
    expect(consentUrlOf(signIn)).toBe(`${IDP}/sign-in`);
    const more = await failure(call(service, person("bob")));
    expect(more).toMatchObject({ rc: "AI2006" });
    expect(consentUrlOf(more)).toBe(`${IDP}/consent?scope=write`);
  });

  /**
   * @case The source answers an empty token, a link that is no http(s) url, or both links at once
   * @preconditions A callerToken client
   * @expectedResult Each call fails with RC5003, and no request reaches the vendor
   */
  test("an answer that is neither a token nor a link is refused", async () => {
    server = keyRemote(URL_);
    const answers: unknown[] = [
      "",
      { signIn: "javascript:alert(1)" },
      { signIn: "not a url" },
      { signIn: `${IDP}/a`, moreAccess: `${IDP}/b` },
      {},
    ];
    let next = 0;
    const service = await start(
      () => answers[next++] as ReturnType<McpCallerTokenSource>,
    );
    for (let i = 0; i < answers.length; i++) {
      const error = await failure(call(service, person("alice")));
      expect(error).toMatchObject({ rc: "RC5003" });
    }
    expect(server.used).toEqual([]);
  });

  /**
   * @case The vendor refuses Bob's token, then Alice calls
   * @preconditions Alice's token is accepted; Bob's is not
   * @expectedResult Bob's call fails; Alice's succeeds and the client stays enabled
   */
  test("one caller's refused token leaves the others working", async () => {
    server = keyRemote(URL_);
    server.issue("alice-token", "alice");
    tokens.set("alice", "alice-token");
    tokens.set("bob", "revoked");
    const service = await start();
    expect(await failure(call(service, person("bob")))).toBeInstanceOf(Error);
    await call(service, person("alice"));
    expect(server.used.at(-1)).toBe("alice-token");
    expect(service.disabledClients.size).toBe(0);
  });

  /**
   * @case The source throws for Bob, then Alice calls
   * @preconditions Alice's token is accepted; Bob's lookup fails inside the source, plainly and then with a branded error
   * @expectedResult Bob's calls fail with RC5003 that carries none of the source's text, only a branded error's code; Alice's succeeds and the client stays enabled
   */
  test("a source that throws for one caller fails that call only", async () => {
    server = keyRemote(URL_);
    server.issue("alice-token", "alice");
    let branded = false;
    const service = await start((caller) => {
      if (caller.subject === "bob" && branded)
        throw rcError("RC5070", undefined, {
          message: "bob-secret did not open",
        });
      if (caller.subject === "bob")
        throw new Error("lookup of bob-secret failed");
      return "alice-token";
    });
    const error = await failure(call(service, person("bob")));
    expect(error).toMatchObject({ rc: "RC5003" });
    expect((error as Error).message).not.toContain("bob-secret");
    expect((error as Error).cause).toBeUndefined();
    branded = true;
    const rebranded = await failure(call(service, person("bob")));
    expect(rebranded).toMatchObject({ rc: "RC5003" });
    expect((rebranded as Error).message).toContain("RC5070");
    expect((rebranded as Error).message).not.toContain("bob-secret");
    await call(service, person("alice"));
    expect(server.used.at(-1)).toBe("alice-token");
    expect(service.disabledClients.size).toBe(0);
  });

  /**
   * @case The plugin stops while Alice and Bob each hold an open connection
   * @preconditions Both callers called once
   * @expectedResult Each session is ended at the vendor with that caller's own token
   */
  test("stopping ends each caller's session with their token", async () => {
    server = keyRemote(URL_);
    server.issue("alice-token", "alice");
    server.issue("bob-token", "bob");
    tokens.set("alice", "alice-token");
    tokens.set("bob", "bob-token");
    const service = await start();
    await call(service, person("alice"));
    await call(service, person("bob"));
    await t!.stop();
    t = undefined;
    expect(server.remote.counts.terminated).toBe(2);
  });

  /**
   * @case An inline mcp({ url }) is given callerToken() as its auth
   * @preconditions None
   * @expectedResult It throws RC5003 asking for a named client
   */
  test("an inline client refuses callerToken()", () => {
    expect(() =>
      mcp({
        url: URL_,
        tool: "echo",
        auth: callerToken(() => "t") as never,
      }),
    ).toThrow(expect.objectContaining({ rc: "RC5003" }));
  });

  /**
   * @case A caller who holds a token lists tools of a callerToken client without pins
   * @preconditions No tools are listed at start
   * @expectedResult The listing runs on the caller's token and publishes the vendor's tools to that caller alone; a caller the source has no token for lists nothing, sees none of them, and gets no error
   */
  test("tools are listed on a caller's token", async () => {
    server = keyRemote(URL_);
    server.issue("alice-token", "alice");
    tokens.set("alice", "alice-token");
    const service = await start();
    expect(service.tools.getTools()).toEqual([]);
    const authority = authorityOf(t!.ctx);
    const bob = await service.discover!({
      principal: person("bob"),
      authority,
    });
    expect(
      service.tools.withOwners(bob, () => service.tools.getTools()),
    ).toEqual([]);
    const alice = await service.discover!({
      principal: person("alice"),
      authority,
    });
    const names = (owners: ReadonlyMap<string, string>) =>
      service.tools
        .withOwners(owners, () => service.tools.getTools())
        .map((tool) => tool.name);
    expect(names(alice)).toContain("echo");
    expect(names(bob)).toEqual([]);
    expect(service.tools.getTools()).toEqual([]);
    expect(server.used.at(-1)).toBe("alice-token");
  });

  /**
   * @case An agent lists only the per-caller clients its tools name
   * @preconditions Two callerToken clients without pins, vendor and other; agents naming one vendor tool, no MCP tool, and a builder over the catalog
   * @expectedResult The first asks the vendor's source alone, the second asks neither, and the builder, whose names only the catalog can tell, asks both
   */
  test("an agent's dispatch lists the clients its tools name", async () => {
    server = keyRemote(URL_);
    server.issue("alice-token", "alice");
    const asked: string[] = [];
    const asking = (client: string) => ({
      url: URL_,
      auth: callerToken(() => {
        asked.push(client);
        return "alice-token";
      }),
    });
    const max = { description: "Max", system: "x", model: "custom:m" as const };
    t = await testContext()
      .with({
        plugins: [
          mcpPlugin({
            clients: { vendor: asking("vendor"), other: asking("other") },
          }),
          // The turn itself fails: only what happens before it is read here.
          llmPlugin({ providers: { custom: { model: () => ({}) } } }),
          agentPlugin({
            agents: {
              named: { ...max, tools: tools(["MCP(vendor:echo)"]) },
              none: { ...max, tools: tools([]) },
              built: { ...max, tools: tools(() => []) },
            },
          }),
        ],
      })
      .routes(
        ["named", "none", "built"].map((name) =>
          craft().id(name).from(direct()).to(agent(name)),
        ),
      )
      .build();
    await t.startAndWaitReady();
    const askedBy = async (route: string) => {
      asked.length = 0;
      await t!.client
        .sendDirect(route, "hi", {
          [HeadersKeys.AUTH_PRINCIPAL]: person("alice"),
        })
        .catch(() => undefined);
      return [...new Set(asked)].sort();
    };
    expect(await askedBy("named")).toEqual(["vendor"]);
    expect(await askedBy("none")).toEqual([]);
    expect(await askedBy("built")).toEqual(["other", "vendor"]);
  });

  /**
   * @case The source throws while a caller lists tools
   * @preconditions A callerToken client without pins whose source fails
   * @expectedResult The listing publishes nothing, the caller gets no error, and the failure is logged as a warning
   */
  test("a source that fails while listing is logged, not swallowed", async () => {
    server = keyRemote(URL_);
    const service = await start(() => {
      throw new Error("session store down");
    });
    await service.discover!({
      principal: person("alice"),
      authority: authorityOf(t!.ctx),
    });
    expect(service.tools.getTools()).toEqual([]);
    const warned = [t!.logger, t!.contextLogger].flatMap(
      (logger) => logger.warn.mock.calls,
    );
    expect(JSON.stringify(warned)).toContain("callerToken() source failed");
  });

  /**
   * @case craft mcp pin is run for a callerToken client
   * @preconditions No caller exists at the command line
   * @expectedResult The client fails to pin with a reason naming the missing caller, and the source never runs
   */
  test("craft mcp pin refuses a callerToken client", async () => {
    const result = await pinMcpClients(
      {
        lockfile: join(tmpdir(), `rc-caller-token-${Date.now()}.lock`),
        clients: {
          vendor: {
            url: URL_,
            auth: callerToken(() => {
              seen.push("pin");
              return "never";
            }),
            pins: {},
          },
        },
      },
      { credentials: async () => undefined as never },
    );
    expect(result.failed[0]?.reason).toContain("no caller");
    expect(seen).toEqual([]);
  });
});
