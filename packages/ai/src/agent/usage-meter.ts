import type { Meter, PluginContext } from "@routecraft/routecraft";

/**
 * Counts the tokens every agent run spends into `routecraft.agent.tokens`,
 * one series per agent, model, route, token kind and caller, from
 * `route:agent:usage`. A run that reported no figure for a kind adds
 * nothing for it.
 *
 * The caller is kept so spend can be read per person; a run with no
 * principal has no `subject` or `issuer` label.
 *
 * @internal
 */
export function meterAgentTokens(
  c: Pick<PluginContext, "observe">,
  meter: Meter,
): void {
  const tokens = meter.counter("routecraft.agent.tokens", {
    description:
      "Tokens agent runs spent, by agent, model, route, kind and caller",
    unit: "{token}",
  });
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
