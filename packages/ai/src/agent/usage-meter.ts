import type { Meter, PluginContext } from "@routecraft/routecraft";

/**
 * Counts agent runs and the tokens they spend, from `route:agent:usage`
 * (one per finished run):
 *
 * - `routecraft.agent.runs`: by agent, model, route and caller.
 * - `routecraft.agent.tokens`: the same labels plus the token `kind`. A run
 *   that reported no figure for a kind adds nothing for it.
 *
 * The caller (`subject` with its `issuer`) is kept so spend can be read per
 * person; a run with no principal has neither label.
 *
 * @internal
 */
export function meterAgentTokens(
  c: Pick<PluginContext, "observe">,
  meter: Meter,
): void {
  const runs = meter.counter("routecraft.agent.runs");
  const tokens = meter.counter("routecraft.agent.tokens");
  c.observe("route:agent:usage", ({ details }) => {
    const labels = {
      model: details.model,
      route: details.routeId,
      ...(details.agentName !== undefined && { agent: details.agentName }),
      ...(details.principal !== undefined && {
        subject: details.principal.subject,
        ...(details.principal.issuer !== undefined && {
          issuer: details.principal.issuer,
        }),
      }),
    };
    runs.add(1, labels);
    const spent = [
      ["input", details.inputTokens],
      ["output", details.outputTokens],
      ["cache_read", details.cacheReadTokens],
      ["cache_write", details.cacheWriteTokens],
    ] as const;
    for (const [kind, n] of spent) {
      if (n !== undefined && n > 0) tokens.add(n, { ...labels, kind });
    }
  });
}
