import { describe, expect, expectTypeOf, test } from "bun:test";
import { tools, type FnRegistry, type RegisteredFnId } from "../src/index.ts";

/**
 * Augment the FnRegistry as a project does. Kept in a file of its own,
 * type-checked in its own program, because the augmentation is global to
 * whichever program holds it.
 */
declare module "../src/index.ts" {
  interface FnRegistry {
    fetchOrder: true;
    sendSlack: true;
  }
}

describe("Declaration merging: FnRegistry", () => {
  /**
   * @case A populated registry narrows the fn ids to the declared ones
   * @preconditions FnRegistry augmented with fetchOrder and sendSlack
   * @expectedResult RegisteredFnId is the union of the two
   */
  test("RegisteredFnId is the declared union", () => {
    expectTypeOf<RegisteredFnId>().toEqualTypeOf<"fetchOrder" | "sendSlack">();
    expectTypeOf<keyof FnRegistry>().toEqualTypeOf<
      "fetchOrder" | "sendSlack"
    >();
  });

  /**
   * @case tools([...]) accepts declared fns and references, and refuses a misspelled fn
   * @preconditions FnRegistry augmented with fetchOrder and sendSlack
   * @expectedResult Declared ids and Direct/MCP/mcp__ references compile in both item forms; a misspelled id is a compile error in both; the builder form takes any string from the catalog
   */
  test("the array form is narrowed and the builder form is not", () => {
    const listed = tools([
      "fetchOrder",
      { name: "sendSlack", description: "Tell the team" },
      "Direct(cancel-order)",
      { name: "Direct(sandbox)", background: true },
      "MCP(github:create_issue)",
      "mcp__github__create_issue",
    ]);
    // @ts-expect-error -- misspelled: not a declared fn
    const misspelled = tools(["fetchOrdr"]);
    // @ts-expect-error -- misspelled in the object form too
    const misspelledItem = tools([{ name: "sendSlak" }]);
    const built = tools((catalog) => catalog.fns.map((fn) => fn.name));
    expect([listed, misspelled, misspelledItem, built]).toHaveLength(4);
  });
});
