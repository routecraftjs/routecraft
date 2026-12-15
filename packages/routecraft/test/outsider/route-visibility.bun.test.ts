import { afterEach, describe, expect, test } from "bun:test";
import {
  craft,
  definePlugin,
  direct,
  http,
  noop,
  opsPlugin,
  type RouteOrigin,
} from "@routecraft/routecraft";
import { bootServer, type TestContext } from "@routecraft/testing";

/**
 * A third-party plugin that contributes building-block routes: one left at
 * the plugin default, one declared internal, one on an http source, and one
 * whose id the application also declares.
 */
const buildingBlocks = definePlugin({
  id: "acme.building-blocks",
  bind(c) {
    c.routes.register(
      craft()
        .id("acme-lookup")
        .description("Look a record up")
        .from(direct<{ key: string }>())
        .transform((body) => ({ found: body.key }))
        .build()[0]!,
      craft()
        .id("acme-step")
        .visibility("internal")
        .from(direct())
        .transform(() => ({ step: true }))
        .build()[0]!,
      craft()
        .id("acme-callback")
        .from(http({ path: "/acme/callback", method: "POST" }))
        .to(noop())
        .build()[0]!,
      craft()
        .id("orders")
        .from(direct())
        .transform(() => ({ from: "plugin" }))
        .build()[0]!,
    );
  },
});

describe("outsider: a plugin's routes and their visibility", () => {
  let t: TestContext | undefined;
  let base = "";

  afterEach(async () => {
    await t?.stop();
    t = undefined;
  });

  async function boot(): Promise<void> {
    const booted = await bootServer((builder) =>
      builder
        .with({
          servers: { default: { port: 0, host: "127.0.0.1" } },
          http: {},
          plugins: [
            buildingBlocks,
            opsPlugin({ tiers: { introspection: true, dispatch: true } }),
          ],
        })
        .routes([
          craft()
            .id("orders")
            .from(direct())
            .transform(() => ({ from: "app" })),
          craft()
            .id("invoices")
            .from(http({ path: "/invoices", method: "POST" }))
            .to(noop()),
        ]),
    );
    t = booted.ctx;
    base = `http://127.0.0.1:${String(booted.port)}`;
  }

  async function dispatch(
    id: string,
    body: unknown,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await fetch(`${base}/ops/routes/${id}/exchanges`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return {
      status: res.status,
      body: (await res.json()) as Record<string, unknown>,
    };
  }

  /**
   * @case The ops listing shows only public routes
   * @preconditions A plugin registers a default-level, an internal and an http route; the application registers two routes
   * @expectedResult The listing holds the application's routes only, and each plugin route is still described by id
   */
  test("the ops listing leaves out the plugin's routes", async () => {
    await boot();
    const res = await fetch(`${base}/ops/routes`);
    const listing = (await res.json()) as { items: { id: string }[] };
    expect(listing.items.map((r) => r.id).sort()).toEqual([
      "invoices",
      "orders",
    ]);
    for (const id of ["acme-lookup", "acme-step", "acme-callback"]) {
      expect((await fetch(`${base}/ops/routes/${id}`)).status).toBe(200);
    }
  });

  /**
   * @case Ops dispatch reaches a hidden route by id and refuses an internal one
   * @preconditions The instance above, dispatch open
   * @expectedResult The hidden route answers 200 with its body and its started event carries its level and origin; the internal one answers 409 naming the declaration
   */
  test("dispatch by id reaches hidden, not internal", async () => {
    await boot();
    const started: unknown[] = [];
    t!.ctx.on("route:exchange:started", ({ details }) => {
      if (details.routeId === "acme-lookup") {
        started.push([details.visibility, details.registeredBy]);
      }
    });
    const hidden = await dispatch("acme-lookup", { key: "k-1" });
    expect(started).toEqual([
      ["hidden", { kind: "plugin", plugin: "acme.building-blocks" }],
    ]);
    expect(hidden.status).toBe(200);
    expect(hidden.body["body"]).toEqual({ found: "k-1" });

    const internal = await dispatch("acme-step", {});
    expect(internal.status).toBe(409);
    expect(JSON.stringify(internal.body)).toContain(
      '.visibility(\\"internal\\")',
    );
  });

  /**
   * @case OpenAPI documents only public http routes
   * @preconditions The plugin's http route at /acme/callback and the application's at /invoices
   * @expectedResult /openapi.json carries /invoices and not /acme/callback
   */
  test("openapi leaves out the plugin's http route", async () => {
    await boot();
    const doc = (await (await fetch(`${base}/openapi.json`)).json()) as {
      paths: Record<string, unknown>;
    };
    expect(Object.keys(doc.paths)).toContain("/invoices");
    expect(Object.keys(doc.paths)).not.toContain("/acme/callback");
  });

  /**
   * @case A plugin route yields to an application route of the same id
   * @preconditions The plugin and the application both declare "orders"
   * @expectedResult The boot succeeds and a dispatch to "orders" runs the application's route
   */
  test("the application's route wins an id clash", async () => {
    await boot();
    const orders = await dispatch("orders", {});
    expect(orders.status).toBe(200);
    expect(orders.body["body"]).toEqual({ from: "app" });
  });

  /**
   * @case The kernel stamps who registered each route
   * @preconditions The instance above
   * @expectedResult Each plugin route carries the plugin's id and its level, each application route carries the application and "public"
   */
  test("registeredBy and the default levels are stamped", async () => {
    await boot();
    const origin = (id: string) => {
      const definition = t!.ctx
        .getRoutes()
        .find((r) => r.definition.id === id)!.definition;
      return [definition.registeredBy, definition.visibility];
    };
    const plugin: RouteOrigin = {
      kind: "plugin",
      plugin: "acme.building-blocks",
    };
    expect(origin("acme-lookup")).toEqual([plugin, "hidden"]);
    expect(origin("acme-step")).toEqual([plugin, "internal"]);
    expect(origin("acme-callback")).toEqual([plugin, "hidden"]);
    expect(origin("orders")).toEqual([
      { kind: "app" } as RouteOrigin,
      "public",
    ]);
  });

  /**
   * @case Health judges hidden and internal routes like any other
   * @preconditions The instance above
   * @expectedResult `/health/routes` lists the plugin's hidden and internal routes beside the application's: visibility decides who may find a route, never whether its failure counts
   */
  test("health counts hidden and internal routes", async () => {
    await boot();
    const res = await fetch(`${base}/health/routes`);
    const health = (await res.json()) as {
      routes: Record<string, { status: string }>;
    };
    expect(Object.keys(health.routes)).toEqual(
      expect.arrayContaining(["acme-lookup", "acme-step", "orders"]),
    );
  });
});
