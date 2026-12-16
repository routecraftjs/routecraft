import type { Meter, PluginContext } from "@routecraft/routecraft";
import {
  AGENT_RUNS_INSTRUMENT,
  AGENT_TOKEN_INSTRUMENTS,
} from "@routecraft/routecraft/internal";

/**
 * Counts agent runs and the tokens they spend, from `route:agent:usage`
 * (one per finished run), into the instruments `GET /ops/usage` reads:
 * `routecraft.agent.runs` and one `routecraft.agent.tokens.<kind>` counter
 * per kind, all labelled by agent, model, route and caller.
 *
 * The four token counters sum to what the run spent: a provider reports
 * input tokens with the cached ones inside, so `input` counts what is left
 * once cache reads and writes are taken out, and a price per kind is then a
 * plain sum. A run that reported no figure for a kind adds nothing for it.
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
  const runs = meter.counter(AGENT_RUNS_INSTRUMENT);
  const input = meter.counter(AGENT_TOKEN_INSTRUMENTS.inputTokens);
  const output = meter.counter(AGENT_TOKEN_INSTRUMENTS.outputTokens);
  const cacheRead = meter.counter(AGENT_TOKEN_INSTRUMENTS.cacheReadTokens);
  const cacheWrite = meter.counter(AGENT_TOKEN_INSTRUMENTS.cacheWriteTokens);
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
    const read = details.cacheReadTokens ?? 0;
    const written = details.cacheWriteTokens ?? 0;
    const spent = [
      [
        input,
        details.inputTokens === undefined
          ? undefined
          : Math.max(0, details.inputTokens - read - written),
      ],
      [output, details.outputTokens],
      [cacheRead, details.cacheReadTokens],
      [cacheWrite, details.cacheWriteTokens],
    ] as const;
    for (const [counter, n] of spent) {
      if (n !== undefined && n > 0) counter.add(n, labels);
    }
  });
}
