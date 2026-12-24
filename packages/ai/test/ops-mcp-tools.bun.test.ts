import { afterEach, describe, expect, test } from "bun:test";
import {
  authorityOf,
  craft,
  direct,
  noop,
  MemoryDeferralStore,
  telemetryPlugin,
  type CraftConfig,
  type Plugin,
  type Principal,
  type ValidatorAuthOptions,
} from "@routecraft/routecraft";
import { testContext, type TestContext } from "@routecraft/testing";
import type { McpServer } from "../src/mcp/server.ts";
import { mcpPort, mcpServerFor } from "./helpers/mcp-port.ts";
import { callTool } from "./helpers/mcp-tool-call.ts";

/** Names a bearer token's holder by its scopes: `scopes:a,b`. */
const serverAuth: ValidatorAuthOptions = {
  validator: (token: string) => {
    if (!token.startsWith("scopes:")) throw new Error("unknown token");
    return {
      kind: "custom",
      scheme: "bearer",
      subject: "operator",
      scopes: token.slice("scopes:".length).split(","),
    };
  },
};

/**
 * An ops read is one route with two doors: its `/ops` path and, when
 * `ops.mcp` names it, an MCP tool of the same route, admitting the same
 * callers and validating the query string and the tool arguments with one
 * schema.
 */
describe("ops reads as MCP tools", () => {
  let t: TestContext | undefined;
  let server: McpServer | undefined;
  let base = "";

  afterEach(async () => {
    await server?.stop().catch(() => undefined);
    server = undefined;
    await t?.stop();
    t = undefined;
  });

  async function boot(
    mcp: boolean | string[],
    tiers: Record<string, boolean | string> = { introspection: "ops:read" },
    extra: Plugin[] = [],
  ): Promise<McpServer> {
    t = await testContext()
      .with({
        servers: {
          default: { port: 0, host: "127.0.0.1", auth: serverAuth },
        },
        deferral: { store: new MemoryDeferralStore() },
        ops: { tiers, mcp },
        plugins: [mcpPort(), ...extra],
      } as CraftConfig)
      .routes([craft().id("orders").from(direct()).to(noop())])
      .build();
    let port: number | undefined;
    t.ctx.on("server:listening", ({ details }) => {
      port = details.port;
    });
    await t.startAndWaitReady();
    base = `http://127.0.0.1:${String(port)}`;
    server = mcpServerFor(t.ctx);
    return server;
  }

  function who(scopes: string[]): Principal {
    return authorityOf(t!.ctx).brand({
      kind: "custom",
      scheme: "bearer",
      subject: "operator",
      scopes,
    } as Principal);
  }

  function names(srv: McpServer, principal: Principal): string[] {
    return srv
      .getAvailableTools(undefined, { principal })
      .map((tool) => tool.name)
      .sort();
  }

  /**
   * @case A caller holding one capability scope is listed only that capability's tools
   * @preconditions ops.mcp true, the introspection tier on "ops:read", a deferral store; one caller holding ops:deferrals:read, another holding the tier scope
   * @expectedResult The first is listed ops-deferrals-get and ops-deferrals-list only; the tier holder is listed every ops tool
   */
  test("tools/list shows a caller only the reads its scopes admit", async () => {
    const srv = await boot(true);

    expect(names(srv, who(["ops:deferrals:read"]))).toEqual([
      "ops-deferrals-get",
      "ops-deferrals-list",
    ]);
    expect(names(srv, who(["ops:read"]))).toEqual([
      "ops-deferrals-get",
      "ops-deferrals-list",
      "ops-health",
      "ops-routes-describe",
      "ops-routes-list",
    ]);
  });

  /**
   * @case The telemetry reads are tools, and the snapshot tool needs its own scope
   * @preconditions ops.mcp true, the introspection and events tiers on "ops:read", the telemetry plugin beside it
   * @expectedResult The tier holder is listed the seven telemetry read tools but neither snapshot tool; a holder of ops:snapshots:read alone is listed only those two, and a holder of ops:usage:read alone only ops-usage
   */
  test("lists the telemetry reads, the snapshot only to its scope", async () => {
    const srv = await boot(
      true,
      { introspection: "ops:read", events: "ops:read" },
      [telemetryPlugin({ disableSqlite: true })],
    );

    const tier = names(srv, who(["ops:read"]));
    expect(tier).toEqual(
      expect.arrayContaining([
        "ops-events-history",
        "ops-exchanges-get",
        "ops-exchanges-list",
        "ops-metrics",
        "ops-metrics-routes",
        "ops-metrics-traffic",
        "ops-usage",
      ]),
    );
    expect(tier).not.toContain("ops-exchanges-snapshot");
    expect(tier).not.toContain("ops-exchanges-snapshot-events");
    expect(names(srv, who(["ops:snapshots:read"]))).toEqual([
      "ops-exchanges-snapshot",
      "ops-exchanges-snapshot-events",
    ]);
    expect(names(srv, who(["ops:usage:read"]))).toEqual(["ops-usage"]);
  });

  /**
   * @case The tool and the http path are one route with one input schema
   * @preconditions ops.mcp true; a caller holding ops:routes:read
   * @expectedResult ops-routes-describe answers the route by id over MCP and over GET /ops/routes/orders alike; a missing id is a tool error and a 404 naming not_found; limit 0 is refused by the same schema on both doors
   */
  test("the tool and the path answer alike", async () => {
    const srv = await boot(true);
    const principal = who(["ops:routes:read"]);
    const auth = { authorization: "Bearer scopes:ops:routes:read" };

    const tool = await callTool(
      srv,
      "ops-routes-describe",
      { id: "orders" },
      principal,
    );
    expect(tool.isError).not.toBe(true);
    const viaHttp = await fetch(`${base}/ops/routes/orders`, {
      headers: auth,
    });
    expect(viaHttp.status).toBe(200);
    const described = (await viaHttp.json()) as { id: string };
    expect(described.id).toBe("orders");
    expect(tool.structuredContent ?? JSON.parse(tool.content[0]!.text)).toEqual(
      described,
    );

    const missingTool = await callTool(
      srv,
      "ops-routes-describe",
      { id: "nope" },
      principal,
    );
    expect(missingTool.isError).toBe(true);
    expect(missingTool.content[0]!.text).toContain("No route with that id.");
    const missing = await fetch(`${base}/ops/routes/nope`, { headers: auth });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({
      error: "not found",
      code: "RC5068",
    });

    const badTool = await callTool(
      srv,
      "ops-routes-list",
      { limit: 0 },
      principal,
    );
    expect(badTool.isError).toBe(true);
    expect(badTool.content[0]!.text).toContain("must be at least 1");
    const bad = await fetch(`${base}/ops/routes?limit=0`, { headers: auth });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({
      code: "RC5065",
      in: "query",
      issues: [{ path: "limit", message: "must be at least 1" }],
    });
  });

  /**
   * @case A caller calls a tool its scopes do not admit
   * @preconditions ops.mcp true; a caller holding only ops:deferrals:read calls ops-routes-describe
   * @expectedResult The call is a tool error and the route never answers, as GET /ops/routes/orders answers that caller 403
   */
  test("tools/call refuses a caller the path refuses", async () => {
    const srv = await boot(true);
    const refused = await callTool(
      srv,
      "ops-routes-describe",
      { id: "orders" },
      who(["ops:deferrals:read"]),
    );
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).not.toContain('"id":"orders"');
    const viaHttp = await fetch(`${base}/ops/routes/orders`, {
      headers: { authorization: "Bearer scopes:ops:deferrals:read" },
    });
    expect(viaHttp.status).toBe(403);
  });

  /**
   * @case A query key or tool argument named like an Object.prototype member
   * @preconditions ops.mcp true; `constructor` and `__proto__` sent to ops-routes-list
   * @expectedResult Both doors refuse them as unknown arguments with RC5065, never a route failure
   */
  test("prototype-named arguments are refused, not crashed on", async () => {
    const srv = await boot(true);
    const auth = { authorization: "Bearer scopes:ops:read" };
    for (const key of ["constructor", "__proto__", "toString"]) {
      const res = await fetch(`${base}/ops/routes?${key}=1`, {
        headers: auth,
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        code: "RC5065",
        issues: [{ path: key, message: "is not an argument" }],
      });
    }
    const tool = await callTool(
      srv,
      "ops-routes-list",
      JSON.parse('{"__proto__":"x"}') as Record<string, unknown>,
      who(["ops:read"]),
    );
    expect(tool.isError).toBe(true);
    expect(tool.content[0]!.text).toContain("is not an argument");
  });

  /**
   * @case ops.mcp as a list exposes only the named tools
   * @preconditions ops.mcp ["ops-health"]; a caller holding the tier scope
   * @expectedResult Only ops-health is listed, and GET /ops/routes still answers over http
   */
  test("a list exposes only the named tools", async () => {
    const srv = await boot(["ops-health"]);
    expect(names(srv, who(["ops:read"]))).toEqual(["ops-health"]);
    const res = await fetch(`${base}/ops/routes`, {
      headers: { authorization: "Bearer scopes:ops:read" },
    });
    expect(res.status).toBe(200);
  });

  /**
   * @case ops.mcp names a tool no ops route offers
   * @preconditions ops.mcp ["ops-nothing"]
   * @expectedResult The start fails with RC5053 naming the tool and listing the offered ones
   */
  test("an unknown tool name fails the start", async () => {
    t = await testContext()
      .with({
        servers: { default: { port: 0, host: "127.0.0.1", auth: serverAuth } },
        ops: { tiers: { introspection: "ops:read" }, mcp: ["ops-nothing"] },
        plugins: [mcpPort()],
      } as CraftConfig)
      .build();
    const failed = await t.ctx.start().then(
      () => undefined,
      (error: unknown) => error as { rc?: string; message: string },
    );
    expect(failed?.rc).toBe("RC5053");
    expect(failed?.message).toContain('"ops-nothing"');
    expect(failed?.message).toContain("ops-health");
  });
  /**
   * @case ops.mcp names a tool whose tier is open
   * @preconditions The introspection tier true; ops.mcp ["ops-health"]
   * @expectedResult The start fails with RC5053: an open tier is never served as a tool, because the MCP listener is not the ops mount's
   */
  test("an open tier's tool fails the start", async () => {
    t = await testContext()
      .with({
        servers: { default: { port: 0, host: "127.0.0.1", auth: serverAuth } },
        ops: { tiers: { introspection: true }, mcp: ["ops-health"] },
        plugins: [mcpPort()],
      } as CraftConfig)
      .build();
    const failed = await t.ctx.start().then(
      () => undefined,
      (error: unknown) => error as { rc?: string; message: string },
    );
    expect(failed?.rc).toBe("RC5053");
    expect(failed?.message).toContain("open");
  });

  /**
   * @case ops.mcp true with an open tier, and a list naming a tool of a closed tier
   * @preconditions introspection true with mcp true; then introspection off with mcp ["ops-health"]
   * @expectedResult Both start; no ops tool is listed, because neither tier is a scope
   */
  test("open and closed tiers serve no tool", async () => {
    let srv = await boot(true, { introspection: true });
    expect(names(srv, who([]))).toEqual([]);
    await server?.stop().catch(() => undefined);
    await t?.stop();
    t = undefined;
    srv = await boot(["ops-health"], { introspection: false });
    expect(names(srv, who(["ops:read"]))).toEqual([]);
  });
});
