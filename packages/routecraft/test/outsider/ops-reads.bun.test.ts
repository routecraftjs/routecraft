import { afterEach, describe, expect, test } from "bun:test";
import {
  craft,
  defineIndicator,
  direct,
  http,
  jwt,
  noop,
  type CraftConfig,
  type HealthDetailsExposure,
} from "@routecraft/routecraft";
import {
  bootServer,
  signHs256,
  waitFor,
  type TestContext,
} from "@routecraft/testing";

const SECRET = "ops-reads-outsider-secret-please-change-me";
const ISSUER = "https://idp.test";
const AUDIENCE = "https://api.test";

/** Drop every `ageMs`, which moves between two reads of the same state. */
const withoutAge = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value), (key, v: unknown) =>
    key === "ageMs" ? undefined : v,
  );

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
    expect(
      (await get(base, "/ops/health", "ops:health:read")).headers.get(
        "cache-control",
      ),
    ).toBe("no-store");
    expect(read["view"]).toBe("all");
    expect(read["status"]).toBe(probe["status"]);
    expect(withoutAge(read["context"])).toEqual(withoutAge(probe["context"]));
    expect(withoutAge(read["indicators"])).toEqual(
      withoutAge(probe["indicators"]),
    );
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
   * @expectedResult 403, and one auth:rejected with reason insufficient_scope, scheme bearer and source http; a caller holding the scope emits none; a route that answers 202 before its pipeline runs still reports the refusal once the pipeline refuses, and a responder that defers to the pipeline, or awaits it and leaves its refusal to the framework, reports it exactly once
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
          craft()
            .id("orders-async")
            .authorize({ scopes: ["orders:write"] })
            .from(
              http({
                path: "/orders/async",
                method: "POST",
                respond: () => ({ status: 202 }),
              }),
            )
            .transform(() => ({ ok: true })),
          craft()
            .id("orders-deferred")
            .authorize({ scopes: ["orders:write"] })
            .from(
              http({
                path: "/orders/deferred",
                method: "POST",
                respond: () => undefined,
              }),
            )
            .transform(() => ({ ok: true })),
          craft()
            .id("orders-awaiting")
            .authorize({ scopes: ["orders:write"] })
            .from(
              http({
                path: "/orders/awaiting",
                method: "POST",
                respond: async ({ settled }) => {
                  const run = await settled;
                  return run.ending === "completed"
                    ? { status: 201 }
                    : undefined;
                },
              }),
            )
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
      {
        routeId: "orders",
        reason: "insufficient_scope",
        scheme: "bearer",
        source: "http",
      },
    ]);

    const detached = await fetch(`${base}/orders/async`, {
      method: "POST",
      headers: { authorization: `Bearer ${token("other")}` },
    });
    expect(detached.status).toBe(202);
    expect(await waitFor(() => rejections.length === 2)).toBe(true);

    const deferred = await fetch(`${base}/orders/deferred`, {
      method: "POST",
      headers: { authorization: `Bearer ${token("other")}` },
    });
    expect(deferred.status).toBe(403);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(rejections).toHaveLength(3);

    const awaiting = await fetch(`${base}/orders/awaiting`, {
      method: "POST",
      headers: { authorization: `Bearer ${token("other")}` },
    });
    expect(awaiting.status).toBe(403);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(rejections).toHaveLength(4);
  });
});

describe("outsider: the health read honours health.details", () => {
  let t: TestContext | undefined;

  afterEach(async () => {
    await t?.stop();
    t = undefined;
  });

  async function boot(details?: HealthDetailsExposure): Promise<string> {
    const mail = defineIndicator({ name: "mail" });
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
          ops: {
            tiers: { introspection: true },
            indicators: [mail],
            ...(details !== undefined ? { health: { details } } : {}),
          },
        } as CraftConfig)
        .routes([craft().id("greet").from(direct()).to(noop())]),
    );
    t = booted.ctx;
    mail.down({ subsystem: "imap" });
    return `http://127.0.0.1:${String(booted.port)}`;
  }

  const mailDetails = async (base: string, scope?: string) => {
    const res = await fetch(`${base}/ops/health`, {
      headers:
        scope === undefined ? {} : { authorization: `Bearer ${token(scope)}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      indicators: Record<string, { status: string; details?: unknown }>;
    };
    expect(body.indicators["mail"]?.status).toBe("down");
    return body.indicators["mail"]?.details;
  };

  /**
   * @case The default gate on an open tier with a validator in scope
   * @preconditions health.details unset (when-authenticated), a jwt validator, introspection tier true, an indicator down with details
   * @expectedResult An anonymous caller reads statuses without details; a caller with any valid token reads the details. An open tier admits anyone to the route, so the details gate must still hold inside it
   */
  test("withholds details from an anonymous caller", async () => {
    const base = await boot();
    expect(await mailDetails(base)).toBeUndefined();
    expect(await mailDetails(base, "anything")).toEqual({ subsystem: "imap" });
  });

  /**
   * @case details: always on an open tier
   * @preconditions health.details "always", introspection tier true, an indicator down with details
   * @expectedResult An anonymous caller reads the details
   */
  test("serves details to everyone under always", async () => {
    const base = await boot("always");
    expect(await mailDetails(base)).toEqual({ subsystem: "imap" });
  });
});

describe("outsider: refusals on a named server's ops mount", () => {
  let t: TestContext | undefined;

  afterEach(async () => {
    await t?.stop();
    t = undefined;
  });

  /**
   * @case A scope refusal on the ops mount of a named server
   * @preconditions The ops surface on server "admin", the only server, with a jwt validator and the introspection tier gated on ops:introspection
   * @expectedResult 403, and auth:rejected with reason insufficient_scope and source "http:ops@admin", the mount's id
   */
  test("reports the mount's id as the source", async () => {
    const ports = new Map<string, number>();
    const booted = await bootServer((builder) =>
      builder
        .on("server:listening", ({ details }) => {
          const { server, port } = details as { server: string; port: number };
          ports.set(server, port);
        })
        .with({
          servers: {
            admin: {
              port: 0,
              host: "127.0.0.1",
              auth: jwt({ secret: SECRET, issuer: ISSUER, audience: AUDIENCE }),
            },
          },
          ops: {
            server: "admin",
            tiers: { introspection: "ops:introspection" },
          },
        } as CraftConfig)
        .routes([]),
    );
    t = booted.ctx;
    const rejections: Array<Record<string, unknown>> = [];
    t.ctx.on("auth:rejected", ({ details }) => {
      rejections.push(details as Record<string, unknown>);
    });
    const admin = `http://127.0.0.1:${String(ports.get("admin"))}`;

    const res = await fetch(`${admin}/ops/routes`, {
      headers: { authorization: `Bearer ${token("other")}` },
    });
    expect(res.status).toBe(403);
    expect(rejections).toEqual([
      expect.objectContaining({
        reason: "insufficient_scope",
        source: "http:ops@admin",
      }),
    ]);
  });
});
