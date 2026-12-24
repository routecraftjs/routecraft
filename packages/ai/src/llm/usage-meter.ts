import {
  METER,
  type Meter,
  type MeterLabels,
  type PluginContext,
  type PrincipalRef,
} from "@routecraft/routecraft";
import {
  MODEL_CALLS_INSTRUMENT,
  MODEL_COST_INSTRUMENT,
  MODEL_TOKEN_INSTRUMENTS,
} from "@routecraft/routecraft/internal";
import { llmHosts, type ModelCall } from "./model-calls.ts";

/**
 * The labels spend is kept apart by. The caller is `subject` with its
 * `issuer`. The client is counted on instruments of its own, since an OAuth
 * client that registers itself gets a new id each time and would use up the
 * series these numbers are kept in.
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

/** The six counters one set of labels is counted on. */
function modelCounters(
  meter: Meter,
  named: (instrument: string) => string = (instrument) => instrument,
) {
  const counter = (instrument: string) => meter.counter(named(instrument));
  return {
    calls: counter(MODEL_CALLS_INSTRUMENT),
    input: counter(MODEL_TOKEN_INSTRUMENTS.inputTokens),
    output: counter(MODEL_TOKEN_INSTRUMENTS.outputTokens),
    cacheRead: counter(MODEL_TOKEN_INSTRUMENTS.cacheReadTokens),
    cacheWrite: counter(MODEL_TOKEN_INSTRUMENTS.cacheWriteTokens),
    cost: counter(MODEL_COST_INSTRUMENT),
  };
}

/** `routecraft.model.calls` as `routecraft.model.client.calls`. */
function perClient(instrument: string): string {
  return instrument.replace(/^routecraft\.model\./, "$&client.");
}

function countCall(
  counters: ReturnType<typeof modelCounters>,
  { usage, cost }: Pick<ModelCall, "usage" | "cost">,
  labels: MeterLabels,
): void {
  const read = usage.cacheReadTokens ?? 0;
  const written = usage.cacheWriteTokens ?? 0;
  counters.calls.add(1, labels);
  const spent = [
    [counters.input, Math.max(0, (usage.inputTokens ?? 0) - read - written)],
    [counters.output, usage.outputTokens ?? 0],
    [counters.cacheRead, read],
    [counters.cacheWrite, written],
  ] as const;
  for (const [counter, tokens] of spent) {
    if (tokens > 0) counter.add(tokens, labels);
  }
  // A reported zero is counted: a free call is not a call of unknown cost.
  if (cost !== undefined) {
    counters.cost.add(cost.amount, { ...labels, currency: cost.currency });
  }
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
  const all = modelCounters(meter);
  const byClient = modelCounters(meter, perClient);
  c.observe("route:model:called", ({ details }) => {
    countCall(all, details, callLabels(details));
    const client = details.principal?.clientId;
    if (client !== undefined) {
      countCall(byClient, details, { client, model: details.model });
    }
  });
}
