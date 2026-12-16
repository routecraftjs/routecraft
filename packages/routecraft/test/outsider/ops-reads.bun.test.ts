import { afterEach, describe, expect, test } from "bun:test";
import {
  craft,
  direct,
  http,
  jwt,
  noop,
  type CraftConfig,
} from "@routecraft/routecraft";
import { bootServer, signHs256, type TestContext } from "@routecraft/testing";

const SECRET = "ops-reads-outsider-secret-please-change-me";
const ISSUER = "https://idp.test";
const AUDIENCE = "https://api.test";

const token = (scope: string): string =>
  signHs256({ secret: SECRET, claims: { scope } });

describe("outsider: the route listing and the health report as ops routes", () => {
  let t: TestContext | undefined;

  afterEach(async () => {
    await t?.stop();
    t = undefined;
  });

  async function boot(introspection: string | boolean): Promise<string> {
    const booted = await bootServer((builder) =>
      builder
        .with({
          servers: {
            default: {
              port: 0,
              host: "127.0.0.1",
              auth: jwt({ secret: SECRET, issuer: ISSUER, audience: AUDIENCE }),
            },
          },
          ops: { tiers: { introspection } },
        } as CraftConfig)
        .routes([craft().id("greet").from(direct()).to(noop())]),
    );
    t = booted.ctx;
    return `http://127.0.0.1:${String(booted.port)}`;
  }

  const get = (base: string, path: string, scope?: string) =>
    fetch(`${base}${path}`, {
      headers:
        scope === undefined ? {} : { authorization: `Bearer ${token(scope)}` },
    });

  /**
   * @case Each capability scope reads its own resource and nothing else
   * @preconditions Introspection tier gated on ops:introspection; tokens carrying only ops:routes:read, only ops:health:read, and the tier scope
   * @expectedResult ops:routes:read lists and describes routes and is refused the health report; ops:health:read reads the report and is refused the listing; the tier scope reads all three
   */
  test("capability scopes are separate", async () => {
    const base = await boot("ops:introspection");

    expect((await get(base, "/ops/routes", "ops:routes:read")).status).toBe(
      200,
    );
    expect(
      (await get(base, "/ops/routes/greet", "ops:routes:read")).status,
    ).toBe(200);
    expect((await get(base, "/ops/health", "ops:routes:read")).status).toBe(
      403,
    );

    expect((await get(base, "/ops/health", "ops:health:read")).status).toBe(
      200,
    );
    expect((await get(base, "/ops/routes", "ops:health:read")).status).toBe(
      403,
    );

    for (const path of ["/ops/routes", "/ops/routes/greet", "/ops/health"]) {
      expect((await get(base, path, "ops:introspection")).status).toBe(200);
    }
    expect((await get(base, "/ops/health")).status).toBe(401);
  });

  /**
   * @case The health read answers the detailed report the probe serves an admitted caller
   * @preconditions Introspection tier gated; one running route
   * @expectedResult 200 with view "all", the aggregate status, the context component and the indicators, equal to GET /health with the same credential apart from uptime-free fields
   */
  test("the health read is the detailed report", async () => {
    const base = await boot("ops:introspection");
    const read = (await (
      await get(base, "/ops/health", "ops:health:read")
    ).json()) as Record<string, unknown>;
    const probe = (await (
      await get(base, "/health", "ops:health:read")
    ).json()) as Record<string, unknown>;
    expect(read["view"]).toBe("all");
    expect(read["status"]).toBe(probe["status"]);
    expect(read["context"]).toEqual(probe["context"]);
    expect(read["indicators"]).toEqual(probe["indicators"]);
  });

  /**
   * @case A disabled introspection tier registers none of the reads
   * @preconditions Introspection tier false
   * @expectedResult /ops/routes, /ops/routes/{id} and /ops/health answer 404
   */
  test("a disabled tier answers 404", async () => {
    const base = await boot(false);
    for (const path of ["/ops/routes", "/ops/routes/greet", "/ops/health"]) {
      expect((await get(base, path, "ops:introspection")).status).toBe(404);
    }
  });
});

describe("outsider: a route scope refusal is counted", () => {
  let t: TestContext | undefined;

  afterEach(async () => {
    await t?.stop();
    t = undefined;
  });

  /**
   * @case An http() route's authorize() refuses an authenticated caller for a missing scope
   * @preconditions A walled default server with a jwt validator and a route requiring scope orders:write
   * @expectedResult 403, and one auth:rejected with reason insufficient_scope, scheme bearer and source http; a caller holding the scope emits none
   */
  test("emits auth:rejected with insufficient_scope", async () => {
    const booted = await bootServer((builder) =>
      builder
        .with({
          http: {},
          servers: {
            default: {
              port: 0,
              host: "127.0.0.1",
              auth: jwt({ secret: SECRET, issuer: ISSUER, audience: AUDIENCE }),
            },
          },
        } as CraftConfig)
        .routes([
          craft()
            .id("orders")
            .authorize({ scopes: ["orders:write"] })
            .from(http({ path: "/orders", method: "POST" }))
            .transform(() => ({ ok: true })),
        ]),
    );
    t = booted.ctx;
    const rejections: Array<Record<string, unknown>> = [];
    t.ctx.on("auth:rejected", ({ details }) => {
      rejections.push(details as Record<string, unknown>);
    });
    const base = `http://127.0.0.1:${String(booted.port)}`;
    const post = (scope: string) =>
      fetch(`${base}/orders`, {
        method: "POST",
        headers: { authorization: `Bearer ${token(scope)}` },
      });

    expect((await post("other")).status).toBe(403);
    expect((await post("orders:write")).status).toBe(200);
    expect(rejections).toEqual([
      { reason: "insufficient_scope", scheme: "bearer", source: "http" },
    ]);
  });
});
