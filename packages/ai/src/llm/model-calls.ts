import {
  applicationState,
  principalOf,
  principalRef,
  type EventDetailsMap,
  type EventName,
  type Exchange,
} from "@routecraft/routecraft";
import { isRecord } from "../shared/is-record.ts";
import type { LlmUsage } from "./types.ts";

/** What a provider reported it charged for one model request. */
export interface ModelCallCost {
  readonly amount: number;
  /** ISO 4217 code, such as `USD`. */
  readonly currency: string;
}

/** One request to a language model, as it settled. */
export interface ModelCall {
  /**
   * The turn it was made for, from 1; a request the SDK retries repeats it.
   * On the event it counts on across an agent's `validate` retries and a
   * resumed run, and is always 1 for `llm()`.
   */
  readonly turn: number;
  /** What the provider reported. Empty when it reported nothing. */
  readonly usage: LlmUsage;
  /** Milliseconds from the request to the end of the answer, tools left out. */
  readonly duration: number;
  /** How the request ended, whatever the step then made of the answer. */
  readonly outcome: "completed" | "failed" | "cancelled";
  readonly finishReason?: string;
  /**
   * What the provider says it charged. Absent when it says nothing, which
   * is not zero.
   */
  readonly cost?: ModelCallCost;
}

export type ModelCallListener = (call: ModelCall) => void;

interface EventSink {
  emit<K extends EventName>(event: K, details: EventDetailsMap[K]): void;
}

/** The event bus of each application, for `llm()` steps. @internal */
export const llmHosts = applicationState<EventSink>();

/**
 * A listener that emits each request as `route:model:called`.
 *
 * @param turnsBefore - Turns the run spent before the call the listener is for
 * @internal
 */
export function modelCallEmitter(
  sink: EventSink,
  identity: Pick<
    EventDetailsMap["route:model:called"],
    | "routeId"
    | "exchangeId"
    | "correlationId"
    | "agentName"
    | "provider"
    | "model"
  >,
  exchange: Exchange<unknown>,
  turnsBefore = 0,
): ModelCallListener {
  const principal = principalOf(exchange);
  return (call) => {
    sink.emit("route:model:called", {
      ...identity,
      ...call,
      turn: turnsBefore + call.turn,
      ...(principal !== undefined && { principal: principalRef(principal) }),
    });
  };
}

type ModelMethod = (options: {
  readonly abortSignal?: AbortSignal;
}) => PromiseLike<unknown>;

type Settle = (outcome: ModelCall["outcome"], ending?: Ending) => void;

/** The end of a request, as `doGenerate` and a stream's `finish` part give it. */
interface Ending {
  readonly usage?: unknown;
  readonly finishReason?: unknown;
  readonly providerMetadata?: unknown;
}

/**
 * A language model that reports every request made to it.
 *
 * The SDK runs a whole tool loop, retries included, inside one
 * `generateText`, so the model is the only place each request can be seen on
 * its own, and timed without the tools between them. The SDK's
 * `wrapLanguageModel` relabels a v2 model as v3 and so loses its tokens.
 *
 * @internal
 */
export function reportModelCalls(
  model: unknown,
  onCall: ModelCallListener | undefined,
): unknown {
  if (onCall === undefined || model === null || typeof model !== "object") {
    return model;
  }
  const { doGenerate, doStream } = model as {
    readonly doGenerate: ModelMethod;
    readonly doStream: ModelMethod;
  };
  // The SDK asks again for the same turn only after a request failed.
  let completed = 0;

  /** Starts one request; the first `settle` reports it and the rest do nothing. */
  const begin = (signal: AbortSignal | undefined) => {
    const turn = completed + 1;
    const startedAt = performance.now();
    let open = true;
    const settle: Settle = (outcome, ending = {}) => {
      if (!open) return;
      open = false;
      if (outcome === "completed") completed += 1;
      const finishReason = finishReasonOf(ending.finishReason);
      const cost = costOf(ending.providerMetadata);
      onCall({
        turn,
        usage: usageOf(ending.usage),
        duration: Math.round(performance.now() - startedAt),
        outcome:
          outcome === "failed" && signal?.aborted === true
            ? "cancelled"
            : outcome,
        ...(finishReason !== undefined && { finishReason }),
        ...(cost !== undefined && { cost }),
      });
    };
    return settle;
  };

  const wrapped: Record<string, ModelMethod> = {
    doGenerate: async (options) => {
      const settle = begin(options.abortSignal);
      try {
        const result = await doGenerate.call(model, options);
        settle("completed", result as Ending);
        return result;
      } catch (err) {
        settle("failed");
        throw err;
      }
    },
    doStream: async (options) => {
      const signal = options.abortSignal;
      const report = begin(signal);
      // The SDK may stop reading a stream on abort without cancelling it.
      const cancelled = (): void => settle("cancelled");
      const settle: Settle = (outcome, ending) => {
        signal?.removeEventListener("abort", cancelled);
        report(outcome, ending);
      };
      signal?.addEventListener("abort", cancelled, { once: true });
      try {
        const result = (await doStream.call(model, options)) as {
          readonly stream: ReadableStream<unknown>;
        };
        return { ...result, stream: watched(result.stream, settle) };
      } catch (err) {
        settle("failed");
        throw err;
      }
    },
  };
  // Over an empty target, since a frozen model may not answer with another
  // method, and read from the model itself, so its private state still works.
  return new Proxy(
    {},
    {
      get: (_, key) =>
        typeof key === "string" && Object.hasOwn(wrapped, key)
          ? wrapped[key]
          : Reflect.get(model, key, model),
      has: (_, key) => Reflect.has(model, key),
    },
  );
}

/** The stream, reporting its end: the `finish` part, an error, or a cancel. */
function watched(
  stream: ReadableStream<unknown>,
  settle: Settle,
): ReadableStream<unknown> {
  const reader = stream.getReader();
  let failed = false;
  return new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          settle("failed");
          controller.close();
          return;
        }
        const type = (value as { type?: unknown } | null)?.type;
        // A provider reports a refusal as a part and still sends `finish`.
        if (type === "error") failed = true;
        if (type === "finish") {
          settle(failed ? "failed" : "completed", value as Ending);
        }
        controller.enqueue(value);
      } catch (err) {
        settle("failed");
        controller.error(err);
      }
    },
    async cancel(reason) {
      settle("cancelled");
      await reader.cancel(reason);
    },
  });
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function recordOf(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

/**
 * Tokens as {@link LlmUsage}, from either shape a model may answer in: the
 * v3 specification breaks each side down, v2 has plain numbers.
 */
function usageOf(value: unknown): LlmUsage {
  const usage = recordOf(value);
  const input = recordOf(usage["inputTokens"]);
  const output = recordOf(usage["outputTokens"]);
  const inputTokens = count(usage["inputTokens"]) ?? count(input["total"]);
  const outputTokens = count(usage["outputTokens"]) ?? count(output["total"]);
  const totalTokens =
    count(usage["totalTokens"]) ??
    (inputTokens === undefined && outputTokens === undefined
      ? undefined
      : (inputTokens ?? 0) + (outputTokens ?? 0));
  const cacheReadTokens =
    count(usage["cachedInputTokens"]) ?? count(input["cacheRead"]);
  const cacheWriteTokens = count(input["cacheWrite"]);
  return {
    ...(inputTokens !== undefined && { inputTokens }),
    ...(outputTokens !== undefined && { outputTokens }),
    ...(totalTokens !== undefined && { totalTokens }),
    ...(cacheReadTokens !== undefined && { cacheReadTokens }),
    ...(cacheWriteTokens !== undefined && { cacheWriteTokens }),
  };
}

function finishReasonOf(value: unknown): string | undefined {
  const reason = typeof value === "string" ? value : recordOf(value)["unified"];
  return typeof reason === "string" ? reason : undefined;
}

/**
 * The cost in a model's response metadata. OpenRouter is the only supported
 * provider that sends one: what it charged the account, in dollars. With a
 * key of your own at the upstream provider that is OpenRouter's fee, and the
 * upstream bill is not in it.
 */
function costOf(metadata: unknown): ModelCallCost | undefined {
  const usage = recordOf(recordOf(recordOf(metadata)["openrouter"])["usage"]);
  const amount = count(usage["cost"]);
  return amount === undefined ? undefined : { amount, currency: "USD" };
}
