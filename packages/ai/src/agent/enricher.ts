import {
  authorityOf,
  deferralOf,
  DEFERS,
  lookupOf,
  rcError,
  sendsTraceContextFor,
  type Enricher,
  type Exchange,
  type Principal,
  type StepSignalContext,
} from "@routecraft/routecraft";
import { BLOCK_RESERVED_PREFIX, resolveBlocks } from "../block/resolve.ts";
import type { BlockBody, Blocks } from "../block/types.ts";
import { buildUserPrompt, resolveModel, resolvePrompt } from "../llm/shared.ts";
import {
  AgentRun,
  dispatchIdentityFrom,
  type AgentDispatchIdentity,
  type AgentRunInput,
  type AgentRunResume,
  type AgentRunDeferral,
} from "./run.ts";
import { applyOverrides, type AdvertisingAgent } from "./advertised.ts";
import { rehydrateSession } from "./deferral-state.ts";
import { agentHostFor, agentHosts, type AgentHost } from "./host.ts";
import { AGENTS, type AgentRegistry } from "./port.ts";
import { AGENT_DEFAULT_OPTION_KEYS } from "./store.ts";
import { isGovernableToolKind, policiesAdmit } from "./tools/policy.ts";
import type {
  AgentToolDescriptor,
  AgentToolPolicyContext,
  AgentToolSource,
} from "./tools/policy.ts";
import { anySignal } from "@routecraft/routecraft";
import { streamAgentDeltas, type AgentStream } from "./delta-stream.ts";
import type { AgentDeltaListener } from "./events.ts";
import {
  LLM,
  type LlmModelId,
  type LlmReasoningEffort,
  type LlmService,
} from "../llm/types.ts";
import type { ResolvedTool } from "./tools/selection.ts";
import { MCP } from "../mcp/port.ts";
import { backgroundReasonOf } from "./tools/types.ts";
import type {
  AgentOptions,
  AgentPrincipalRenderer,
  AgentRegisteredOptions,
  AgentResult,
  AgentInterruptSource,
  AgentSessionSource,
} from "./types.ts";
import {
  isSessionDeferralMarker,
  sessionSystemBlock,
  type AgentSessionKey,
  type AgentSessionDeferral,
  type AgentSessionRecordRef,
  type AgentSessionOverrides,
  type AgentSessionDeferralMarker,
  type AgentTurnExecutor,
} from "./session/index.ts";
import type { ThreadMessage } from "./deferral-state.ts";

/** The shape a session id must have; see `AgentOptions.session`. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/**
 * Per-call overrides accepted by the by-name `agent("name", { ... })`
 * factory. Constrained to fields that are inherently request-scoped:
 * the SSE / WebSocket / TUI consumer for `onDelta` is not known at
 * registration time, and which conversation a message belongs to
 * (`session`, `interrupt`) is a property of the message, not of the
 * agent. Anything else (model, system, tools, output) stays
 * authoritative on the registered options.
 *
 * @template T - Body type available to the resolver callbacks
 */
export interface AgentByNameOverrides<T = unknown> {
  /**
   * Per-request token-delta listener. Mirrors `AgentOptions.onDelta`
   * but lives at the call site so each dispatch can stream into its
   * own consumer without cross-talk. Same contract: the listener has the
   * whole reply before the dispatch returns, as one final delta when the
   * provider streamed none.
   */
  onDelta?: AgentDeltaListener;
  /**
   * The token-delta listener for THIS exchange, resolved from it.
   *
   * `onDelta` is fixed when the route is built, which is enough when the
   * route serves one consumer. A route shared by many callers at once
   * (one route fronting an agent for every connected editor) cannot hold
   * one listener between them, so it reads the sink off the incoming
   * exchange the way `session` and `interrupt` already read their values.
   * Returning `undefined` runs that dispatch without deltas.
   *
   * A separate field rather than a second arm on `onDelta`: both forms
   * are one-argument functions, so a union could not be told apart and
   * the wrong guess would hand a delta to a resolver.
   *
   * Wins over `onDelta` when both are set and it resolves to a listener.
   */
  onDeltaFor?: AgentDeltaListenerSource<T>;
  /**
   * Keep a message that queues behind a running turn open until the turn
   * that consumes it ends, and answer this dispatch with that turn's
   * result instead of acknowledging `queued`.
   *
   * For a caller that is itself holding a request open on the person's
   * side, which today is the ACP mount. Not a public option: how a queued
   * message is answered is decided per surface, not per route.
   *
   * @internal
   */
  hold?: boolean;
  /**
   * The conversation this message belongs to. Same contract as
   * {@link AgentOptions.session}; the per-call value wins over one on the
   * registered options.
   */
  session?: AgentSessionSource<T>;
  /**
   * Cancel the session's running turn before answering this message. Same
   * contract as {@link AgentOptions.interrupt}; the per-call value wins.
   */
  interrupt?: AgentInterruptSource<T>;
}

/**
 * Resolves the token-delta listener for one dispatch from the incoming
 * exchange. Same shape as the other request-scoped resolvers on
 * {@link AgentByNameOverrides}.
 *
 * @template T - Body type available to the callback
 */
export type AgentDeltaListenerSource<T = unknown> = (
  exchange: Exchange<T>,
) => AgentDeltaListener | undefined;

/**
 * Discriminated state: inline options or a registry name.
 * @internal
 */
export type AgentBinding<T = unknown> =
  | { kind: "inline"; options: AgentOptions<T> }
  | {
      kind: "by-name";
      name: string;
      perCall?: AgentByNameOverrides<T>;
    };

/**
 * Agent enricher adapter. Resolves agent options (inline or
 * registered), merges them with `agentPlugin({ defaultOptions })`,
 * resolves the agent's tool selection against the live context, and
 * dispatches the tool-calling loop via {@link AgentRun}.
 *
 * Fetch-only: an agent run PRODUCES a value, so it fills the `fetch` slot and
 * implements no `send`. The resulting `AgentResult { text, output?,
 * reasoning?, usage? }` becomes the body in `.to()` / bare `.enrich()`, feeds
 * the aggregator in `.enrich(x, agg)`, and is discarded by `.tap()`.
 *
 * Resolution: when constructed inline, uses options directly. When
 * constructed by name, resolves the registered agent from the agent
 * registry (the `AGENTS` port) at dispatch time, throwing a clear
 * error if the name is unknown.
 */
export class AgentEnricherAdapter<T = unknown> implements Enricher<
  T,
  AgentResult | AgentStream
> {
  readonly adapterId = "routecraft.adapter.agent";

  constructor(public readonly binding: AgentBinding<T>) {}

  /** A tool handler may defer the run, which then runs this step again. */
  [DEFERS](): { readonly revival: "this-step" } {
    return { revival: "this-step" };
  }

  async fetch(
    exchange: Exchange<T>,
    stepCtx?: StepSignalContext,
  ): Promise<AgentResult | AgentStream> {
    const registry = lookupOf(exchange, AGENTS);
    const runtime = agentHosts.of(exchange);
    if (registry === undefined || runtime === undefined) {
      throw rcError("RC5003", undefined, {
        message:
          "agent(): the agent plugin is not installed in the application this exchange runs in.",
        suggestion:
          "Add agent: {} to the config, or agentPlugin() to its plugins. An agent step reads the application through that plugin, so an exchange built by hand outside a route cannot dispatch one.",
      });
    }
    const context: AgentHost = agentHostFor(
      runtime,
      { lookup: (port) => lookupOf(exchange, port) },
      authorityOf(exchange),
      sendsTraceContextFor(exchange),
    );
    const baseOptions = this.resolveOptions(registry);
    const merged = mergeWithDefaults(baseOptions, registry);

    if (merged.model === undefined) {
      throw rcError("RC5003", undefined, {
        message:
          `Agent: no "model" supplied and no agentPlugin({ defaultOptions: { model } }) is set on this context. ` +
          `Specify "model" on the agent or set a context-level default.`,
      });
    }
    const model = merged.model;

    const llm = lookupOf(exchange, LLM);
    const { config, modelName } = resolveModel(model, llm);
    // Registered agents carry their own id (used to attribute runs in
    // observability, and to name the agent in a tool-policy denial);
    // inline agents are identified by their route, so agentName stays
    // undefined and the consumer falls back to routeId.
    const agentName =
      this.binding.kind === "by-name" ? this.binding.name : undefined;
    // Resolved before tools so a tool-policy denial can be emitted as an
    // exchange-scoped event, not just logged.
    const routeId = stepCtx?.route.id || undefined;
    const dispatchIdentity = dispatchIdentityFrom(exchange, routeId);

    // Durable deferral is available exactly when the exchange is
    // route-bound: without a dispatch identity there is no site to defer
    // against, so no wiring is handed out and ctx.defer refuses (AI1006).
    const agentIdentity = agentName ?? dispatchIdentity?.routeId;
    // Withheld under `stream: true`. The dispatch returns its iterable the
    // moment the run starts, so this step has already settled by the time a
    // tool could defer it: the sentinel would reach the stream's consumer as
    // an ordinary failure and the exchange would never defer, stranding a
    // resume token the handler had already sent. Refusing at the handler
    // instead (AI1006, the same refusal an unbound dispatch gets) puts the
    // error where the author can act on it.
    const deferral: AgentRunDeferral | undefined =
      dispatchIdentity &&
      agentIdentity !== undefined &&
      merged.stream !== true &&
      stepCtx?.defer !== undefined
        ? {
            defer: stepCtx.defer,
            id: deferralOf(exchange).id,
            // Lazy: minting reads the context's signer and throws RC5052
            // without a deferral runtime; a handler that never builds a
            // resume link should not pay for or fail on it.
            mintToken: (callBinding: string) =>
              // eslint-disable-next-line @routecraft/routecraft/restrict-continuation-minting -- the token a tool handler puts in its own resume link, bound to its call
              deferralOf(exchange).tokenFor(callBinding),
            agentId: agentIdentity,
          }
        : undefined;

    // A resumed exchange re-enters this step carrying the deferred loop
    // state. Read without consuming: the executor clears the slot when
    // this step settles, so a retried attempt (a provider 429 here, or a
    // setup failure below) still resumes instead of silently re-running
    // the whole loop from the original prompt.
    const resumeRaw = stepCtx?.defer?.revived?.stepState;
    // A revived session continuation re-enters here too, carrying only
    // the session's name: the transcript and the inbox are in the session
    // record, and the turn they make is the runtime's to run.
    const revivedDeferral = isSessionDeferralMarker(resumeRaw)
      ? resumeRaw
      : undefined;
    const resume: AgentRunResume | undefined =
      resumeRaw !== undefined && revivedDeferral === undefined
        ? rehydrateSession(resumeRaw, agentIdentity, deferralOf(exchange).input)
        : undefined;

    // A per-caller MCP client's tools are this caller's own listing, read
    // only for the clients the agent names: each listing is a vendor call on
    // the caller's credential.
    const mcp = context.lookup(MCP);
    const authority = authorityOf(exchange);
    const admitted = authority.read(exchange);
    const owners =
      admitted !== undefined &&
      mcp?.discover !== undefined &&
      merged.tools !== undefined
        ? await mcp.discover(
            { principal: admitted, authority },
            merged.tools.mcpClients,
          )
        : new Map<string, string>();
    const resolveTools = (): ResolvedTool[] =>
      resolveAgentTools(merged, context, agentName, dispatchIdentity);
    const userTools =
      mcp === undefined
        ? resolveTools()
        : mcp.tools.withOwners(owners, resolveTools);
    // A revived turn's message is its inbox, and its parked body may predate
    // the shape the agent's own `user` now reads.
    const user =
      revivedDeferral === undefined ? buildUserPrompt(merged, exchange) : "";
    // System accepts the same string-or-function shape as `llm({ system })`,
    // so resolve it against the exchange here. The session then receives a
    // plain string, matching what the provider layer expects.
    const baseSystem = resolvePrompt(merged.system, exchange);
    // Mirror the construction-time check (validateAgentOptions) so a
    // function-form `system` resolver can't silently drop the prompt at
    // dispatch by returning an empty string.
    if (baseSystem.trim() === "") {
      throw rcError("RC5003", undefined, {
        message:
          `Agent: "system" resolved to an empty string. ` +
          `When "system" is a function, it must return a non-empty string for the incoming exchange.`,
      });
    }
    const { systemAppend, loaderTools } = await resolveBlocks(
      merged.blocks,
      exchange,
      context,
      stepCtx?.forward,
    );
    const tools = mergeUserAndLoaderTools(userTools, loaderTools);
    const withBlocks = `${baseSystem}${systemAppend}`;
    // Caller identity is appended last (after blocks) so the author's own
    // prompt and any block content frame the model first, with the
    // request-scoped "who am I serving" footer closest to the user turn.
    const caller = authorityOf(exchange).read(exchange);
    const system = appendPrincipalToSystem(
      withBlocks,
      merged.principal,
      caller,
      exchange,
    );

    // The dispatch (LLM call plus in-flight tool handlers) stops when any
    // owner says so: the route abandoning its work (stop, shutdown), a
    // route-scope .timeout() abandoning this run, or, for a streaming
    // dispatch, the consumer abandoning the delta stream.
    const consumer = new AbortController();
    const abortSignal = anySignal(
      stepCtx?.route.signal,
      stepCtx?.signal,
      merged.stream === true ? consumer.signal : undefined,
    );

    // Streaming is selected by the presence of `onDelta` on the
    // merged options or as a per-call override at the by-name call
    // site. Per-call wins because it's request-scoped (e.g. a
    // specific SSE channel for THIS dispatch).
    const perCall =
      this.binding.kind === "by-name" ? this.binding.perCall : undefined;
    // A resolver present is a resolver answered: its `undefined` means
    // this dispatch takes no deltas, which is the documented way to turn
    // streaming off per call. Falling through to the fixed listener would
    // make that answer unsayable.
    const onDelta =
      perCall?.onDeltaFor !== undefined
        ? perCall.onDeltaFor(exchange)
        : (perCall?.onDelta ?? merged.onDelta);

    const sessionKey =
      revivedDeferral !== undefined
        ? this.revivedSessionKey(revivedDeferral, agentIdentity)
        : this.resolveSessionKey(
            perCall?.session ?? merged.session,
            exchange,
            agentIdentity,
            merged.stream === true,
          );
    const backgroundTools = tools.filter((tool) => tool.background === true);
    if (sessionKey === undefined && backgroundTools.length > 0) {
      throw rcError("RC5003", undefined, {
        message: sessionlessBackgroundMessage(agentName, backgroundTools),
        suggestion:
          "Give the dispatch a session, or leave the background tools off this agent's list.",
      });
    }
    // Built once for both paths: a field added here reaches a session turn
    // and a one-shot run alike, where two literals would let one drift.
    const base = {
      options: merged,
      modelConfig: config,
      modelName,
      model,
      ...(agentName !== undefined && { agentName }),
      tools,
      user,
      system,
      context,
      exchange,
      dispatchIdentity,
      beforeModelCall: llm?.beforeModelCall,
      // Withheld on a session turn: its continuation is the session record,
      // revived by the runtime, and a tool that defers would strand the
      // caller on a deferral nothing resumes into (AI1011 at the tool).
      ...(deferral !== undefined && sessionKey === undefined && { deferral }),
    } satisfies Omit<AgentRunInput<T>, "onStep" | "resume" | "session">;

    if (sessionKey !== undefined) {
      // `resolveSessionKey` refuses a session dispatch with no identity, so
      // this is the same check restated where the compiler can see it
      // rather than an assertion asking to be trusted.
      if (agentIdentity === undefined) {
        throw rcError("RC5003", undefined, {
          message: `Agent: "session" records which agent answered the conversation, and this dispatch has no identity to record: it is neither a registered agent nor on a route. Dispatch through a route, or register the agent by name.`,
        });
      }
      if (resume !== undefined) {
        throw rcError("RC5003", undefined, {
          message: `Agent: a resumed deferral cannot re-enter an agent dispatched with "session". A session turn is not deferrable; drop "session" on this route or defer from a sessionless agent.`,
        });
      }
      const interrupt = perCall?.interrupt ?? merged.interrupt;
      // A later turn can be stored only where this step can be run again:
      // on the primary flow of a built route.
      const handle = stepCtx?.defer;
      const defer =
        handle !== undefined &&
        handle.refused === undefined &&
        routeId !== undefined
          ? async (
              announce: (deferral: AgentSessionDeferral) => Promise<void>,
              record: AgentSessionRecordRef,
            ): Promise<AgentSessionDeferral> => {
              const { deferralId } = await handle.aside({
                stepState: (id): AgentSessionDeferralMarker => ({
                  kind: "agent-session-deferral",
                  agent: agentIdentity,
                  session: sessionKey,
                  deferralId: id,
                  ...(record.id !== undefined ? { record: record.id } : {}),
                }),
                announce: (id) => announce({ deferralId: id, routeId }),
              });
              return { deferralId, routeId };
            }
          : undefined;
      return await registry.sessions().turn({
        key: sessionKey,
        agent: agentIdentity,
        exchange,
        step: this,
        by: caller?.subject ?? null,
        ...(revivedDeferral === undefined ? { message: user } : {}),
        ...(defer !== undefined ? { defer } : {}),
        ...(revivedDeferral !== undefined ? { revived: revivedDeferral } : {}),
        signal: abortSignal,
        ...(perCall?.hold === true ? { hold: true } : {}),
        interrupt:
          revivedDeferral === undefined &&
          (typeof interrupt === "function"
            ? interrupt(exchange) === true
            : interrupt === true),
        executor: this.sessionExecutor(
          {
            ...base,
            system: `${system}\n\n${sessionSystemBlock(sessionKey, agentIdentity)}`,
            session: { agent: agentIdentity, id: sessionKey },
          },
          abortSignal,
          onDelta,
          llm,
        ),
      });
    }

    const run = new AgentRun<T>({
      ...base,
      ...(resume !== undefined && { resume }),
    });

    // `stream: true` is the pull form of `onDelta` (see AgentOptions.stream).
    if (merged.stream === true) {
      return streamAgentDeltas(
        (emit) => run.runStream(abortSignal, emit),
        (reason) => consumer.abort(reason),
      );
    }
    // The consolidated AgentResult is returned in both remaining paths, so
    // downstream pipeline ops are unaffected by the choice.
    if (onDelta !== undefined) {
      return await run.runStream(abortSignal, onDelta);
    }
    return await run.runUntilDone(abortSignal);
  }

  /**
   * Resolve the session this dispatch belongs to, or `undefined` for the
   * sessionless path every agent took before sessions existed.
   *
   * `stream: true` and `session` do not compose: the stream is handed over
   * before the run ends, so there is no turn boundary at which to store
   * the transcript or drain the inbox. Refused here rather than silently
   * running the turn without the session it was asked for.
   */
  private resolveSessionKey(
    source: AgentSessionSource<T> | undefined,
    exchange: Exchange<T>,
    agentIdentity: string | undefined,
    streaming: boolean,
  ): AgentSessionKey | undefined {
    if (source === undefined) return undefined;
    const resolved = typeof source === "function" ? source(exchange) : source;
    if (typeof resolved !== "string" || resolved.trim() === "") {
      throw rcError("RC5003", undefined, {
        message: `Agent: "session" must resolve to a non-empty string naming the conversation; got ${JSON.stringify(resolved)}.`,
      });
    }
    // The id is rendered into the system prompt and keys a store record,
    // so a value shaped from data is bounded before it reaches either.
    if (!SESSION_ID.test(resolved)) {
      throw rcError("RC5003", undefined, {
        message: `Agent: "session" must be 1 to 128 characters of letters, digits, ".", "_", ":" or "-", starting with a letter or digit; got ${JSON.stringify(resolved)}. Map the value the message carries onto that shape before naming the session with it.`,
      });
    }
    if (streaming) {
      throw rcError("RC5003", undefined, {
        message: `Agent: "session" and "stream: true" cannot be combined. A session turn stores its transcript when it ends, and a stream is handed over before that. Use "onDelta" for token deltas on a session, or drop "session" to stream.`,
      });
    }
    // Not about the key any more, which is this id alone. A record names
    // the agent that answered it, the listing shows it and every session
    // event reports it, and a dispatch that is neither a registered agent
    // nor on a route has no name to record.
    if (agentIdentity === undefined) {
      throw rcError("RC5003", undefined, {
        message: `Agent: "session" records which agent answered the conversation, and this dispatch has no identity to record: it is neither a registered agent nor on a route. Dispatch through a route, or register the agent by name.`,
      });
    }
    return resolved;
  }

  /**
   * The session a revived continuation belongs to, from the marker it
   * stored. The agent it names must be the one this step dispatches: the
   * marker is read off the store, and a route rebound under a deferral would
   * otherwise run another agent's conversation.
   */
  private revivedSessionKey(
    marker: AgentSessionDeferralMarker,
    agentIdentity: string | undefined,
  ): AgentSessionKey {
    if (agentIdentity !== marker.agent) {
      throw rcError("AI1007", undefined, {
        message: `This continuation was stored by agent "${marker.agent}", but the revived route now dispatches ${agentIdentity === undefined ? "an agent with no identity" : `"${agentIdentity}"`}. Restore the original agent binding.`,
      });
    }
    return marker.session;
  }

  /**
   * What the session runtime calls to run one turn. A fresh run per call,
   * because the boundary turn that consumes an inbox reuses this executor
   * after the first run has finished, and a run is one turn's state.
   *
   */
  private sessionExecutor(
    input: Omit<AgentRunInput<T>, "onStep" | "resume">,
    abortSignal: AbortSignal,
    onDelta: AgentDeltaListener | undefined,
    llm: LlmService | undefined,
  ): AgentTurnExecutor {
    let last: AgentRun<T> | undefined;
    return {
      run: async (messages, interrupt, onStep, overrides) => {
        // Each turn's budget is its own: `maxTurns` bounds one turn, not
        // the conversation, so the run starts from the stored thread with
        // no turns spent. `usage` is per turn for the same reason.
        const run = new AgentRun<T>({
          ...input,
          ...chooseForTurn(input, overrides, llm),
          resume: { messages: [...messages], turnsUsed: 0 },
          onStep,
        });
        last = run;
        const signal = anySignal(abortSignal, interrupt);
        return onDelta !== undefined
          ? run.runStream(signal, onDelta)
          : run.runUntilDone(signal);
      },
      thread: (): readonly ThreadMessage[] | undefined => last?.thread,
    };
  }

  /** Pull the agent options for this dispatch, either inline or from the registry. */
  private resolveOptions(
    registry: AgentRegistry,
  ): AgentOptions<T> | AgentRegisteredOptions<T> {
    if (this.binding.kind === "inline") return this.binding.options;

    const found = registry.agents.get(this.binding.name);
    if (!found) {
      const known = Array.from(registry.agents.keys()).join(", ") || "<none>";
      throw rcError("RC5004", undefined, {
        message: `Agent "${this.binding.name}" not found in registry. Known agents: ${known}.`,
      });
    }
    return found as AgentRegisteredOptions<T>;
  }

  /**
   * Extract metadata from the agent result for observability. Includes the
   * resolved model (as string) and token usage when reported.
   */
  getMetadata(result: unknown): Record<string, unknown> {
    const r = result as AgentResult;
    const metadata: Record<string, unknown> = {};
    if (this.binding.kind === "by-name") metadata["agent"] = this.binding.name;
    if (this.binding.kind === "inline") {
      const model = this.binding.options.model;
      if (typeof model === "string") metadata["model"] = model;
    }
    if (r.usage?.inputTokens !== undefined) {
      metadata["inputTokens"] = r.usage.inputTokens;
    }
    if (r.usage?.outputTokens !== undefined) {
      metadata["outputTokens"] = r.usage.outputTokens;
    }
    return metadata;
  }
}

/**
 * What one turn runs on, once the conversation's own choices are applied
 * over the agent's registered options.
 *
 * This is the one place a model is resolved per turn, and it is a turn
 * rather than a dispatch because a boundary turn (the follow-up that
 * consumes what queued) reuses the executor the first turn was built
 * with: a change made while a turn was running has to reach the turn
 * after it, which is what "applies at the next turn" means.
 *
 * A choice the agent no longer advertises is ignored by
 * {@link applyOverrides}, so the value never reaches a provider.
 *
 * @internal
 */
function chooseForTurn<T>(
  input: Omit<AgentRunInput<T>, "onStep" | "resume">,
  overrides: AgentSessionOverrides | undefined,
  llm: LlmService | undefined,
): Partial<AgentRunInput<T>> {
  if (overrides === undefined) return {};
  const chosen = applyOverrides(
    {
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.options.reasoning !== undefined
        ? { reasoning: input.options.reasoning }
        : {}),
      ...advertisedFrom(input.options),
    },
    overrides,
  );
  const model =
    chosen.model !== undefined && chosen.model !== input.model
      ? { model: chosen.model, ...resolvedModelParts(chosen.model, llm) }
      : {};
  const options =
    chosen.reasoning === undefined ||
    chosen.reasoning === input.options.reasoning
      ? {}
      : { options: withReasoning(input.options, chosen.reasoning) };
  return { ...model, ...options };
}

/** The same options with one thinking level swapped in, shape preserved. */
function withReasoning<O extends { reasoning?: LlmReasoningEffort }>(
  options: O,
  reasoning: LlmReasoningEffort,
): O {
  return { ...options, reasoning };
}

/** The provider config and model name a resolved model id maps to. */
function resolvedModelParts(
  model: LlmModelId,
  llm: LlmService | undefined,
): Pick<AgentRunInput, "modelConfig" | "modelName"> {
  const { config, modelName } = resolveModel(model, llm);
  return { modelConfig: config, modelName };
}

/** The choice lists an agent's options carry, when it is a registered one. */
function advertisedFrom<T>(
  options: AgentOptions<T> | AgentRegisteredOptions<T>,
): Pick<AdvertisingAgent, "models" | "reasoningLevels"> {
  const registered = options as AgentRegisteredOptions<T>;
  return {
    ...(registered.models !== undefined ? { models: registered.models } : {}),
    ...(registered.reasoningLevels !== undefined
      ? { reasoningLevels: registered.reasoningLevels }
      : {}),
  };
}

/**
 * Merge per-agent options with the context-level defaults registered
 * via `agentPlugin({ defaultOptions: {...} })`. Per-agent values win
 * per key; missing fields fall back to defaults (mirrors the LLM
 * destination's `mergedOptions` pattern).
 *
 * @internal
 */
function mergeWithDefaults<T>(
  base: AgentOptions<T> | AgentRegisteredOptions<T>,
  registry: AgentRegistry,
): AgentOptions<T> | AgentRegisteredOptions<T> {
  const defaults = registry.defaults;
  if (!defaults) return base;
  const out = { ...base };
  for (const key of AGENT_DEFAULT_OPTION_KEYS) {
    if (out[key] !== undefined) continue;
    const value = defaults[key];
    if (value !== undefined) Object.assign(out, { [key]: value });
  }
  if (defaults.blocks !== undefined) {
    out.blocks = mergeBlocks(defaults.blocks, base.blocks);
  }
  return out;
}

/**
 * Merge default blocks with the agent's own. The per-agent record is
 * applied on top of the defaults by name: a key in both records picks
 * the per-agent body (overrides only that entry); non-colliding
 * defaults still apply; per-agent keys with new names extend the
 * record. A per-agent value of `false` removes the matching default;
 * a `false` for a name absent from defaults is a no-op so adding or
 * removing defaults later cannot break the agent definition.
 *
 * Insertion order is preserved by walking defaults first, then any
 * per-agent keys that didn't override a default. Inject blocks appear
 * in the system prompt in this order, which matters because the model
 * is sensitive to earlier system-prompt content.
 *
 * Merge is by top-level name only. When a name's value is a nested
 * group, a per-agent entry replaces the whole group (not a per-member
 * merge), and `false` removes the whole group. Per-member merge inside
 * a group is intentionally unsupported; see the agentPlugin reference.
 *
 * @internal
 */
function mergeBlocks(
  defaults: { [name: string]: BlockBody | Blocks },
  agent: Blocks | undefined,
): Blocks {
  // Null-prototype accumulator so a block name like `__proto__` cannot
  // mutate Object.prototype via `out[name] = body`. Block-name validation
  // (validateBlocks / validatePluginDefaults) already rejects the
  // reserved `_block_` prefix and empty strings, but `__proto__` is
  // outside both rules, so this is defence-in-depth.
  const out = Object.create(null) as Blocks;
  if (!agent) {
    for (const [name, body] of Object.entries(defaults)) out[name] = body;
    return out;
  }
  for (const [name, body] of Object.entries(defaults)) {
    if (Object.prototype.hasOwnProperty.call(agent, name)) {
      const override = agent[name];
      // `false` removes the default for this agent; an undefined value
      // shouldn't reach here under the Blocks type, but guard anyway.
      if (override === false || override === undefined) continue;
      out[name] = override;
    } else {
      out[name] = body;
    }
  }
  for (const [name, body] of Object.entries(agent)) {
    if (Object.prototype.hasOwnProperty.call(out, name)) continue;
    if (body === false) continue;
    out[name] = body;
  }
  return out;
}

/**
 * Merge user tools (from `tools([...])`) with synthetic block-loader
 * tools produced by {@link resolveBlocks}. Rejects (AI1002) any user
 * tool whose resolved name starts with the reserved `_block_` prefix,
 * so a misconfigured registry cannot shadow the framework's surface.
 *
 * @internal
 */
function mergeUserAndLoaderTools(
  userTools: ResolvedTool[],
  loaderTools: ResolvedTool[],
): ResolvedTool[] {
  for (const tool of userTools) {
    if (tool.name.startsWith(BLOCK_RESERVED_PREFIX)) {
      throw rcError("AI1002", undefined, {
        message: `Agent tool "${tool.name}": names starting with "${BLOCK_RESERVED_PREFIX}" are reserved for synthetic block tools. Rename the fn or route.`,
      });
    }
  }
  return [...userTools, ...loaderTools];
}

/**
 * Resolve the agent's `tools` selection against the live context. The
 * selection is the `ToolSelection` object built via `tools([...])`;
 * resolution walks the fn registry and direct registry to produce the
 * final `ResolvedTool[]` the runtime hands to the LLM.
 *
 * Returns an empty array when the agent has no tools field set
 * (and no context-default tools were inherited).
 *
 * @internal
 */
function resolveAgentTools<T>(
  options: AgentOptions<T> | AgentRegisteredOptions<T>,
  context: AgentHost,
  agentId: string | undefined,
  dispatchIdentity: AgentDispatchIdentity | undefined,
): ResolvedTool[] {
  if (options.tools === undefined) return [];
  return applyToolPolicy(
    options.tools.resolve(context),
    context,
    agentId,
    dispatchIdentity,
  );
}

/**
 * Filter a resolved tool list through every `agentPlugin({ toolPolicy })`
 * installed on the context.
 *
 * This runs at the single point both agent forms converge on. Inline
 * options and by-name registry lookups (which is what a markdown agent
 * becomes) both arrive here through `resolveOptions`, and a nested
 * agent dispatched from inside a route re-enters the same
 * `AgentDestinationAdapter.send`. Enforcement is therefore total by
 * construction rather than by discipline, and stays that way for any
 * future agent form routed through this destination.
 *
 * A denied tool is dropped and logged at warn, not thrown. A silent
 * drop would be undiagnosable when a model starts claiming it cannot do
 * something; a throw would turn tightening a policy into an outage for
 * every agent that happened to list the tool.
 *
 * @internal
 */
function applyToolPolicy(
  resolved: ResolvedTool[],
  context: AgentHost,
  agentId: string | undefined,
  dispatchIdentity: AgentDispatchIdentity | undefined,
): ResolvedTool[] {
  const policies = context.lookup(AGENTS)?.toolPolicies;
  if (!policies || policies.length === 0) return resolved;
  const policyContext: AgentToolPolicyContext = { agentId };
  const admitted: ResolvedTool[] = [];
  // A denial is a decision, so it goes on the bus as well as into the
  // log. Alerting on "a tool was silently dropped from an agent" needs
  // something queryable; a log line is not that.
  //
  // `toolKind` is passed in rather than read off the tool, so it is
  // always a kind the policy surface defines. An unclassifiable tool
  // reports `"unknown"`: its raw `source.kind` is whatever a caller
  // outside the type contract put there, so echoing it would hand an
  // audit consumer an unbounded set of kind values that look
  // authoritative while carrying nothing the `reason` does not already
  // say. It also keeps this off the raw `source`, which the
  // unknown-provenance path has deliberately not dereferenced.
  const emitDenied = (
    tool: ResolvedTool,
    reason: "rule" | "rule-error" | "unknown-provenance",
    toolKind: string,
  ): void => {
    if (!dispatchIdentity) return;
    context.emit("route:agent:tool:denied", {
      routeId: dispatchIdentity.routeId,
      exchangeId: dispatchIdentity.exchangeId,
      correlationId: dispatchIdentity.correlationId,
      ...(agentId !== undefined && { agentName: agentId }),
      toolName: tool.name,
      toolKind,
      reason,
    });
  };
  // A predicate that throws is a bug in the policy, not a verdict, so
  // it is reported at error level. The tool is still denied rather than
  // letting the throw abort the dispatch; see `ruleAdmits`.
  const onRuleError = (tool: AgentToolDescriptor, cause: unknown): void => {
    context.logger.error(
      {
        agent: agentId ?? "<inline>",
        tool: tool.name,
        kind: tool.source.kind,
        err: cause,
      },
      // Boundary convention: the thrown message is the log message, with
      // a boundary-specific fallback when the predicate threw something
      // that carries none (it may throw any value at all).
      messageOf(cause) ??
        "Agent tool policy predicate threw; denying the tool. Fix the predicate in agentPlugin({ toolPolicy })",
    );
  };
  for (const tool of resolved) {
    // Classified before the descriptor is built, because building one
    // reads `tool.source` and a malformed tool would throw there,
    // aborting the dispatch. That is the opposite of failing closed,
    // and it would make the `unknown-provenance` arm inside
    // `policiesAdmit` unreachable for the case it exists to handle.
    const descriptor = toDescriptor(tool);
    if (descriptor === undefined) {
      emitDenied(tool, "unknown-provenance", "unknown");
      context.logger.warn(
        { agent: agentId ?? "<inline>", tool: tool.name, kind: "unknown" },
        "Agent tool carries no recognisable resolver-set provenance, so no policy can classify it; dropping it from the agent's tool list",
      );
      continue;
    }
    const verdict = policiesAdmit(
      policies,
      descriptor,
      policyContext,
      onRuleError,
    );
    if (verdict.admitted) {
      admitted.push(tool);
      continue;
    }
    emitDenied(
      tool,
      verdict.reported ? "rule-error" : "rule",
      descriptor.source.kind,
    );
    // A denial already reported through `onRuleError` has been logged at
    // error level with its cause. Repeating it at warn would say less
    // about the same tool and the same outcome, and would bury the line
    // that actually explains what went wrong.
    if (verdict.reported) continue;
    context.logger.warn(
      {
        agent: agentId ?? "<inline>",
        tool: tool.name,
        kind: descriptor.source.kind,
      },
      "Agent tool denied by agentPlugin({ toolPolicy }) and dropped from the agent's tool list",
    );
  }
  return admitted;
}

/**
 * Pull a log message out of a thrown value, preferring a
 * `RoutecraftError`'s `meta.message` over the plain `message`, per the
 * boundary convention in `.standards/error-and-logging-policy.md`.
 * Returns undefined when the value carries no usable message, since a
 * predicate may throw anything.
 *
 * @internal
 */
function messageOf(cause: unknown): string | undefined {
  if (typeof cause !== "object" || cause === null) return undefined;
  // A predicate may throw anything, including an object whose `meta` or
  // `message` is a getter that itself throws. Reading it must not be
  // able to abort the dispatch the surrounding catch exists to protect.
  try {
    const meta = (cause as { meta?: { message?: unknown } }).meta;
    if (typeof meta?.message === "string" && meta.message !== "") {
      return meta.message;
    }
    const message = (cause as { message?: unknown }).message;
    return typeof message === "string" && message !== "" ? message : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The refusal for background tools on a dispatch with no session, worded per
 * reason. A tool over a route that can park is background with no flag to
 * drop (`background: false` on it is refused), so telling its author to drop
 * one would send them looking for a declaration that does not exist.
 */
function sessionlessBackgroundMessage(
  agentName: string | undefined,
  tools: readonly ResolvedTool[],
): string {
  const names = (list: readonly ResolvedTool[]): string =>
    list.map((tool) => `"${tool.name}"`).join(", ");
  const parking = tools.filter((tool) => backgroundReasonOf(tool) === "parks");
  const declared = tools.filter((tool) => backgroundReasonOf(tool) !== "parks");
  const reasons: string[] = [];
  if (parking.length > 0) {
    const one = parking.length === 1;
    reasons.push(
      `${names(parking)} ${one ? "is" : "are"} background because ${one ? "its route" : "their routes"} can park, so no flag makes ${one ? "it" : "them"} synchronous; remove ${one ? "it" : "them"} from this agent's tools`,
    );
  }
  if (declared.length > 0) {
    reasons.push(
      `${names(declared)} ${declared.length === 1 ? "is" : "are"} declared background: true; drop the flag`,
    );
  }
  return (
    `Agent${agentName !== undefined ? ` "${agentName}"` : ""}: a background tool delivers its result to the calling session's inbox, and this dispatch carries no session. ` +
    `Dispatch the agent with agent(name, { session }), or: ${reasons.join("; ")}.`
  );
}

/**
 * Narrow a `ResolvedTool` to the read-only view policy rules receive.
 * Drops `handler` so a rule cannot wrap or invoke the tool it is
 * deciding about, and normalises absent tags to an empty array so
 * predicates can call `.includes` without a guard.
 *
 * Copied and frozen, following the same convention `buildCatalog` uses
 * for the `tools((catalog) => ...)` builder and `snapshotCapability`
 * uses for the capability registry. Without it, `tags` for a fn tool is
 * the array held in the fn registry and `source.annotations` is the
 * object the MCP client refresh wrote, so a predicate assigning a
 * default (`annotations.destructiveHint ??= true` is the plausible
 * accident) would rewrite shared registry state seen by every later
 * policy, every later dispatch, and the MCP server's own `tools/list`.
 * The `readonly` modifiers are compile-time only and do not stop it.
 *
 * @internal
 */
function toDescriptor(tool: ResolvedTool): AgentToolDescriptor | undefined {
  // `source` is resolver-set, so a tool without a recognisable one came
  // from outside the type contract (a hand-built `ResolvedTool`, or one
  // written against 0.5 typings). Report that as unclassifiable rather
  // than dereferencing into a TypeError: an allowlist cannot admit what
  // it cannot classify, and crashing here would take down the dispatch
  // the policy is supposed to be quietly narrowing.
  //
  // An absent `kind` and an unrecognised one are the same defect and
  // get the same answer. Accepting `{ kind: "bogus" }` here would still
  // deny the tool, one layer down in `policiesAdmit`, but as an
  // ordinary rule denial: the caller would then report reason `rule`
  // and log that a policy decided against a tool no policy ever saw.
  //
  // `block` is not governable but IS resolver-set, so it is classified
  // rather than rejected; `policiesAdmit` exempts it.
  const kind = (tool.source as AgentToolSource | undefined)?.kind;
  if (kind !== "block" && !isGovernableToolKind(kind)) return undefined;
  // The annotations copy is frozen too, not just `source`. One
  // descriptor is built per tool and handed to every composed policy in
  // turn, so a mutable nested object would let the first predicate
  // change what the second one sees, making an AND composition depend
  // on the order its policies happen to be installed in.
  const source =
    tool.source.kind === "mcp" && tool.source.annotations
      ? {
          ...tool.source,
          annotations: Object.freeze({ ...tool.source.annotations }),
        }
      : { ...tool.source };
  return Object.freeze({
    name: tool.name,
    description: tool.description,
    tags: Object.freeze(tool.tags ? [...tool.tags] : []),
    source: Object.freeze(source),
  }) as AgentToolDescriptor;
}

/**
 * Append a `## Caller` section describing the request's principal. Opt-in:
 * returns the base prompt unchanged when `principal` is omitted or `false`,
 * so existing agents are unaffected. When `principal` is a function it
 * renders the section itself (an empty return appends nothing); otherwise
 * the built-in {@link formatCallerSection} block is used.
 *
 * The section is informational context for the model (who triggered the
 * request), never an authorization gate; `.authorize()` and guards remain
 * the only enforcement points.
 *
 * @internal
 */
function appendPrincipalToSystem<T>(
  baseSystem: string,
  principalOption: boolean | AgentPrincipalRenderer<T> | undefined,
  principal: Principal | undefined,
  exchange: Exchange<T>,
): string {
  if (principalOption === undefined || principalOption === false) {
    return baseSystem;
  }
  const section =
    typeof principalOption === "function"
      ? principalOption(principal, exchange)
      : formatCallerSection(principal);
  if (section.trim() === "") return baseSystem;
  return `${baseSystem}\n\n${section}`;
}

/**
 * Render the built-in `## Caller` block from a principal. Surfaces only
 * the loggable identity fields (`name`, `email`, `subject`) and `roles`
 * (see `.standards/security.md` § 3); scopes, `claims`, `userinfoClaims`,
 * and the bearer token are never included. Absent fields are omitted
 * rather than printed as `undefined`. When no principal is present the
 * block states the request is unauthenticated so the model does not
 * invent an identity.
 *
 * @internal
 */
function formatCallerSection(principal: Principal | undefined): string {
  if (!principal) {
    return (
      "## Caller\n\n" +
      "The current request is not authenticated. No verified user identity " +
      "is available. Do not assume, infer, or invent the caller's name, " +
      "email, or permissions."
    );
  }
  const lines: string[] = [];
  if (principal.name) lines.push(`- Name: ${oneLine(principal.name)}`);
  if (principal.email) lines.push(`- Email: ${oneLine(principal.email)}`);
  lines.push(`- Subject: ${oneLine(principal.subject)}`);
  const roles = principal.roles
    ?.map((r) => oneLine(r))
    .filter((r) => r.length > 0);
  if (roles && roles.length > 0) {
    lines.push(`- Roles: ${roles.join(", ")}`);
  }
  return `## Caller\n\nThe current request is authenticated.\n${lines.join("\n")}`;
}

/**
 * Collapse newlines (and surrounding whitespace) in an interpolated
 * identity field. Principal strings like `name` / `email` are
 * integrity-verified (they reached us unmodified from the IdP) but may be
 * subject-controlled at self-service IdPs; collapsing newlines pins a
 * value to its `- Label:` line so it cannot break out of the list item or
 * forge a `##` heading in the trusted system channel.
 *
 * @internal
 */
function oneLine(value: string): string {
  return value.replace(/\s*[\r\n]+\s*/g, " ").trim();
}
