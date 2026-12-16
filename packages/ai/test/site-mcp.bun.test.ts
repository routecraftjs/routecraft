import { describe, test, expect } from "bun:test";
import { craft, site } from "@routecraft/routecraft";
import { mcp } from "../src/index.ts";

describe("site() and mcp()", () => {
  /**
   * @case A site route can never be an MCP tool
   * @preconditions site() beside an mcp() source in one .from(), with no .input() declared
   * @expectedResult RC2001 at .from() naming the sole-source rule, not the multi-source .input() rule: tools come only from mcp() sources and a site must be the only source of its route
   */
  test("refuses site() beside mcp() in one .from()", () => {
    const build = () =>
      craft()
        .id("ui")
        .from(site({ dir: "./dist/never-read" }), mcp());
    expect(build).toThrow(expect.objectContaining({ rc: "RC2001" }));
    expect(build).toThrow(/must be the only source of its \.from\(\)/);
  });
});
