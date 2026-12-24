import {
  principalOf,
  principalRef,
  rcError,
  type EventDetailsMap,
  type Exchange,
  type PrincipalRef,
} from "@routecraft/routecraft";
// Registers AI1021 and AI1022, thrown below.
import "../errors.ts";
import { correlationOf } from "../shared/correlation.ts";
import { isRecord } from "../shared/is-record.ts";
import {
  modelCallEmitter,
  type EventSink,
  type ModelCallGate,
  type ModelCallListener,
} from "./model-calls.ts";
import { addUsage } from "./providers/llm-utils.ts";
import type { LlmUsage } from "./types.ts";

/**
 * A request about to be made to a model, as `beforeModelCall` sees it: who
 * asks, and what this run spent before it. Never a prompt or an answer.
 */
export interface PendingModelCall {
  /** Absent for an exchange no route carries. */
  readonly routeId?: string;
  readonly exchangeId: string;
  readonly correlationId: string;
  /** Absent for `llm()` and for an agent defined in the route. */
  readonly agentName?: string;
  /** The agent session the run belongs to. */
  readonly session?: string;
  readonly provider: string;
  /** The model as authored, `provider:model`. */
  readonly model: string;
  /** Who the run acts for. */
  readonly principal?: PrincipalRef;
  /** The turn it is made for, from 1, as `route:model:called` counts them. */
  readonly turn: number;
  /**
   * What the run's earlier requests used, from before a deferral too. Empty
   * for the first request.
   */
  readonly usage: LlmUsage;
}

/** The answer of a `beforeModelCall` hook that ends the run. */
export interface ModelCallStop {
  /** Why, for whoever handles the error. */
  readonly stop: string;
}

/**
 * Runs before every request to a model. Return nothing to let it go, or
 * {@link ModelCallStop} to end the run. A hook that throws ends the run too.
 */
export type BeforeModelCall = (
  call: PendingModelCall,
) => void | ModelCallStop | Promise<void | ModelCallStop>;

/**
 * The structured cause on an `AI1021`: why the hook stopped the run, and
 * what the run had used by then.
 *
 * ```ts
 * if (isRoutecraftError(err) && err.cause instanceof ModelCallStopCause) {
 *   answer(err.cause.reason);
 * }
 * ```
 */
export class ModelCallStopCause extends Error {
  readonly reason: string;
  /** The request that was not made. */
  readonly call: PendingModelCall;

  constructor(reason: string, call: PendingModelCall) {
    super(reason);
    this.name = "ModelCallStopCause";
    this.reason = reason;
    this.call = call;
  }
}

/** What stands around each request of one model call. @internal */
export interface ModelCallWatch {
  /** Settles before the request goes out, and rejects when it may not. */
  readonly beforeModelCall?: ModelCallGate;
  readonly onModelCall: ModelCallListener;
}

/** Who a run's requests are made for, the same for all of them. @internal */
export type ModelCallScope = Pick<
  EventDetailsMap["route:model:called"],
  "provider" | "model" | "agentName"
> & { readonly routeId?: string; readonly session?: string };

/**
 * The requests of one run, over however many model calls it takes: puts each
 * to the hook with what the run used so far, and reports each as
 * `route:model:called`.
 *
 * @internal
 */
export class ModelCallLedger {
  private usage: LlmUsage | undefined;

  constructor(
    private readonly exchange: Exchange<unknown>,
    private readonly scope: ModelCallScope,
    private readonly hook: BeforeModelCall | undefined,
    private readonly sink: EventSink | undefined,
    usedBefore?: LlmUsage,
  ) {
    this.usage = usedBefore;
  }

  /** What the requests so far used, by the totals their provider reported. */
  get used(): LlmUsage | undefined {
    return this.usage;
  }

  /** @param turnsBefore - Turns the run spent before this model call */
  watch(turnsBefore = 0): ModelCallWatch {
    const { hook } = this;
    const emit = this.emitter(turnsBefore);
    return {
      ...(hook !== undefined && {
        beforeModelCall: (turn, signal) =>
          this.ask(hook, turnsBefore + turn, signal),
      }),
      onModelCall: (call, said) => {
        this.usage = addUsage(this.usage, call.usage);
        emit?.(call, said);
      },
    };
  }

  private emitter(turnsBefore: number): ModelCallListener | undefined {
    const { exchange, sink } = this;
    const { routeId, provider, model, agentName } = this.scope;
    if (sink === undefined || routeId === undefined) return undefined;
    return modelCallEmitter(
      sink,
      {
        ...(agentName !== undefined && { agentName }),
        provider,
        model,
        routeId,
        exchangeId: exchange.id,
        correlationId: correlationOf(exchange),
      },
      exchange,
      turnsBefore,
    );
  }

  private async ask(
    hook: BeforeModelCall,
    turn: number,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const principal = principalOf(this.exchange);
    const call: PendingModelCall = {
      ...this.scope,
      exchangeId: this.exchange.id,
      correlationId: correlationOf(this.exchange),
      ...(principal !== undefined && { principal: principalRef(principal) }),
      turn,
      usage: { ...this.usage },
    };
    let answer: unknown;
    let reason: unknown;
    try {
      answer = await unlessAborted(async () => hook(call), signal);
      reason = isRecord(answer) ? answer["stop"] : undefined;
    } catch (err) {
      if (signal?.aborted === true) throw err;
      throw rcError("AI1022", err);
    }
    if (answer === undefined) return;
    if (typeof reason !== "string" || reason.trim() === "") {
      throw rcError("AI1022", undefined, {
        message:
          '"beforeModelCall" returned something other than nothing or { stop: "<reason>" }, so the model was not called.',
      });
    }
    throw rcError("AI1021", new ModelCallStopCause(reason, call), {
      message: `Stopped before turn ${turn} by "beforeModelCall": ${reason}`,
    });
  }
}

/** The result of `work`, or the abort if that comes first. */
async function unlessAborted<T>(
  work: () => Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (signal === undefined) return work();
  signal.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  const abort = (): void => aborted.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([work(), aborted.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
