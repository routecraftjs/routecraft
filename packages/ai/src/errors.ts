import {
  registerErrorCodes,
  type ExchangeScoped,
  type CallerRefusal,
  type PrincipalRef,
  type RCMeta,
  type RefusalKind,
} from "@routecraft/routecraft";
import type { ModelCall, ModelText } from "./llm/model-calls.ts";

/**
 * Error codes owned by `@routecraft/ai` under the `AI` namespace.
 *
 * The declaration merge makes the codes valid `rcError()` arguments at
 * compile time; the `registerErrorCodes` call below provides the runtime
 * metadata. Loaded as a side-effect import from this package's index so
 * the codes are registered before any adapter can throw them.
 *
 * Numbering: AI1xxx = agent blocks, configuration, and runtime (formerly
 * core RC5025-RC5027, renumbered when the codes moved into this package;
 * charter widened to runtime with AI1005/AI1006/AI1007, and to the editor
 * surface with AI1013-AI1019, and to model outcomes with AI1020), AI2xxx = MCP
 * boundary, AI3xxx = built-in agent tools. Ranges are claimed in the
 * range-allocation table on the error reference page before use, so two
 * lanes landing in parallel cannot mint the same code.
 */
/**
 * Provenance of an MCP tool-lifecycle event. Modeled as a discriminated
 * union so `proxied: true` guarantees the `serverId` / `remoteTool` of the
 * registered client the call was forwarded to; a local `.from(mcp())` route
 * call omits `proxied` (or sets it false) and carries neither identifier.
 */
export type McpToolProvenance =
  | {
      proxied?: false;
      serverId?: undefined;
      remoteTool?: undefined;
      routeId?: undefined;
    }
  | { proxied: true; serverId: string; remoteTool: string; routeId: string };

/**
 * One call toward a remote MCP server's tool, as both of its events carry
 * it.
 *
 * `policy` says whether a proxy route judged the call. `"route"`: it ran
 * the route proxying the tool, named by `routeId`. `"bypassed"`: it
 * reached the server with no proxy route in front of it, from an agent
 * reference no route covers (no `routeId`), or from the hop of the route
 * `routeId` names.
 *
 * The server is a registered client (`serverId`) or the origin of an inline
 * `url` (`origin`), never both.
 */
export type McpRemoteCall = {
  /**
   * One id per call, on both events. For a call that ran a proxy route it
   * is the `routecraft.mcp.request` header that route reads.
   */
  callId: string;
  /** The tool's name on the remote server. */
  remoteTool: string;
  /**
   * Who called: the identity, never the credential or the claims. Absent
   * for a call made without a principal.
   */
  caller?: PrincipalRef;
  /**
   * The exchange the call was made from, when the caller is one: the hop's
   * exchange, or the agent turn's. A call that ran a proxy route is joined
   * to that route's exchange through `callId`.
   */
  exchangeId?: string;
  correlationId?: string;
} & (
  { serverId: string; origin?: never } | { origin: string; serverId?: never }
) &
  (
    | { policy: "route"; routeId: string }
    | { policy: "bypassed"; routeId?: string }
  );

/**
 * The class of a refusal a proxy route gave its caller: what the route's
 * chain refused (`input`, `expired`, `insufficient_scope`, ...) or the
 * kind a validate hook or a refusing step (`.validate()`, `refuses: true`)
 * refused with.
 */
export type McpRemoteCallRefusal =
  Exclude<CallerRefusal["kind"], "refused"> | RefusalKind;

/**
 * How a call toward a remote MCP tool ended.
 *
 * - `completed`: the call was answered, by the remote or by the proxy
 *   route's own `.error()` handler recovering from a failure.
 * - `remote-error`: the remote answered with `isError` (`AI2003`) and
 *   nothing recovered from it.
 * - `refused`: the proxy route's `.input()`, `.authorize()`, a validate
 *   hook or a refusing step (`.validate()`, `refuses: true`) refused the
 *   caller; `refusal` names the class. The remote
 *   was not reached by this call.
 * - `declined`: the proxy route dropped the exchange.
 * - `deferred`: the proxy route parked; the answer belongs to a later run.
 * - `failed`: anything else, with the error `code` when it has one.
 */
export type McpRemoteCallSettlement =
  | { outcome: "completed" | "declined" | "deferred" }
  | { outcome: "remote-error"; code: "AI2003" }
  | { outcome: "refused"; refusal: McpRemoteCallRefusal }
  | { outcome: "failed"; code?: string };

/**
 * Whose grant a `plugin:mcp:grant:*` event is about: never a token.
 */
export type McpGrantEvent = {
  serverId: string;
  /** `[issuer, subject]` of the caller and each actor hop, outermost first. */
  holder: ReadonlyArray<readonly [string, string]>;
  /** The correlation id of the call that asked for the grant, when one did. */
  correlationId?: string;
};

/**
 * The mount a tool call arrived on, absent for the root: a client mount
 * names a tool by its remote name, so without the mount the name alone
 * does not say which server's tool was called.
 */
export type McpToolMount = { mount?: string };

/**
 * Names the conversation an agent event belongs to, when the agent was
 * dispatched with one. A session's boundary turn runs on the exchange that
 * deferred, which may be an earlier caller's, so the exchange identity alone
 * cannot say which conversation it is; the session can.
 */
type SessionScoped = ExchangeScoped & { session?: string };

/** What every tool-call event carries. */
type ToolCallScoped = SessionScoped & {
  toolCallId: string;
  toolName: string;
};

/** What every event about an agent run as a whole carries. */
type AgentRunScoped = SessionScoped & {
  agentName?: string;
  model: string;
};

/**
 * Events this package emits, declared here rather than in core.
 *
 * Declaration merging is how an ecosystem package contributes to the event
 * map, and the agent and MCP families are both emitted from here: core
 * declaring them would mean core carrying the vocabulary of a tier it knows
 * nothing about. The names and payloads are unchanged by living here, and
 * no emit site moved; `EventDetailsMap` is one map whichever package writes
 * into it, so a subscriber sees exactly what it saw before.
 */
declare module "@routecraft/routecraft" {
  interface EventDetailsMap {
    /**
     * An `agent()` destination began a run. Across the agent events,
     * sensitive payloads (tool input and output, thrown errors that may
     * echo them) ride in the `_snapshot` envelope, which reaches only a
     * subscription made with `{ snapshots: true }`; the telemetry sink makes
     * one, and persists them, only when snapshot capture is on.
     */
    "route:agent:started": AgentRunScoped & {
      toolNames: string[];
      maxTurns: number;
    };
    /**
     * A tool was refused admission to an agent's tool list by
     * `agentPlugin({ toolPolicy })` and never offered to the model.
     *
     * Emitted once per denied tool per dispatch, alongside whichever log
     * that denial produced: `warn` when a rule decided against the tool,
     * `error` when a rule threw (the tool is denied to fail closed, and
     * the warn line is suppressed so one failure is not reported twice).
     * The two channels serve different consumers: the log is for someone
     * reading text, the event is for alerting and audit, which is what a
     * policy decision needs to be queryable from.
     *
     * `reason` distinguishes a rule that decided against the tool from a
     * rule that threw (denied to fail closed) and from provenance the
     * resolver could not classify. `unknown-provenance` covers every tool
     * whose `source` is missing or carries a kind the policy surface does
     * not define, since no rule runs in either case; `toolKind` is
     * reported as `"unknown"` for both.
     */
    "route:agent:tool:denied": ExchangeScoped & {
      agentName?: string;
      toolName: string;
      toolKind: string;
      reason: "rule" | "rule-error" | "unknown-provenance";
    };
    /**
     * A call the model made was refused by the tool's guard, at call time,
     * on a tool the model could see and was allowed to attempt.
     *
     * Distinct from `denied`, which fires when a policy withholds a tool at
     * selection time so the model never sees it. Counting the two together
     * would mix "this agent may not have that tool" with "this agent asked
     * for something its grant does not cover", and it is the second that
     * tells an operator an agent is probing the edges of its allowlist.
     * That signal is the whole reason an allowlist is worth auditing.
     *
     * The payload is deliberately bounded to identity plus the error code.
     * The refused input is what carries the secret material (a command line
     * can hold a token someone passed as an argument), and a refusal is
     * exactly the case where that input is least trustworthy, so it is not
     * carried here even under snapshot capture.
     */
    "route:agent:tool:refused": ToolCallScoped & {
      /** Error code when the guard threw a Routecraft error, e.g. `RC5002`. */
      rc?: string;
    };
    "route:agent:tool:invoked": ToolCallScoped & {
      _snapshot?: { input: unknown };
    };
    "route:agent:tool:result": ToolCallScoped & {
      _snapshot?: { output: unknown };
      duration: number;
    };
    "route:agent:tool:error": ToolCallScoped & {
      errorName: string;
      _snapshot?: { error: unknown };
      duration: number;
    };
    "route:agent:block:loaded": ExchangeScoped & {
      toolCallId: string;
      blockName: string;
      _snapshot?: { output: unknown };
      duration: number;
    };
    "route:agent:block:error": ExchangeScoped & {
      toolCallId: string;
      blockName: string;
      errorName: string;
      _snapshot?: { error: unknown };
      duration: number;
    };
    "route:agent:finished": AgentRunScoped & {
      finishReason: string;
      inputTokens?: number;
      outputTokens?: number;
      totalTokens?: number;
    };
    /**
     * One request to a language model settled, made by an agent or an
     * `llm()` step. An agent run makes one per turn; a request the SDK
     * retries emits once per attempt, all with the same `turn`. Carries no
     * prompt and no error text. What the model wrote, its reasoning included,
     * rides in `_snapshot.modelText`: every subscription made with
     * `{ snapshots: true }` to this event or to `*` receives it, and the
     * telemetry store keeps it only under `captureSnapshots: { modelText: true }`.
     */
    "route:model:called": ExchangeScoped &
      ModelCall & {
        /** The registered agent; absent for an inline agent and for `llm()`. */
        agentName?: string;
        /** The provider type, such as `openrouter`. */
        provider: string;
        /** The model as the route named it, `providerId:modelName`. */
        model: string;
        /** Who the call ran for, when its exchange carries a principal. */
        principal?: PrincipalRef;
        /** Absent when the model wrote nothing, such as a turn of tool calls. */
        _snapshot?: { modelText: ModelText };
      };
    /**
     * Emitted after every successful agent dispatch alongside
     * `route:agent:finished`. Carries the full token breakdown for the
     * run: every model call of its tool loop and its validate retries, plus
     * what a resumed run spent before it deferred. For spend, sum
     * `route:model:called` instead: it also covers failed runs and
     * `llm()`, so adding the two counts an agent's tokens twice.
     *
     * Cache fields are present only when the provider reports them (e.g.
     * Anthropic with prompt caching enabled).
     */
    "route:agent:usage": AgentRunScoped & {
      inputTokens?: number;
      outputTokens?: number;
      totalTokens?: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
      /** Who the run ran for, when its exchange carries a principal. */
      principal?: PrincipalRef;
    };
    "route:agent:error": AgentRunScoped & {
      error: unknown;
    };

    /**
     * A message arrived for a session whose turn is running and was queued
     * for the next turn boundary. The caller was acknowledged, not answered.
     * On every session event, `agentName` is the session's agent: the
     * registered name, or the route id for an inline agent.
     */
    "route:agent:session:queued": ExchangeScoped & {
      agentName: string;
      session: string;
      /** Inbox depth after this message was appended. */
      depth: number;
      /** The message asked for the running turn to be interrupted. */
      interrupt: boolean;
    };
    /** A running turn was cancelled by a later message with `interrupt: true`. */
    "route:agent:session:interrupted": ExchangeScoped & {
      agentName: string;
      session: string;
    };
    /**
     * A turn started on a session whose previous turn was cut short by a
     * restart: its partial transcript was kept and its inbox was intact.
     * A background call whose route never parked was reported lost; a
     * parked call was reconciled against its deferral record, kept while
     * that record is still waiting and settled from the outcome it
     * recorded otherwise. `lostBackground` counts the calls reported lost,
     * including a parked call whose execution two died unrecorded.
     */
    "route:agent:session:restored": ExchangeScoped & {
      agentName: string;
      session: string;
      lostBackground: number;
    };
    /**
     * A turn ended with work outstanding (background calls running, or
     * messages queued), so its exchange's continuation was stored: what a
     * completion, the queued messages, or a boot revives to run the next
     * turn and the route's downstream steps.
     */
    "route:agent:session:deferred": ExchangeScoped & {
      agentName: string;
      session: string;
      deferralId: string;
      /** Messages waiting when the deferral was stored. */
      inbox: number;
      /** Background calls still running when the deferral was stored. */
      background: number;
    };
    /**
     * A stored continuation was revived and this turn is the one it runs:
     * the inbox is its user message and the route's downstream steps follow.
     * Emitted on the revived exchange, after core's `route:exchange:resumed`.
     */
    "route:agent:session:revived": ExchangeScoped & {
      agentName: string;
      session: string;
      deferralId: string;
    };
    /**
     * A background settlement did NOT start a turn, because the identity it
     * would have run under could not be re-verified: no `agentPlugin({ reidentify })` hook is registered, the
     * hook declined or threw, it did not settle within its bound or before
     * the runtime stopped, or it answered with a principal that is not live
     * or is not the same identity. The settlement is in the inbox;
     * no turn runs until something else wakes the session. Scoped to the
     * parked exchange, as core's `route:exchange:expired` is; with no
     * continuation stored there is no `deferralId`, and it is scoped to the
     * session's last request.
     */
    "route:agent:session:revival:refused": ExchangeScoped & {
      agentName: string;
      session: string;
      deferralId?: string;
      reason: string;
    };
    /** A background tool dispatched its route and returned a handle to the model. */
    "route:agent:session:background:started": ExchangeScoped & {
      agentName: string;
      session: string;
      handle: string;
      toolName: string;
    };
    /** A background tool's route finished and its result was posted to the session inbox. */
    "route:agent:session:background:completed": ExchangeScoped & {
      agentName: string;
      session: string;
      handle: string;
      toolName: string;
      duration: number;
    };
    /** A background tool's route failed and the failure was posted to the session inbox. */
    "route:agent:session:background:failed": ExchangeScoped & {
      agentName: string;
      session: string;
      handle: string;
      toolName: string;
      errorName: string;
      duration: number;
    };

    /**
     * A registered agent was announced, once per agent when the agent
     * runtime starts, so observability consumers list agents and tools
     * before any of them runs. `agent:tool:registered` does the same for
     * each registered function.
     */
    "agent:registered": {
      agentId: string;
      description?: string;
      model?: string;
      source: "registered";
    };
    "agent:tool:registered": {
      toolName: string;
      description?: string;
      tags?: string[];
      source: "registered";
    };

    /** Tool list assembled and exposed to clients. */
    "plugin:mcp:server:tools:exposed": { tools: string[]; count: number };
    /**
     * Inbound MCP tool call dispatched to a route, or (when `proxied` is
     * true) forwarded to a registered client identified by `serverId` /
     * `remoteTool`. The arguments ride in the `_snapshot` envelope, as an
     * agent tool's input does, for subscriptions made with
     * `{ snapshots: true }`.
     */
    "plugin:mcp:tool:called": {
      tool: string;
      _snapshot?: { args: unknown };
    } & McpToolProvenance &
      McpToolMount;
    /** MCP tool call completed successfully. */
    "plugin:mcp:tool:completed": { tool: string } & McpToolProvenance &
      McpToolMount;
    /**
     * MCP tool call deferred at a durable deferral: execution one answered
     * with the `Deferred` acknowledgment and the real result belongs to
     * execution two. Separate from `completed` because a deferred run
     * reported as finished is a false receipt (the same honesty rule that
     * gives declines their own event). A proxied call runs the proxy route,
     * which can park like any other, so the event carries the provenance
     * the other tool-call events do.
     */
    "plugin:mcp:tool:deferred": {
      tool: string;
      deferralId: string;
    } & McpToolProvenance &
      McpToolMount;
    /** MCP tool call failed. */
    "plugin:mcp:tool:failed": {
      tool: string;
      error: string;
    } & McpToolProvenance &
      McpToolMount;
    /**
     * MCP tool call declined: the route ran and dropped the exchange rather
     * than producing a result. Separate from `failed` so a tool that filters
     * does not report ordinary rejections as errors. A proxied call runs the
     * proxy route, whose steps can drop the exchange, so the event carries
     * the provenance the other tool-call events do; a remote `isError`
     * result is reported as `failed`.
     */
    "plugin:mcp:tool:declined": {
      tool: string;
      reason: string;
    } & McpToolProvenance &
      McpToolMount;
    /**
     * A pinned client lists a tool its pins hold back: one the lockfile has
     * never seen (`reason: "added"`, no `approved`), or one whose
     * definition is no longer the approved one. Emitted when the tool
     * becomes held or its definition changes again, never per listing.
     */
    "plugin:mcp:pin:held": {
      serverId: string;
      tool: string;
      reason: "added" | "changed";
      approved?: string;
      live: string;
    };
    /**
     * A pinned client under `changed: "warn"` serves a tool on a
     * definition the lockfile does not vouch for.
     */
    "plugin:mcp:pin:changed": {
      serverId: string;
      tool: string;
      approved: string;
      live: string;
    };
    /** A pinned client no longer lists a tool the lockfile holds. */
    "plugin:mcp:pin:removed": {
      serverId: string;
      tool: string;
      approved: string;
    };
    /**
     * A caller of a per-caller client has no credential, or holds one that
     * lacks a scope a call needed, and was handed a sign-in link. `holder`
     * is whose grant it would be: `[issuer, subject]` for the caller and
     * each actor hop, outermost first.
     */
    "plugin:mcp:grant:required": McpGrantEvent & {
      /** `scope` when the caller holds an account that lacks a scope a call needed. */
      reason?: "scope";
    };
    /** A caller signed in at the vendor and their credential was stored. */
    "plugin:mcp:grant:stored": McpGrantEvent;
    /**
     * A sign-in ended without storing a credential: the vendor or the
     * person declined (`denied`), the code exchange failed (`exchange`), or
     * the account rule refused the vendor account (`account`), a pasted key
     * was unusable or the vendor refused it to the account rule (`key`), or
     * someone other than the holder's own person tried to connect it
     * (`other-person`).
     */
    "plugin:mcp:grant:refused": McpGrantEvent & {
      reason: "denied" | "exchange" | "account" | "key" | "other-person";
    };
    /**
     * A caller's stored credential stopped working (refused or revoked), so
     * they sign in again on their next call. Other callers are not affected.
     */
    "plugin:mcp:grant:lost": McpGrantEvent & { reason: string };
    /**
     * A caller disconnected and their credential was removed, but the
     * vendor's revocation endpoint (RFC 7009) did not confirm it ended the
     * grant: `timeout`, `unreachable`, `endpoint` (not a valid https URL,
     * nor loopback under a loopback authorization server), or the HTTP
     * status the vendor answered. Carries no token.
     */
    "plugin:mcp:grant:unrevoked": McpGrantEvent & { reason: string };
    /**
     * A call toward a remote MCP server's tool is about to run, from any
     * caller: an MCP client at the door, an agent, or a route's own hop.
     * Carries no arguments.
     */
    "plugin:mcp:remote:requested": McpRemoteCall;
    /**
     * The call `plugin:mcp:remote:requested` announced ended. Carries no
     * result and no error text.
     */
    "plugin:mcp:remote:settled": McpRemoteCall &
      McpRemoteCallSettlement & { durationMs: number };
    /** An MCP Apps view was served for `resources/read`. */
    "plugin:mcp:ui:served": {
      tool: string;
      uri: string;
    };
    /**
     * An MCP Apps view could not be loaded for `resources/read`: its
     * `ui.html` loader threw or resolved to something other than a string.
     * The host shows the tool's text result instead.
     */
    "plugin:mcp:ui:failed": {
      tool: string;
      uri: string;
      error: string;
    };
    /**
     * An editor opened a connection to the ACP mount and initialized it.
     *
     * `subject` is who the mount's validator admitted, absent on a mount
     * with no wall. `clientName` is what the editor calls itself, which is
     * the only thing that tells two editors on one machine apart.
     */
    "plugin:acp:connection:opened": {
      connectionId: string;
      subject?: string;
      clientName?: string;
    };
    /**
     * An ACP connection closed. Every conversation it held outlives it.
     *
     * `fault` is the transport's reason when the connection broke rather
     * than closed, and absent on a clean close. One event for both, because
     * they are the same lifecycle moment; the field is what tells them apart.
     */
    "plugin:acp:connection:closed": { connectionId: string; fault?: string };
    /**
     * A conversation was opened, loaded or resumed on an ACP connection.
     *
     * `how` says which: `new` minted the id, `load` replayed the transcript
     * onto a fresh connection, `resume` attached without replaying.
     */
    "plugin:acp:session:attached": {
      connectionId: string;
      sessionId: string;
      agentName: string;
      how: "new" | "load" | "resume";
    };
  }
  interface ErrorCodeRegistry {
    /** Agent block resolution failed (formerly RC5025) */
    AI1001: RCMeta;
    /** Agent block name collision (formerly RC5026) */
    AI1002: RCMeta;
    /** Agent block misconfigured (formerly RC5027) */
    AI1003: RCMeta;
    /** Skills source could not be resolved */
    AI1004: RCMeta;
    /** Agent run cancelled */
    AI1005: RCMeta;
    /** Agent deferral unavailable on this surface */
    AI1006: RCMeta;
    /** Agent deferral state invalid at rehydration */
    AI1007: RCMeta;
    /** Deferred agent thread replacement refused */
    AI1008: RCMeta;
    /** Model context window exceeded */
    AI1009: RCMeta;
    /** Agent session record could not be read or written */
    AI1010: RCMeta;
    /** A tool asked to defer an agent session turn */
    AI1011: RCMeta;
    /** The agent session store could not be opened, read or written */
    AI1012: RCMeta;
    /** No editor surface is attached to this exchange */
    AI1013: RCMeta;
    /** The editor surface disconnected before the call could be made */
    AI1014: RCMeta;
    /** The editor never advertised the capability this call needs */
    AI1015: RCMeta;
    /** The editor refused or failed the call */
    AI1016: RCMeta;
    /** A session override names something the agent does not offer */
    AI1017: RCMeta;
    /** The editor answered a surface call with something that is not the protocol's shape */
    AI1018: RCMeta;
    /** A route built a surface update that is not a shape the protocol defines */
    AI1019: RCMeta;
    /** The provider cut a model call off before it produced anything */
    AI1020: RCMeta;
    /** The application's `beforeModelCall` hook stopped the run */
    AI1021: RCMeta;
    /** The application's `beforeModelCall` hook failed, so the run stopped */
    AI1022: RCMeta;
    /** MCP tool result violated the tool's advertised output schema */
    AI2001: RCMeta;
    /** MCP tool declined the request: the route dropped the exchange */
    AI2002: RCMeta;
    /** Remote MCP tool reported an error: the result was flagged isError */
    AI2003: RCMeta;
    /** MCP tool withheld by pinning: the lockfile does not vouch for it */
    AI2004: RCMeta;
    /** MCP client has no credential for this caller: they sign in first */
    AI2005: RCMeta;
    /** MCP client needs more access for this caller: the vendor refused a scope */
    AI2006: RCMeta;
  }
}

const DOCS_BASE = "https://routecraft.dev/docs/reference/errors";

registerErrorCodes(
  "AI",
  {
    AI1001: {
      category: "Adapter",
      message: "Agent block resolution failed",
      suggestion:
        "A block resolver threw or returned a non-string. Check the resolver function for the named block; inject-mode failures abort the dispatch, progressive-mode failures surface back to the model as a loader-tool error.",
      docs: `${DOCS_BASE}#ai-1001`,
      retryable: false,
    },
    AI1002: {
      category: "Adapter",
      message: "Agent block name collision",
      suggestion:
        "A block name duplicates another block, collides with a user tool, or starts with the reserved `_block_` prefix used by synthetic loader tools. Rename the block (or the tool) so every name in the agent's surface is unique.",
      docs: `${DOCS_BASE}#ai-1002`,
      retryable: false,
    },
    AI1003: {
      category: "Adapter",
      message: "Agent block misconfigured",
      suggestion:
        "A block is missing required fields or has an invalid shape: every block needs a non-empty `name`, a `mode` of `inject` or `progressive`, and a string-or-function `value`. Progressive blocks additionally require a non-empty `description` so the model can decide whether to load them.",
      docs: `${DOCS_BASE}#ai-1003`,
      retryable: false,
    },
    AI1004: {
      category: "Adapter",
      message: "Skills source could not be resolved",
      suggestion:
        "A `skills:` ref in agent frontmatter did not resolve to a directory. A local ref is relative to the agent file; an `npm:` ref resolves against installed packages, so check the package is a dependency of the project and that the subpath exists inside it.",
      docs: `${DOCS_BASE}#ai-1004`,
      retryable: false,
    },
    AI1005: {
      category: "Adapter",
      message: "Agent run cancelled",
      suggestion:
        "The run's abort signal fired (a route stop, an elapsed .timeout(), or context shutdown) and the agent loop stopped cooperatively instead of finishing the turn and discarding it. The error's cause carries the turns completed and the token usage accumulated before the abort, so cost accounting stays honest. Cancellation is terminal; re-dispatch the work as a new exchange if it should run again.",
      docs: `${DOCS_BASE}#ai-1005`,
      retryable: false,
    },
    AI1006: {
      category: "Adapter",
      message: "Agent deferral unavailable on this surface",
      suggestion:
        "ctx.defer() was called where no exchange can be durably deferred: a proxied MCP tool guard, a testFn dispatch, or an agent invoked over a synthetic exchange with no route binding. The refusal happens at the call, before anything is written. Dispatch the agent through a route (its exchange is then route-bound and deferrable), or drop the deferral from this handler.",
      docs: `${DOCS_BASE}#ai-1006`,
      retryable: false,
    },
    AI1007: {
      category: "Adapter",
      message: "Agent deferral state invalid at rehydration",
      suggestion:
        "A resumed exchange carried stepState this agent cannot re-enter: the persisted shape is not the { agentId, messages, deferredToolCallId, turnsUsed } record the runtime writes, or it names a different agent than the one the route now dispatches. The deferral was already claimed, so this failure is recorded as its continuation result and reaches the deferred route's error channel. Restore the agent binding the record names, or treat the deferred work as lost and re-ask.",
      docs: `${DOCS_BASE}#ai-1007`,
      retryable: false,
    },
    AI1008: {
      category: "Adapter",
      message: "Deferred agent thread replacement refused",
      suggestion:
        "A rewrite of a deferred run's message thread (compaction is the usual caller) produced a thread the run could not be resumed from: an orphaned tool call or tool result, a duplicate tool-call id, an empty thread, or a thread that dropped the deferred call the approver's answer lands on. The deferred record is left exactly as it was. Fix the rewrite so every tool call keeps its result and the deferred call survives, or leave the thread alone and let the run resume uncompacted.",
      docs: `${DOCS_BASE}#ai-1008`,
      retryable: false,
    },
    AI1009: {
      category: "Adapter",
      message: "Model context window exceeded",
      suggestion:
        "The provider refused the request because the prompt does not fit the model's context window. This is distinct from an ordinary dispatch failure: no retry of the same input can succeed, and the fix is to send less. Compact the conversation, trim the tool results carried in the thread, or move to a model with a larger window. The provider's own refusal is on the error's cause.",
      docs: `${DOCS_BASE}#ai-1009`,
      retryable: false,
    },
    AI1010: {
      category: "Adapter",
      message: "Agent session record could not be read or written",
      suggestion:
        "The session store holds the transcript and inbox of every named agent session, one record per session id. Either a stored record is not the shape the runtime writes (the store was edited by hand, or two versions of @routecraft/ai share one store), or a write lost the compare-and-swap repeatedly to another writer. Inspect the record named in the message, or remove it with `sessions().remove(id)` to start the session over.",
      docs: `${DOCS_BASE}#ai-1010`,
      retryable: false,
    },
    AI1011: {
      category: "Adapter",
      message: "A tool asked to defer an agent session turn",
      suggestion:
        "ctx.defer() was called by a tool inside an agent dispatched with session. A session turn stores its transcript when it ends and is revived from the session record, not from a deferred exchange, so there is no continuation for an approval to resume into. Defer from a sessionless agent, or move the approval into a route the agent calls as a tool.",
      docs: `${DOCS_BASE}#ai-1011`,
      retryable: false,
    },
    AI1012: {
      category: "Adapter",
      message: "Agent session store failed",
      suggestion:
        "The store configured by sessions: { store } (the sqlite file at .routecraft/sessions.db by default) could not be opened, migrated, read or written. Check the path and its permissions, that one process at a time holds the file, and under Node that better-sqlite3 is installed; a store that is busy answers this code too, and that call can be retried. Each store also needs its own file: every sqlite store versions itself through one PRAGMA user_version per database, so pointing this one and the deferral store at a single path is refused rather than made to work.",
      docs: `${DOCS_BASE}#ai-1012`,
      retryable: true,
    },
    AI1013: {
      category: "Adapter",
      message: "No editor surface on this exchange",
      suggestion:
        "surface() reaches the editor that is running this turn, and this exchange has none: the route ran from a timer, an HTTP request, a test, or any source that is not an editor holding a live connection. Guard the call with .choice() and take another path when there is no editor, or dispatch this route from a turn that has one.",
      docs: `${DOCS_BASE}#ai-1013`,
      retryable: false,
    },
    AI1014: {
      category: "Adapter",
      message: "The editor surface disconnected mid-turn",
      suggestion:
        "The turn started with an editor attached and the connection was gone by the time the route called it, or went while the call was outstanding, in which case any answer the person gave is lost with it. There is nothing to retry against on this exchange: an editor that reconnects is a new surface, and the request is never re-sent. Either finish the work without asking, or fail and let the person start it again once their editor is back.",
      docs: `${DOCS_BASE}#ai-1014`,
      retryable: false,
    },
    AI1015: {
      category: "Adapter",
      message: "The editor never advertised this capability",
      suggestion:
        "The editor said at initialize which client methods it serves, and this route called one that was not among them. That is a configuration mismatch rather than a bug: the message names the capability and the method. Use an editor that offers it, or branch on the capability before calling.",
      docs: `${DOCS_BASE}#ai-1015`,
      retryable: false,
    },
    AI1016: {
      category: "Adapter",
      message: "The editor refused or failed the call",
      suggestion:
        "The editor answered the call with a JSON-RPC error, or the turn was cancelled: a call outstanding at the cancel is cancelled at the editor, and one made after it is refused here without being sent. The editor's own error is on this error's cause. A person declining a request is a normal outcome and reaches the route this way; handle it with .error() rather than treating it as a fault. Cleanup that must reach the editor after a cancel is registered beforehand with surface.onCancel().",
      docs: `${DOCS_BASE}#ai-1016`,
      retryable: false,
    },
    AI1017: {
      category: "Adapter",
      message: "Session override not offered by the agent",
      suggestion:
        "A conversation asked to run on a model or a thinking level the agent file does not list. Whoever writes the agent decides what may be changed about it, so the value is refused when it is written rather than silently ignored at the next turn. The message names the value and the list; add it to the agent's `model:` or `reasoning:` list if it should be offered.",
      docs: `${DOCS_BASE}#ai-1017`,
      retryable: false,
    },
    AI1018: {
      category: "Adapter",
      message: "The editor's answer did not match the protocol",
      suggestion:
        "surface() checks what the editor answers against the protocol's own schema for the method before a route sees it, and this answer did not conform; the issues are on the error's cause. The editor is a separate program at whatever version of the protocol it implements, so this is a defect or a version mismatch on the editor's side. Handle it with .error() as the route would handle a refusal, and read the cause to see which field was wrong. A permission answer never raises this: one that cannot be trusted reaches the route as the protocol's cancelled outcome instead.",
      docs: `${DOCS_BASE}#ai-1018`,
      retryable: false,
    },
    AI1019: {
      category: "Adapter",
      message: "A surface update did not match the protocol",
      suggestion:
        "surface.notify() checks the update a route built against the protocol's session/update schema before sending it, and this one did not conform; the issues are on the error's cause. Nothing was sent. This is a defect in the route: fix the callback so the update is a shape the protocol defines (the sessionUpdate discriminator and the fields that go with it).",
      docs: `${DOCS_BASE}#ai-1019`,
      retryable: false,
    },
    AI1020: {
      category: "Adapter",
      message: "Model call cut off before it produced anything",
      suggestion:
        "The provider ended the call with finish reason length or content-filter, and the last step of the call had produced no text, no tool call and no structured output. Tool calls made in earlier steps of an agent turn have already run. For length, the output cap was spent first: thinking tokens count against maxTokens, so raise maxTokens, lower reasoning, or leave maxTokens unset next to a reasoning level so the provider's own maximum applies. For content-filter, the provider refused the content; change the prompt or the model. The same input will be cut off the same way, so a retry does not help.",
      docs: `${DOCS_BASE}#ai-1020`,
      retryable: false,
    },
    AI1021: {
      category: "Adapter",
      message: "Model call stopped by the application",
      suggestion:
        "The beforeModelCall hook of llmPlugin() answered { stop }, so the model was not called and the run ended. The error's cause is a ModelCallStopCause with the reason and what the run had used. Tool calls made in earlier turns have already run. This is the application's own limit: handle the code in .error() to answer the caller, or change the limit.",
      docs: `${DOCS_BASE}#ai-1021`,
      retryable: false,
    },
    AI1022: {
      category: "Adapter",
      message: "The check before a model call failed",
      suggestion:
        'The beforeModelCall hook of llmPlugin() threw, or returned something other than nothing or { stop: "<reason>" }. The model was not called, because a limit that cannot be checked must not let the call go. What the hook threw is on the error\'s cause. Fix the hook or the store it reads.',
      docs: `${DOCS_BASE}#ai-1022`,
      retryable: false,
    },
    AI2001: {
      category: "Adapter",
      message: "MCP tool output violated its declared schema",
      suggestion:
        "The route behind this tool declares `.output()`, which the MCP server advertises as the tool's `outputSchema`, and the body it returned does not satisfy it. Fix the route so its result matches the declared shape, or widen `.output()` to describe what the route actually returns. The failing fields are in the error cause.",
      docs: `${DOCS_BASE}#ai-2001`,
      retryable: false,
    },
    AI2002: {
      category: "Adapter",
      message: "MCP tool declined the request",
      suggestion:
        "The route behind this tool dropped the exchange instead of completing it (a `.filter()` rejected it, a `.choice()` matched no branch, or an error handler returned `outcome.drop()`), so there is no result to return. Give the route a branch that produces a result the caller can use (an empty list, an explicit not-found shape) if the caller should receive a value. Mirrors RC5031 on the direct and forward surfaces.",
      docs: `${DOCS_BASE}#ai-2002`,
      retryable: false,
    },
    AI2003: {
      category: "Adapter",
      message: "Remote MCP tool reported an error",
      suggestion:
        "The remote server answered the call with isError: true, so its content is an error text, not a result. The message names the tool and leaves that text out, because a message reaches logs and events; remoteErrorTextOf(error) from @routecraft/ai returns it, bounded. On a route, handle it with .error() or .retry(); on a route that proxies the remote, the caller receives the remote's text as a failed call. Not a Routecraft or transport failure (those are RC5003).",
      docs: `${DOCS_BASE}#ai-2003`,
      retryable: false,
    },
    AI2004: {
      category: "Adapter",
      message: "MCP tool withheld by pinning",
      suggestion:
        "The client sets pins, and the lockfile (mcp.lock) does not vouch for this tool as the server lists it now: the tool is new, its definition changed, the server no longer lists it, or the client's tools have not been listed yet. The message says which. Review what the server lists with craft mcp pin, which rewrites the lockfile, and commit it to approve; or set the client's pins to serve what it now holds.",
      docs: `${DOCS_BASE}#ai-2004`,
      retryable: false,
    },
    AI2005: {
      category: "Adapter",
      message: "MCP client has no credential for this caller",
      suggestion:
        'The client is declared with connect() and calls with each caller\'s own credential (owner: "caller" or a function), and this caller has not signed in at the vendor yet, or their grant was refused or removed. For a client declared with connect({ key }), the caller has pasted no key yet, or the vendor answered theirs with 401 and it was removed; the link asks for a key. Over MCP, the caller is handed a sign-in link, as a URL elicitation where their client supports one; consentUrlOf(error) returns it in a route\'s .error(). The call is not retried: it runs again once they signed in or pasted a key. For a client declared with callerToken(), its token function answered { signIn } with the link, or the caller is an agent acting for someone, which is never handed that person\'s token. A call with no admitted caller cannot sign in at all: run it with a caller, or declare the client owner: "client" for a shared account.',
      docs: `${DOCS_BASE}#ai-2005`,
      retryable: false,
    },
    AI2006: {
      category: "Adapter",
      message: "MCP client needs more access for this caller",
      suggestion:
        "The vendor refused the call with 403 insufficient_scope: the caller's connected account does not grant a scope the tool needs, often one they switched off when they connected. Over MCP, the caller is handed a link to the confirm screen with the needed scopes switched on; consentUrlOf(error) returns it in a route's .error(). Their connection keeps working until the new sign-in is stored. A scope the vendor names that connect({ scopes }) does not declare cannot be granted: the gateway logs a warning naming it, and the client must declare it. For a client declared with callerToken(), its token function answered { moreAccess } with the link.",
      docs: `${DOCS_BASE}#ai-2006`,
      retryable: false,
    },
  },
  "@routecraft/ai",
);
