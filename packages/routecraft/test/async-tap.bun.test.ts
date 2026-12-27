import { afterEach, describe, expect, mock, test } from "bun:test";
import { testContext, spy, type TestContext } from "@routecraft/testing";
import { craft, simple } from "@routecraft/routecraft";
import { getExchangeRoute } from "../src/exchange.ts";

describe("Async Tap Execution", () => {
  let t: TestContext;

  afterEach(async () => {
    if (t) {
      await t.stop();
    }
  });

  /**
   * @case Verify tap runs asynchronously (fire-and-forget)
   * @preconditions Route with a tap that ends only when the test lets it
   * @expectedResult The step after the tap runs while the tap is still waiting
   */
  test("tap executes asynchronously", async () => {
    const order: string[] = [];
    let letTapEnd = (): void => {};
    const held = new Promise<void>((resolve) => (letTapEnd = resolve));

    t = await testContext()
      .routes(
        craft()
          .id("test-async-tap")
          .from(simple({ data: "test" }))
          .tap(async () => {
            await held;
            order.push("tap");
          })
          .to(() => {
            order.push("route");
            letTapEnd();
          }),
      )
      .build();
    await t.test();

    expect(order).toEqual(["route", "tap"]);
  });

  /**
   * @case Verify tap receives exchange snapshot with correlation
   * @preconditions Route with tap operation
   * @expectedResult Tap receives new ID and preserves correlation ID
   */
  test("tap receives exchange snapshot with correlation", async () => {
    const tapSpy = spy();
    let originalCorrelationId: string | undefined;

    t = await testContext()
      .routes(
        craft()
          .id("test-tap-snapshot")
          .from(simple({ data: "test" }))
          .to((ex) => {
            originalCorrelationId = ex.headers["routecraft.correlation_id"] as
              string | undefined;
          })
          .tap(tapSpy)
          .to(() => {}),
      )
      .build();

    await t.ctx.start();

    // Wait for tap to execute
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(tapSpy.received).toHaveLength(1);
    const tapExchange = tapSpy.received[0];

    // Tap exchange should have new ID (snapshot)
    expect(tapExchange.id).toBeDefined();
    expect(typeof tapExchange.id).toBe("string");

    // Correlation ID is preserved in snapshot
    expect(tapExchange.headers["routecraft.correlation_id"]).toBe(
      originalCorrelationId,
    );
  });

  /**
   * @case Verify tap errors don't affect main route
   * @preconditions Tap that throws an error
   * @expectedResult Route completes successfully despite tap error
   */
  test("tap errors don't affect main route", async () => {
    const s = spy();

    t = await testContext()
      .routes(
        craft()
          .id("test-tap-error")
          .from(simple({ data: "test" }))
          .tap(async () => {
            throw new Error("Tap failed");
          })
          .to(s),
      )
      .build();

    await t.ctx.start();

    // Route should complete successfully
    expect(s.received).toHaveLength(1);
  });

  /**
   * @case Verify tap return values are ignored
   * @preconditions Tap that returns a value
   * @expectedResult Body unchanged, return value discarded
   */
  test("tap return values are ignored", async () => {
    const s = spy();

    t = await testContext()
      .routes(
        craft()
          .id("test-tap-return")
          .from(simple({ original: "data" }))
          .tap(async () => {
            return { tapResult: "ignored" };
          })
          .to(s),
      )
      .build();

    await t.ctx.start();

    expect(s.received).toHaveLength(1);
    expect(s.received[0].body).toEqual({ original: "data" });
  });

  /**
   * @case Verify context.stop() waits for tap jobs (route drain)
   * @preconditions Multiple slow tap operations
   * @expectedResult stop() drains routes and waits for all taps to complete
   */
  test("context.stop() waits for tap jobs via route drain", async () => {
    const tap1Completed = mock();
    const tap2Completed = mock();
    const tap3Completed = mock();

    t = await testContext()
      .routes(
        craft()
          .id("test-drain")
          .from(simple([1, 2, 3]))
          .tap(async () => {
            await new Promise((resolve) => setTimeout(resolve, 20));
            tap1Completed();
          })
          .tap(async () => {
            await new Promise((resolve) => setTimeout(resolve, 30));
            tap2Completed();
          })
          .tap(async () => {
            await new Promise((resolve) => setTimeout(resolve, 40));
            tap3Completed();
          })
          .to(() => {}),
      )
      .build();

    await t.ctx.start();

    // stop() aborts sources then drains routes (waits for handlers + taps)
    await t.stop();

    // All taps should be completed after stop
    expect(tap1Completed).toHaveBeenCalledTimes(3); // 3 messages
    expect(tap2Completed).toHaveBeenCalledTimes(3);
    expect(tap3Completed).toHaveBeenCalledTimes(3);
  });

  /**
   * @case Verify context.stop() drains before stopping
   * @preconditions Route with tap operations
   * @expectedResult stop() waits for all tap jobs
   */
  test("context.stop() drains before stopping", async () => {
    const tapCompleted = mock();

    t = await testContext()
      .routes(
        craft()
          .id("test-stop-drain")
          .from(simple({ data: "test" }))
          .tap(async () => {
            await new Promise((resolve) => setTimeout(resolve, 30));
            tapCompleted();
          })
          .to(() => {}),
      )
      .build();

    await t.ctx.start();

    // Stop should wait for tap to complete
    await t.stop();

    // Tap should be completed after stop
    expect(tapCompleted).toHaveBeenCalledTimes(1);
  });

  /**
   * @case Verify multiple taps execute in parallel
   * @preconditions Three taps, where each waits for the one after it
   * @expectedResult All three end, last one first, which only works in parallel
   */
  test("multiple taps execute in parallel", async () => {
    const tapOrder: number[] = [];
    let endSecond = (): void => {};
    let endThird = (): void => {};
    const second = new Promise<void>((resolve) => (endSecond = resolve));
    const third = new Promise<void>((resolve) => (endThird = resolve));

    t = await testContext()
      .routes(
        craft()
          .id("test-parallel-taps")
          .from(simple({ data: "test" }))
          .tap(async () => {
            await second;
            tapOrder.push(1);
          })
          .tap(async () => {
            await third;
            tapOrder.push(2);
            endSecond();
          })
          .tap(() => {
            tapOrder.push(3);
            endThird();
          })
          .to(() => {}),
      )
      .build();

    await t.ctx.start();
    await t.stop();

    expect(tapOrder).toEqual([3, 2, 1]);
  });

  /**
   * @case The tap snapshot is route-less (detached observation copy)
   * @preconditions Route with a .tap() whose target reads getExchangeRoute(snapshot)
   * @expectedResult getExchangeRoute returns undefined on the snapshot, so route-reading adapters (e.g. block resolvers) see no binding
   */
  test("tap snapshot carries no route binding", async () => {
    let routeOnSnapshot: unknown = "unset";

    t = await testContext()
      .routes(
        craft()
          .id("tap-route-less")
          .from(simple({ data: "x" }))
          .tap((ex) => {
            routeOnSnapshot = getExchangeRoute(ex);
          })
          .to(() => {}),
      )
      .build();

    await t.ctx.start();
    await t.stop();

    // The detached snapshot must not be bound to the live route: the old
    // snapshotExchange left it route-less and shared cloneExchange must
    // preserve that for tap (multicast paths opt in to route binding).
    expect(routeOnSnapshot).toBeUndefined();
  });
});
