import type { Meter, PluginContext } from "@routecraft/routecraft";

/**
 * Counts calls toward remote MCP tools and how long they took, from
 * `plugin:mcp:remote:settled`, and pinned tools leaving their approved
 * state, from `plugin:mcp:pin:*`.
 *
 * - `routecraft.mcp.remote.calls`: by `server`, `tool`, `policy` and `outcome`.
 * - `routecraft.mcp.remote.duration`: milliseconds, by `server`, `tool` and `outcome`.
 * - `routecraft.mcp.pins`: by `server` and `transition` (`held`, `changed`, `removed`).
 *
 * No label holds the caller, an argument or error text.
 *
 * @internal
 */
export function meterRemoteCalls(
  c: Pick<PluginContext, "observe">,
  meter: Meter,
): void {
  const calls = meter.counter("routecraft.mcp.remote.calls", {
    description:
      "Calls toward remote MCP tools, by server, tool, policy and outcome",
  });
  const duration = meter.histogram("routecraft.mcp.remote.duration", {
    description: "How long calls toward remote MCP tools took",
    unit: "ms",
  });
  const pins = meter.counter("routecraft.mcp.pins", {
    description: "Pinned tools leaving the state the lockfile approved",
  });
  c.observe("plugin:mcp:remote:settled", ({ details }) => {
    const labels = {
      server: details.serverId ?? details.origin,
      tool: details.remoteTool,
      outcome: details.outcome,
    };
    calls.add(1, { ...labels, policy: details.policy });
    duration.record(details.durationMs, labels);
  });
  for (const transition of ["held", "changed", "removed"] as const) {
    c.observe(`plugin:mcp:pin:${transition}`, ({ details }) => {
      pins.add(1, { server: details.serverId, transition });
    });
  }
}
