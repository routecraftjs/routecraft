import {
  authorityOf,
  isDeferSignal,
  principalOf,
  principalRef,
  rcError,
  type DeferHandle,
  type DeferRequest,
  type Exchange,
} from "@routecraft/routecraft";
import { isBlockLoaderCall, summariseBlockLoads } from "../block/resolve.ts";
import { callLlm, streamLlm } from "../llm/providers/index.ts";
import { warnReasoningDropped } from "../llm/providers/reasoning.ts";
import {
  ModelCallLedger,
  type BeforeModelCall,
  type ModelCallWatch,
} from "../llm/before-model-call.ts";
import type { CallLlmParams } from "../llm/providers/llm-utils.ts";
import { assertNotCutOffEmpty } from "../llm/cut-off.ts";
import { toPromptInput, resolveSampling } from "../llm/shared.ts";
import type {
  LlmModelConfig,
  LlmPromptPart,
  LlmResult,
  LlmSamplingOptionsMerged,
  LlmToolCallSummary,
  LlmUsage,
} from "../llm/types.ts";
import { toAiOutputSpec } from "../llm/structured-output.ts";
import type { AgentDeltaListener } from "./events.ts";
import type { AgentHost } from "./host.ts";
import { correlationOf } from "../shared/correlation.ts";
import { closeUnansweredToolCalls } from "./session/render.ts";
import {
  buildVercelTools,
  type AgentDeferralBridge,
  type TrackedToolCall,
} from "./tool-bridge.ts";
import {
  SIBLING_DEFERRED_MESSAGE,
  pickWinningSignal,
  replaceToolResultOutput,
  type AgentStepState,
  type AgentDeferSignalRecord,
  type ThreadMessage,
} from "./deferral-state.ts";
import { addUsage } from "../llm/providers/llm-utils.ts";
import type { ResolvedTool } from "./tools/selection.ts";
import type {
  AgentOptions,
  AgentRegisteredOptions,
  AgentResult,
} from "./types.ts";

/**
 * Identity of the exchange driving the current dispatch. Used to emit
 * `route:<routeId>:agent:*` events on the context bus with stable
 * `exchangeId` / `correlationId` / `routeId` fields.
 *
 * @internal
 */
export interface AgentDispatchIdentity {
  exchangeId: string;
  correlationId: string;
  routeId: string;
}

/**
 * Extract the dispatch identity from an exchange. Returns `undefined`
 * for synthetic exchanges that have no route binding (mostly tests).
 *
 * @internal
 */
export function dispatchIdentityFrom(
  exchange: Exchange<unknown>,
  routeId: string | undefined,
): AgentDispatchIdentity | undefined {
  if (routeId === undefined) return undefined;
  return {
    exchangeId: exchange.id,
    correlationId: correlationOf(exchange),
    routeId,
  };
}

const DEFAULT_MAX_TURNS = 20;

export { INTERRUPTED_TOOL_MESSAGE } from "./session/render.ts";

/**
 * Resolved agent inputs ready for dispatch. Computed once by the
 * destination's `send()` method (after merging `defaultOptions`,
 * resolving the tool selection, and deriving the user prompt) and
 * passed to the run constructor.
 *
 * @internal
 */
export interface AgentRunInput<T = unknown> {
  /** Agent options after merging with `defaultOptions`. `model` resolved. */
  readonly options: AgentOptions<T> | AgentRegisteredOptions<T>;
  /** Provider config for the resolved model. */
  readonly modelConfig: LlmModelConfig;
  /** Provider-specific model name (after `parseProviderModel`). */
  readonly modelName: string;
  /**
   * Full `providerId:modelName` identifier this dispatch resolved to
   * (e.g. `anthropic:claude-opus-4-7`). Emitted on the agent lifecycle
   * events so observability consumers can show the model per run.
   */
  readonly model: string;
  /**
   * Registered agent id when dispatched by name (`agent("id")`),
   * undefined for inline agents (which are identified by their route).
   * Emitted on the agent lifecycle events so the TUI can attribute a
   * run to a named agent rather than only the dispatching route.
   */
  readonly agentName?: string;
  /** Resolved tool list (empty when the agent has no tools). */
  readonly tools: ResolvedTool[];
  /** Final user prompt for this dispatch: a string, or the content parts. */
  readonly user: string | LlmPromptPart[];
  /** Final system prompt for this dispatch. */
  readonly system: string;
  /** The application this dispatch runs in, as the agent runtime sees it. */
  readonly context: AgentHost;
  /**
   * Source exchange that triggered this dispatch. Forwarded to the
   * `validate` hook (`ctx.exchange`) so validators can correlate the
   * model's output with request-scoped state (headers, principal,
   * correlation id) when deciding whether to accept or retry.
   */
  readonly exchange: Exchange<T>;
  /**
   * Dispatch identity used to emit `route:<routeId>:agent:*` events
   * on the context bus. Undefined for synthetic exchanges with no
   * route binding: a deliberate arm meaning "synthetic or test
   * dispatch", under which observability events are skipped and any
   * deferral signal is refused with AI1006 at the moment it is
   * raised (nothing is ever written).
   */
  readonly dispatchIdentity: AgentDispatchIdentity | undefined;
  /** The LLM plugin's hook, asked before every request of this run. */
  readonly beforeModelCall?: BeforeModelCall | undefined;
  /**
   * Durable-deferral wiring for this dispatch, present only when the
   * exchange is route-bound (so it can actually defers). Carries the
   * deferral identity `ctx.defer` / `ctx.deferral` are served from
   * and the agent identity persisted into `stepState`.
   */
  readonly deferral?: AgentRunDeferral;
  /**
   * Mid-loop state to re-enter after a resume: the persisted messages
   * thread (with the deferred call's answer already swapped in) and the
   * turns the run had spent before it deferred. A deferral is not a fresh
   * dispatch, so the `maxTurns` budget continues rather than resetting.
   */
  readonly resume?: AgentRunResume;
  /**
   * Called after every finished step with the thread as it stands (the
   * user-side messages followed by everything the model has produced so
   * far). A session persists from here, so an interrupt or a crash keeps
   * every completed step.
   */
  readonly onStep?: (
    messages: readonly ThreadMessage[],
  ) => void | Promise<void>;
  /**
   * The named session this turn belongs to, when the dispatch carries one.
   * Handed to tool handlers as `ctx.session` so a background tool can post
   * its result to the right inbox.
   */
  readonly session?: AgentRunSession;
}

/**
 * The session identity a turn runs under. See {@link AgentRunInput.session}.
 *
 * @internal
 */
export interface AgentRunSession {
  readonly agent: string;
  readonly id: string;
}

/**
 * Deferral identity for one dispatch. See
 * {@link AgentRunInput.deferral}.
 *
 * @internal
 */
export interface AgentRunDeferral {
  /** Id the dispatching exchange would defer as (or deferred as). */
  readonly id: string;
  /**
   * Mint the signed resume token for that id, bound to one tool call
   * (lazily; may throw RC5052).
   *
   * Per call, not per deferral: a parallel batch produces one record and one
   * deferral, so a handler that sends a recipient a link and then loses the
   * deferral must not have handed out a credential that resumes the winner's
   * deferral.
   */
  readonly mintToken: (callBinding: string) => string;
  /**
   * Identity written into `stepState.agentId` and verified at
   * rehydration: the registered agent name, or the route id for inline
   * agents.
   */
  readonly agentId: string;
  /** The hosting step's handle: what ends the run deferred. */
  readonly defer: DeferHandle;
}

/**
 * Mid-loop state a resumed dispatch re-enters with. See
 * {@link AgentRunInput.resume}.
 *
 * @internal
 */
export interface AgentRunResume {
  readonly messages: readonly ThreadMessage[];
  readonly turnsUsed: number;
  /** Token spend accumulated before the deferral, when any call reported one. */
  readonly usage?: LlmUsage;
}

/**
 * The structured cause on an `AI1005` cancellation error: what the run had
 * spent when the abort discarded it, as typed fields rather than prose.
 *
 * Consumers read it off the error's `cause`:
 *
 * ```ts
 * if (isRoutecraftError(err) && err.cause instanceof AgentCancellationCause) {
 *   report(err.cause.turnsUsed, err.cause.usage);
 * }
 * ```
 */
export class AgentCancellationCause extends Error {
  /** Full model turns completed before the abort. */
  readonly turnsUsed: number;
  /** Token spend accumulated across the completed model calls, if any reported. */
  readonly usage?: LlmUsage;

  constructor(reason: unknown, turnsUsed: number, usage: LlmUsage | undefined) {
    super(
      reason instanceof Error
        ? reason.message
        : reason !== undefined && reason !== null
          ? String(reason)
          : "cancelled",
    );
    this.name = "AgentCancellationCause";
    this.turnsUsed = turnsUsed;
    if (usage) this.usage = usage;
  }
}

/**
 * Internal run that drives one agent dispatch (one turn). Encapsulates the
 * resolved tools + initial messages + provider config so the dispatch
 * path is structured around discrete units of work.
 *
 * Two execution paths are exposed:
 *
 * - {@link AgentRun.runUntilDone} calls `generateText` once with
 *   the full tool list and lets the Vercel AI SDK handle the
 *   multi-step tool-calling loop internally. Returns the consolidated
 *   {@link AgentResult} when the loop terminates.
 * - {@link AgentRun.runStream} calls `streamText` with the same
 *   setup, forwards every normalised event through the user-supplied
 *   listener, and returns the same consolidated {@link AgentResult}
 *   once the stream drains.
 *
 * Durable deferral (#268/#269): a tool handler that returns
 * `ctx.defer(...)`'s sentinel (or throws `DeferError`) stops the loop
 * after its batch settles; the run persists the messages thread and
 * outstanding tool-call id as `stepState` and defers through the hosting
 * step's `ctx.defer`. A resumed dispatch re-enters through
 * {@link AgentRunInput.resume} with the answer already swapped into
 * the thread.
 *
 * @internal
 */
export class AgentRun<T = unknown> {
  constructor(public readonly input: AgentRunInput<T>) {}

  /**
   * The thread as it stood when the run last reported it: the completed
   * thread on success, or the last finished step followed by any tool
   * calls that were in flight when the run was cancelled, each answered
   * with an "interrupted" error result so the pairing a provider requires
   * still holds. `undefined` before the first model call settled.
   *
   * The session runtime stores this as the partial transcript of an
   * interrupted turn, so the model knows what it was doing when it resumes.
   *
   * @internal
   */
  thread: readonly ThreadMessage[] | undefined;

  /**
   * Tool calls of the step in progress, settled or not, until the step is
   * committed to the thread. A cancellation reads them to record what the
   * model was doing, with the results of the calls that did finish.
   */
  private readonly inFlight = new Map<string, TrackedToolCall>();

  /**
   * Run the synchronous tool-calling loop until the model emits a
   * final text response (or `stopWhen` fires). Returns the
   * consolidated `AgentResult`.
   *
   * When `validate` is set, runs the validation retry loop: every
   * call's result is fed to the validator, and a string return
   * triggers another model call with the validator message injected
   * as a corrective user turn. Retries share the `maxTurns` budget;
   * exhausting it with `validate` still rejecting fails the dispatch
   * with `RC5003`.
   */
  async runUntilDone(abortSignal: AbortSignal): Promise<AgentResult> {
    return this.runWithValidation(abortSignal, undefined);
  }

  /**
   * Run the streaming tool-calling loop. Same shape as
   * {@link AgentRun.runUntilDone}, but the dispatch goes through
   * `streamText`: each normalised token-level delta is forwarded to
   * `onDelta` while the loop runs, and the consolidated
   * {@link AgentResult} is returned once the stream drains. Coarse
   * decision events (tool-call, tool-result, finished,
   * error) flow on the context bus regardless of whether `onDelta`
   * is set; see `route:agent:*` events.
   *
   * `validate` retries follow the same loop as the sync path: each
   * retry restarts the stream with the prior history + the validator
   * message, and `onDelta` continues to fire across retries.
   *
   * Listener errors are caught and logged inside the LLM-provider
   * layer; they never abort the dispatch. Stream-level errors
   * (provider failure, network error) are surfaced both as an
   * `agent:error` context event AND propagate by rejecting this
   * promise, so callers handle failure exactly like the sync path.
   */
  async runStream(
    abortSignal: AbortSignal,
    onDelta: AgentDeltaListener,
  ): Promise<AgentResult> {
    return this.runWithValidation(abortSignal, onDelta);
  }

  /**
   * Hand the listener the accepted attempt's text when that attempt
   * streamed none of it.
   *
   * The listener has the whole reply before the run returns: a provider
   * that produced text without streaming it leaves the reply only in the
   * result, so it goes over as one delta rather than being left for the
   * caller to notice. Emitted before the run returns, because a session's
   * next turn starts the moment this one ends and a reply sent after that
   * would land behind the next turn's first words. Per attempt, not per
   * run: an earlier attempt the validator rejected may have streamed, and
   * that says nothing about the attempt that was accepted.
   */
  private async sayFinalText(
    onDelta: AgentDeltaListener | undefined,
    spoke: boolean,
    result: AgentResult,
  ): Promise<AgentResult> {
    if (onDelta === undefined || spoke || result.text === "") return result;
    try {
      await onDelta({ type: "text-delta", text: result.text });
    } catch (err) {
      this.input.exchange.logger.warn(
        { err },
        err instanceof Error && err.message !== ""
          ? err.message
          : "agent.onDelta listener threw on the run's final text; ignoring",
      );
    }
    return result;
  }

  /**
   * Shared dispatch path used by both `runUntilDone` and `runStream`.
   * Calls the model once, runs `validate` (when set), and either
   * returns the accepted result or loops with a corrective user
   * message until the validator accepts or `maxTurns` is exhausted.
   *
   * The cumulative `toolCalls` from every retry land on the final
   * `AgentResult.toolCalls`, so post-dispatch assertions like
   * "must have called send_email" see the agent's full tool history
   * (not just the last call's).
   *
   * @internal
   */
  private async runWithValidation(
    abortSignal: AbortSignal,
    onDelta: AgentDeltaListener | undefined,
  ): Promise<AgentResult> {
    const { options, exchange } = this.input;
    const validate = options.validate;
    const maxTurns = options.maxTurns ?? DEFAULT_MAX_TURNS;
    this.emitStarted(maxTurns);

    // A resumed dispatch continues its own budget and its own thread: a
    // deferral is not a fresh dispatch. A run that resumes with the budget
    // already exhausted takes the ordinary max-turns path below.
    let turnsUsed = this.input.resume?.turnsUsed ?? 0;
    let currentUser: string | ThreadMessage[] = this.input.resume
      ? [...this.input.resume.messages]
      : toPromptInput(this.input.user);
    let lastValidatorMsg: string | undefined;
    const accumulatedToolCalls: LlmToolCallSummary[] = [];
    // Seeded from the deferral for the same reason turnsUsed is: a cancelled
    // resumed run reports the whole run's spend, not the post-resume slice.
    let accumulatedUsage: LlmUsage | undefined = this.input.resume?.usage;
    // Filled by the tool bridge when a handler defers. Checked after
    // every model call: a non-empty batch means the loop is over and the
    // exchange defers.
    const signals: AgentDeferSignalRecord[] = [];

    try {
      // Inside the try so a prepare failure (tool resolution, schema
      // resolution) still emits agent:error; otherwise the started event
      // would be orphaned and observability would show the run as
      // running forever.
      const prepared = await this.prepare(abortSignal, signals);
      const ledger = this.modelCalls(prepared);
      while (true) {
        // Between-turn checkpoint: the cheap, always-correct place to
        // observe cancellation. The signal also rides into the model call
        // and every tool handler, so an abort mid-turn stops paying for
        // tokens rather than finishing the turn and discarding it.
        if (abortSignal.aborted) {
          this.recordPartialThread(currentUser);
          throw this.cancelledError(
            abortSignal.reason,
            turnsUsed,
            accumulatedUsage,
          );
        }
        const remaining = maxTurns - turnsUsed;
        if (remaining <= 0) {
          throw rcError("RC5003", undefined, {
            message: lastValidatorMsg
              ? `agent: maxTurns (${maxTurns}) reached while "validate" was still rejecting; last validator message: "${lastValidatorMsg}"`
              : `agent: maxTurns (${maxTurns}) reached.`,
          });
        }
        let result: LlmResult;
        // The user-side thread this call starts from, so a step callback
        // can report the whole thread rather than the model's half of it.
        const userSide = currentUser;
        const onStep = this.input.onStep;
        // Whether THIS attempt streamed any of its text; see sayFinalText.
        let spoke = false;
        const listener: AgentDeltaListener | undefined =
          onDelta === undefined
            ? undefined
            : async (delta) => {
                if (delta.type === "text-delta") spoke = true;
                await onDelta(delta);
              };
        try {
          result = await callOnce(
            prepared,
            currentUser,
            remaining,
            abortSignal,
            listener,
            signals,
            onStep === undefined
              ? undefined
              : async ({ responseMessages }) => {
                  this.thread = historyMessages(userSide, {
                    responseMessages: [...responseMessages],
                  });
                  // The step's calls are in the thread now; a later
                  // cancellation must not record them a second time.
                  this.inFlight.clear();
                  await onStep(this.thread);
                },
            ledger.watch(turnsUsed),
          );
        } catch (err) {
          // The dispatch signal is the one definition of cancellation:
          // whatever the SDK threw on the way down, an aborted signal means
          // the run was cancelled, and a signal that never fired means the
          // provider failed on its own (a provider-side timeout must stay a
          // provider failure, not masquerade as AI1005).
          if (abortSignal.aborted) {
            this.recordPartialThread(userSide);
            throw this.cancelledError(err, turnsUsed, accumulatedUsage);
          }
          throw err;
        }
        this.thread = historyMessages(currentUser, result);
        this.inFlight.clear();
        turnsUsed += result.stepsCount ?? 1;
        accumulatedUsage = addUsage(accumulatedUsage, dispatchUsage(result));
        if (result.toolCalls && result.toolCalls.length > 0) {
          accumulatedToolCalls.push(...result.toolCalls);
        }
        if (signals.length > 0) {
          await this.defer(
            signals,
            result,
            currentUser,
            turnsUsed,
            // The SDK recounts the total of an older model, and the resumed
            // run must count on from what was reported.
            ledger.used ?? accumulatedUsage,
          );
        }
        assertNotCutOffEmpty(result, this.input.model);
        if (!validate) {
          this.emitFinished(result, accumulatedUsage);
          return this.sayFinalText(
            onDelta,
            spoke,
            toAgentResult(result, accumulatedToolCalls, accumulatedUsage),
          );
        }
        const verdict = await Promise.resolve(
          validate(
            toAgentResult(result, accumulatedToolCalls, accumulatedUsage),
            {
              exchange,
              turnsUsed,
            },
          ),
        );
        if (verdict === undefined || verdict === null) {
          this.emitFinished(result, accumulatedUsage);
          return this.sayFinalText(
            onDelta,
            spoke,
            toAgentResult(result, accumulatedToolCalls, accumulatedUsage),
          );
        }
        if (typeof verdict !== "string" || verdict.trim() === "") {
          throw rcError("RC5003", undefined, {
            message: `agent: "validate" returned a non-string, non-void value (${typeof verdict}). Return void to accept, a non-empty string to retry.`,
          });
        }
        lastValidatorMsg = verdict;
        currentUser = buildRetryPrompt(currentUser, result, verdict);
      }
    } catch (err) {
      // A deferral is not an error: core emits route:exchange:deferred once
      // the record is durable, and the agent tier adds no event set of its
      // own. Everything else is a real failure.
      if (!isDeferSignal(err)) this.emitError(err);
      throw err;
    }
  }

  /**
   * Turn a collected batch of defer signals into one deferral of the
   * hosting step, and end the run with it.
   *
   * The winner is the FIRST deferred tool call in the model's own
   * emission order (deterministic under parallel execution, unlike
   * completion order); every other defer signal in the batch is
   * rewritten in the persisted thread to a retryable tool error, so one
   * exchange defers exactly once per sequence number and the resumed model
   * can re-ask the losers.
   *
   * @internal
   */
  private async defer(
    signals: AgentDeferSignalRecord[],
    result: LlmResult,
    currentUser: string | ThreadMessage[],
    turnsUsed: number,
    usage: LlmUsage | undefined,
  ): Promise<never> {
    // Signals are only ever recorded through a bridge this run created,
    // and the bridge exists only when the input carries deferral wiring,
    // so this guard is wiring defence rather than a reachable path.
    const deferral = this.input.deferral;
    if (!deferral) {
      throw rcError("AI1006", undefined, {
        message:
          "A tool deferred, but this dispatch carries no deferral wiring. Durable deferral is only available inside an agent dispatch on a route-bound exchange.",
      });
    }
    let messages: readonly ThreadMessage[] = historyMessages(
      currentUser,
      result,
    );
    const winner = pickWinningSignal(signals, messages);
    // Prove the answer has somewhere to land BEFORE the record is written:
    // a deferral whose thread lacks the winning call would hand out a token
    // whose first resume throws AI1007 and burns the single-use claim,
    // stranding the work. Failing here keeps the run re-drivable.
    if (
      !replaceToolResultOutput(messages, winner.toolCallId, {
        type: "json",
        value: null,
      }).found
    ) {
      throw rcError("AI1007", undefined, {
        message: `Tool "${winner.toolName}" deferred, but its call "${winner.toolCallId}" is not in the thread about to be persisted, so no resume could ever deliver the answer. Nothing was deferred.`,
      });
    }
    for (const signal of signals) {
      if (signal === winner) continue;
      const swapped = replaceToolResultOutput(messages, signal.toolCallId, {
        type: "error-text",
        value: SIBLING_DEFERRED_MESSAGE,
      });
      if (!swapped.found) {
        // Leaving the placeholder in place tells the resumed model the
        // sibling ALSO deferred, the opposite of the retry hint it needs.
        this.input.exchange.logger.warn(
          { toolCallId: signal.toolCallId, toolName: signal.toolName },
          "A losing defer signal's tool call is not in the persisted thread; the resumed model will see its deferred placeholder instead of a retryable error.",
        );
      }
      messages = swapped.messages;
    }
    const stepState: AgentStepState = {
      agentId: deferral.agentId,
      messages,
      deferredToolCallId: winner.toolCallId,
      turnsUsed,
      ...(usage !== undefined ? { usage } : {}),
    };
    const { input, ttl, meta, message, url } = winner.request;
    const request: DeferRequest = {
      ...(input !== undefined ? { input } : {}),
      ...(ttl !== undefined ? { ttl } : {}),
      ...(meta !== undefined ? { meta } : {}),
      ...(message !== undefined ? { message } : {}),
      ...(url !== undefined ? { url } : {}),
      // The winner's call is what the record binds to, so exactly the
      // credential the winning handler handed its approver is the one that
      // answers. Losing siblings' credentials name their own calls.
      callBinding: winner.toolCallId,
      stepState,
    };
    return deferral.defer(request);
  }

  /**
   * Freeze the partial thread at a cancellation: the last thread a step
   * reported (or the user side alone when none did), plus a synthesised
   * assistant message for every tool call of the uncommitted step, the
   * finished ones paired with their real result and the rest with an
   * error result saying they were interrupted. Without the pairing a
   * provider refuses the thread on the next turn; without the calls the
   * model would not know what it was doing when it was stopped; without
   * the finished results it would do that work again.
   *
   * @internal
   */
  private recordPartialThread(userSide: string | ThreadMessage[]): void {
    const base =
      this.thread ?? historyMessages(userSide, { responseMessages: [] });
    if (this.inFlight.size === 0) {
      this.thread = base;
      return;
    }
    const calls = [...this.inFlight.entries()];
    const settled = calls.filter(([, call]) => call.settled !== undefined);
    // The calls are recorded here; pairing each unfinished one with its
    // interrupted result is the one closer a restart uses too.
    this.thread = closeUnansweredToolCalls([
      ...base,
      {
        role: "assistant",
        content: calls.map(([toolCallId, call]) => ({
          type: "tool-call",
          toolCallId,
          toolName: call.toolName,
          input: call.input,
        })),
      },
      ...(settled.length === 0
        ? []
        : [
            {
              role: "tool",
              content: settled.map(([toolCallId, call]) => ({
                type: "tool-result",
                toolCallId,
                toolName: call.toolName,
                output: toolOutputPart(call.settled!),
              })),
            },
          ]),
    ]);
  }

  /**
   * The typed cancellation failure (#552): what the caller sees instead of
   * a partial `AgentResult` that reads like success. The structured cause
   * carries turns completed and token usage so cost accounting and traces
   * stay honest about work the abort discarded.
   *
   * @internal
   */
  private cancelledError(
    cause: unknown,
    turnsUsed: number,
    usage: LlmUsage | undefined,
  ): Error {
    return rcError(
      "AI1005",
      new AgentCancellationCause(cause, turnsUsed, usage),
      {
        message: `Agent run cancelled after ${turnsUsed} turn(s)${
          usage?.totalTokens !== undefined
            ? ` and ${usage.totalTokens} tokens`
            : ""
        }.`,
      },
    );
  }

  /**
   * What every event about this run as a whole carries, or `undefined` when
   * the run has no exchange to report on. A session's boundary turn runs on
   * the exchange that deferred, so `session` is what names its conversation.
   *
   * @internal
   */
  private runScope() {
    const { dispatchIdentity: id, session, agentName, model } = this.input;
    if (!id) return undefined;
    return {
      routeId: id.routeId,
      exchangeId: id.exchangeId,
      correlationId: id.correlationId,
      ...(session !== undefined && { session: session.id }),
      ...(agentName !== undefined && { agentName }),
      model,
    };
  }

  /**
   * Emit `route:agent:started` on the context bus at the start of
   * a dispatch. Carries the agent identity, resolved model, tool names,
   * and turn budget so observability consumers (the TUI) can show that
   * an agent executed, with what model and tools, even if the run later
   * fails mid-flight.
   *
   * @internal
   */
  private emitStarted(maxTurns: number): void {
    const scope = this.runScope();
    if (!scope) return;
    this.input.context.emit("route:agent:started", {
      ...scope,
      toolNames: this.input.tools.map((t) => t.name),
      maxTurns,
    });
  }

  /**
   * The ledger of this run's model requests, which outlasts its model calls:
   * a `validate` retry and a resumed run count on.
   *
   * @internal
   */
  private modelCalls(prepared: PreparedSession): ModelCallLedger {
    const { dispatchIdentity, context, agentName, model, session } = this.input;
    return new ModelCallLedger(
      this.input.exchange,
      {
        ...(dispatchIdentity && { routeId: dispatchIdentity.routeId }),
        ...(agentName !== undefined && { agentName }),
        ...(session !== undefined && { session: session.id }),
        provider: prepared.modelConfig.provider,
        model,
      },
      this.input.beforeModelCall,
      context,
      this.input.resume?.usage,
    );
  }

  /**
   * Emit `route:agent:finished` on the context bus once the
   * dispatch returns a consolidated result. Carries the agent identity,
   * model, finish reason and the run's token usage: every step of every
   * model call, validate retries included, plus what a resumed run spent
   * before it deferred. Observability consumers can wire dashboards,
   * metrics and billing without subscribing to per-token deltas.
   *
   * @internal
   */
  private emitFinished(result: LlmResult, usage: LlmUsage | undefined): void {
    const scope = this.runScope();
    const ctx = this.input.context;
    if (!scope) return;
    // Both runGenerate (sync) and runStreamGenerate (after awaiting
    // the SDK Promise) populate `result.finishReason` as a normalised
    // string. Falls back to "unknown" only when the provider didn't
    // report one.
    const finishReason = result.finishReason ?? "unknown";
    ctx.emit("route:agent:finished", {
      ...scope,
      finishReason,
      ...(usage?.inputTokens !== undefined && {
        inputTokens: usage.inputTokens,
      }),
      ...(usage?.outputTokens !== undefined && {
        outputTokens: usage.outputTokens,
      }),
      ...(usage?.totalTokens !== undefined && {
        totalTokens: usage.totalTokens,
      }),
    });
    const principal = principalOf(this.input.exchange);
    ctx.emit("route:agent:usage", {
      ...scope,
      ...(usage?.inputTokens !== undefined && {
        inputTokens: usage.inputTokens,
      }),
      ...(usage?.outputTokens !== undefined && {
        outputTokens: usage.outputTokens,
      }),
      ...(usage?.totalTokens !== undefined && {
        totalTokens: usage.totalTokens,
      }),
      ...(usage?.cacheReadTokens !== undefined && {
        cacheReadTokens: usage.cacheReadTokens,
      }),
      ...(usage?.cacheWriteTokens !== undefined && {
        cacheWriteTokens: usage.cacheWriteTokens,
      }),
      ...(principal !== undefined && { principal: principalRef(principal) }),
    });
  }

  /**
   * Emit `route:agent:error` on the context bus when the
   * dispatch promise rejects (provider failure, transport error, an
   * unhandled tool throw cascading through the SDK). The error
   * still propagates by rethrow; this just gives observability
   * subscribers a chance to record the failure without wrapping
   * every dispatch site.
   *
   * @internal
   */
  private emitError(err: unknown): void {
    const scope = this.runScope();
    if (!scope) return;
    this.input.context.emit("route:agent:error", {
      ...scope,
      error: err,
    });
  }

  /**
   * Shared setup invoked once per dispatch (not per validate retry):
   * builds the Vercel tool map and resolves the structured-output
   * spec. `stopWhen` is built per call inside the validation loop
   * so each call gets the *remaining* turn budget rather than the
   * full `maxTurns`.
   *
   * @internal
   */
  private async prepare(
    abortSignal: AbortSignal,
    signals: AgentDeferSignalRecord[],
  ): Promise<PreparedSession> {
    const {
      options,
      modelConfig,
      modelName,
      tools,
      system,
      context,
      exchange,
      dispatchIdentity,
      deferral,
    } = this.input;
    warnReasoningDropped(
      exchange.logger,
      modelConfig,
      this.input.model,
      options,
    );
    const bridge: AgentDeferralBridge | undefined = deferral
      ? {
          wiring: {
            id: deferral.id,
            mintToken: deferral.mintToken,
          },
          signals,
        }
      : undefined;
    const vercelTools = await buildVercelTools(
      tools,
      context,
      abortSignal,
      dispatchIdentity,
      authorityOf(exchange).read(exchange),
      bridge,
      this.inFlight,
      this.input.session,
    );
    const base = {
      modelConfig,
      modelName,
      system,
      vercelTools,
      sampling: resolveSampling(options),
    };
    return options.output !== undefined
      ? { ...base, output: toAiOutputSpec(options.output) }
      : base;
  }
}

interface PreparedSession {
  modelConfig: LlmModelConfig;
  modelName: string;
  system: string;
  output?: unknown;
  vercelTools: Record<string, unknown>;
  /**
   * The agent's sampling block after defaults, resolved once for the dispatch
   * so a validate retry asks for the same thing the first turn did.
   */
  sampling: LlmSamplingOptionsMerged;
}

/**
 * One model call. Builds `stopWhen: stepCountIs(remainingTurns)` so a
 * later validate-retry consumes turns from the same shared budget,
 * then dispatches via `callLlm` (sync) or `streamLlm` (when an
 * `onDelta` listener is attached).
 *
 * @internal
 */
async function callOnce(
  prepared: PreparedSession,
  user: string | ThreadMessage[],
  remainingTurns: number,
  abortSignal: AbortSignal,
  onDelta: AgentDeltaListener | undefined,
  signals: readonly AgentDeferSignalRecord[],
  onStep: CallLlmParams["onStep"],
  watch: ModelCallWatch,
): Promise<LlmResult> {
  const toolExtras =
    Object.keys(prepared.vercelTools).length > 0
      ? {
          tools: prepared.vercelTools,
          stopWhen: await buildStopWhen(remainingTurns, signals),
        }
      : {};
  const base = {
    config: prepared.modelConfig,
    modelId: prepared.modelName,
    options: prepared.sampling,
    system: prepared.system,
    user,
    abortSignal,
    ...(prepared.output !== undefined ? { output: prepared.output } : {}),
    ...(onStep !== undefined ? { onStep } : {}),
    ...watch,
    ...toolExtras,
  };
  return onDelta ? streamLlm({ ...base, onDelta }) : callLlm(base);
}

async function buildStopWhen(
  maxTurns: number,
  signals: readonly AgentDeferSignalRecord[],
): Promise<unknown> {
  const { stepCountIs } = await import("ai");
  // The second condition is what stops the SDK loop mid-run when a tool
  // defers: the bridge records the signal and answers the call with a
  // placeholder, and the loop must not spend another model call on a run
  // that is about to defer.
  return [stepCountIs(maxTurns), () => signals.length > 0];
}

/**
 * The user-side thread as of the last model call: the running message
 * array when one exists (a validate retry or a resumed dispatch), or the
 * initial prompt promoted to a user message, followed by the SDK's
 * response messages. This is what a deferral persists.
 *
 * @internal
 */
/**
 * A settled call's outcome in the SDK's tool-result shape. JSON when the
 * value survives a round trip, text otherwise, because the thread is
 * persisted and read back by a provider that accepts only those.
 */
function toolOutputPart(settled: NonNullable<TrackedToolCall["settled"]>): {
  type: string;
  value: unknown;
} {
  if (!settled.ok) return { type: "error-text", value: settled.message };
  try {
    // `undefined` has no JSON form and a non-finite number serialises as
    // null; recording either as JSON would hand the model a result the
    // tool never produced, so both take the text form.
    const serialized = JSON.stringify(settled.output, (_key, value: unknown) =>
      typeof value === "number" && !Number.isFinite(value)
        ? (() => {
            throw new Error("non-finite");
          })()
        : value,
    );
    if (serialized === undefined) {
      return { type: "text", value: String(settled.output) };
    }
    return { type: "json", value: JSON.parse(serialized) as unknown };
  } catch {
    return { type: "text", value: String(settled.output) };
  }
}

function historyMessages(
  currentUser: string | ThreadMessage[],
  lastResult: Pick<LlmResult, "responseMessages">,
): ThreadMessage[] {
  const userMsgs: ThreadMessage[] =
    typeof currentUser === "string"
      ? [{ role: "user", content: currentUser }]
      : currentUser;
  // The SDK owns the full ModelMessage shape; ThreadMessage is the
  // structural slice the deferral persists. One cast, at the SDK boundary.
  return [
    ...userMsgs,
    ...((lastResult.responseMessages ?? []) as ThreadMessage[]),
  ];
}

/**
 * Build the prompt array for a `validate`-triggered retry.
 *
 * Concatenates: prior user-side messages (the initial user prompt
 * promoted to a `{ role: "user" }` message on the first retry, or
 * the array carried over from a prior retry), the SDK's response
 * messages from the just-finished call (assistant text + any tool
 * messages), and a fresh user-role corrective `"Validator: <msg>"`.
 *
 * @internal
 */
function buildRetryPrompt(
  currentUser: string | ThreadMessage[],
  lastResult: LlmResult,
  validatorMsg: string,
): ThreadMessage[] {
  return [
    ...historyMessages(currentUser, lastResult),
    { role: "user", content: `Validator: ${validatorMsg}` },
  ];
}

/**
 * What one model call cost: every step of its tool loop. A result without
 * `totalUsage` reported a single step, which is then the whole.
 *
 * @internal
 */
function dispatchUsage(result: LlmResult): LlmUsage | undefined {
  return result.totalUsage ?? result.usage;
}

function toAgentResult(
  result: LlmResult,
  accumulatedToolCalls: LlmToolCallSummary[],
  usage: LlmUsage | undefined,
): AgentResult {
  const out: AgentResult = { text: result.text };
  if (result.output !== undefined) out.output = result.output;
  if (result.reasoning !== undefined) out.reasoning = result.reasoning;
  if (usage) out.usage = { ...usage };
  if (result.finishReason !== undefined) out.finishReason = result.finishReason;
  // Cumulative across all validate retries so post-dispatch assertions
  // like "must have called X" see the agent's full tool history rather
  // than only the last call's. Synthetic block-loader invocations are
  // partitioned out into `blocksLoaded` so user-tool assertions stay
  // clean.
  const userCalls: LlmToolCallSummary[] = [];
  const blockCalls: LlmToolCallSummary[] = [];
  for (const call of accumulatedToolCalls) {
    if (isBlockLoaderCall(call.toolName)) {
      blockCalls.push(call);
    } else {
      userCalls.push(call);
    }
  }
  if (userCalls.length > 0) out.toolCalls = userCalls;
  if (blockCalls.length > 0) out.blocksLoaded = summariseBlockLoads(blockCalls);
  return out;
}
