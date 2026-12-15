import { afterEach, describe, expect, test } from "bun:test";
import { testContext, type TestContext } from "@routecraft/testing";
import {
  craft,
  definePlugin,
  direct,
  noop,
  rcCodeOf,
  registerCapability,
  type RouteDefinition,
} from "../src/index.ts";
import { CraftContext } from "../src/context.ts";

/** A plugin that registers one direct route under `id`. */
function registersRoute(id: string) {
  return definePlugin({
    id: "acme.blocks",
    bind(c) {
      c.routes.register(
        craft()
          .id(id)
          .from(direct())
          .transform(() => ({ from: "plugin" }))
          .build()[0]!,
      );
    },
  });
}

/** What the context holds for a route id. */
function held(ctx: CraftContext, id: string): RouteDefinition {
  return ctx.getRoutes().find((r) => r.definition.id === id)!.definition;
}

/**
 * The kernel's half of route visibility: who registered a route is stamped
 * by the context, on its own copy, and the plugin-yields rule holds only
 * while the context starts.
 */
describe("route provenance and the yield rule", () => {
  let t: TestContext | undefined;

  afterEach(async () => {
    await t?.stop().catch(() => undefined);
    t = undefined;
  });

  /**
   * @case A definition claims another origin, then is changed after registration
   * @preconditions An application route built with `registeredBy` set to a plugin, registered, then the caller's object rewritten
   * @expectedResult The context holds `{ kind: "app" }` and `"public"` throughout: the stamp is the kernel's, on a copy, so neither a forged field nor a later write reaches it
   */
  test("the stamp cannot be forged or changed afterwards", async () => {
    const definition = craft()
      .id("orders")
      .from(direct())
      .to(noop())
      .build()[0]!;
    const forged = {
      ...definition,
      registeredBy: { kind: "plugin", plugin: "acme.blocks" },
    } as RouteDefinition;
    const ctx = new CraftContext({});
    ctx.registerRoutes(forged);

    (forged as { visibility?: string }).visibility = "internal";
    (forged as { registeredBy?: unknown }).registeredBy = {
      kind: "plugin",
      plugin: "other",
    };

    expect(held(ctx, "orders").registeredBy).toEqual({ kind: "app" });
    expect(held(ctx, "orders").visibility).toBe("public");
    expect(held(ctx, "orders")).not.toBe(forged);
  });

  /**
   * @case One definition registered in two contexts
   * @preconditions The same definition object registered by an application in one context and by a plugin in another
   * @expectedResult Each context stamps its own copy, so the second registration does not rewrite the first context's origin
   */
  test("a definition shared by two contexts is stamped in each", async () => {
    const definition = craft()
      .id("shared")
      .from(direct())
      .to(noop())
      .build()[0]!;
    const app = new CraftContext({});
    app.registerRoutes(definition);

    t = await testContext()
      .with({
        plugins: [
          definePlugin({
            id: "acme.blocks",
            bind(c) {
              c.routes.register(definition);
            },
          }),
        ],
      })
      .build();

    expect(held(app, "shared").registeredBy).toEqual({ kind: "app" });
    expect(held(t.ctx, "shared").registeredBy).toEqual({
      kind: "plugin",
      plugin: "acme.blocks",
    });
    expect(held(t.ctx, "shared").visibility).toBe("hidden");
  });

  /**
   * @case An application route arrives after start under a plugin route's id
   * @preconditions A started context whose plugin registered "orders"; `registerRoutes` then called with an application "orders"
   * @expectedResult RC1002, the plugin's route keeps running and the context stops cleanly: displacing a running route would leave its subscription without a controller
   */
  test("after start an id clash is RC1002, not a yield", async () => {
    t = await testContext()
      .with({ plugins: [registersRoute("orders")] })
      .routes(craft().id("keeps-running").from(direct()).to(noop()))
      .build();
    await t.startAndWaitReady();

    let error: unknown;
    try {
      t.ctx.registerRoutes(
        craft().id("orders").from(direct()).to(noop()).build()[0]!,
      );
    } catch (caught: unknown) {
      error = caught;
    }
    expect(rcCodeOf(error)).toBe("RC1002");
    expect(held(t.ctx, "orders").registeredBy).toEqual({
      kind: "plugin",
      plugin: "acme.blocks",
    });
    await t.stop();
    t = undefined;
  });

  /**
   * @case A plugin registers an id an application route already holds
   * @preconditions A context with the application's "orders" registered before plugins bind, then a plugin registering "orders"
   * @expectedResult The plugin's route is dropped and the application's stays, the same winner as in the usual order
   */
  test("a plugin route yields when the application's came first", async () => {
    const ctx = new CraftContext({ plugins: [registersRoute("orders")] });
    ctx.registerRoutes(
      craft().id("orders").from(direct()).to(noop()).build()[0]!,
    );
    await ctx.initPlugins();

    expect(
      ctx.getRoutes().filter((r) => r.definition.id === "orders"),
    ).toHaveLength(1);
    expect(held(ctx, "orders").registeredBy).toEqual({ kind: "app" });
  });

  /**
   * @case A directly built context whose plugins bind inside start()
   * @preconditions The application's "orders" registered on a new context, then start() binding a plugin that registers "orders"
   * @expectedResult The start succeeds and the application's route is held: binding inside start() still yields
   */
  test("a plugin binding inside start() still yields", async () => {
    const ctx = new CraftContext({ plugins: [registersRoute("orders")] });
    ctx.registerRoutes(
      craft().id("orders").from(direct()).to(noop()).build()[0]!,
    );
    const running = ctx.start();
    try {
      await ctx.whenStarted();
      expect(held(ctx, "orders").registeredBy).toEqual({ kind: "app" });
    } finally {
      await ctx.stop();
      await running.catch(() => undefined);
    }
  });

  /**
   * @case An adapter hands registerCapability a capability declared internal
   * @preconditions A started context; registerCapability with visibility "internal"
   * @expectedResult RC5003, and the endpoint is not advertised
   */
  test("registerCapability refuses an internal capability", async () => {
    t = await testContext()
      .routes(craft().id("open").from(direct()).to(noop()))
      .build();
    await t.startAndWaitReady();
    let error: unknown;
    try {
      registerCapability(t.ctx, { endpoint: "secret", visibility: "internal" });
    } catch (caught: unknown) {
      error = caught;
    }
    expect(rcCodeOf(error)).toBe("RC5003");
    expect(t.ctx.capabilities().some((c) => c.endpoint === "secret")).toBe(
      false,
    );
  });

  /**
   * @case A batch with an invalid route and a yielding clash
   * @preconditions A plugin route "orders"; the application registers its own "orders" together with a route that has no source
   * @expectedResult RC1001 and the plugin's "orders" is still held: a refused batch changes nothing
   */
  test("a refused batch displaces nothing", async () => {
    const ctx = new CraftContext({ plugins: [registersRoute("orders")] });
    await ctx.initPlugins();
    const broken = {
      ...craft().id("broken").from(direct()).to(noop()).build()[0]!,
      sources: [],
    } as RouteDefinition;

    let error: unknown;
    try {
      ctx.registerRoutes(
        craft().id("orders").from(direct()).to(noop()).build()[0]!,
        broken,
      );
    } catch (caught: unknown) {
      error = caught;
    }
    expect(rcCodeOf(error)).toBe("RC1001");
    expect(held(ctx, "orders").registeredBy).toEqual({
      kind: "plugin",
      plugin: "acme.blocks",
    });
  });
});

describe(".visibility()", () => {
  /**
   * @case A level outside the three, and a second call
   * @preconditions `.visibility("secret")`, then `.visibility()` twice on one route
   * @expectedResult RC2001 both times, naming the three levels and the single call
   */
  test("refuses an unknown level and a second declaration", () => {
    const codeOf = (build: () => unknown): [unknown, string] => {
      try {
        build();
      } catch (error: unknown) {
        return [rcCodeOf(error), (error as Error).message];
      }
      return [undefined, ""];
    };
    const [unknownCode, unknownMessage] = codeOf(() =>
      craft().visibility("secret" as never),
    );
    expect(unknownCode).toBe("RC2001");
    expect(unknownMessage).toMatch(/"public", "hidden" or "internal"/);

    const [twiceCode, twiceMessage] = codeOf(() =>
      craft().visibility("hidden").visibility("public"),
    );
    expect(twiceCode).toBe("RC2001");
    expect(twiceMessage).toMatch(/only be called once/);
  });
});
