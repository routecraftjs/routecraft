import { afterEach, describe, expect, test } from "bun:test";
import { testContext, spy, type TestContext } from "@routecraft/testing";
import {
  craft,
  direct,
  noop,
  simple,
  type ThrottleOptions,
} from "@routecraft/routecraft";
import { resolveThrottleOptions } from "../src/operations/throttle-wrapper.ts";

/** Poll until `predicate` returns true or `timeoutMs` elapses. */
async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2000,
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("waitFor timed out");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("Throttle wrapper (.throttle())", () => {
  let t: TestContext;

  afterEach(async () => {
    if (t) await t.stop();
  });

  /**
   * @case Throttle admits a burst up to the rate, then paces the rest without dropping any exchange
   * @preconditions Route with .throttle({ rate: 5 }) over seven concurrent exchanges
   * @expectedResult All seven are delivered; the two beyond the burst are paced, so total wall time is at least one refill interval
   */
  test("paces exchanges beyond the burst, none dropped", async () => {
    const s = spy();
    const start = Date.now();

    t = await testContext()
      .routes(
        craft()
          .id("throttle-pace")
          .from(simple([0, 1, 2, 3, 4, 5, 6]))
          .throttle({ rate: 5 })
          .to(s),
      )
      .build();

    await t.test();
    const elapsed = Date.now() - start;

    expect(t.errors).toHaveLength(0);
    // Every exchange is admitted; throttle delays, never drops.
    expect(s.received).toHaveLength(7);
    expect(
      s.received.map((e) => e.body).sort((a, b) => Number(a) - Number(b)),
    ).toEqual([0, 1, 2, 3, 4, 5, 6]);
    // Capacity defaults to the rate (5), so two exchanges pace at ~200ms
    // each. Allow generous scheduling tolerance below the ideal ~400ms.
    expect(elapsed).toBeGreaterThanOrEqual(300);
  });

  /**
   * @case Throttle emits passed for every admission and delayed only for paced exchanges
   * @preconditions Route with .throttle({ rate: 5 }) over six concurrent exchanges; event subscribers registered
   * @expectedResult Six route:throttle:passed events (five immediate, one waited) and one route:throttle:delayed, all scope "step"
   */
  test("emits route:throttle:passed and route:throttle:delayed", async () => {
    const passed: { waited: boolean; scope: string; stepLabel: string }[] = [];
    const delayed: { waitMs: number; scope: string }[] = [];

    t = await testContext()
      .on("route:throttle:passed", (payload) => {
        passed.push(
          payload.details as {
            waited: boolean;
            scope: string;
            stepLabel: string;
          },
        );
      })
      .on("route:throttle:delayed", (payload) => {
        delayed.push(payload.details as { waitMs: number; scope: string });
      })
      .routes(
        craft()
          .id("throttle-events")
          .from(simple([0, 1, 2, 3, 4, 5]))
          .throttle({ rate: 5 })
          .to(spy()),
      )
      .build();

    await t.test();

    expect(passed).toHaveLength(6);
    expect(passed.every((p) => p.scope === "step")).toBe(true);
    expect(passed.filter((p) => p.waited === false)).toHaveLength(5);
    expect(passed.filter((p) => p.waited === true)).toHaveLength(1);

    expect(delayed).toHaveLength(1);
    expect(delayed[0]).toMatchObject({ scope: "step" });
    expect(delayed[0].waitMs).toBeGreaterThan(0);
  });

  /**
   * @case A `key` partitions the limit so each key gets its own bucket
   * @preconditions .throttle({ rate: 2, key: (ex) => ex.body.u }) over three exchanges each for users "a" and "b"
   * @expectedResult Each user bursts 2 then paces 1 (so exactly 2 delayed, one per user, carrying that user's key); a single global bucket would have delayed 4
   */
  test("key partitions the limit per user", async () => {
    const s = spy();
    const delayed: { key?: string }[] = [];
    const passed: { key?: string; waited: boolean }[] = [];

    t = await testContext()
      .on("route:throttle:delayed", (payload) => {
        delayed.push(payload.details as { key?: string });
      })
      .on("route:throttle:passed", (payload) => {
        passed.push(payload.details as { key?: string; waited: boolean });
      })
      .routes(
        craft()
          .id("throttle-keyed")
          .from(
            simple([
              { u: "a" },
              { u: "a" },
              { u: "a" },
              { u: "b" },
              { u: "b" },
              { u: "b" },
            ]),
          )
          .throttle({ rate: 2, key: (ex) => (ex.body as { u: string }).u })
          .to(s),
      )
      .build();

    await t.test();

    expect(t.errors).toHaveLength(0);
    expect(s.received).toHaveLength(6);
    // Two buckets, each: 2 immediate + 1 paced. A single global bucket
    // (rate 2) would instead pace 4 of the 6.
    expect(delayed).toHaveLength(2);
    expect(delayed.map((d) => d.key).sort()).toEqual(["a", "b"]);
    // Every admission reports the key it was charged against.
    expect(passed).toHaveLength(6);
    expect(passed.every((p) => p.key === "a" || p.key === "b")).toBe(true);
  });

  /**
   * @case `burst` decouples capacity from the rate
   * @preconditions .throttle({ rate: 2, burst: 1 }) over two concurrent exchanges
   * @expectedResult Capacity is 1, so only the first admits immediately and the second paces (one delayed), independent of the rate
   */
  test("burst controls capacity independently of rate", async () => {
    const s = spy();
    const delayed: unknown[] = [];

    t = await testContext()
      .on("route:throttle:delayed", (payload) => {
        delayed.push(payload.details);
      })
      .routes(
        craft()
          .id("throttle-burst")
          .from(simple([0, 1]))
          .throttle({ rate: 2, burst: 1 })
          .to(s),
      )
      .build();

    await t.test();

    expect(t.errors).toHaveLength(0);
    expect(s.received).toHaveLength(2);
    expect(delayed).toHaveLength(1);
  });

  /**
   * @case A wrapped step shared by two routes in one application reports each route's own id on its throttle events
   * @preconditions One built definition registered twice under different ids, so both routes run the same step-scope ThrottleWrapperStep instance; one exchange sent to each
   * @expectedResult route:throttle:passed carries the id of the route the exchange ran on for both, rather than the first route's id baked into a gate shared by the second
   */
  test("a step-scope gate shared by two routes scopes its events per route", async () => {
    const routeIds: string[] = [];
    const [shared] = craft()
      .id("shared-a")
      .from(direct())
      .throttle({ rate: 100 })
      .transform((body) => body)
      .to(noop())
      .build();

    t = await testContext()
      .on("route:throttle:passed", (p) => {
        routeIds.push((p.details as { routeId: string }).routeId);
      })
      .routes([shared!, { ...shared!, id: "shared-b" }])
      .build();
    await t.startAndWaitReady();

    await t.client.sendDirect("shared-a", 1);
    await t.client.sendDirect("shared-b", 2);

    expect(routeIds).toEqual(["shared-a", "shared-b"]);
  });

  /**
   * @case Multiple route-scope .throttle() calls AND-combine into independent gates
   * @preconditions .throttle({ rate: 5 }).throttle({ rate: 100 }) before .from() over seven exchanges
   * @expectedResult All seven are delivered and the slower (rate 5) gate dominates the pacing, so total time reflects it
   */
  test("stacks multiple route-scope throttles (all must admit)", async () => {
    const s = spy();
    const start = Date.now();

    t = await testContext()
      .routes(
        craft()
          .id("throttle-multi")
          .throttle({ rate: 5 })
          .throttle({ rate: 100 })
          .from(simple([0, 1, 2, 3, 4, 5, 6]))
          .to(s),
      )
      .build();

    await t.test();
    const elapsed = Date.now() - start;

    expect(t.errors).toHaveLength(0);
    expect(s.received).toHaveLength(7);
    // The rate-5 gate paces two exchanges (~200ms each) even though the
    // rate-100 gate would admit them all instantly: both gates apply.
    expect(elapsed).toBeGreaterThanOrEqual(300);
  });

  /**
   * @case Route-scope throttle (before .from()) paces the whole pipeline with scope "route"
   * @preconditions Route with .throttle({ rate: 5 }) staged before .from() over six concurrent exchanges
   * @expectedResult All six are delivered and the throttle events carry scope "route"
   */
  test("route-scope .throttle() paces with scope route", async () => {
    const s = spy();
    const passed: { scope: string }[] = [];

    t = await testContext()
      .on("route:throttle:passed", (payload) => {
        passed.push(payload.details as { scope: string });
      })
      .routes(
        craft()
          .id("throttle-route-scope")
          .throttle({ rate: 5 })
          .from(simple([0, 1, 2, 3, 4, 5]))
          .to(s),
      )
      .build();

    await t.test();

    expect(t.errors).toHaveLength(0);
    expect(s.received).toHaveLength(6);
    expect(passed).toHaveLength(6);
    expect(passed.every((p) => p.scope === "route")).toBe(true);
  });

  /**
   * @case Reject mode works at route scope (before .from()) too, not just step scope
   * @preconditions Route with .throttle({ rate: 1, mode: "reject" }) staged before .from() over three concurrent exchanges
   * @expectedResult One exchange is admitted (scope "route"); the other two are rejected with RC5013 and emit route:throttle:rejected with scope "route"
   */
  test("route-scope .throttle() reject mode refuses over-limit exchanges", async () => {
    const s = spy();
    const rejected: { scope: string }[] = [];

    t = await testContext()
      .on("route:throttle:rejected", (payload) => {
        rejected.push(payload.details as { scope: string });
      })
      .routes(
        craft()
          .id("throttle-route-reject")
          .throttle({ rate: 1, mode: "reject" })
          .from(simple([0, 1, 2]))
          .to(s),
      )
      .build();

    await t.test();

    expect(s.received).toHaveLength(1);
    expect(t.refusals).toHaveLength(2);
    expect(t.refusals.every((e) => e.rc === "RC5013")).toBe(true);
    expect(rejected).toHaveLength(2);
    expect(rejected.every((r) => r.scope === "route")).toBe(true);
  });

  /**
   * @case Route-scope throttle sits OUTSIDE route-scope retry, so a retried exchange is admitted only once
   * @preconditions Route with .throttle().retry() before .from() over one exchange whose step fails on its first attempt
   * @expectedResult The pipeline retries and succeeds, but the throttle gate admits the exchange exactly once (one passed event for two attempts)
   */
  test("route-scope throttle admits once across retry attempts", async () => {
    const s = spy();
    const passed: unknown[] = [];
    let calls = 0;

    t = await testContext()
      .on("route:throttle:passed", (payload) => {
        passed.push(payload.details);
      })
      .routes(
        craft()
          .id("throttle-outside-retry")
          .throttle({ rate: 100 })
          .retry({ maxAttempts: 3, backoff: 1 })
          .from(simple("in"))
          .transform((body: string) => {
            calls++;
            if (calls === 1) throw new Error("first attempt fails");
            return body.toUpperCase();
          })
          .to(s),
      )
      .build();

    await t.test();

    expect(t.errors).toHaveLength(0);
    expect(calls).toBe(2);
    expect(s.received).toHaveLength(1);
    expect(s.received[0].body).toBe("IN");
    // Admission happens once, before retry re-runs the tail: were the
    // gate inside retry, this would be 2.
    expect(passed).toHaveLength(1);
  });

  /**
   * @case A non-default time unit (per: "minute") is accepted
   * @preconditions Route with .throttle({ rate: 600, per: "minute" }) over three exchanges
   * @expectedResult All three are delivered (600/min, a burst of 600 admits them immediately)
   */
  test("accepts a per-minute window", async () => {
    const s = spy();

    t = await testContext()
      .routes(
        craft()
          .id("throttle-per-minute")
          .from(simple([0, 1, 2]))
          .throttle({ rate: 600, per: "minute" })
          .to(s),
      )
      .build();

    await t.test();

    expect(t.errors).toHaveLength(0);
    expect(s.received).toHaveLength(3);
  });

  /**
   * @case Route shutdown cancels a pending pacing wait without dropping the exchange
   * @preconditions Route with .throttle({ rate: 1, per: "minute" }) over two exchanges; the context is stopped while the second paces
   * @expectedResult Both exchanges are delivered even though the second's ~60s wait is cut short by shutdown
   */
  test("shutdown cuts the pacing wait short; the exchange still runs", async () => {
    const s = spy();

    t = await testContext()
      .routes(
        craft()
          .id("throttle-cancel")
          // Rate of 1/min: capacity 1, so the first bursts and the
          // second must wait ~60s -- long enough to interrupt.
          .throttle({ rate: 1, per: "minute" })
          .from(simple([0, 1]))
          .to(s),
      )
      .build();

    await t.startAndWaitReady();
    // Let the first burst through and the second enter its pacing wait.
    await new Promise((resolve) => setTimeout(resolve, 30));
    await t.stop();

    await waitFor(() => s.received.length === 2);
    expect(s.received).toHaveLength(2);
  });

  /**
   * @case Invalid throttle options are rejected at build time
   * @preconditions Throttle wrappers configured with a missing rate, a non-positive rate, a bad unit, a non-positive burst, and a non-positive maxKeys
   * @expectedResult Building the route throws RC5003 before any exchange is processed
   */
  test("rejects invalid options at build time", () => {
    expect(() =>
      craft()
        .id("throttle-no-rate")
        .from(simple("in"))
        // @ts-expect-error -- rate is required
        .throttle({})
        .to(spy()),
    ).toThrow(/rate/);

    expect(() =>
      craft()
        .id("throttle-zero")
        .from(simple("in"))
        .throttle({ rate: 0 })
        .to(spy()),
    ).toThrow(/rate/);

    expect(() =>
      craft()
        .id("throttle-bad-unit")
        // Cast through unknown to exercise the runtime `per` guard that
        // protects plain-JS callers (the type already rejects this).
        .throttle({ rate: 10, per: "fortnight" } as unknown as ThrottleOptions)
        .from(simple("in"))
        .to(spy()),
    ).toThrow(/per/);

    expect(() =>
      craft()
        .id("throttle-bad-burst")
        .from(simple("in"))
        .throttle({ rate: 10, burst: 0 })
        .to(spy()),
    ).toThrow(/burst/);

    expect(() =>
      craft()
        .id("throttle-bad-maxkeys")
        .from(simple("in"))
        .throttle({ rate: 10, key: () => "k", maxKeys: 0 })
        .to(spy()),
    ).toThrow(/maxKeys/);

    // An "effectively unlimited" maxKeys would OOM via LRU pre-allocation.
    expect(() =>
      craft()
        .id("throttle-huge-maxkeys")
        .from(simple("in"))
        .throttle({ rate: 10, key: () => "k", maxKeys: 100_000_000 })
        .to(spy()),
    ).toThrow(/maxKeys/);
  });

  /**
   * @case A throwing key selector fails the exchange with a clear error rather than a generic failure
   * @preconditions .throttle({ key }) whose selector dereferences a missing field and throws
   * @expectedResult The exchange fails on the default error path with an RC5003 message naming the key selector
   */
  test("a throwing key selector fails with a clear error", async () => {
    t = await testContext()
      .routes(
        craft()
          .id("throttle-key-throws")
          .from(simple("in"))
          .throttle({
            rate: 10,
            // A selector that throws (e.g. dereferencing a missing field).
            key: () => {
              throw new Error("no principal");
            },
          })
          .to(spy()),
      )
      .build();

    await t.test();

    expect(t.errors).toHaveLength(1);
    expect(t.errors[0].message).toMatch(/key/);
  });

  /**
   * @case A sub-1 burst is floored so the first call still admits immediately
   * @preconditions .throttle({ rate: 2, burst: 0.5 }) over a single exchange
   * @expectedResult Capacity floors at 1, so the lone exchange passes without pacing (no delayed event)
   */
  test("floors a sub-1 burst so the first call is not paced", async () => {
    const s = spy();
    const delayed: unknown[] = [];

    t = await testContext()
      .on("route:throttle:delayed", (payload) => {
        delayed.push(payload.details);
      })
      .routes(
        craft()
          .id("throttle-small-burst")
          .from(simple("only"))
          .throttle({ rate: 2, burst: 0.5 })
          .to(s),
      )
      .build();

    await t.test();

    expect(t.errors).toHaveLength(0);
    expect(s.received).toHaveLength(1);
    expect(delayed).toHaveLength(0);
  });

  /**
   * @case Reject mode fails over-limit exchanges fast with RC5013 instead of pacing them
   * @preconditions .throttle({ rate: 1, mode: "reject" }) over three concurrent exchanges
   * @expectedResult The first is admitted; the other two are rejected (RC5013 on the error path) and emit route:throttle:rejected with a retryAfterMs hint
   */
  test("reject mode refuses over-limit exchanges with RC5013", async () => {
    const s = spy();
    const rejected: { retryAfterMs: number }[] = [];

    t = await testContext()
      .on("route:throttle:rejected", (payload) => {
        rejected.push(payload.details as { retryAfterMs: number });
      })
      .routes(
        craft()
          .id("throttle-reject")
          .from(simple([0, 1, 2]))
          .throttle({ rate: 1, mode: "reject" })
          .to(s),
      )
      .build();

    await t.test();

    // Capacity 1: one admitted, two rejected (rejection does not consume
    // a token, so it never paces).
    expect(s.received).toHaveLength(1);
    expect(t.errors).toHaveLength(2);
    expect(t.errors.every((e) => e.rc === "RC5013")).toBe(true);
    expect(rejected).toHaveLength(2);
    expect(rejected.every((r) => r.retryAfterMs > 0)).toBe(true);
  });

  /**
   * @case An invalid mode is rejected at build time
   * @preconditions .throttle({ rate: 10, mode: "nope" })
   * @expectedResult Building the route throws RC5003 naming mode
   */
  test("rejects an invalid mode at build time", () => {
    expect(() =>
      craft()
        .id("throttle-bad-mode")
        .from(simple("in"))
        .throttle({ rate: 10, mode: "nope" as "delay" })
        .to(spy()),
    ).toThrow(/mode/);
  });

  /**
   * @case A configured label is carried on the throttle events
   * @preconditions .throttle({ rate: 100, label: "my-gate" }) over one exchange
   * @expectedResult The route:throttle:passed event carries label "my-gate"
   */
  test("carries a configured label on events", async () => {
    const passed: { label?: string }[] = [];

    t = await testContext()
      .on("route:throttle:passed", (payload) => {
        passed.push(payload.details as { label?: string });
      })
      .routes(
        craft()
          .id("throttle-label")
          .from(simple("x"))
          .throttle({ rate: 100, label: "my-gate" })
          .to(spy()),
      )
      .build();

    await t.test();

    expect(passed).toHaveLength(1);
    expect(passed[0].label).toBe("my-gate");
  });

  /**
   * @case Builder body type is preserved across .throttle()
   * @preconditions Route chaining .throttle() between typed transforms
   * @expectedResult The chain compiles with the string body flowing through the wrapper and produces the typed result
   */
  test("preserves the builder body type", async () => {
    const s = spy();

    t = await testContext()
      .routes(
        craft()
          .id("throttle-typed")
          .from(simple("typed"))
          .throttle({ rate: 100 })
          // Compile-time check: `body` must still be string here.
          .transform((body: string) => body.length)
          .to(s),
      )
      .build();

    await t.test();

    expect(t.errors).toHaveLength(0);
    expect(s.received[0].body).toBe(5);
  });

  /**
   * @case A step-scope throttle propagates an inner step failure to the default error path
   * @preconditions Step-scope .throttle() wrapping a step that throws, with no route-level .error() handler
   * @expectedResult The error surfaces on the default error path (t.errors), it is not swallowed by the gate
   */
  test("propagates inner step failure to the default error path", async () => {
    t = await testContext()
      .routes(
        craft()
          .id("throttle-inner-fail")
          .from(simple("in"))
          .throttle({ rate: 100 })
          .transform(() => {
            throw new Error("inner step broke");
          })
          .to(spy()),
      )
      .build();

    await t.test();

    expect(t.errors).toHaveLength(1);
    expect(t.errors[0].message).toContain("inner step broke");
  });

  /**
   * @case A step-scope inner failure cascades to the route-scope error handler
   * @preconditions Route with a route-scope .error() handler and a step-scope .throttle() wrapping a throwing step
   * @expectedResult The route-level handler receives the inner error and recovers, so t.errors stays empty
   */
  test("cascades an inner failure to the route-scope .error() handler", async () => {
    let handlerError: unknown;

    t = await testContext()
      .routes(
        craft()
          .id("throttle-cascade")
          .error((error) => {
            handlerError = error;
            return "handled";
          })
          .from(simple("in"))
          .throttle({ rate: 100 })
          .transform(() => {
            throw new Error("gated step broke");
          })
          .to(spy()),
      )
      .build();

    await t.test();

    expect(t.errors).toHaveLength(0);
    expect((handlerError as Error).message).toContain("gated step broke");
  });

  /**
   * @case Stacked step-scope wrappers: retry re-enters the throttle gate per attempt
   * @preconditions .retry({ maxAttempts: 2 }).throttle() wrapping a step that fails once then succeeds
   * @expectedResult Retry re-runs the throttle-wrapped step, the second attempt passes the gate and succeeds, none dropped
   */
  test("stacks under .retry() so each attempt re-enters the gate", async () => {
    const s = spy();
    let calls = 0;
    let passes = 0;

    t = await testContext()
      .on("route:throttle:passed", () => {
        passes++;
      })
      .routes(
        craft()
          .id("throttle-stacked")
          .from(simple("in"))
          .retry({ maxAttempts: 2, backoff: 1 })
          .throttle({ rate: 100 })
          .transform((body: string) => {
            calls++;
            if (calls === 1) throw new Error("first attempt fails");
            return body.toUpperCase();
          })
          .to(s),
      )
      .build();

    await t.test();

    expect(t.errors).toHaveLength(0);
    expect(calls).toBe(2);
    // Retry wraps throttle, so the gate is entered once per attempt.
    expect(passes).toBe(2);
    expect(s.received).toHaveLength(1);
    expect(s.received[0].body).toBe("IN");
  });

  /**
   * @case The `per` window accepts a Duration as well as a unit word
   * @preconditions The same rate resolved against a unit word, an equivalent duration string, and a window no unit word can name
   * @expectedResult "minute" and "60s" resolve to the identical refill rate, and "90s" resolves to a window a unit word could not express
   */
  test("resolves a Duration window as well as a unit word", () => {
    const windowOf = (per: NonNullable<ThrottleOptions["per"]>): number =>
      60 / resolveThrottleOptions({ rate: 60, per }).refillPerMs;

    expect(windowOf("minute")).toBe(60_000);
    expect(windowOf("60s")).toBe(60_000);
    expect(windowOf("1m")).toBe(60_000);
    // The point of the widening: a window no unit word names.
    expect(windowOf("90s")).toBe(90_000);
  });

  /**
   * @case A bare number in `per` is milliseconds, as it is everywhere a Duration is accepted
   * @preconditions `per: 60`, which reads like "per minute" but is not
   * @expectedResult It resolves to a 60ms window. This is the trap-shaped corner of accepting a Duration here, and it is pinned so the behaviour cannot drift silently
   */
  test("reads a bare number in per as milliseconds, not as a unit", () => {
    const resolved = resolveThrottleOptions({ rate: 60, per: 60 });

    expect(60 / resolved.refillPerMs).toBe(60);
    // Write per: "60s" (or per: "minute") for one per second over a minute.
    expect(
      60 / resolveThrottleOptions({ rate: 60, per: "60s" }).refillPerMs,
    ).toBe(60_000);
  });

  /**
   * @case A `per` that is neither a unit word nor a duration is refused at build time
   * @preconditions per set to an arbitrary string
   * @expectedResult Building throws RC5003 naming the option, rather than producing a NaN refill rate at runtime
   */
  test("refuses a per that is neither a unit word nor a duration", () => {
    expect(() =>
      resolveThrottleOptions({
        rate: 1,
        per: "banana" as NonNullable<ThrottleOptions["per"]>,
      }),
    ).toThrow(/throttle\(\{ per \}\)/);
  });

  /**
   * @case A prototype-chain key is not mistaken for a unit word
   * @preconditions per set to "constructor", which `in` would resolve through Object.prototype
   * @expectedResult It is refused, rather than producing a NaN refill rate and a limiter that silently never admits anything
   */
  test("refuses a prototype-chain key as a per unit", () => {
    expect(() =>
      resolveThrottleOptions({
        rate: 1,
        per: "constructor" as NonNullable<ThrottleOptions["per"]>,
      }),
    ).toThrow(/throttle\(\{ per \}\)/);
  });

  /**
   * @case A mistyped unit word names both accepted vocabularies
   * @preconditions per set to "minutes", a plural typo of a unit word
   * @expectedResult The refusal lists the unit words as well as the duration form, rather than quoting only the duration grammar at someone who meant a unit
   */
  test("names the unit words when one is mistyped", () => {
    expect(() =>
      resolveThrottleOptions({
        rate: 1,
        per: "minutes" as NonNullable<ThrottleOptions["per"]>,
      }),
    ).toThrow(/"minute"/);
  });
});
