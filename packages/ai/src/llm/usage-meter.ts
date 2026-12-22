import {
  METER,
  type MeterLabels,
  type PluginContext,
  type PrincipalRef,
} from "@routecraft/routecraft";
import {
  MODEL_CALLS_INSTRUMENT,
  MODEL_COST_INSTRUMENT,
  MODEL_TOKEN_INSTRUMENTS,
} from "@routecraft/routecraft/internal";
import { llmHosts } from "./model-calls.ts";

/**
 * The labels spend is kept apart by. The caller is `subject` with its
 * `issuer`; the client is left out, since an OAuth client that registers
 * itself gets a new id each time and would use up the meter's series.
 *
 * @internal
 */
export function callLabels(details: {
  readonly model: string;
  readonly routeId: string;
  readonly agentName?: string;
  readonly principal?: PrincipalRef;
}): MeterLabels {
  const { model, routeId, agentName, principal } = details;
  return {
    model,
    route: routeId,
    ...(agentName !== undefined && { agent: agentName }),
    ...(principal !== undefined && {
      subject: principal.subject,
      ...(principal.issuer !== undefined && { issuer: principal.issuer }),
    }),
  };
}

/**
 * Sets an application up to report its model requests: `llm()` steps get the
 * bus they emit `route:model:called` on, and the meter counts the requests,
 * their tokens and their reported cost from it. An agent with an inline
 * model runs without the LLM plugin, and another plugin may provide `LLM`,
 * so the LLM plugin and the agent runtime both call this and the first wins.
 *
 * A provider reports input tokens with the cached ones inside, so `input`
 * counts what is left once cache reads and writes are taken out, and a price
 * per kind is a plain sum.
 *
 * @internal
 */
export function bindModelCalls(
  c: Pick<PluginContext, "application" | "emit" | "observe" | "lookup">,
): void {
  if (llmHosts.get(c.application) !== undefined) return;
  llmHosts.set(c.application, {
    emit: (event, details) => c.emit(event, details),
  });
  const meter = c.lookup(METER);
  if (meter === undefined) return;
  const calls = meter.counter(MODEL_CALLS_INSTRUMENT);
  const input = meter.counter(MODEL_TOKEN_INSTRUMENTS.inputTokens);
  const output = meter.counter(MODEL_TOKEN_INSTRUMENTS.outputTokens);
  const cacheRead = meter.counter(MODEL_TOKEN_INSTRUMENTS.cacheReadTokens);
  const cacheWrite = meter.counter(MODEL_TOKEN_INSTRUMENTS.cacheWriteTokens);
  const cost = meter.counter(MODEL_COST_INSTRUMENT);
  c.observe("route:model:called", ({ details }) => {
    const labels = callLabels(details);
    const { usage } = details;
    const read = usage.cacheReadTokens ?? 0;
    const written = usage.cacheWriteTokens ?? 0;
    calls.add(1, labels);
    const spent = [
      [input, Math.max(0, (usage.inputTokens ?? 0) - read - written)],
      [output, usage.outputTokens ?? 0],
      [cacheRead, read],
      [cacheWrite, written],
    ] as const;
    for (const [counter, tokens] of spent) {
      if (tokens > 0) counter.add(tokens, labels);
    }
    // A reported zero is counted: a free call is not a call of unknown cost.
    if (details.cost !== undefined) {
      const { amount, currency } = details.cost;
      cost.add(amount, { ...labels, currency });
    }
  });
}
