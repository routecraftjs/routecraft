import { describe, expect, test } from "bun:test";
import { runId } from "../src/shared/run-id.ts";

const V7 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("ids of exchanges and journeys", () => {
  /**
   * @case Ids made one after another sort in the order they were made
   * @preconditions 20,000 ids, more than one millisecond can count
   * @expectedResult Each is a version 7 UUID above the one before it
   */
  test("go up", () => {
    const now = Date.now();
    let last = "";
    for (let i = 0; i < 20_000; i++) {
      const id = runId(now);
      expect(id).toMatch(V7);
      expect(id > last).toBe(true);
      last = id;
    }
  });

  /**
   * @case The clock steps back
   * @preconditions An id made 50 milliseconds ahead, then one at the current time
   * @expectedResult The second still sorts after the first
   */
  test("do not go back with the clock", () => {
    const ahead = runId(Date.now() + 50);
    expect(runId() > ahead).toBe(true);
  });
});
