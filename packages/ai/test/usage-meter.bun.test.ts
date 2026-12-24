import { describe, expect, test } from "bun:test";
import { METER, type Meter, type MeterLabels } from "@routecraft/routecraft";
import { meterAgentRuns } from "../src/agent/usage-meter.ts";
import { bindModelCalls } from "../src/llm/usage-meter.ts";
import { meterRemoteCalls } from "../src/mcp/usage-meter.ts";

/**
 * The instruments `@routecraft/ai` feeds: model calls, agent runs, remote MCP calls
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

function fakeBus(meter?: Meter) {
  const handlers = new Map<string, (event: { details: unknown }) => void>();
  return {
    application: {},
    lookup: (port: unknown) => (port === METER ? meter : undefined),
    observe: (name: string, handler: (event: { details: unknown }) => void) => {
      const before = handlers.get(name);
      handlers.set(name, (event) => {
        before?.(event);
        handler(event);
      });
    },
    emit: (name: string, details: unknown) => {
      handlers.get(name)?.({ details });
    },
  };
}

describe("model call meter", () => {
  const caller = { subject: "ada", issuer: "https://idp", clientId: "app" };
  const call = {
    routeId: "ask",
    exchangeId: "x",
    correlationId: "c",
    agentName: "helper",
    provider: "openrouter",
    model: "openrouter:claude",
    turn: 1,
    duration: 5,
    outcome: "completed",
    usage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 5 },
    principal: caller,
  };
  const base = {
    agent: "helper",
    model: "openrouter:claude",
    route: "ask",
    subject: "ada",
    issuer: "https://idp",
  };
  /** The labels of the instruments that count by client application (#1116). */
  const app = { client: "app", model: "openrouter:claude" };

  /**
   * @case A model call reports its tokens and cost
   * @preconditions A call with input, output and cache-read tokens and a cost, made for a principal with a client; two plugins of one application both set it up
   * @expectedResult Everything counted once: the call, one add per kind with tokens, input without the cached ones, and the cost with its currency; then the same by client and model on instruments of their own, and no other label holds the client
   */
  test("counts a call once with its caller", () => {
    const taken: Taken = [];
    const bus = fakeBus(fakeMeter(taken));
    bindModelCalls(bus as never);
    bindModelCalls(bus as never);
    const details = { ...call, cost: { amount: 0.25, currency: "USD" } };
    bus.emit("route:model:called", details);
    expect(taken).toEqual([
      ["routecraft.model.calls", 1, base],
      ["routecraft.model.tokens.input", 115, base],
      ["routecraft.model.tokens.output", 30, base],
      ["routecraft.model.tokens.cache_read", 5, base],
      ["routecraft.model.cost", 0.25, { ...base, currency: "USD" }],
      ["routecraft.model.client.calls", 1, app],
      ["routecraft.model.client.tokens.input", 115, app],
      ["routecraft.model.client.tokens.output", 30, app],
      ["routecraft.model.client.tokens.cache_read", 5, app],
      ["routecraft.model.client.cost", 0.25, { ...app, currency: "USD" }],
    ]);
  });

  /**
   * @case A caller came in without a client application
   * @preconditions One call for a principal without a clientId, one without a principal
   * @expectedResult Nothing is counted by client
   */
  test("counts nothing by client when there is none", () => {
    const taken: Taken = [];
    const bus = fakeBus(fakeMeter(taken));
    bindModelCalls(bus as never);
    const anonymous = { ...call, principal: undefined };
    bus.emit("route:model:called", { ...call, principal: { subject: "ada" } });
    bus.emit("route:model:called", anonymous);
    expect(taken.length).toBeGreaterThan(0);
    expect(taken.filter(([name]) => name.includes("client"))).toEqual([]);
  });

  /**
   * @case Two applications in one process share a meter
   * @preconditions One call in each
   * @expectedResult Both are counted
   */
  test("counts every application on a shared meter", () => {
    const taken: Taken = [];
    const meter = fakeMeter(taken);
    for (const bus of [fakeBus(meter), fakeBus(meter)]) {
      bindModelCalls(bus as never);
      bus.emit("route:model:called", { ...call, usage: {} });
    }
    expect(taken).toEqual([
      ["routecraft.model.calls", 1, base],
      ["routecraft.model.client.calls", 1, app],
      ["routecraft.model.calls", 1, base],
      ["routecraft.model.client.calls", 1, app],
    ]);
  });

  /**
   * @case Calls without a cost, and with a cost of zero
   * @preconditions A failed call that reported nothing, then a free one
   * @expectedResult The first adds only the call; the second adds a cost of zero
   */
  test("keeps an unknown cost apart from a free call", () => {
    const taken: Taken = [];
    const bus = fakeBus(fakeMeter(taken));
    bindModelCalls(bus as never);
    bus.emit("route:model:called", { ...call, outcome: "failed", usage: {} });
    bus.emit("route:model:called", {
      ...call,
      usage: {},
      cost: { amount: 0, currency: "USD" },
    });
    expect(taken).toEqual([
      ["routecraft.model.calls", 1, base],
      ["routecraft.model.client.calls", 1, app],
      ["routecraft.model.calls", 1, base],
      ["routecraft.model.cost", 0, { ...base, currency: "USD" }],
      ["routecraft.model.client.calls", 1, app],
      ["routecraft.model.client.cost", 0, { ...app, currency: "USD" }],
    ]);
  });

  /**
   * @case An agent run finishes
   * @preconditions Its usage event with the tokens of the whole run
   * @expectedResult One run counted and no tokens, which the calls already counted
   */
  test("counts a run without its tokens", () => {
    const taken: Taken = [];
    const bus = fakeBus();
    meterAgentRuns(bus as never, fakeMeter(taken));
    bus.emit("route:agent:usage", { ...call, inputTokens: 120 });
    expect(taken).toEqual([["routecraft.agent.runs", 1, base]]);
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
