import { describe, expect, test } from "bun:test";
import { LiveToolLists } from "../src/mcp/live-tools.ts";
import type { McpCaller } from "../src/mcp/consent.ts";
import type { McpClientHttpConfig } from "../src/mcp/types.ts";

describe("per-owner live tool lists", () => {
  /**
   * @case The registry dropped an owner's listing while its pacing record stayed
   * @preconditions Listing once (interval 0); the owner listed, then the registry no longer holds it
   * @expectedResult The next discover lists that owner again rather than leaving them without tools
   */
  test("lists an owner again once the registry has dropped their listing", async () => {
    const listed: string[] = [];
    let held = true;
    const lists = new LiveToolLists({
      held: async () => "alice",
      interval: 0,
      list: async (_serverId, _config, connection) => {
        listed.push(String(connection));
        return true;
      },
      kept: () => held,
    });
    lists.add("vendor", {
      url: "https://vendor.example/mcp",
    } as McpClientHttpConfig);
    const caller = {} as McpCaller;

    await lists.discover(caller);
    await lists.discover(caller);
    expect(listed).toEqual(["alice"]);

    held = false;
    await lists.discover(caller);
    expect(listed).toEqual(["alice", "alice"]);
  });
});
