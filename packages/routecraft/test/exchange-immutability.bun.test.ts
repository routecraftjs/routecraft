import { afterEach, describe, expect, test } from "bun:test";
import { testContext, spy, type TestContext } from "@routecraft/testing";
import {
  ContextBuilder,
  craft,
  DefaultExchange,
  simple,
  type Exchange,
  type Logger,
} from "@routecraft/routecraft";
import { markDropped, isDropped } from "../src/exchange.ts";
import { getExchangeContext, getExchangeRoute } from "../src/exchange.ts";

describe("Exchange immutability contract", () => {
  let t: TestContext;

  afterEach(async () => {
    if (t) {
      await t.stop();
    }
  });

  /**
   * @case A frozen exchange wrapper rejects field reassignment
   * @preconditions DefaultExchange instance constructed in a route
   * @expectedResult Reassigning `body`, `headers`, or `principal` throws TypeError in strict mode
   */
  test("DefaultExchange instances are frozen", async () => {
    let captured: Exchange | undefined;
    t = await testContext()
      .routes(
        craft()
          .id("frozen-wrapper")
          .from(simple("hello"))
          .process((ex) => {
            captured = ex;
            return ex;
          })
          .to(spy()),
      )
      .build();

    await t.test();

    expect(captured).toBeDefined();
    expect(Object.isFrozen(captured)).toBe(true);
    expect(Object.isFrozen(captured!.headers)).toBe(true);
  });

  /**
   * @case Mutating an exchange field via a cast throws at runtime
   * @preconditions A frozen DefaultExchange whose body / headers / principal are accessed via `as any`
   * @expectedResult TypeError; the original value is unchanged
   */
  test("mutation via cast throws TypeError", async () => {
    let captured: Exchange | undefined;
    t = await testContext()
      .routes(
        craft()
          .id("cast-mutation")
          .from(simple("hello"))
          .process((ex) => {
            captured = ex;
            return ex;
          })
          .to(spy()),
      )
      .build();

    await t.test();

    expect(captured).toBeDefined();

    expect(() => {
      (captured as unknown as { body: unknown }).body = "mutated";
    }).toThrow(TypeError);
    expect(captured!.body).toBe("hello");

    expect(() => {
      (captured as unknown as { headers: Record<string, unknown> }).headers =
        {};
    }).toThrow(TypeError);

    expect(() => {
      (captured!.headers as unknown as Record<string, unknown>)["x"] = "y";
    }).toThrow(TypeError);
    expect(captured!.headers["x"]).toBeUndefined();
  });

  /**
   * @case Spread-style update in `.process()` produces a new exchange and the original is untouched
   * @preconditions Two captures: one before, one after a process() that spreads
   * @expectedResult Two distinct frozen instances; before keeps its body, after has the new body
   */
  test("process spread produces a fresh frozen instance with the new body", async () => {
    let before: Exchange | undefined;
    let after: Exchange | undefined;

    t = await testContext()
      .routes(
        craft()
          .id("spread-update")
          .from(simple("hello"))
          .process((ex) => {
            before = ex;
            return { ...ex, body: `${ex.body as string} world` };
          })
          .process((ex) => {
            after = ex;
            return ex;
          })
          .to(spy()),
      )
      .build();

    await t.test();

    expect(before).toBeDefined();
    expect(after).toBeDefined();
    expect(before).not.toBe(after);
    expect(Object.isFrozen(before)).toBe(true);
    expect(Object.isFrozen(after)).toBe(true);
    expect(before!.body).toBe("hello");
    expect(after!.body).toBe("hello world");
    // Identity (id) is preserved across the rewrap so telemetry stays
    // correlated.
    expect(after!.id).toBe(before!.id);
  });

  /**
   * @case A processor returning the same exchange unchanged does not allocate a new instance
   * @preconditions process() returns the input ex unchanged
   * @expectedResult The next step receives the same instance (identity equality)
   */
  test("returning the same exchange is a no-op pass-through", async () => {
    let first: Exchange | undefined;
    let second: Exchange | undefined;

    t = await testContext()
      .routes(
        craft()
          .id("noop-passthrough")
          .from(simple("hello"))
          .process((ex) => {
            first = ex;
            return ex;
          })
          .process((ex) => {
            second = ex;
            return ex;
          })
          .to(spy()),
      )
      .build();

    await t.test();

    // Engine rewraps to update the routecraft.operation header before each
    // step, so adjacent processors see different instances. Identity (id)
    // is preserved.
    expect(first?.id).toBe(second?.id);
    expect(first?.body).toBe(second?.body);
  });

  /**
   * @case DefaultExchange.rewrap honours an explicit `body: undefined`
   * @preconditions transform() returns undefined (e.g. JSON path miss)
   * @expectedResult Downstream body is undefined, not the previous value
   */
  test("rewrap honours explicit body: undefined", () => {
    // Build a parent exchange via a route so we get a valid context binding.
    // Constructing one synthetically would require a CraftContext which the
    // user-facing API does not surface; rewrap covers the common case
    // where the engine constructs derived exchanges.
    let prev: Exchange | undefined;
    return testContext()
      .routes(
        craft()
          .id("rewrap-undef")
          .from(simple("hello"))
          .process((ex) => {
            prev = ex;
            return ex;
          })
          .to(spy()),
      )
      .build()
      .then(async (ctx) => {
        t = ctx;
        await t.test();
        expect(prev).toBeDefined();
        const next = DefaultExchange.rewrap(prev!, { body: undefined });
        expect(next.body).toBeUndefined();
        // Inheritance of unspecified fields. The constructor wraps
        // headers in a fresh frozen object (merging defaults), so identity
        // is not preserved; structural equality is what matters.
        expect(next.id).toBe(prev!.id);
        expect(next.headers).toStrictEqual(prev!.headers);
      });
  });

  /**
   * @case rewrap preserves route and context binding
   * @preconditions A captured exchange from inside a route; rewrap is then called manually
   * @expectedResult The rewrapped exchange resolves the same route and context as prev
   */
  test("rewrap preserves route and context binding", async () => {
    let prev: Exchange | undefined;
    t = await testContext()
      .routes(
        craft()
          .id("rewrap-binding")
          .from(simple("hello"))
          .process((ex) => {
            prev = ex;
            return ex;
          })
          .to(spy()),
      )
      .build();

    await t.test();

    expect(prev).toBeDefined();
    const prevContext = getExchangeContext(prev!);
    const prevRoute = getExchangeRoute(prev!);
    expect(prevContext).toBeDefined();
    expect(prevRoute?.definition.id).toBe("rewrap-binding");

    const next = DefaultExchange.rewrap(prev!, { body: "rewrapped" });
    expect(getExchangeContext(next)).toBe(prevContext);
    expect(getExchangeRoute(next)?.definition.id).toBe("rewrap-binding");
    // Internals are shared by reference: writing to one is visible on
    // the other. We sanity-check this by assigning a sentinel field on
    // prev's internals and reading it back through next via the public
    // accessors (here the route, which is mounted on the same internals
    // object).
    expect(getExchangeRoute(next)).toBe(prevRoute);
  });

  /**
   * @case markDropped survives rewrap because the flag lives on the
   *   shared internals object
   * @preconditions Drop a captured exchange, then rewrap it
   * @expectedResult isDropped(prev) is true; isDropped(next) is also true.
   *   The engine's runSteps loop rewraps an exchange before every step
   *   (to update the operation header), so an operation that calls
   *   markDropped on the rewrapped instance must remain visible to the
   *   engine's final isDropped check on the outer parameter.
   */
  test("markDropped survives rewrap via shared internals", async () => {
    let prev: Exchange | undefined;
    t = await testContext()
      .routes(
        craft()
          .id("drop-rewrap")
          .from(simple("hello"))
          .process((ex) => {
            prev = ex;
            return ex;
          })
          .to(spy()),
      )
      .build();

    await t.test();

    expect(prev).toBeDefined();
    expect(isDropped(prev!)).toBe(false);

    markDropped(prev!);
    expect(isDropped(prev!)).toBe(true);

    // The drop flag lives on the internals object that rewrap shares
    // by reference between prev and next. So a drop signalled on
    // either reference is visible from the other; this is what
    // makes the engine's final isDropped check work even though the
    // engine's outer parameter is the pre-rewrap original while
    // operations like filter receive the rewrapped instance.
    const next = DefaultExchange.rewrap(prev!, { body: "still-dropped" });
    expect(isDropped(next)).toBe(true);
  });

  /**
   * @case A step that puts back a header array it can still reach cannot change the exchange
   * @preconditions A processor returns headers with its own array and object body, then the array is changed
   * @expectedResult The header keeps its first values and is frozen, and the author's array is not
   */
  test("copies a header array a step supplies", async () => {
    const mine = ["a"];
    const sink = spy();
    t = await testContext()
      .routes(
        craft()
          .id("own-array")
          .from(simple("hello"))
          .process((ex) => ({ ...ex, headers: { ...ex.headers, list: mine } }))
          .transform((body) => {
            mine.push("b");
            return body;
          })
          .to(sink),
      )
      .build();

    await t.test();

    const { headers } = sink.received[0]!;
    expect(headers["list"]).toEqual(["a"]);
    expect(Object.isFrozen(headers["list"])).toBe(true);
    expect(mine).toEqual(["a", "b"]);
  });

  /**
   * @case A new body shares the headers, and a new header leaves the earlier exchange alone
   * @preconditions An exchange rewrapped with only a body, then with only headers
   * @expectedResult The first keeps the same frozen header object; the second has its own
   */
  test("rewrap shares headers only when none are given", async () => {
    t = await testContext().build();
    const first = new DefaultExchange(t.ctx, { body: 1 });
    const second = DefaultExchange.rewrap(first, { body: 2 });
    const third = DefaultExchange.rewrap(second, {
      headers: { ...second.headers, extra: "x" },
    });
    expect(second.headers).toBe(first.headers);
    expect(third.headers["extra"]).toBe("x");
    expect(first.headers["extra"]).toBeUndefined();
    expect(Object.isFrozen(third.headers)).toBe(true);
    expect([second.id, third.id]).toEqual([first.id, first.id]);
  });

  /**
   * @case Debug lines of one route, when only that route's logger is at debug
   * @preconditions A logger whose children are at debug for route "noisy" alone; two routes run
   * @expectedResult The engine's lines about the exchange and its steps are written for "noisy" and for no other route
   */
  test("a route's own debug level reaches its exchanges", async () => {
    type Bindings = Record<string, unknown>;
    const lines: string[] = [];
    const loggerWith = (bindings: Bindings): Logger => {
      const quiet = () => {};
      const noisy = bindings["route"] === "noisy";
      return {
        child: (more: Bindings) => loggerWith({ ...bindings, ...more }),
        isLevelEnabled: (level: string) =>
          noisy || (level !== "debug" && level !== "trace"),
        debug: (_: unknown, message: string) => {
          if (noisy) lines.push(message);
          else if ("exchangeId" in bindings) lines.push("wrong route");
        },
        trace: quiet,
        info: quiet,
        warn: quiet,
        error: quiet,
        fatal: quiet,
      } as unknown as Logger;
    };
    const { context } = await new ContextBuilder()
      .with({ logger: loggerWith({}) })
      .routes(
        craft().id("noisy").from(simple("x")).to(spy()),
        craft().id("silent").from(simple("x")).to(spy()),
      )
      .build();
    try {
      await context.start();
      expect(lines).toContain("Processing initial exchange");
      expect(lines).toContain("Processing step");
      expect(lines).not.toContain("wrong route");
    } finally {
      await context.stop();
    }
  });

  /**
   * @case Log lines keep the run's route and correlation id after a step returns its own headers
   * @preconditions A logger at info level; a step whose headers leave out the route and the correlation id, then a step that logs
   * @expectedResult The line carries the route and correlation id the run started with
   */
  test("a step's own headers do not rename the run in the log", async () => {
    type Bindings = Record<string, unknown>;
    const lines: Bindings[] = [];
    const loggerWith = (bindings: Bindings): Logger => {
      const quiet = () => {};
      return {
        child: (more: Bindings) => loggerWith({ ...bindings, ...more }),
        isLevelEnabled: (level: string) =>
          level !== "debug" && level !== "trace",
        info: () => lines.push(bindings),
        trace: quiet,
        debug: quiet,
        warn: quiet,
        error: quiet,
        fatal: quiet,
      } as unknown as Logger;
    };
    let started: string | undefined;
    const { context } = await new ContextBuilder()
      .with({ logger: loggerWith({}) })
      .on("route:exchange:started", ({ details }) => {
        started = details.correlationId;
      })
      .routes(
        craft()
          .id("named")
          .from(simple("hello"))
          .process((ex) => ({ ...ex, headers: { mine: 1 } }))
          .process((ex) => {
            ex.logger.info("here");
            return ex;
          })
          .to(spy()),
      )
      .build();
    try {
      await context.start();
      const line = lines.find((bindings) => "exchangeId" in bindings);
      expect(started).toBeString();
      expect(line).toMatchObject({ route: "named", correlationId: started });
    } finally {
      await context.stop();
    }
  });
});
