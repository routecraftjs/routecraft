import type { Meter, PluginContext } from "@routecraft/routecraft";
import { AGENT_RUNS_INSTRUMENT } from "@routecraft/routecraft/internal";
import { callLabels } from "../llm/usage-meter.ts";

/**
 * Counts finished agent runs from `route:agent:usage` into
 * `routecraft.agent.runs`. Their tokens are counted per model request, by
 * `meterModelCalls`.
 *
 * @internal
 */
export function meterAgentRuns(
  c: Pick<PluginContext, "observe">,
  meter: Meter,
): void {
  const runs = meter.counter(AGENT_RUNS_INSTRUMENT);
  c.observe("route:agent:usage", ({ details }) => {
    runs.add(1, callLabels(details));
  });
}
