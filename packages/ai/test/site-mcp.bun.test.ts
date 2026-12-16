import { describe, test, expect } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { craft, site } from "@routecraft/routecraft";
import { mcp } from "../src/index.ts";

describe("site() and mcp()", () => {
  /**
   * @case A site route can never be an MCP tool
   * @preconditions site() beside an mcp() source in one .from(), with an input schema so the multi-source rule is met
   * @expectedResult RC2001 at .from(): tools come only from mcp() sources and a site must be the only source of its route
   */
  test("refuses site() beside mcp() in one .from()", () => {
    const dir = mkdtempSync(join(tmpdir(), "rc-site-mcp-"));
    writeFileSync(join(dir, "index.html"), "<!doctype html>");
    const build = () =>
      craft()
        .id("ui")
        .input({
          body: {
            "~standard": {
              version: 1,
              vendor: "test",
              validate: (v: unknown) => ({ value: v }),
            },
          },
        })
        .from(site({ dir }), mcp());
    expect(build).toThrow(expect.objectContaining({ rc: "RC2001" }));
    expect(build).toThrow(/must be the only source of its \.from\(\)/);
  });
});
