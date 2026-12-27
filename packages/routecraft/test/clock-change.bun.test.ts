import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { setTimeout as sleep } from "node:timers/promises";
import { testContext, type TestContext } from "@routecraft/testing";
import { craft, direct, noop, timer } from "../src/index.ts";

const HOUR = 3_600_000;
const realNow = Date.now;

let t: TestContext | undefined;
let clock: ReturnType<typeof spyOn<DateConstructor, "now">> | undefined;

/** Set the system clock this many milliseconds away from the real time. */
function setClock(offset: number): void {
  clock ??= spyOn(Date, "now");
  clock.mockImplementation(() => realNow() + offset);
}

afterEach(async () => {
  clock?.mockRestore();
  clock = undefined;
  await t?.stop();
  t = undefined;
});

describe("setting the system clock while a route runs", () => {
  /**
   * @case Every duration a run reports, with the clock set an hour back or ahead in the middle of it
   * @preconditions A route that splits, filters, delays, times out and aggregates, and changes the clock in a step between them
   * @expectedResult Each duration, elapsed and wait time on the events is at least 0 and under ten seconds
   */
  test.each([-HOUR, HOUR])(
    "does not show in a duration (%d ms)",
    async (step) => {
      const measured: Array<[event: string, ms: number]> = [];
      t = await testContext()
        .routes([
          craft()
            .id("measured")
            .timeout("5s")
            .from(direct<string>())
            .split(() => ["a", "b"])
            .process((exchange) => {
              setClock(step);
              return exchange;
            })
            .filter(() => true)
            .delay(5)
            .to(noop())
            .aggregate()
            .to(noop()),
        ])
        .build();
      t.ctx.on("*", ({ _event, details }) => {
        for (const field of ["duration", "elapsed", "waitTime"]) {
          const value = (details as Record<string, unknown>)[field];
          if (typeof value === "number") measured.push([_event, value]);
        }
      });
      await t.startAndWaitReady();
      setClock(0);
      await t.client.sendDirect("measured", "x");

      expect(measured.length).toBeGreaterThan(8);
      expect(measured.filter(([, ms]) => ms < 0 || ms > 10_000)).toEqual([]);
    },
  );

  /**
   * @case A fixed-rate timer with the clock set an hour back after its first tick
   * @preconditions `timer({ interval: 20, fixedRate: true })`; the first tick changes the clock
   * @expectedResult The next ticks still come, instead of an hour later
   */
  test("does not hold up a fixed-rate timer", async () => {
    let ticks = 0;
    t = await testContext()
      .routes([
        craft()
          .id("ticking")
          .from(timer({ interval: 20, fixedRate: true, repeatCount: 3 }))
          .process((exchange) => {
            ticks++;
            setClock(-HOUR);
            return exchange;
          })
          .to(noop()),
      ])
      .build();
    await t.startAndWaitReady();
    for (let i = 0; i < 100 && ticks < 3; i++) await sleep(10);

    expect(ticks).toBe(3);
  });

  /**
   * @case A circuit breaker opens and the clock is then set an hour back
   * @preconditions A breaker with a 30 ms cooldown whose first call fails
   * @expectedResult After the cooldown the next call reaches the step again
   */
  test("does not keep a circuit breaker open", async () => {
    let calls = 0;
    t = await testContext()
      .routes([
        craft()
          .id("guarded")
          .circuitBreaker({ failureThreshold: 1, cooldown: 30 })
          .from(direct<string>())
          .process((exchange) => {
            calls++;
            if (calls === 1) throw new Error("down");
            return exchange;
          })
          .to(noop()),
      ])
      .build();
    await t.startAndWaitReady();
    await t.client.sendDirect("guarded", "x").catch(() => undefined);
    setClock(-HOUR);
    await sleep(50);
    await t.client.sendDirect("guarded", "x");

    expect(calls).toBe(2);
  });

  /**
   * @case A sampled and a throttled route, with the clock set an hour back between two messages
   * @preconditions `.sample({ interval: 30 })` and `.throttle({ rate: 1, per: 30, mode: "reject" })`; the second message comes after the window
   * @expectedResult Each route lets the second message through
   */
  test.each(["sampled", "throttled"])(
    "does not hold a window open (%s)",
    async (id) => {
      const seen: string[] = [];
      const note = (exchange: { body: string }) => {
        seen.push(exchange.body);
        return exchange as never;
      };
      t = await testContext()
        .routes([
          craft()
            .id("sampled")
            .from(direct<string>())
            .sample({ interval: 30 })
            .process(note)
            .to(noop()),
          craft()
            .id("throttled")
            .throttle({ rate: 1, per: 30, mode: "reject" })
            .from(direct<string>())
            .process(note)
            .to(noop()),
        ])
        .build();
      await t.startAndWaitReady();
      await t.client.sendDirect(id, "one");
      setClock(-HOUR);
      await sleep(60);
      await t.client.sendDirect(id, "two");

      expect(seen).toEqual(["one", "two"]);
    },
  );
});
