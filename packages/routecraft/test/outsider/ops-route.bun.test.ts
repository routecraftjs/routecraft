import { afterEach, describe, expect, test } from "bun:test";
import {
  OPS,
  craft,
  definePlugin,
  http,
  jwt,
  opsRoute,
  rcError,
  type CraftConfig,
  type OpsTier,
} from "@routecraft/routecraft";
import { bootServer, signHs256, type TestContext } from "@routecraft/testing";

const SECRET = "ops-route-outsider-secret-please-change-me";

/** A plugin serving one ops capability as a route on the ops mount. */
const queues = definePlugin({
  id: "acme.queues",
  optional: [OPS],
  bind(c) {
    opsRoute(
      c,
      {
        id: "acme.queues.list",
        tier: "introspection",
        scope: "ops:queues:read",
        path: "/queues",
      },
      (route) =>
        route.transform((_body, ex) => ({
          queues: ["mail"],
          caller: ex.auth.principal?.subject ?? null,
        })),
    );
  },
});

/** Ops routes that fail, beside the queues capability. */
const failing = definePlugin({
  id: "acme.failing",
  optional: [OPS],
  bind(c) {
    opsRoute(
      c,
      {
        id: "acme.failing.page",
        tier: "introspection",
        scope: "ops:pages:read",
        path: "/pages",
      },
      (route) =>
        route.transform(() => {
          throw rcError("RC5059", undefined, {
            message: "The page limit must be a positive integer.",
          });
        }),
    );
    opsRoute(
      c,
      {
        id: "acme.failing.broken",
        tier: "introspection",
        scope: "ops:broken:read",
        path: "/broken",
      },
      (route) =>
        route.transform(() => {
          throw rcError("RC5014", undefined, {
            message: "store at /var/lib/acme is gone",
          });
        }),
    );
  },
});

function bearer(scope: string): Record<string, string> {
  return {
    authorization: `Bearer ${signHs256({ secret: SECRET, claims: { scope } })}`,
  };
}

describe("outsider: an ops capability as a route", () => {
  let t: TestContext | undefined;

  afterEach(async () => {
    await t?.stop();
    t = undefined;
  });

  async function boot(introspection: OpsTier | undefined): Promise<string> {
    const booted = await bootServer((builder) =>
      builder
        .with({
          servers: {
            default: {
              port: 0,
              host: "127.0.0.1",
              auth: jwt({
                secret: SECRET,
                issuer: "https://idp.test",
                audience: "https://api.test",
              }),
            },
          },
          ops: {
            tiers: introspection === undefined ? {} : { introspection },
          },
          plugins: [queues],
        } as CraftConfig)
        .routes([]),
    );
    t = booted.ctx;
    return `http://127.0.0.1:${String(booted.port)}`;
  }

  /**
   * @case The tier is a scope string
   * @preconditions introspection tier "ops:introspection"; the route's own scope "ops:queues:read"
   * @expectedResult Its own scope or the tier scope admits; another scope is 403 insufficient_scope; no credential is 401; the built-in listing still answers beside it; the discovery document lists the tier scope and the capability scope
   */
  test("a scope-gated tier admits the capability scope or the tier scope", async () => {
    const base = await boot("ops:introspection");
    const own = await fetch(`${base}/ops/queues`, {
      headers: bearer("ops:queues:read"),
    });
    expect(own.status).toBe(200);
    expect(await own.json()).toEqual({ queues: ["mail"], caller: "operator" });
    expect(
      (
        await fetch(`${base}/ops/queues`, {
          headers: bearer("ops:introspection"),
        })
      ).status,
    ).toBe(200);
    const other = await fetch(`${base}/ops/queues`, {
      headers: bearer("ops:events"),
    });
    expect(other.status).toBe(403);
    expect(await other.json()).toMatchObject({
      reason: "insufficient_scope",
    });
    expect((await fetch(`${base}/ops/queues`)).status).toBe(401);
    expect(
      (
        await fetch(`${base}/ops/routes`, {
          headers: bearer("ops:introspection"),
        })
      ).status,
    ).toBe(200);
    const discovery = await fetch(
      `${base}/.well-known/oauth-protected-resource/ops`,
    );
    expect(
      ((await discovery.json()) as { scopes_supported?: string[] })
        .scopes_supported,
    ).toEqual([
      "ops:introspection",
      "ops:routes:read",
      "ops:health:read",
      "ops:queues:read",
    ]);
  });

  /**
   * @case The tier is open
   * @preconditions introspection tier `true` on a server with a validator
   * @expectedResult An anonymous caller is served; a valid credential names its caller; a refused credential leaves the caller anonymous rather than refused
   */
  test("an open tier admits anonymous callers", async () => {
    const base = await boot(true);
    expect(await (await fetch(`${base}/ops/queues`)).json()).toEqual({
      queues: ["mail"],
      caller: null,
    });
    expect(
      await (
        await fetch(`${base}/ops/queues`, { headers: bearer("anything") })
      ).json(),
    ).toEqual({ queues: ["mail"], caller: "operator" });
    const forged = await fetch(`${base}/ops/queues`, {
      headers: { authorization: "Bearer not-a-token" },
    });
    expect(forged.status).toBe(200);
    expect(await forged.json()).toEqual({ queues: ["mail"], caller: null });
  });

  /**
   * @case The tier is off
   * @preconditions No introspection tier
   * @expectedResult The path answers 404 like any disabled management path
   */
  test("a disabled tier answers 404", async () => {
    const base = await boot(undefined);
    const res = await fetch(`${base}/ops/queues`, {
      headers: bearer("ops:queues:read"),
    });
    expect(res.status).toBe(404);
  });

  /**
   * @case A scope outside the convention
   * @preconditions A plugin declaring scope "queues"
   * @expectedResult The boot fails with RC5053 naming the ops:<area>:<verb> form
   */
  test("refuses a scope outside ops:<area>:<verb>", async () => {
    const misnamed = definePlugin({
      id: "acme.misnamed",
      optional: [OPS],
      bind(c) {
        opsRoute(
          c,
          {
            id: "acme.misnamed",
            tier: "introspection",
            scope: "queues" as `ops:${string}:${string}`,
            path: "/misnamed",
          },
          (route) => route.transform(() => ({})),
        );
      },
    });
    await expect(
      bootServer((builder) =>
        builder
          .with({
            servers: { default: { port: 0, host: "127.0.0.1" } },
            ops: { tiers: { introspection: true } },
            plugins: [misnamed],
          } as CraftConfig)
          .routes([]),
      ),
    ).rejects.toMatchObject({
      rc: "RC5053",
      message: expect.stringMatching(/ops:<area>:<verb>/),
    });
  });

  /**
   * @case A contributed ops route under a segment the ops plugin also serves
   * @preconditions A plugin registering an ops route at /routes/:id/notes beside the plugin's own route describe, introspection tier open
   * @expectedResult Both answer: the plugin's route at /ops/routes/worker/notes and the core describe at /ops/routes/worker
   */
  test("serves a contributed route under a core segment", async () => {
    const notes = definePlugin({
      id: "acme.notes",
      optional: [OPS],
      bind(c) {
        opsRoute(
          c,
          {
            id: "acme.notes",
            tier: "introspection",
            scope: "ops:notes:read",
            path: "/routes/:id/notes",
          },
          (route) => route.transform(() => ({ notes: [] })),
        );
      },
    });
    const booted = await bootServer((builder) =>
      builder
        .with({
          servers: { default: { port: 0, host: "127.0.0.1" } },
          ops: { tiers: { introspection: true } },
          plugins: [notes],
        } as CraftConfig)
        .routes([]),
    );
    t = booted.ctx;
    const base = `http://127.0.0.1:${booted.port}/ops/routes`;
    const contributed = await fetch(`${base}/acme.notes/notes`);
    expect(contributed.status).toBe(200);
    expect(await contributed.json()).toEqual({ notes: [] });
    const core = await fetch(`${base}/acme.notes`);
    expect(core.status).toBe(200);
    expect(await core.json()).toMatchObject({ id: "acme.notes" });
  });

  /**
   * @case A contributed ops route on a path the ops plugin serves itself
   * @preconditions A plugin registering GET /events while the events tier is open
   * @expectedResult The boot fails naming the duplicate route, rather than one of the two answering for the other
   */
  test("refuses a contributed route on a core path", async () => {
    const squatter = definePlugin({
      id: "acme.squatter",
      optional: [OPS],
      bind(c) {
        opsRoute(
          c,
          {
            id: "acme.squatter",
            tier: "events",
            scope: "ops:squat:read",
            path: "/events",
          },
          (route) => route.transform(() => ({})),
        );
      },
    });
    await expect(
      bootServer((builder) =>
        builder
          .with({
            servers: { default: { port: 0, host: "127.0.0.1" } },
            ops: { tiers: { events: true } },
            plugins: [squatter],
          } as CraftConfig)
          .routes([]),
      ),
    ).rejects.toMatchObject({
      message: expect.stringMatching(
        /duplicate route GET \/ops\/events .*routecraft\.ops\.events\.tail/,
      ),
    });
  });

  /**
   * @case A contributed ops route whose literal would shadow a core route's parameter
   * @preconditions A plugin registering GET /routes/stats while the introspection tier serves GET /routes/:id
   * @expectedResult The boot fails with RC5053 naming the overlap, rather than the literal quietly answering the describe of a route whose id is stats
   */
  test("refuses a contributed route that overlaps a core route", async () => {
    const shadow = definePlugin({
      id: "acme.shadow",
      optional: [OPS],
      bind(c) {
        opsRoute(
          c,
          {
            id: "acme.shadow",
            tier: "introspection",
            scope: "ops:stats:read",
            path: "/routes/stats",
          },
          (route) => route.transform(() => ({})),
        );
      },
    });
    await expect(
      bootServer((builder) =>
        builder
          .with({
            servers: { default: { port: 0, host: "127.0.0.1" } },
            ops: { tiers: { introspection: true } },
            plugins: [shadow],
          } as CraftConfig)
          .routes([]),
      ),
    ).rejects.toMatchObject({
      message: expect.stringMatching(
        /"acme\.shadow": GET \/ops\/routes\/stats overlaps ops route/,
      ),
    });
  });

  /**
   * @case An ops route path with a rest segment
   * @preconditions A plugin registering an ops route at /routes/:id/*rest beside the core describe at /routes/:id
   * @expectedResult The boot fails with RC5053, because a rest segment also matches zero segments and would answer the describe's requests
   */
  test("refuses a path with a rest segment", async () => {
    const shadow = definePlugin({
      id: "acme.shadow",
      optional: [OPS],
      bind(c) {
        opsRoute(
          c,
          {
            id: "acme.shadow",
            tier: "introspection",
            scope: "ops:shadow:read",
            path: "/routes/:id/*rest",
          },
          (route) => route.transform(() => ({})),
        );
      },
    });
    await expect(
      bootServer((builder) =>
        builder
          .with({
            servers: { default: { port: 0, host: "127.0.0.1" } },
            ops: { tiers: { introspection: true } },
            plugins: [shadow],
          } as CraftConfig)
          .routes([]),
      ),
    ).rejects.toMatchObject({
      rc: "RC5053",
      message: expect.stringMatching(/rest segment/),
    });
  });

  /**
   * @case An ops route path whose first segment is a parameter
   * @preconditions A plugin registering an ops route at /:name
   * @expectedResult The boot fails with RC5053, because /:name would answer for every other ops path under its own tier
   */
  test("refuses a path that starts with a parameter", async () => {
    const shadow = definePlugin({
      id: "acme.shadow",
      optional: [OPS],
      bind(c) {
        opsRoute(
          c,
          {
            id: "acme.shadow",
            tier: "introspection",
            scope: "ops:shadow:read",
            path: "/:name",
          },
          (route) => route.transform(() => ({})),
        );
      },
    });
    await expect(
      bootServer((builder) =>
        builder
          .with({
            servers: { default: { port: 0, host: "127.0.0.1" } },
            ops: { tiers: { introspection: true } },
            plugins: [shadow],
          } as CraftConfig)
          .routes([]),
      ),
    ).rejects.toMatchObject({
      rc: "RC5053",
      message: expect.stringMatching(/literal segment/),
    });
  });

  /**
   * @case An ops route declares a route-scope throttle through prepare
   * @preconditions Open introspection tier; an ops route with `prepare` adding a reject-mode throttle of one call per minute
   * @expectedResult The first call is 200, the second 429 with Retry-After and RC5013, as on any route
   */
  test("runs route-scope operations declared in prepare", async () => {
    const limited = definePlugin({
      id: "acme.limited",
      optional: [OPS],
      bind(c) {
        opsRoute(
          c,
          {
            id: "acme.limited",
            tier: "introspection",
            scope: "ops:limited:read",
            path: "/limited",
            prepare: (route) =>
              route.throttle({ rate: 1, per: "minute", mode: "reject" }),
          },
          (route) => route.transform(() => ({ ok: true })),
        );
      },
    });
    const booted = await bootServer((builder) =>
      builder
        .with({
          servers: { default: { port: 0, host: "127.0.0.1" } },
          ops: { tiers: { introspection: true } },
          plugins: [limited],
        } as CraftConfig)
        .routes([]),
    );
    t = booted.ctx;
    const base = `http://127.0.0.1:${String(booted.port)}`;
    expect((await fetch(`${base}/ops/limited`)).status).toBe(200);
    const second = await fetch(`${base}/ops/limited`);
    expect(second.status).toBe(429);
    expect(second.headers.get("retry-after")).not.toBeNull();
    expect(await second.json()).toMatchObject({ code: "RC5013" });
  });

  /**
   * @case The ops surface lives on a named server other than default
   * @preconditions Servers "default" and "admin"; `ops: { server: "admin" }` with the introspection tier open; the queues plugin
   * @expectedResult The capability route and the built-in listing answer on the admin server and not on the default one
   */
  test("serves ops routes on the server ops names", async () => {
    const ports = new Map<string, number>();
    const booted = await bootServer((builder) =>
      builder
        .on("server:listening", ({ details }) => {
          const { server, port } = details as { server: string; port: number };
          ports.set(server, port);
        })
        .with({
          servers: {
            default: { port: 0, host: "127.0.0.1" },
            admin: { port: 0, host: "127.0.0.1" },
          },
          http: {},
          ops: { server: "admin", tiers: { introspection: true } },
          plugins: [queues],
        } as CraftConfig)
        .routes([]),
    );
    t = booted.ctx;
    const admin = `http://127.0.0.1:${String(ports.get("admin"))}`;
    const main = `http://127.0.0.1:${String(ports.get("default"))}`;
    expect((await fetch(`${admin}/ops/queues`)).status).toBe(200);
    expect((await fetch(`${admin}/ops/routes`)).status).toBe(200);
    expect((await fetch(`${main}/ops/queues`)).status).toBe(404);
  });
  /**
   * @case Framework routes on an http mount follow the framework door's wire; an application route on the same mount keeps its own
   * @preconditions Open introspection tier; plugin ops routes raising RC5059 and RC5014; an application GET route and an application route that throws on the ops mount
   * @expectedResult RC5059 is 400 with its message; another failure is 500 with its code and no message; HEAD on a plugin GET route is its GET status with no body, and a wrong method there lists HEAD beside GET; the application route answers 500 with no code and HEAD stays 405
   */
  test("framework routes carry the code, a page refusal and HEAD", async () => {
    const booted = await bootServer((builder) =>
      builder
        .with({
          servers: { default: { port: 0, host: "127.0.0.1" } },
          ops: { tiers: { introspection: true } },
          plugins: [queues, failing],
        } as CraftConfig)
        .routes([
          craft()
            .id("app-throws")
            .from(http({ mount: "ops", path: "/app", method: "GET" }))
            .transform(() => {
              throw rcError("RC5014", undefined, { message: "app detail" });
            }),
        ]),
    );
    t = booted.ctx;
    const base = `http://127.0.0.1:${String(booted.port)}`;

    const page = await fetch(`${base}/ops/pages`);
    expect(page.status).toBe(400);
    expect(await page.json()).toEqual({
      error: "bad request",
      message: "The page limit must be a positive integer.",
    });

    const broken = await fetch(`${base}/ops/broken`);
    expect(broken.status).toBe(500);
    expect(await broken.json()).toEqual({
      error: "internal server error",
      code: "RC5014",
    });

    const head = await fetch(`${base}/ops/queues`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    const post = await fetch(`${base}/ops/queues`, { method: "POST" });
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, HEAD");

    const app = await fetch(`${base}/ops/app`);
    expect(app.status).toBe(500);
    expect(await app.json()).toEqual({ error: "internal server error" });
    expect((await fetch(`${base}/ops/app`, { method: "HEAD" })).status).toBe(
      405,
    );
  });
});
