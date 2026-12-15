import { describe, expect, test } from "bun:test";
import { renderRefusal } from "../src/format";

/**
 * How a caller-caused refusal reads at a terminal. A rate limit has to say
 * when to retry in whole seconds, because that is what a person waits.
 */
describe("renderRefusal", () => {
  /**
   * @case A route-scope throttle refusal names the wait in whole seconds
   * @preconditions Rate-limited refusals with 1500 ms, 2000 ms and 10 ms left
   * @expectedResult The wait rounds up (2s, 2s) and never reads below 1s, so retrying after the stated wait is admitted
   */
  test("rounds a rate limit's wait up to whole seconds, at least one", () => {
    const wait = (retryAfterMs: number): string =>
      renderRefusal({ kind: "rate_limited", retryAfterMs });
    expect(wait(1500)).toBe(
      "Refused: the route's rate limit is exceeded; retry after 2s.",
    );
    expect(wait(2000)).toContain("retry after 2s.");
    expect(wait(10)).toContain("retry after 1s.");
  });
});
