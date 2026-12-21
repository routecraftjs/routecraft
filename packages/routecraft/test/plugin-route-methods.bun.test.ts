import { afterEach, describe, expect, expectTypeOf, test } from "bun:test";
import { testContext, type TestContext } from "@routecraft/testing";
import {
  definePlugin,
  defineProject,
  direct,
  noop,
  otherwise,
  rcCodeOf,
  step,
  when,
  wrapper,
  type Body,
  type BodyOf,
  type Exchange,
  type PluginContext,
  type RouteDefinition,
  type Step,
  type Adapter,
  type StepHookInfo,
  type WrapperFactory,
} from "../src/index.ts";
import {
  continuationTailHash,
  describeSchema,
} from "../src/kernel/continuation/hash.ts";

interface Order {
  readonly id: string;
  readonly total: number;
}

/**
 * A bulkhead as a plugin: `.bulkhead()` before `.from()` stores a limit on
 * the route, after it wraps the next step. The wrapper records every step
 * it ran around, so a test can see where it was placed.
 */
function bulkheadPlugin(ran: string[] = []) {
  return definePlugin({
    id: "test.bulkhead",
    wrappers: {
      bulkhead: (opts: { readonly max: number }) =>
        wrapper(
          async (next, exchange) => {
            ran.push(`${opts.max}:${String(exchange.body)}`);
            return next();
          },
          { kind: "test.bulkhead", options: opts },
        ),
    },
    routeOptions: {
      bulkhead: (opts: { readonly max: number }) => {
        if (opts.max < 1) throw new Error("max must be at least 1");
        return opts;
      },
    },
  });
}

/** A plugin whose only method configures a route. */
const labelled = definePlugin({
  id: "test.labelled",
  routeOptions: {
    label: (value: string) => value,
  },
});

/** A plugin whose only method wraps the next step, with a callback typed by the body. */
const audited = definePlugin({
  id: "test.audited",
  wrappers: {
    audit: (note: (body: Body) => string) =>
      wrapper(
        async (next, exchange) => {
          note(exchange.body as never);
          return next();
        },
        { kind: "test.audit", options: {} },
      ),
  },
});

/**
 * A check as a plugin: `.check()` before `.from()` is a route option, after
 * it a step option its own `step` hooks read, so a before hook may park.
 */
function checkPlugin(seen: string[] = []) {
  const record = (_ex: Exchange, info: StepHookInfo): void => {
    const values = info.step.options?.["test.check"]?.["check"];
    if (values !== undefined) {
      seen.push(`${info.when}:${info.step.label}:${values.join("+")}`);
    }
  };
  return definePlugin({
    id: "test.check",
    routeOptions: { check: (name: string) => name },
    stepOptions: {
      check: (name: string) => {
        if (name === "") throw new Error("name a rule set");
        return name;
      },
    },
    hooks: {
      step: [
        { id: "check-in", when: "before", phase: "observe", run: record },
        { id: "check-out", when: "after", phase: "observe", run: record },
      ],
    },
  });
}

/** What `run` threw, or `undefined` when it returned. */
function thrownBy(run: () => unknown): unknown {
  try {
    run();
  } catch (err) {
    return err;
  }
  return undefined;
}

describe("plugin wrappers and route options", () => {
  let t: TestContext | undefined;

  afterEach(async () => {
    if (t) await t.stop();
    t = undefined;
  });

  /**
   * @case One plugin method called before .from() and after it
   * @preconditions A project installing the bulkhead plugin; a route calls .bulkhead({ max: 10 }) before .from() and .bulkhead({ max: 2 }) before a transform
   * @expectedResult The route definition stores the route-scope value under the plugin id, the wrapper runs around the transform only, and the body type is unchanged
   */
  test("position picks route scope or step scope", async () => {
    const ran: string[] = [];
    const project = defineProject({ plugins: [bulkheadPlugin(ran)] });
    const route = project
      .craft()
      .id("limited")
      .bulkhead({ max: 10 })
      .from<string>(direct())
      .bulkhead({ max: 2 })
      .transform((body) => body.toUpperCase());
    expectTypeOf<BodyOf<typeof route>>().toEqualTypeOf<string>();

    t = await testContext()
      .with(project.config)
      .routes(route.to(noop()))
      .build();
    await t.startAndWaitReady();

    expect(await t.client.sendDirect("limited", "a")).toBe("A");
    expect(ran).toEqual(["2:a"]);
    expect(t.ctx.getRouteById("limited")?.definition.pluginOptions).toEqual({
      "test.bulkhead": { bulkhead: [{ max: 10 }] },
    });
  });

  /**
   * @case A plugin reads its route options from its own hook
   * @preconditions A plugin with a route option and an admitted observe hook that reads c.routes.get(info.routeId)
   * @expectedResult The hook sees the value the route stored, every call in call order
   */
  test("a plugin reads its own route options", async () => {
    const seen: unknown[] = [];
    let ctx: PluginContext | undefined;
    const reader = definePlugin({
      id: "test.reader",
      routeOptions: { mark: (value: string) => value },
      hooks: {
        admitted: {
          id: "read",
          phase: "observe",
          run: (_ex, info) => {
            const definition = ctx?.routes.get(info.routeId)?.definition;
            seen.push(definition?.pluginOptions?.["test.reader"]?.["mark"]);
          },
        },
      },
      bind(c) {
        ctx = c;
      },
    });
    const project = defineProject({ plugins: [reader] });

    t = await testContext()
      .with(project.config)
      .routes(
        project
          .craft()
          .id("marked")
          .mark("a")
          .mark("b")
          .from(direct())
          .to(noop()),
      )
      .build();
    await t.startAndWaitReady();
    await t.client.sendDirect("marked", "x");

    expect(seen).toEqual([["a", "b"]]);
  });

  /**
   * @case A wrapper's callback is typed by the body where the method is called
   * @preconditions The audited plugin's wrapper takes (body: Body) => string; a route calls it on an order body
   * @expectedResult The callback's parameter is the order, the method is absent before .from(), and a route option is absent after it
   */
  test("wrappers and route options are typed by position", () => {
    const project = defineProject({ plugins: [audited, labelled] });
    project
      .craft()
      .label("orders")
      .from<Order>(direct())
      .audit((order) => {
        expectTypeOf(order).toEqualTypeOf<Order>();
        return order.id;
      })
      .to(noop());

    // @ts-expect-error a wrapper wraps a step, so it does not exist before .from()
    expect(() => project.craft().audit(() => "x")).toThrow();
    // @ts-expect-error a route option configures the route, so it does not exist after .from()
    void project.craft().from(direct()).label;
  });

  /**
   * @case A method called where it cannot apply
   * @preconditions A wrapper-only method before .from(); a route-option-only method inside a choice branch; a route-option-only method after a step
   * @expectedResult The first two are RC2001 naming where to call them; the third stages the next route, as .id() and .tag() do
   */
  test("a method in the wrong position is refused or stages the next route", () => {
    const { craft: build } = defineProject({ plugins: [audited, labelled] });
    const loose = build() as unknown as Record<
      string,
      (...a: unknown[]) => unknown
    >;

    let caught: unknown;
    try {
      loose["audit"]!(() => "x");
    } catch (err) {
      caught = err;
    }
    expect(rcCodeOf(caught)).toBe("RC2001");
    expect((caught as Error).message).toContain("after .from()");

    caught = undefined;
    try {
      build()
        .id("branchy")
        .from(direct())
        .choice(
          when(
            () => true,
            (b) =>
              (b as unknown as Record<string, (v: string) => unknown>)[
                "label"
              ]!("x") as never,
          ),
          otherwise((b) => b.to(noop())),
        );
    } catch (err) {
      caught = err;
    }
    expect(rcCodeOf(caught)).toBe("RC2001");

    const routes = (
      build().id("first").from(direct()).to(noop()) as unknown as {
        label(v: string): {
          from(s: unknown): { to(d: unknown): { build(): RouteDefinition[] } };
        };
      }
    )
      .label("second")
      .from(direct())
      .to(noop())
      .build();
    expect(routes[0]!.pluginOptions).toBeUndefined();
    expect(routes[1]!.pluginOptions).toEqual({
      "test.labelled": { label: ["second"] },
    });
  });

  /**
   * @case A route option factory that rejects its arguments
   * @preconditions The bulkhead route option throws for max below 1
   * @expectedResult The build fails at the call with the plugin's own error
   */
  test("a route option validates its arguments at the call", () => {
    const { craft: build } = defineProject({ plugins: [bulkheadPlugin()] });
    expect(() => build().bulkhead({ max: 0 })).toThrow(
      "max must be at least 1",
    );
  });

  /**
   * @case Names that cannot become one method
   * @preconditions A wrapper named like a builder method; one plugin declaring a name as a step and as a wrapper; two plugins declaring one route option name
   * @expectedResult Each is RC1116
   */
  test("a name collision is RC1116", () => {
    const shadow = definePlugin({
      id: "test.shadow",
      wrappers: { to: () => wrapper((next) => next(), { kind: "test.to" }) },
    });
    const both = definePlugin({
      id: "test.both",
      steps: { twice: () => step<Body, Body>((exchange) => exchange.body) },
      wrappers: {
        twice: () => wrapper((next) => next(), { kind: "test.twice" }),
      },
    });
    const other = definePlugin({
      id: "test.other",
      routeOptions: { label: (value: string) => value },
    });

    for (const plugins of [[shadow], [both], [labelled, other]]) {
      let caught: unknown;
      try {
        defineProject({ plugins }).craft();
      } catch (err) {
        caught = err;
      }
      expect(rcCodeOf(caught)).toBe("RC1116");
    }
  });

  /**
   * @case A plugin wrapper that returns a plain step instead of a wrapper
   * @preconditions An untyped wrappers entry whose fold returns the inner step unchanged, which the StepWrapper type refuses
   * @expectedResult Building the route fails with RC1117 naming the wrapper
   */
  test("a wrapper must be a WrapperStep", () => {
    const passthrough = () => (inner: Step<Adapter>) => inner;
    const bare = definePlugin({
      id: "test.bare",
      wrappers: { passthrough: passthrough as unknown as WrapperFactory },
    });
    const { craft: build } = defineProject({ plugins: [bare] });
    let caught: unknown;
    try {
      build().id("bare").from(direct()).passthrough().to(noop());
    } catch (err) {
      caught = err;
    }
    expect(rcCodeOf(caught)).toBe("RC1117");
    expect((caught as Error).message).toContain("passthrough");
  });

  /**
   * @case A plugin wrapper around an operation no wrapper may wrap
   * @preconditions A route calls .bulkhead() right before .split()
   * @expectedResult The build fails with RC5003, as for the core wrappers
   */
  test("a plugin wrapper refuses what core wrappers refuse", () => {
    const { craft: build } = defineProject({ plugins: [bulkheadPlugin()] });
    let caught: unknown;
    try {
      build().id("split").from<string[]>(direct()).bulkhead({ max: 1 }).split();
    } catch (err) {
      caught = err;
    }
    expect(rcCodeOf(caught)).toBe("RC5003");
  });

  /**
   * @case A route built with a plugin's wrapper and route option in an application without that plugin
   * @preconditions The route is built through a project that installs the bulkhead plugin; the test context installs nothing
   * @expectedResult The route refuses to start with RC1111 naming the plugin
   */
  test("a route using an uninstalled plugin's methods does not start", async () => {
    const { craft: build } = defineProject({ plugins: [bulkheadPlugin()] });
    t = await testContext()
      .routes(
        build().id("orphan").from(direct()).bulkhead({ max: 1 }).to(noop()),
      )
      .build();
    let caught: unknown;
    try {
      await t.ctx.start();
    } catch (err) {
      caught = err;
    }
    expect(rcCodeOf(caught)).toBe("RC1111");
    expect((caught as Error).message).toContain("test.bulkhead");
  });

  /**
   * @case A hook that asks only for routes using its plugin
   * @preconditions A plugin with a route option and an admitted observe hook declared uses: true; one route calls the option, one route does not
   * @expectedResult The hook runs for the first route only
   */
  test("uses: true selects the routes that use the plugin", async () => {
    const heard: string[] = [];
    const scoped = definePlugin({
      id: "test.scoped",
      routeOptions: { scoped: () => true },
      hooks: {
        admitted: {
          id: "hear",
          phase: "observe",
          uses: true,
          run: (_ex: Exchange, info) => {
            heard.push(info.routeId);
          },
        },
      },
    });
    const project = defineProject({ plugins: [scoped] });

    t = await testContext()
      .with(project.config)
      .routes([
        project.craft().id("in").scoped().from(direct()).to(noop()),
        project.craft().id("out").from(direct()).to(noop()),
      ])
      .build();
    await t.startAndWaitReady();
    await t.client.sendDirect("in", "x");
    await t.client.sendDirect("out", "x");

    expect(heard).toEqual(["in"]);
  });
});

describe("plugin wrapper fingerprints", () => {
  /**
   * @case One plugin wrapper with different options
   * @preconditions Routes built with a project installing the bulkhead plugin, one wrapping a step with max 1 and one with max 2
   * @expectedResult Their continuation hashes differ; the same options hash alike
   */
  test("a wrapper's identity is part of the fingerprint", () => {
    const { craft: build } = defineProject({ plugins: [bulkheadPlugin()] });
    const tail = (max: number) =>
      build()
        .id(`limited-${max}`)
        .from(direct())
        .bulkhead({ max })
        .to(noop())
        .build()[0]!.steps;
    const schema = describeSchema();

    expect(continuationTailHash(tail(1), schema)).not.toBe(
      continuationTailHash(tail(2), schema),
    );
    expect(continuationTailHash(tail(1), schema)).toBe(
      continuationTailHash(tail(1), schema),
    );
  });
});

describe("plugin step options", () => {
  let t: TestContext | undefined;

  afterEach(async () => {
    if (t) await t.stop();
    t = undefined;
  });

  /**
   * @case Step options reach the plugin's step hooks on the next step only
   * @preconditions The check plugin; a route calls .check("a").check("b") before a transform, .check("c") inside a choice branch, and .check("r") before .from()
   * @expectedResult The hooks see ["a","b"] on the transform and ["c"] on the branch step, nothing elsewhere; the route option is stored apart; no extra step is described
   */
  test("step options attach to the next step", async () => {
    const seen: string[] = [];
    const project = defineProject({ plugins: [checkPlugin(seen)] });
    const route = project
      .craft()
      .id("checked")
      .check("r")
      .from<string>(direct())
      .check("a")
      .check("b")
      .transform((body) => body.toUpperCase())
      .choice(otherwise((b) => b.check("c").to(noop())))
      .to(noop());
    expectTypeOf<BodyOf<typeof route>>().toEqualTypeOf<string>();

    t = await testContext().with(project.config).routes(route).build();
    await t.startAndWaitReady();

    expect(await t.client.sendDirect("checked", "x")).toBe("X");
    expect(seen).toEqual([
      "before:transform:a+b",
      "after:transform:a+b",
      "before:to:c",
      "after:to:c",
    ]);
    const definition = t.ctx.getRouteById("checked")!.definition;
    expect(definition.pluginOptions).toEqual({
      "test.check": { check: ["r"] },
    });
    expect(definition.steps.map((s) => String(s.operation))).toEqual([
      "transform",
      "choice",
      "to",
    ]);
  });

  /**
   * @case A step option with no step after it
   * @preconditions The check plugin; one route ends on .check(), one branch ends on .check(), one call passes an empty name
   * @expectedResult Each is refused at build: RC2001 for the orphans, the factory's own error for the bad argument
   */
  test("an orphaned step option is refused", () => {
    const { craft: build } = defineProject({ plugins: [checkPlugin()] });
    const atEnd = thrownBy(() => {
      build().id("end").from(direct()).to(noop()).check("a").build();
    });
    const inBranch = thrownBy(() => {
      build()
        .id("branch")
        .from(direct())
        .choice(otherwise((b) => b.to(noop()).check("a")))
        .build();
    });

    expect(rcCodeOf(atEnd)).toBe("RC2001");
    expect(rcCodeOf(inBranch)).toBe("RC2001");
    expect(() => build().from(direct()).check("")).toThrow("name a rule set");
  });

  /**
   * @case A step option is part of the continuation fingerprint
   * @preconditions Two routes that differ only in the step option's value
   * @expectedResult Their tail hashes differ
   */
  test("a step option changes the fingerprint", () => {
    const { craft: build } = defineProject({ plugins: [checkPlugin()] });
    const tail = (name: string) =>
      build().id(`c-${name}`).from(direct()).check(name).to(noop()).build()[0]!
        .steps;
    const schema = describeSchema();

    expect(continuationTailHash(tail("a"), schema)).not.toBe(
      continuationTailHash(tail("b"), schema),
    );
  });

  /**
   * @case A repeatable plugin declares a step option, or a plugin declares one that is not a function
   * @preconditions Two descriptors installed in turn
   * @expectedResult Each is refused before any plugin binds, with RC1117
   */
  test("the host checks the new descriptor fields", async () => {
    const repeated = definePlugin({
      id: "test.repeated",
      repeatable: true,
      stepOptions: { mark: () => true },
    });
    const broken = {
      id: "test.broken",
      routeOptions: { mark: "x" },
    } as unknown as ReturnType<typeof definePlugin>;
    for (const plugin of [repeated, broken]) {
      const thrown = await testContext()
        .with({ plugins: [plugin] })
        .build()
        .then((built) => built.startAndWaitReady().then(() => built.stop()))
        .catch((err: unknown) => err);
      expect(rcCodeOf(thrown)).toBe("RC1117");
    }
  });

  /**
   * @case One plugin declares a name as a wrapper and as a step option
   * @preconditions A plugin with wrappers.x and stepOptions.x
   * @expectedResult RC1116
   */
  test("a wrapper and a step option may not share a name", () => {
    const both = definePlugin({
      id: "test.both",
      wrappers: {
        x: () =>
          wrapper(async (next) => next(), { kind: "test.x", options: {} }),
      },
      stepOptions: { x: () => true },
    });
    const thrown = thrownBy(() => {
      defineProject({ plugins: [both] }).craft();
    });
    expect(rcCodeOf(thrown)).toBe("RC1116");
  });
});
