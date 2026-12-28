import { describe, expect, test } from "bun:test";
import { runId, uuidV7 } from "../src/shared/run-id.ts";

const V7 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("ids of exchanges and journeys", () => {
  /**
   * @case Ids made one after another sort in the order they were made
   * @preconditions 20,000 ids, from the runtime's maker and from the one Node uses
   * @expectedResult Each is a version 7 UUID above the one before it
   */
  test.each([
    ["runId", runId],
    ["uuidV7", () => uuidV7()],
  ])("%s goes up", (_, make) => {
    let last = "";
    for (let i = 0; i < 20_000; i++) {
      const id = make();
      expect(id).toMatch(V7);
      expect(id > last).toBe(true);
      last = id;
    }
  });

  /**
   * @case The clock steps back
   * @preconditions An id made an hour ahead, then one at the current time
   * @expectedResult The second still sorts after the first
   */
  test("does not go back with the clock", () => {
    const ahead = uuidV7(Date.now() + 3_600_000);
    expect(uuidV7() > ahead).toBe(true);
  });
});
