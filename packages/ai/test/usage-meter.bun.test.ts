import { describe, expect, test } from "bun:test";
import type { Meter, MeterLabels } from "@routecraft/routecraft";
import { meterAgentTokens } from "../src/agent/usage-meter.ts";
import { meterRemoteCalls } from "../src/mcp/usage-meter.ts";

/**
 * The instruments `@routecraft/ai` feeds: agent tokens, remote MCP calls
 * and pin transitions, each read off the event its plugin already emits.
 */

type Taken = Array<[string, number, MeterLabels | undefined]>;

function fakeMeter(taken: Taken): Meter {
  return {
    counter: (name) => ({
      add: (value, labels) => taken.push([name, value, labels]),
    }),
    histogram: (name) => ({
      record: (value, labels) => taken.push([name, value, labels]),
    }),
  };
}

function fakeBus() {
  const handlers = new Map<string, (event: { details: unknown }) => void>();
  return {
    observe: (name: string, handler: (event: { details: unknown }) => void) => {
      handlers.set(name, handler);
    },
    emit: (name: string, details: unknown) => {
      handlers.get(name)?.({ details });
    },
  };
}

describe("agent token meter", () => {
  /**
   * @case An agent run reports its usage
   * @preconditions A run with input, output and cache-read tokens, no cache writes, run for a principal
   * @expectedResult One run counted, and one add per reported kind on its own counter, labelled by agent, model, route and caller; input counts the tokens not read from the cache (the provider's input total holds them); no add for the missing kind
   */
  test("counts the run and adds each reported kind with the caller", () => {
    const taken: Taken = [];
    const bus = fakeBus();
    meterAgentTokens(bus as never, fakeMeter(taken));
    bus.emit("route:agent:usage", {
      routeId: "ask",
      exchangeId: "x",
      correlationId: "c",
      agentName: "helper",
      model: "anthropic:claude-sonnet-5-5",
      inputTokens: 120,
      outputTokens: 30,
      cacheReadTokens: 5,
      principal: { subject: "ada", issuer: "https://idp" },
    });
    const base = {
      agent: "helper",
      model: "anthropic:claude-sonnet-5-5",
      route: "ask",
      subject: "ada",
      issuer: "https://idp",
    };
    expect(taken).toEqual([
      ["routecraft.agent.runs", 1, base],
      ["routecraft.agent.tokens.input", 115, base],
      ["routecraft.agent.tokens.output", 30, base],
      ["routecraft.agent.tokens.cache_read", 5, base],
    ]);
  });
});

describe("remote MCP call meter", () => {
  /**
   * @case A remote call settles, and a pin is held, changed and removed
   * @preconditions A routed call to a configured server, then one event per pin transition
   * @expectedResult The call is counted by server, tool, policy and outcome and its duration recorded; the pin is counted by server and transition; no label holds the caller
   */
  test("counts calls, durations and pin transitions", () => {
    const taken: Taken = [];
    const bus = fakeBus();
    meterRemoteCalls(bus as never, fakeMeter(taken));
    bus.emit("plugin:mcp:remote:settled", {
      callId: "1",
      remoteTool: "search",
      serverId: "docs",
      policy: "route",
      routeId: "docs-search",
      caller: { subject: "ada" },
      outcome: "completed",
      durationMs: 42,
    });
    bus.emit("plugin:mcp:pin:held", {
      serverId: "docs",
      tool: "search",
      reason: "changed",
      live: "h",
    });
    bus.emit("plugin:mcp:pin:changed", { serverId: "docs", tool: "search" });
    bus.emit("plugin:mcp:pin:removed", { serverId: "docs", tool: "search" });
    expect(taken).toEqual([
      [
        "routecraft.mcp.remote.calls",
        1,
        {
          server: "docs",
          tool: "search",
          outcome: "completed",
          policy: "route",
        },
      ],
      [
        "routecraft.mcp.remote.duration",
        42,
        { server: "docs", tool: "search", outcome: "completed" },
      ],
      ["routecraft.mcp.pins", 1, { server: "docs", transition: "held" }],
      ["routecraft.mcp.pins", 1, { server: "docs", transition: "changed" }],
      ["routecraft.mcp.pins", 1, { server: "docs", transition: "removed" }],
    ]);
  });
});
