import { expect, test } from "bun:test";
import { testContext } from "@routecraft/testing";
import { craft, direct, noop, type Exchange } from "../src/index.ts";
import { runOf } from "../src/shared/run-of.ts";

/**
 * @case Every exchange of one run answers the same run, and another run another one
 * @preconditions A route with two attempts that splits, then multicasts, and fails its first attempt; dispatched twice
 * @expectedResult Per dispatch, the arriving exchange, both attempts' split children and their clones share one run; the two dispatches share none
 */
test("runOf spans retries, split children and clones", async () => {
  let seen: object[] = [];
  let failed = false;
  const note = (exchange: Exchange): Exchange => {
    seen.push(runOf(exchange));
    return exchange;
  };
  const t = await testContext()
    .routes([
      craft()
        .id("fan")
        .retry({ maxAttempts: 2, backoff: 0 })
        .from(direct<string>())
        .process(note)
        .split(() => ["a", "b"])
        .process(note)
        .multicast((path) => path.process(note).to(noop()))
        .aggregate()
        .process((exchange) => {
          if (failed) return exchange;
          failed = true;
          throw new Error("once");
        }),
    ])
    .build();
  try {
    await t.startAndWaitReady();
    await t.client.sendDirect("fan", "x");
    const first = seen;
    seen = [];
    await t.client.sendDirect("fan", "x");

    expect(first).toHaveLength(10);
    expect(new Set(first).size).toBe(1);
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(1);
    expect(seen[0]).not.toBe(first[0]);
  } finally {
    await t.stop();
  }
});
