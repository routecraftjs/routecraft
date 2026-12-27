import {
  applicationState,
  principalOf,
  principalRef,
  type EventDetailsMap,
  type EventName,
  type Exchange,
} from "@routecraft/routecraft";
import { startTimer } from "@routecraft/routecraft/internal";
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

/** What a model wrote in one request, as far as it came. */
export interface ModelText {
  readonly text?: string;
  readonly reasoning?: string;
}

/**
 * Called once per request. The text is an argument of its own because the
 * call's fields go into plain event details, which logs and tails show.
 */
export type ModelCallListener = (call: ModelCall, said?: ModelText) => void;

/** The bus `route:model:called` goes out on. @internal */
export interface EventSink {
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
  return (call, said) => {
    sink.emit("route:model:called", {
      ...identity,
      ...call,
      turn: turnsBefore + call.turn,
      ...(principal !== undefined && { principal: principalRef(principal) }),
      ...(said !== undefined && { _snapshot: { modelText: said } }),
    });
  };
}

type ModelMethod = (options: {
  readonly abortSignal?: AbortSignal;
}) => PromiseLike<unknown>;

/** Asked before each request; a rejection keeps it from being made. @internal */
export type ModelCallGate = (
  turn: number,
  signal: AbortSignal | undefined,
) => Promise<void>;

type Settle = (outcome: ModelCall["outcome"], ending?: Ending) => void;

/** The end of a request, as `doGenerate` and a stream's `finish` part give it. */
interface Ending {
  readonly usage?: unknown;
  readonly finishReason?: unknown;
  readonly providerMetadata?: unknown;
}

/** Collects what a model writes in one request, whole or in pieces. */
class Heard {
  /** Blocks by kind and id: two may be open at once in a stream. */
  private readonly text = new Map<string, string[]>();
  private readonly reasoning = new Map<string, string[]>();

  /** A content part of a whole answer, or a part of a stream. */
  add(part: unknown, block?: string): void {
    const { type, id, text, delta } = recordOf(part);
    const blocks =
      type === "text" || type === "text-delta"
        ? this.text
        : type === "reasoning" || type === "reasoning-delta"
          ? this.reasoning
          : undefined;
    const piece = typeof delta === "string" ? delta : text;
    if (blocks === undefined || typeof piece !== "string") return;
    const key = block ?? String(id);
    const pieces = blocks.get(key);
    if (pieces === undefined) blocks.set(key, [piece]);
    else pieces.push(piece);
  }

  /** Undefined when nothing was written. */
  said(): ModelText | undefined {
    // A provider splits one sentence over several text blocks to cite it,
    // while each reasoning block is a thought of its own.
    const text = joined(this.text, "");
    const reasoning = joined(this.reasoning, "\n\n");
    if (text === "" && reasoning === "") return undefined;
    return {
      ...(text !== "" && { text }),
      ...(reasoning !== "" && { reasoning }),
    };
  }
}

function joined(blocks: Map<string, string[]>, between: string): string {
  return [...blocks.values()]
    .map((pieces) => pieces.join(""))
    .filter((block) => block !== "")
    .join(between);
}

/**
 * A language model that asks `before` each request made to it and reports it
 * once made. A request held back is not reported: nothing was spent.
 *
 * The SDK runs a whole tool loop, retries included, inside one
 * `generateText`, so the model is the only place each request can be seen on
 * its own or held back, and timed without the tools between them. The SDK's
 * `wrapLanguageModel` relabels a v2 model as v3 and so loses its tokens.
 *
 * @internal
 */
export function reportModelCalls(
  model: unknown,
  onCall: ModelCallListener | undefined,
  before?: ModelCallGate,
): unknown {
  if (
    (onCall === undefined && before === undefined) ||
    model === null ||
    typeof model !== "object"
  ) {
    return model;
  }
  const { doGenerate, doStream } = model as {
    readonly doGenerate: ModelMethod;
    readonly doStream: ModelMethod;
  };
  // The SDK asks again for the same turn only after a request failed.
  let completed = 0;

  /** Starts one request; the first `settle` reports it and the rest do nothing. */
  const begin = (signal: AbortSignal | undefined, heard: Heard) => {
    const turn = completed + 1;
    const elapsed = startTimer();
    let open = true;
    const settle: Settle = (outcome, ending = {}) => {
      if (!open) return;
      open = false;
      if (outcome === "completed") completed += 1;
      const finishReason = finishReasonOf(ending.finishReason);
      const cost = costOf(ending.providerMetadata);
      const call: ModelCall = {
        turn,
        usage: usageOf(ending.usage),
        duration: elapsed(),
        outcome:
          outcome === "failed" && signal?.aborted === true
            ? "cancelled"
            : outcome,
        ...(finishReason !== undefined && { finishReason }),
        ...(cost !== undefined && { cost }),
      };
      onCall?.(call, heard.said());
    };
    return settle;
  };

  const wrapped: Record<string, ModelMethod> = {
    doGenerate: async (options) => {
      await before?.(completed + 1, options.abortSignal);
      const heard = new Heard();
      const settle = begin(options.abortSignal, heard);
      try {
        const result = await doGenerate.call(model, options);
        const { content } = recordOf(result);
        if (Array.isArray(content)) {
          content.forEach((part, index) => heard.add(part, String(index)));
        }
        settle("completed", result as Ending);
        return result;
      } catch (err) {
        settle("failed");
        throw err;
      }
    },
    doStream: async (options) => {
      const signal = options.abortSignal;
      await before?.(completed + 1, signal);
      const heard = new Heard();
      const report = begin(signal, heard);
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
        return { ...result, stream: watched(result.stream, settle, heard) };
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

/**
 * Runs one model call with its requests watched. A request `before` held back
 * fails the call with that refusal as it was thrown, where the SDK wraps it
 * when an earlier request of the turn had failed.
 *
 * @internal
 */
export async function withModelCalls<T>(
  model: unknown,
  watch: {
    readonly onModelCall?: ModelCallListener;
    readonly beforeModelCall?: ModelCallGate;
  },
  run: (model: unknown) => Promise<T>,
): Promise<T> {
  const { beforeModelCall } = watch;
  let refusal: { readonly error: unknown } | undefined;
  const before: ModelCallGate | undefined =
    beforeModelCall &&
    (async (turn, signal) => {
      try {
        await beforeModelCall(turn, signal);
      } catch (error) {
        refusal = { error };
        throw error;
      }
    });
  try {
    return await run(reportModelCalls(model, watch.onModelCall, before));
  } catch (err) {
    throw refusal === undefined ? err : refusal.error;
  }
}

/** The stream, reporting its end: the `finish` part, an error, or a cancel. */
function watched(
  stream: ReadableStream<unknown>,
  settle: Settle,
  heard: Heard,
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
        heard.add(value);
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
