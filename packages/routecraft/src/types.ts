import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { EndingAnswer, OutcomeDefer } from "./kernel/outcome.ts";
import type { Exchange, ExchangeHeaders } from "./exchange.ts";
import type { OperationType } from "./exchange.ts";
import type { CraftContext } from "./context.ts";
import type { RouteDefinition, RouteOrigin, RouteVisibility } from "./route.ts";
import type { Route } from "./route.ts";
import type { OnParseError } from "./adapters/shared/parse.ts";
import type { DeferTicket } from "./kernel/continuation/sites.ts";
import type { DeferHandle, ResumeFn } from "./kernel/continuation/handles.ts";
import type { ForwardFn } from "./route.ts";
import type { RetryStopReason } from "./operations/retry-wrapper.ts";
import { rcError } from "./error.ts";
import type { PrincipalRef } from "./kernel/continuation/types.ts";

/**
 * Base interface for all adapters (sources, destinations, transformers, filters, etc.).
 * Adapters can expose an optional `adapterId` string for logging (e.g. "routecraft.adapter.log").
 */
export interface Adapter {
  /**
   * Dotted identifier used for log and trace labels, by convention
   * "<vendor>.adapter.<name>" (e.g. "routecraft.adapter.mail"). The last
   * segment is shown in step events and logs. Optional so inline adapter
   * objects (e.g. `{ aggregate: fn }`) stay ergonomic; framework-shipped
   * adapters always set it.
   */
  adapterId?: string;

  /**
   * Observability hook for the FETCH slot: given the value the fetch
   * produced, return details to attach to the step's completion event
   * (`details.metadata`). Fires for `.enrich()` and for a fetch-only adapter
   * in `.to()`.
   *
   * Derive the result from the arguments, never from state written during the
   * call: one adapter instance serves every exchange on a route, so a field
   * set by one call is routinely read back by another.
   *
   * @param result - Value the fetch resolved to
   * @param exchange - Exchange the call ran against
   */
  getMetadata?(
    result: unknown,
    exchange?: Exchange<unknown>,
  ): StepOutcomeMetadata;

  /**
   * Observability hook for the SEND slot: given the receipt headers the send
   * recorded through {@link SendContext} (or `undefined` when it recorded
   * none), return details to attach to the step's completion event. Fires for
   * a send-resolved `.to()`.
   *
   * Named separately from {@link Adapter.getMetadata} so an adapter filling
   * both slots never has to sniff which contract it was handed. The same
   * no-instance-state rule applies.
   *
   * @param receipts - Receipt headers collected during the send
   * @param exchange - Exchange the call ran against
   */
  getSendMetadata?(
    receipts: unknown,
    exchange?: Exchange<unknown>,
  ): StepOutcomeMetadata;
}

/**
 * Returns a short label for logging which adapter is used.
 * Uses adapterId's last segment (e.g. "routecraft.adapter.llm" → "llm"), constructor name, or "inline" for plain objects.
 *
 * @param adapter - Adapter instance (or undefined)
 * @returns Label string or undefined
 */
export function getAdapterLabel(
  adapter: Adapter | undefined,
): string | undefined {
  if (!adapter) return undefined;
  const { adapterId } = adapter;
  if (adapterId) return adapterId.slice(adapterId.lastIndexOf(".") + 1);
  if (!namedLabels.has(adapter)) {
    namedLabels.set(adapter, nameOf(adapter));
  }
  return namedLabels.get(adapter);
}

/** Labels of adapters without an id: a step's is asked for on every exchange. */
const namedLabels = new WeakMap<Adapter, string | undefined>();

function nameOf(adapter: Adapter): string | undefined {
  const name = (adapter as { constructor?: { name?: string } }).constructor
    ?.name;
  return name === "Object" ? (functionNameOf(adapter) ?? "inline") : name;
}

/**
 * The name of the one function a step was handed (`.validate(titleIsFree)`),
 * or `undefined` for an anonymous one, whose inferred name is only its key.
 */
function functionNameOf(adapter: Adapter): string | undefined {
  const members = Object.entries(adapter).filter(
    (entry) => typeof entry[1] === "function",
  );
  if (members.length !== 1) return undefined;
  const [key, fn] = members[0] as [string, { name: string }];
  return fn.name === "" || fn.name === key ? undefined : fn.name;
}

export interface Step<T extends Adapter> {
  operation: OperationType;
  adapter: T;

  /**
   * Display name shown in traces, logs, and step events instead of the
   * raw OperationType. Set automatically for sugar methods and plugin steps
   * (e.g., "log" instead of "tap", "schema" instead of "validate").
   * When absent, the operation field is used.
   */
  label?: string;

  /**
   * When true, runPipeline will not emit generic route:step:started/route:step:completed
   * events for this step. The step is responsible for emitting its own
   * lifecycle events with the correct exchange identity.
   */
  skipStepEvents?: boolean;

  /**
   * Execute this step and report what happened. The executor owns all
   * scheduling: steps no longer see the work queue or the remaining
   * pipeline, they describe an outcome and the engine routes it.
   *
   * The exchange is typed as Exchange at runtime (body is unknown);
   * the builder chain preserves body types for the next step, but custom
   * steps receive an untyped exchange. Narrow or assert body type if needed.
   */
  execute(exchange: Exchange, ctx: StepContext): Promise<StepOutcome>;
}

/**
 * Observability metadata a step may attach to its outcome (e.g. LLM token
 * usage, HTTP status codes). The executor copies it into the
 * `route:step:completed` event payload. Guidelines: small values only
 * (IDs, names, counts, codes), no large bodies. Outcome-scoped on purpose:
 * `Step` instances are shared across exchanges, so per-execution data must
 * never live on the step itself.
 */
export type StepOutcomeMetadata = Record<string, unknown>;

/**
 * Read {@link StepOutcomeMetadata} from an adapter's optional metadata
 * hook. Shared by the `to` and `enrich` steps so the metadata contract has
 * one implementation; `skip` short-circuits when a test override replaced
 * the adapter result (mock results are typically primitives and carry no
 * adapter metadata).
 *
 * The two role slots have distinct hooks, so an adapter never has to sniff
 * which contract it received:
 *
 * - `getMetadata(result, exchange)` fires for fetch-resolved steps
 *   (`.enrich()`, or a fetch-only adapter in `.to()`) with the fetched value.
 * - `getSendMetadata(receipts, exchange)` fires for send-resolved `.to()`
 *   steps with the receipt-header record collected from the
 *   {@link SendContext} sink, or `undefined` when the send set no receipts.
 *
 * Both hooks also receive the exchange the call ran against. Step instances
 * (and the adapters they hold) are shared across every exchange on a route,
 * so an adapter must derive per-call metadata from this argument rather than
 * stashing it on `this` during the call: with concurrent exchanges in flight,
 * instance state written by one call is routinely read back by another.
 *
 * `.tap()` never collects metadata (it runs detached; see TapStep).
 *
 * @internal
 */
export function extractOutcomeMetadata(
  adapter: Adapter,
  result: unknown,
  skip: boolean,
  hook: "getMetadata" | "getSendMetadata" = "getMetadata",
  exchange?: Exchange<unknown>,
): StepOutcomeMetadata | undefined {
  if (skip) return undefined;
  const extract = (
    adapter as Partial<
      Record<
        typeof hook,
        (result: unknown, exchange?: Exchange<unknown>) => StepOutcomeMetadata
      >
    >
  )[hook];
  if (!extract) return undefined;
  // Best-effort: metadata is advisory (event-payload enrichment only). A
  // throwing hook must not turn an adapter operation that already
  // succeeded (and may have had side effects) into a route failure.
  try {
    return extract.call(adapter, result, exchange);
  } catch {
    return undefined;
  }
}

/**
 * What a step did with its exchange. Returned from {@link Step.execute};
 * the pipeline executor translates outcomes into scheduling:
 *
 * - `continue`: run the remaining steps against `exchange` (the common case;
 *   `exchange` is usually a rewrapped derivation of the input).
 * - `complete`: skip the remaining steps and complete the exchange
 *   successfully (route-scope cache hit).
 * - `drop`: halt the exchange. The step has already called `markDropped`
 *   and emitted its drop events (filter reject, choice unmatched,
 *   parse-drop); the executor schedules nothing.
 * - `branch`: run `steps` and then the remaining steps against `exchange`
 *   (choice routes into the matched branch).
 * - `fanOut`: schedule each child exchange independently through the
 *   remaining steps (split).
 * - `defer`: deferral `exchange` durably and exit the pipeline, to be resumed
 *   later at the next step. Produced by `.defer()`. The executor
 *   serializes the exchange, writes the deferral, emits
 *   `route:exchange:deferred`, and schedules nothing further for it;
 *   `request` carries what it needs to do that (the `expect` schema, the
 *   TTL, and where the defer sits in the route). Only the framework's own
 *   defer step can produce a coherent `request`, so a custom step
 *   returning this kind without one is rejected with `RC5032` rather than
 *   silently dropping the exchange.
 * - `refuse`: the exchange's own route refused its caller; `error` is the
 *   `RC5068` a door maps. Raised by returning `outcome.refuse()` from a check
 *   or a handler, never by hand: an error the framework did not raise for
 *   this exchange is `RC5032`.
 * - `fail`: a step-scope `.error()` handler ended the run with
 *   `outcome.fail()`. No outer handler is asked.
 * - `park`: a step-scope `.error()` handler answered `outcome.defer()`; the
 *   exchange parks at this step, which runs again on resume.
 *
 * The union is OPEN across minor releases: new kinds may be added as the
 * engine grows (the executor exhaustively handles every kind it ships
 * with). Code that consumes outcomes (custom wrappers, tests) should pass
 * unrecognised kinds through rather than throwing on them.
 */
export type StepOutcome =
  | { kind: "continue"; exchange: Exchange; metadata?: StepOutcomeMetadata }
  | { kind: "complete"; exchange: Exchange; metadata?: StepOutcomeMetadata }
  | { kind: "drop"; metadata?: StepOutcomeMetadata }
  | { kind: "branch"; exchange: Exchange; steps: Step<Adapter>[] }
  | { kind: "fanOut"; exchanges: Exchange[] }
  | { kind: "defer"; exchange: Exchange; request: DeferTicket }
  | {
      kind: "refuse";
      exchange: Exchange;
      error: Error;
      metadata?: StepOutcomeMetadata;
    }
  | { kind: "fail"; exchange: Exchange; error: Error; answer?: EndingAnswer }
  | {
      kind: "park";
      exchange: Exchange;
      directive: OutcomeDefer;
      error: Error;
      /** What the resume payload must satisfy: the handler's `{ input }`. */
      input?: StandardSchemaV1;
    };

/** What step code learns about the route it runs on. */
export interface StepRouteView {
  /** The route's id, or the empty string on a step run by hand with no route. */
  readonly id: string;
  readonly tags: readonly string[];
  /**
   * Fires when the route abandons its in-flight work: a stop past its
   * drain, or the application shutting down. Absent on a step run by hand
   * with no route.
   */
  readonly signal?: AbortSignal;
}

/**
 * What a step execution is handed besides the exchange: function-form steps
 * (`.process()`, `.transform()`, `.to()`, `.enrich()`) get it as their
 * trailing argument, and an adapter's `send` / `fetch` as its context.
 * {@link StepContext} extends it, so a step written against
 * {@link Step.execute} reads the same fields from `ctx`.
 *
 * The kernel always passes it. A callable called by hand (a unit test) may
 * get none, which is why the parameter stays optional where it is.
 *
 * `signal` fires when an enclosing `.timeout()` deadline expires (step
 * scope or route scope): promises cannot be cancelled, so the framework
 * discards the losing run's outcome, and this signal is how the run
 * itself finds out. Forward it into cancellation-aware IO (`fetch`, DB
 * drivers) so abandoned work actually stops instead of running to
 * completion in the background:
 *
 * ```ts
 * .timeout(3000)
 * .process(async (ex, { signal }) => {
 *   const res = await fetch(url, { signal });
 *   return { ...ex, body: await res.json() };
 * })
 * ```
 *
 * The signal's abort reason is the `RC5011` timeout error. It is absent
 * when no timeout wraps the step. Route shutdown does NOT fire it:
 * graceful drain lets in-flight exchanges complete (sources observe
 * shutdown via their own `Subscription.signal`).
 */
export interface StepSignalContext {
  /** Fires when an enclosing `.timeout()` deadline expires. */
  readonly signal?: AbortSignal;
  /** The route this step runs on. */
  readonly route: StepRouteView;
  /**
   * Send a payload to another route and get its result: what
   * `.to(direct(endpoint))` does, from inside a step. The call carries this
   * exchange's headers, so the target sees the same principal and journey.
   */
  readonly forward: ForwardFn;
  /** Present when the step, or the adapter it carries, declares `DEFERS`. */
  readonly defer?: DeferHandle;
  /** Present when the step declares `RESUMES`. */
  readonly resume?: ResumeFn;
}

const DETACHED_ROUTE: StepRouteView = Object.freeze({
  id: "",
  tags: Object.freeze([]),
});

const detachedForward: ForwardFn = () =>
  Promise.reject(
    rcError("RC5001", undefined, {
      message:
        "forward() requires a route, and this step ran without a route binding.",
    }),
  );

/**
 * Narrow a {@link StepContext} down to what user code is handed.
 * Function-form steps (`.process()`, `.transform()`, `.to()`,
 * `.enrich()`) pass THIS to their callables instead of the executor's full
 * context, so the scheduling capabilities (`takePending`, `runPaths`) stay
 * with steps written against {@link Step.execute}. Every call site goes
 * through here rather than re-spelling the spread.
 *
 * A step executed by hand with no context gets a route with no id and a
 * `forward` that rejects (`RC5001`).
 *
 * @internal
 */
export function toSignalContext(
  ctx?: Partial<StepSignalContext>,
): StepSignalContext {
  return {
    ...(ctx?.signal ? { signal: ctx.signal } : {}),
    route: ctx?.route ?? DETACHED_ROUTE,
    forward: ctx?.forward ?? detachedForward,
    ...(ctx?.defer ? { defer: ctx.defer } : {}),
    ...(ctx?.resume ? { resume: ctx.resume } : {}),
  };
}

/**
 * Narrow executor capability handed to {@link Step.execute}.
 *
 * `takePending` atomically removes and returns pending sibling exchanges
 * matching the predicate; it exists for join-style steps (aggregate) that
 * consume their split siblings. The queue itself is never exposed, so
 * steps cannot reorder, duplicate, or corrupt scheduling.
 *
 * Extends {@link StepSignalContext}: `signal` fires when an enclosing
 * `.timeout()` deadline expires, so steps doing cancellation-aware IO
 * can abort abandoned work.
 */
export interface StepContext extends StepSignalContext {
  /**
   * The exchange is a claimed continuation (a resume, or an admission the
   * route already approved), so a position that sheds load queues it for
   * its slot rather than refusing it: a refusal below the claim would spend
   * the approval. Absent on a first run.
   */
  readonly mustWait?: true;

  takePending(predicate: (exchange: Exchange) => boolean): Exchange[];

  /**
   * Run each provided sub-pipeline against its own exchange, all in
   * parallel, resolving once every path has settled (`Promise.allSettled`
   * semantics: one path throwing does not reject the call). Each path runs
   * as an isolated nested pipeline whose failure fires that exchange's
   * default error events (the caller's route-scope `.error()` handler does
   * NOT run for a path) but does not affect the caller or sibling paths.
   * The queue itself stays private, so a fan-out step (e.g. `multicast`)
   * cannot reorder or corrupt the parent's scheduling.
   */
  runPaths(
    runs: ReadonlyArray<{
      steps: Step<Adapter>[];
      exchange: Exchange;
      /** The step's own `signal`, so a deadline on the step stops the path. */
      signal?: AbortSignal | undefined;
    }>,
  ): Promise<void>;

  /**
   * Run ONE sub-pipeline against its own exchange as an isolated nested run,
   * resolving with the run's outcome. Like a single {@link runPaths} entry,
   * but the result is reported back rather than swallowed, so a caller (e.g.
   * `dispatch`'s `failover` strategy) can decide what to do next based on
   * whether the run failed or was deliberately dropped. A failing path still
   * fires that exchange's default error events (the caller's route-scope
   * `.error()` handler does NOT run for it) and never rejects this call.
   */
  runPath(run: {
    steps: Step<Adapter>[];
    exchange: Exchange;
    /** The step's own `signal`, so a deadline on the step stops the path. */
    signal?: AbortSignal | undefined;
  }): Promise<{
    failed: boolean;
    dropped: boolean;
    error?: unknown;
    /**
     * True when an outer abort signal (a route-scope timeout abandoning the
     * attempt) truncated the run before or while it was scheduling steps.
     * An aborted run is neither a success nor a target failure; callers
     * (dispatch failover) must not treat it as a handled exchange.
     */
    aborted?: boolean;
  }>;

  /**
   * Capture the downstream continuation for the currently-executing step:
   * returns a runner that, when later invoked with an exchange, runs it
   * through the steps that FOLLOW this one as a detached, route-tracked
   * pipeline (with its own `route:exchange:started` / `:completed` lifecycle).
   *
   * Snapshot it synchronously inside `execute`; the runner stays valid after
   * `execute` resolves. Used by `debounce` to release a held exchange after
   * its quiet window closes without re-running the steps before it. Because
   * the released exchange is the route's PRIMARY flow (not a side-effect
   * clone), the detached run honors the route-scope `.error()` handler and
   * enforces the route's `.output()` schemas before completing, and it
   * inherits no abort signal from the capturing attempt.
   */
  captureDownstream(): (
    exchange: Exchange,
  ) => Promise<{ failed: boolean; dropped: boolean }>;

  /**
   * Run the hooks other plugins placed at a point this step's plugin
   * declared, phase by phase, and resolve with the exchange as the last
   * mutate hook left it. A validate hook's refusal rejects with `RC5068`.
   *
   * @param point - A point declared in some installed plugin's `points`
   * @param exchange - The exchange the hooks see
   * @throws RC1112 when no installed plugin declares the point
   */
  invoke(point: string, exchange: Exchange): Promise<Exchange>;
}

// MessageChannel lives with channel adapter now

/**
 * Construction dependencies handed to a {@link Consumer} by the route
 * runtime, one bag per (source, consumer) pair.
 *
 * `options` is deliberately `unknown` here: route definitions store
 * heterogeneous consumer configurations, so the typed options surface
 * lives on the builder method that stages the consumer (e.g.
 * `.batch(...)`). Each consumer narrows and defaults its own options in
 * its constructor; it owns the interpretation of that value.
 */
export type ConsumerDeps = {
  context: CraftContext;
  definition: RouteDefinition;
  channel: ProcessingQueue<Message>;
  options: unknown;
};

/**
 * Constructable consumer class. The single deps-bag parameter (rather
 * than positional arguments) keeps every consumer class assignable to
 * `ConsumerType<Consumer>` without casts, so route definitions can store
 * any consumer implementation uniformly.
 */
export type ConsumerType<T extends Consumer = Consumer> = (new (
  deps: ConsumerDeps,
) => T) & {
  /**
   * The consumer may hold a message before the pipeline runs, the way
   * `.batch()` fills a buffer. A held message is not the route's in-flight
   * work, so a graceful shutdown can drain past it, and a transport that
   * answers its caller before the pipeline finishes cannot promise the
   * delivery will run. Declared by the consumer rather than inferred from
   * its class, so a new consumer states its own answer instead of an
   * unrelated file guessing.
   */
  readonly buffers?: boolean;
};

/**
 * Internal envelope flowing from a source adapter to its consumer through the
 * route's processing queue.
 *
 * @property message - Raw payload as the adapter handed it to `handler(...)`.
 *   When `parse` is set this is typically the unparsed bytes/string; when
 *   `parse` is unset this is the already-parsed value used directly as the
 *   exchange body.
 * @property headers - Optional exchange headers attached by the adapter.
 * @property parse - Optional parser the runtime invokes as a synthetic first
 *   step before any user-defined steps run. When provided, the runtime
 *   builds a derived exchange via
 *   `DefaultExchange.rewrap(exchange, { body: await parse(exchange.body) })`
 *   inside the same try/catch that handles step errors, so a parse
 *   failure flows through the route's `errorHandler` and
 *   `route:exchange:failed` event path. See `adapters/shared/parse.ts` for
 *   the `OnParseError` semantics. If `parse` resolves to `undefined`
 *   the body is explicitly set to `undefined` (the rewrap respects an
 *   explicit `body: undefined`), not left as the previous value.
 * @property parseFailureMode - Decides how the synthetic parse step handles
 *   a thrown parse error. `"fail"` (default) and `"abort"` throw `RC5016`
 *   so `route:exchange:failed` fires; `"drop"` instead emits `route:exchange:dropped`
 *   with `reason: "parse-failed"`. Adapters set this from their
 *   `onParseError` option; the source loop additionally rethrows for
 *   `"abort"` so the source dies. See #187.
 *
 * parse-error-handling work in #187. Their shape may evolve.
 */
export type Message<T = unknown> = {
  /**
   * The payload. When `parse` is set this is the RAW pre-parse value
   * (e.g. a JSON line string), typed as `T` only after the synthetic
   * parse step runs; adapters narrow at the call site.
   */
  message: T;
  headers?: ExchangeHeaders;
  parse?: (raw: unknown) => unknown | Promise<unknown>;
  parseFailureMode?: OnParseError;
};

export interface Consumer<O = unknown> {
  context: CraftContext;
  channel: ProcessingQueue<Message>;
  definition: RouteDefinition;
  options: O;
  /**
   * Register the route handler. The handler receives the same
   * {@link Message} envelope that sources enqueue, so a pass-through
   * consumer forwards it untouched while merging consumers (e.g. batch)
   * synthesize new envelopes. At runtime the envelope's `message` and the
   * returned exchange's body are untyped (unknown); the builder chain is
   * typed, so narrow or assert in the handler if you need body fields.
   *
   * When the envelope carries a `parse` function the route captures it on
   * the exchange internals so `runPipeline` can apply it as a synthetic
   * first pipeline step. Consumers that merge multiple messages parse
   * items eagerly during enqueue and hand over a `parse`-less envelope.
   */
  register(handler: (envelope: Message) => Promise<Exchange>): void;
}

/**
 * Internal queue API for route source→consumer flow. Sources enqueue messages; the consumer handler is set by the route and receives messages. Used by DefaultRoute.
 *
 * @template T - Message type (typically Message with message + headers)
 */
export interface ProcessingQueue<T = unknown> {
  enqueue(message: T): Promise<Exchange>;
  setHandler(handler: (message: T) => Promise<Exchange>): Promise<void> | void;
  clear(): Promise<void> | void;
}

// Events API

/**
 * A frozen copy of an exchange as it was when an event fired: what a
 * subscription made with `{ snapshots: true }` reads under
 * `details._snapshot.exchange`.
 *
 * The credential headers (`Authorization`, `Cookie`, `Set-Cookie`,
 * `Proxy-Authorization`, and every name an installed plugin lists in
 * `secretHeaders`) are removed before the copy is made, so no subscriber
 * can read them. A header or body value that cannot be cloned is replaced
 * with `{ unserializable: true }`.
 */
export type ExchangeSnapshot = {
  readonly id: string;
  readonly headers: Readonly<Record<string, unknown>>;
  readonly body: unknown;
};

/**
 * The opt-in part of an event that names an exchange: absent unless the
 * subscription was made with `{ snapshots: true }`, and absent when the
 * event fired with no exchange.
 */
export type ExchangeSnapshotEnvelope = {
  _snapshot?: { exchange: ExchangeSnapshot };
};

/** How a subscription is made. */
export interface SubscribeOptions {
  /**
   * Receive the `_snapshot` envelope of each event: the exchange copy on
   * exchange events, and whatever payload another event keeps there (a tool
   * call's input and output). Off by default, so a subscriber that only
   * counts or correlates never holds a body. The context logs, at start,
   * which plugins subscribed this way.
   */
  readonly snapshots?: boolean;
}

/**
 * Shared identity fields on per-exchange events.
 *
 * Exported because an ecosystem package declaring its own exchange-scoped
 * events through declaration merging needs the same three fields, and a
 * second definition of them is how two packages' events drift into
 * correlating on different keys.
 */
export type ExchangeScoped = {
  routeId: string;
  exchangeId: string;
  correlationId: string;
};

/**
 * Identity on an exchange's own lifecycle events (`route:exchange:*`): the
 * shared three fields plus the edge to the exchange that caused it.
 *
 * Step and operation events keep the plain {@link ExchangeScoped} shape: the
 * edge is a property of the exchange, recorded once per lifecycle event, so a
 * ledger stores it from `route:exchange:started`, then from
 * `route:exchange:correlated` when `.correlate()` changes it.
 */
export type ExchangeLifecycle = ExchangeScoped & {
  /**
   * The id of the exchange that caused this one (`routecraft.causation_id`),
   * absent on a chain root. Filled in by the context when the event is
   * emitted, from the in-flight exchange or the exchange the event carries.
   */
  causationId?: string;
};

/**
 * Which ring an error handler belongs to, innermost first.
 *
 * The three are consulted in this order and the first to decide wins:
 * `step` is a `.error()` wrapper on one step, `route` is the route's own
 * `.error()`, and `context` is a handler registered on the context, which
 * is reached only where the route's own handling gave up (no route handler,
 * or one that rethrew or threw).
 */
export type ErrorHandlerScope = "route" | "step" | "slot";

/**
 * Every code `jose` attaches to an error it throws. A closed list rather than
 * a pattern, so a custom validator's own `code` never reaches an event field.
 */
export const JOSE_CODES = [
  "ERR_JOSE_ALG_NOT_ALLOWED",
  "ERR_JOSE_GENERIC",
  "ERR_JOSE_NOT_SUPPORTED",
  "ERR_JWE_DECRYPTION_FAILED",
  "ERR_JWE_INVALID",
  "ERR_JWK_INVALID",
  "ERR_JWKS_INVALID",
  "ERR_JWKS_MULTIPLE_MATCHING_KEYS",
  "ERR_JWKS_NO_MATCHING_KEY",
  "ERR_JWKS_TIMEOUT",
  "ERR_JWS_INVALID",
  "ERR_JWS_SIGNATURE_VERIFICATION_FAILED",
  "ERR_JWT_CLAIM_VALIDATION_FAILED",
  "ERR_JWT_EXPIRED",
  "ERR_JWT_INVALID",
] as const;

/** A `jose` error code, as `auth:rejected` carries it. */
export type JoseErrorCode = (typeof JOSE_CODES)[number];

/** The registered claim names (RFC 7519 section 4.1, and `typ`) a diagnosis may name. */
export const DIAGNOSABLE_CLAIMS = [
  "iss",
  "sub",
  "aud",
  "exp",
  "nbf",
  "iat",
  "jti",
  "typ",
] as const;

/** A claim name `auth:rejected` may carry. */
export type DiagnosableClaim = (typeof DIAGNOSABLE_CLAIMS)[number];

/**
 * Every event the framework emits, mapped to its detail payload.
 *
 * Event names are a FIXED, finite set: identity (route id, plugin id,
 * step label) lives in the payload, not the name. Subscribe with exact
 * names and filter on payload fields (see {@link forRoute}), or use the
 * single catch-all `"*"` to observe everything (telemetry-style taps).
 *
 * Declared as an interface so ecosystem packages can add their own events
 * via declaration merging, mirroring `ErrorCodeRegistry` / `StoreRegistry`:
 *
 * ```typescript
 * declare module "@routecraft/routecraft" {
 *   interface EventDetailsMap {
 *     "myext:thing:happened": { routeId: string; thing: string };
 *   }
 * }
 * ```
 */
export interface EventDetailsMap {
  // -- Context lifecycle --
  "context:starting": Record<string, never>;
  "context:started": Record<string, never>;
  "context:stopping": { reason?: unknown };
  /**
   * Shutdown finished. `forced` is true when stage one did not drain inside
   * `shutdown.timeout` and in-flight execution was abandoned, with
   * `pending` naming the routes that still had work. A clean stop carries
   * `forced: false` and an empty `pending`, so the shape is stable and a
   * subscriber can count forced shutdowns without reading exit codes.
   */
  "context:stopped": { forced: boolean; pending: string[] };
  "context:error": ExchangeSnapshotEnvelope & {
    error: unknown;
    route?: Route;
    /** The exchange that was running, when the error came from one. */
    exchangeId?: string;
    /** That exchange's journey, present with `exchangeId`. */
    correlationId?: string;
  };

  // -- Auth --
  "auth:success": {
    subject: string;
    scheme: string;
    source: string;
    /** The HTTP route that was asked for, when one was matched. */
    routeId?: string;
  };
  "auth:rejected": {
    /** The HTTP route that was asked for, when one was matched. */
    routeId?: string;
    reason: string;
    scheme: string;
    source: string;
    /** The `jose` error code behind the rejection, when the verifier error was one of `jose`'s. */
    code?: JoseErrorCode;
    /** The name of the claim that failed validation, never its value. */
    claim?: DiagnosableClaim;
  };

  // -- Route lifecycle --
  "route:registered": { routeId: string; route: Route };
  /**
   * A route's enablement predicate was evaluated and the verdict CHANGED
   * (or was reached for the first time). Not emitted when a refresh
   * re-confirms what the route was already doing, so a five-minute cadence
   * on a stable predicate is silent rather than a heartbeat.
   *
   * `reason` is present only when `enabled` is false, and is what ops
   * reports next to the route.
   */
  "route:enablement:changed": {
    routeId: string;
    route: Route;
    enabled: boolean;
    reason?: string;
  };
  /**
   * A running route has nothing to serve, or has something again: its
   * source is subscribed, but what it points at does not exist. An MCP
   * proxy route whose remote tool the client no longer lists is the case
   * that emits it. Emitted on a change only.
   *
   * `reason` is present only when `standby` is true, and is what ops
   * reports next to the route, which reads `inactive` while it holds.
   */
  "route:standby:changed":
    | { routeId: string; standby: true; reason: string }
    | { routeId: string; standby: false };
  "route:starting": { routeId: string; route: Route };
  "route:started": { routeId: string; route: Route };
  "route:stopping": { routeId: string; route: Route; reason?: unknown };
  "route:stopped": { routeId: string; route: Route };
  /**
   * A source subscription rejected: the source gave up producing (e.g. a
   * connection-backed source exhausted its reconnect attempts) and the route
   * is about to stop. Distinct from `route:stopping`, which also fires for
   * orderly shutdowns; subscribe to this one to alarm on a dead channel.
   */
  "route:source:failed": {
    routeId: string;
    route: Route;
    /** `adapterId` of the failed source, when the adapter declares one. */
    adapter?: string;
    error: unknown;
  };
  "route:error": ExchangeSnapshotEnvelope & {
    routeId: string;
    error: unknown;
    route?: Route;
    exchangeId?: string;
    correlationId?: string;
  };
  "route:error:caught": ExchangeSnapshotEnvelope & {
    routeId: string;
    error: unknown;
    route?: Route;
    exchangeId?: string;
    correlationId?: string;
  };

  // -- Exchange lifecycle --
  "route:exchange:started": ExchangeLifecycle & {
    /**
     * The `traceparent` a door adopted from the caller, for a telemetry
     * plugin to make the exchange span the remote span's child. Present only
     * on the exchange the door built, at its ingress.
     */
    remoteParent?: string;
    /** Who the exchange runs as, when it was admitted with a principal. */
    principal?: PrincipalRef;
    /**
     * The `adapterId` of the source that admitted the exchange
     * (`sourceOf(exchange)`). A resumed run's start names the source the
     * exchange was first admitted through.
     */
    source?: string;
    /**
     * The route's level, so a sink or a tail can leave hidden and internal
     * routes out without a lookup. Absent for a route the context does not
     * hold.
     */
    visibility?: RouteVisibility;
    /** Who registered the route. Absent for a route the context does not hold. */
    registeredBy?: RouteOrigin;
  };
  /** `tags`, here and on the other events that end or park a run, are those `.tag()` added to the exchange; absent when it has none. */
  "route:exchange:completed": ExchangeLifecycle &
    ExchangeSnapshotEnvelope & {
      duration: number;
      principal?: PrincipalRef;
      tags?: readonly string[];
    };
  "route:exchange:failed": ExchangeLifecycle &
    ExchangeSnapshotEnvelope & {
      duration: number;
      error: unknown;
      /** Ids of the split children whose failure failed the aggregate after them. */
      failedChildren?: readonly string[];
      principal?: PrincipalRef;
      tags?: readonly string[];
    };
  "route:exchange:refused": ExchangeLifecycle &
    ExchangeSnapshotEnvelope & {
      duration: number;
      error: unknown;
      principal?: PrincipalRef;
      tags?: readonly string[];
    };
  "route:exchange:dropped": ExchangeLifecycle &
    ExchangeSnapshotEnvelope & {
      reason: string;
      principal?: PrincipalRef;
      tags?: readonly string[];
    };
  "route:exchange:restored": ExchangeLifecycle & { source: string };
  /**
   * The exchange deferred at a `.defer()` and execution one ended. This is
   * that run's terminal event, in place of `:completed`: the body the
   * source receives is the `Deferred` acknowledgment, and the route's real
   * output flows on execution two.
   */
  "route:exchange:deferred": ExchangeLifecycle & {
    deferralId: string;
    /** Address of the deferring step; the continuation is what follows it. */
    position: number;
    /** When the deferral stops being resumable, when a `ttl` was declared. */
    expiresAt?: Date;
    /** Who the exchange ran as, so a parked run is attributable while it waits. */
    principal?: PrincipalRef;
    tags?: readonly string[];
  };
  /**
   * A deferred exchange was revived and its continuation is about to run.
   * Execution two's `:started` follows immediately, and that run gets its
   * own `:completed` / `:failed` / `:dropped`.
   */
  "route:exchange:resumed": ExchangeLifecycle & {
    deferralId: string;
    position: number;
    /** Who resumed it, when the resume ingress had an authenticated principal. */
    resumedBy?: PrincipalRef;
    /**
     * The exchange that resumed this one: the ingress that presented the
     * resume token, or, for a revival a plugin drove, the exchange the plugin
     * named (an agent session woken by a parked call's settlement names the
     * call's run). Each resume attempt is its own chain (the approver's
     * click); this is the edge from it to the exchange it revived. Absent for
     * a plugin revival that names none.
     */
    resumerExchangeId?: string;
  };
  /**
   * A deferral stopped being resumable because its `ttl` elapsed. Fires
   * when a late resume discovers it, or when the sweeper reaches it first.
   * The deferred route's error channel receives
   * `RC5047` alongside, which is where a re-ask belongs.
   *
   * At least once, not exactly once: a delivery whose claim lapsed before
   * it finalized is redelivered by a later sweep, or is already being
   * redelivered by whoever took the claim over, and this fires again for
   * the same deferral.
   */
  "route:exchange:expired": ExchangeLifecycle & {
    deferralId: string;
    expiresAt: Date;
  };
  /**
   * A deferral stopped being resumable because it was denied: the route
   * changed under it so the stored approval no longer authorizes what would
   * run, the run that parked it was cancelled or failed to notify anyone, or
   * the agent session that asked for it was removed. Fires at most once per
   * denial, in the process that wrote it and after the write; for a removed
   * session once the session is gone, or once its removal gave up. A process
   * that dies between the two leaves a denied record nothing announces. A replay of the token afterwards reads
   * `RC5050` and emits nothing.
   */
  "route:exchange:denied": ExchangeLifecycle & {
    deferralId: string;
    /** Why it was denied, as recorded on the deferral's outcome. */
    reason: string;
  };
  /**
   * `.correlate()` re-stamped the exchange onto another journey: the ids
   * after the stitch at the top level, the ids before it in `previous`. A
   * ledger records this as an edge, so a stitch is never a silent rewrite.
   */
  "route:exchange:correlated": ExchangeLifecycle & {
    previous: { correlationId: string; causationId?: string };
  };

  // -- Step lifecycle --
  "route:step:started": ExchangeScoped & {
    operation: OperationType | string;
    adapter?: string;
  };
  "route:step:completed": ExchangeScoped & {
    operation: OperationType | string;
    adapter?: string;
    duration: number;
    metadata?: Record<string, unknown>;
  };
  "route:step:failed": ExchangeScoped & {
    operation: OperationType | string;
    adapter?: string;
    duration: number;
    error: string;
  };
  /** A step threw; `operation` is the step label (was `route:<id>:step:<label>:error`). */
  "route:step:error": ExchangeSnapshotEnvelope & {
    routeId: string;
    error: unknown;
    route?: Route;
    exchangeId?: string;
    correlationId?: string;
    operation: string;
  };
  // -- Batch --
  "route:batch:started": {
    routeId: string;
    batchSize: number;
    batchId: string;
  };
  "route:batch:flushed": {
    routeId: string;
    batchSize: number;
    batchId: string;
    waitTime: number;
    reason: "size" | "time";
  };
  "route:batch:stopped": { routeId: string; batchId: string };

  // -- Retry (route- and step-scope wrapper) --
  "route:retry:started": ExchangeScoped & {
    /** Label of the wrapped step, or `"route"` when `scope === "route"`. */
    stepLabel: string;
    scope: "route" | "step";
    maxAttempts: number;
  };
  /** A failed attempt will be re-attempted after `backoffMs`. */
  "route:retry:attempt": ExchangeScoped & {
    stepLabel: string;
    scope: "route" | "step";
    attemptNumber: number;
    maxAttempts: number;
    /** Actual wait before the next attempt (factor growth + jitter applied). */
    backoffMs: number;
    lastError?: unknown;
  };
  "route:retry:stopped": ExchangeScoped & {
    stepLabel: string;
    scope: "route" | "step";
    attemptNumber: number;
    success: boolean;
    /**
     * Present when `success` is false: the raw error that caused the
     * final failure (non-retryable error, exhausted attempts, or the
     * last failure when shutdown interrupted the backoff).
     */
    error?: unknown;
    /**
     * Present when `success` is false: why no further attempt was made.
     * `not-retryable` means `retryOn` refused the error, so a retry that
     * never re-attempted is visible rather than silent.
     */
    reason?: RetryStopReason;
    /** The final error's `RC` code, when it is a `RoutecraftError`. */
    code?: string;
  };

  // -- Delay (step-scope wrapper) --
  "route:delay:started": ExchangeScoped & {
    stepLabel: string;
    scope: "step";
    delayMs: number;
  };
  "route:delay:stopped": ExchangeScoped & {
    stepLabel: string;
    scope: "step";
    delayMs: number;
    elapsed: number;
    /** True when route shutdown cut the wait short (the step still ran). */
    cancelled: boolean;
  };

  // -- Timeout (route- and step-scope wrapper) --
  "route:timeout:started": ExchangeScoped & {
    /** Label of the wrapped step, or `"route"` when `scope === "route"`. */
    stepLabel: string;
    scope: "route" | "step";
    timeoutMs: number;
  };
  /** The deadline fired before the guarded execution settled; RC5011 follows. */
  "route:timeout:expired": ExchangeScoped & {
    stepLabel: string;
    scope: "route" | "step";
    timeoutMs: number;
    elapsed: number;
  };
  /** The guarded execution settled within the deadline. */
  "route:timeout:stopped": ExchangeScoped & {
    stepLabel: string;
    scope: "route" | "step";
    timeoutMs: number;
    elapsed: number;
  };

  // -- Throttle (route- and step-scope wrapper) --
  /** No token was free; the exchange will wait `waitMs` before admission (delay mode). */
  "route:throttle:delayed": ExchangeScoped & {
    /** Label of the wrapped step, or `"route"` when `scope === "route"`. */
    stepLabel: string;
    scope: "route" | "step";
    /** Pacing wait applied before this exchange is admitted. */
    waitMs: number;
    /** Partition key the exchange was charged against, when `key` is set. */
    key?: string;
    /** Gate label, when `.throttle({ label })` is set. */
    label?: string;
  };
  /** The exchange was admitted through the rate limiter. */
  "route:throttle:passed": ExchangeScoped & {
    stepLabel: string;
    scope: "route" | "step";
    /** True when the exchange had to wait for a token before admission. */
    waited: boolean;
    /** Total time spent in the throttle gate (0 on the fast path). */
    elapsed: number;
    /** Partition key the exchange was charged against, when `key` is set. */
    key?: string;
    /** Gate label, when `.throttle({ label })` is set. */
    label?: string;
  };
  /** The exchange exceeded the rate and was rejected (reject mode); `RC5013` follows. */
  "route:throttle:rejected": ExchangeScoped & {
    stepLabel: string;
    scope: "route" | "step";
    /** Time until a token would free, for a Retry-After style hint. */
    retryAfterMs: number;
    /** Partition key the exchange was charged against, when `key` is set. */
    key?: string;
    /** Gate label, when `.throttle({ label })` is set. */
    label?: string;
  };

  // -- Circuit breaker (route- and step-scope wrapper) --
  /** The breaker tripped to open: failures reached the threshold (from closed) or a probe failed (from half-open). */
  "route:circuitBreaker:opened": ExchangeScoped & {
    /** Label of the wrapped step, or `"route"` when `scope === "route"`. */
    stepLabel: string;
    scope: "route" | "step";
    /** Counted failures in the window at the moment the breaker tripped. */
    failureCount: number;
    /** Configured failure threshold. */
    threshold: number;
    /** Cooldown before the breaker will admit a probe (half-open). */
    cooldownMs: number;
    /** Breaker label, when `.circuitBreaker({ label })` is set. */
    label?: string;
  };
  /** Cooldown elapsed; the breaker admitted a probe call to test recovery. */
  "route:circuitBreaker:halfOpen": ExchangeScoped & {
    stepLabel: string;
    scope: "route" | "step";
    label?: string;
  };
  /** A probe succeeded; the breaker recovered to closed. */
  "route:circuitBreaker:closed": ExchangeScoped & {
    stepLabel: string;
    scope: "route" | "step";
    label?: string;
  };
  /** A call was rejected because the breaker is open (or half-open at capacity); a `fallback` ran or `RC5025` followed. */
  "route:circuitBreaker:rejected": ExchangeScoped & {
    stepLabel: string;
    scope: "route" | "step";
    /** Breaker state at rejection time. */
    state: "open" | "half-open";
    /** Time until the breaker would admit a probe, for a Retry-After style hint (0 when half-open at capacity). */
    retryAfterMs: number;
    label?: string;
  };

  // -- Concurrency / bulkhead (route- and step-scope wrapper) --
  /** All slots were busy; the exchange joined the wait queue (queue mode). */
  "route:concurrency:queued": ExchangeScoped & {
    /** Label of the wrapped step, or `"route"` when `scope === "route"`. */
    stepLabel: string;
    scope: "route" | "step";
    /** The exchange's position in the wait queue (1 = next to be admitted). */
    queueDepth: number;
    /** Partition key the exchange was charged against, when `key` is set. */
    key?: string;
    /** Limiter label, when `.concurrency({ label })` is set. */
    label?: string;
  };
  /** A slot was acquired and the wrapped work began. */
  "route:concurrency:acquired": ExchangeScoped & {
    stepLabel: string;
    scope: "route" | "step";
    /** True when the exchange had to queue before a slot freed. */
    waited: boolean;
    /**
     * Slots in use at admission time, including this one. A route stopping
     * while the exchange was queued admits it without a slot, so there the
     * count excludes it.
     */
    inUse: number;
    key?: string;
    label?: string;
  };
  /** The held slot was released (work settled: success, drop, or failure). */
  "route:concurrency:released": ExchangeScoped & {
    stepLabel: string;
    scope: "route" | "step";
    /** How long the work held the slot, in milliseconds. */
    heldMs: number;
    key?: string;
    label?: string;
  };
  /**
   * The exchange was refused a slot. `RC5026` follows a `"busy"` or
   * `"queue-full"` rejection; an `"abandoned"` wait fails with the outer
   * position's own error instead.
   */
  "route:concurrency:rejected": ExchangeScoped & {
    stepLabel: string;
    scope: "route" | "step";
    /**
     * `"busy"`: reject mode, all slots in use. `"queue-full"`: queue mode,
     * wait line at `maxQueue`. `"abandoned"`: queued, then abandoned by an
     * outer position (an elapsed `.timeout()`) before a slot freed.
     */
    reason: "busy" | "queue-full" | "abandoned";
    key?: string;
    label?: string;
  };

  // -- Error handler (route- and step-scope wrappers) --
  "route:error-handler:invoked": ExchangeScoped & {
    originalError: unknown;
    failedOperation: string;
    /**
     * `"route"` for the route-level (`.error()` before `.from()`)
     * catch-all handler; `"step"` for a wrapper-scope handler
     * attached to a single step (`.error()` after `.from()`);
     * `"context"` for a plugin's `error` slot hook, which is consulted
     * only where the route's own handling gave up.
     */
    scope?: ErrorHandlerScope;
    /** Step label when `scope === "step"`. */
    stepLabel?: string;
  };
  "route:error-handler:recovered": ExchangeScoped & {
    originalError: unknown;
    failedOperation: string;
    recoveryStrategy: string;
    /** What the handler answered: a value, or one of the four endings. */
    outcome: "value" | "drop" | "defer" | "refuse" | "fail";
    scope?: ErrorHandlerScope;
    stepLabel?: string;
  };
  "route:error-handler:failed": ExchangeScoped & {
    originalError: unknown;
    failedOperation: string;
    recoveryStrategy?: string;
    scope?: ErrorHandlerScope;
    /**
     * Which `error` slot hook threw, as `pluginId/hookId`. Present only when
     * `scope === "slot"`, where "the handler" is ambiguous: the slot
     * continues past a hook that throws, so an operator needs to know which
     * one to fix.
     */
    hook?: string;
    stepLabel?: string;
  };

  // -- Cache --
  "route:cache:hit": ExchangeScoped & {
    /** Label of the wrapped step, or `"route"` when `scope === "route"`. */
    stepLabel: string;
    scope: "route" | "step";
    key: string;
  };
  "route:cache:miss": ExchangeScoped & {
    stepLabel: string;
    scope: "route" | "step";
    key: string;
    /** True when the wrapped step dropped the exchange (filter/halt). */
    dropped?: boolean;
  };
  "route:cache:bypassed": ExchangeScoped & {
    /** The cache's `when` returned false: neither read nor written for this exchange. */
    stepLabel: string;
    scope: "route" | "step";
  };
  "route:cache:stored": ExchangeScoped & {
    stepLabel: string;
    scope: "route" | "step";
    key: string;
    /** TTL in ms when one was configured. */
    ttl?: number;
  };
  "route:cache:failed": ExchangeScoped & {
    stepLabel: string;
    scope: "route" | "step";
    /**
     * Where the failure occurred: `"when"` = the cache condition threw,
     * `"key"` = key derivation threw, `"get"` = provider read threw,
     * `"inner"` = the wrapped step threw, `"set"` = the provider write
     * threw after the wrapped step succeeded.
     */
    phase: "when" | "key" | "get" | "inner" | "set";
    key?: string;
    error: string;
  };

  // -- Choice --
  "route:operation:choice:matched": ExchangeScoped & {
    branchIndex: number;
    branchLabel: "when" | "otherwise";
  };
  "route:operation:choice:unmatched": ExchangeScoped;

  // -- Multicast --
  /** Fan-out started: the exchange is about to be cloned to each path. */
  "route:operation:multicast:started": ExchangeScoped & {
    /** Number of paths the exchange is fanned out to. */
    pathCount: number;
  };
  /** Fan-out finished: every path has settled and the original continues. */
  "route:operation:multicast:stopped": ExchangeScoped & {
    pathCount: number;
  };

  // -- Dispatch --
  /** A target was selected to run. For `failover`, fired once per attempt. */
  "route:operation:dispatch:selected": ExchangeScoped & {
    /**
     * The strategy that made the pick. Inlines `DispatchStrategyName`
     * (operations/dispatch.ts): this file is the dependency root and never
     * imports from operations, so keep the two unions in sync.
     */
    strategy: "failover" | "round-robin" | "weighted" | "sticky";
    /** Index of the selected target in the `.dispatch()` target list. */
    targetIndex: number;
  };
  /** `failover` ran out of targets: every one failed and none handled the exchange. */
  "route:operation:dispatch:exhausted": ExchangeScoped & {
    strategy: "failover";
    /** How many targets were tried before giving up. */
    targetCount: number;
  };

  // -- Sample --
  /** The sampler admitted this exchange. */
  "route:operation:sample:passed": ExchangeScoped & {
    /** `"count"` for `every`-based sampling, `"interval"` for `intervalMs`. */
    mode: "count" | "interval";
  };
  /** The sampler dropped this exchange (between samples). */
  "route:operation:sample:dropped": ExchangeScoped & {
    mode: "count" | "interval";
  };

  // -- Dedupe --
  /** The key was unseen; it is reserved and the exchange continues. */
  "route:operation:dedupe:pass": ExchangeScoped & {
    /** The derived key reserved for this exchange. */
    key: string;
  };
  /** The key was already reserved or committed; the exchange is dropped. */
  "route:operation:dedupe:duplicate": ExchangeScoped & {
    /** The derived key that was already seen. */
    key: string;
  };

  // -- Debounce --
  /** An exchange entered the debounce window and is being held (timer armed/reset). */
  "route:operation:debounce:held": ExchangeScoped & {
    /** The partition key the exchange was held under, when `key` is set. */
    key?: string;
  };
  /** A held exchange was superseded by a newer arrival in the same burst and dropped. */
  "route:operation:debounce:dropped": ExchangeScoped & {
    key?: string;
  };
  /** The quiet window (or `maxWait` cap) elapsed; the last held exchange is released downstream. */
  "route:operation:debounce:released": ExchangeScoped & {
    key?: string;
    /**
     * Why the exchange was released: `"quiet"` when the `waitMs` window
     * closed, `"maxWait"` when the `maxWaitMs` cap fired during continuous
     * activity, or `"flush"` when a drain / shutdown released it early.
     */
    reason: "quiet" | "maxWait" | "flush";
  };

  // -- Acts on parked exchanges --
  /**
   * `continuations.mintToken()` handed out a resume token for a parked
   * exchange. Never carries the token. Minting reads no record, so the
   * deferral id is all the event can name the exchange by.
   */
  "continuation:token:minted": { deferralId: string };
  /** `continuations.rewriteStepState()` replaced what a parked step is revived with. Not emitted when the swap was lost. */
  "continuation:state:rewritten": ExchangeScoped & { deferralId: string };

  // -- Named servers (shared web ingress) --
  "server:listening": { server: string; port: number; host: string };
  "server:failed": { server: string; error: unknown };
  "server:closed": { server: string };
  /** A protocol request was refused before authentication or SDK dispatch. */
  "server:request:rejected": {
    server: string;
    mount: string;
    reason: "host" | "origin";
  };

  // -- HTTP plugin --
  /**
   * A health component changed status, so an operator can alert on the
   * transition rather than polling for it. The ops listener's own lifecycle
   * is reported by the server events above, since the ops surface mounts on a
   * named server rather than owning a socket.
   */
  "plugin:ops:health:changed": HealthChange;
  /**
   * A credential seed from `ROUTECRAFT_CREDENTIALS_SEED` was applied at
   * bind: the owners written, and those whose stored credential was as new
   * or newer and so kept. Owners only, never a credential.
   */
  "plugin:credentials:seed:imported": {
    imported: string[];
    kept: string[];
  };
  "plugin:http:request:completed": {
    method: string;
    path: string;
    status: number;
    durationMs: number;
    routeId?: string;
    principal?: { subject: string } | undefined;
    /**
     * Why a streaming response ended badly, when it did.
     *
     * A stream fails after its status line is already on the wire, so
     * `status` still reports what was sent and cannot say the response
     * broke. Without this an operator counting completions would score a
     * truncated stream as a 200 success, and only the logs would disagree.
     * Absent on every response that completed normally.
     */
    error?: { name: string; message: string };
  };

  // -- Plugin lifecycle --
  /**
   * The plugin's `bind` is about to run, at context build time.
   * `pluginIndex` is its position in dependency order.
   */
  "plugin:binding": { pluginId: string; pluginIndex: number };
  /** The plugin's `bind` returned and it provided every port it declared. */
  "plugin:bound": { pluginId: string; pluginIndex: number };
  /**
   * The plugin's `start()` hook is about to run, after every route has
   * signalled readiness or the readiness backstop elapsed, so it is not
   * proof that every source is listening.
   */
  "plugin:starting": { pluginId: string; pluginIndex: number };
  /** The plugin's `start()` hook resolved. */
  "plugin:started": { pluginId: string; pluginIndex: number };
  "plugin:stopping": { pluginId: string; pluginIndex: number };
  "plugin:stopped": { pluginId: string; pluginIndex: number };
}

/**
 * Union of all event names: the keys of {@link EventDetailsMap} plus the
 * catch-all `"*"` accepted by `on()` / `once()` (never emitted itself).
 */
export type EventName = keyof EventDetailsMap;

/** Detail payload for a given event name. */
export type EventDetailsMapping<K extends EventName = EventName> =
  EventDetailsMap[K];

export type EventPayload<K extends EventName> = {
  ts: string;
  contextId: string;
  /**
   * The event's place in its context, counting from 1: every emit takes the
   * next number, whether or not anything subscribed to it. Together with
   * `contextId` it names one event, which is what lets a reader that lost
   * its connection ask for what came after the last one it saw.
   */
  seq: number;
  details: EventDetailsMap[K];
  /** The exact event name that was emitted. Set by context.emit(). */
  _event: string;
};

export type EventHandler<K extends EventName> = (
  payload: EventPayload<K>,
) => void | Promise<void>;

/**
 * Event names whose payload carries a `routeId`, i.e. the events
 * {@link forRoute} can meaningfully filter. Subscribing `forRoute` to a
 * route-less event (context, auth, plugin lifecycle) would silently never
 * fire, so the constraint makes that a compile error instead.
 */
export type RouteScopedEventName = {
  // Key presence (not `extends { routeId: string }`) so events with an
  // OPTIONAL routeId (e.g. plugin:http:request:completed) stay filterable.
  [K in EventName]: "routeId" extends keyof EventDetailsMap[K] ? K : never;
}[EventName];

/**
 * Wrap an event handler so it only fires for events whose payload carries
 * the given `routeId`. Identity lives in the payload (event names are a
 * fixed set), so per-route subscription is a filter:
 *
 * ```typescript
 * ctx.on("route:exchange:failed", forRoute("orders", ({ details }) => {
 *   console.error("orders failed:", details.error);
 * }));
 * ```
 */
export function forRoute<K extends RouteScopedEventName>(
  routeId: string,
  handler: EventHandler<K>,
): EventHandler<K> {
  return (payload) => {
    if (payload.details.routeId === routeId) {
      return handler(payload);
    }
    return undefined;
  };
}

/**
 * A component's health, as the ops surface reports it.
 *
 * - `up`: serving.
 * - `degraded`: serving with a known problem.
 * - `down`: not serving.
 * - `inactive`: deliberately not serving, such as a route stopped cleanly or
 *   an indicator muted for maintenance. Excluded from aggregation entirely.
 *
 * New signals map into these rather than extending them; their richer state
 * belongs in the per-component `details` map.
 */
export type HealthStatus = "up" | "degraded" | "down" | "inactive";

/**
 * A component's status transition, as carried by `plugin:ops:health:changed`.
 *
 * Emitted as a component changes rather than derived by re-reading the whole
 * report, so an operator alerts on the transition instead of polling for it.
 */
export interface HealthChange {
  component: "context" | "route" | "indicator";
  /** The component's name; the reserved id `context` for the serving lifecycle. */
  name: string;
  from: HealthStatus;
  to: HealthStatus;
}
