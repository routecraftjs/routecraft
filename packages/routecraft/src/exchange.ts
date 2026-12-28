import { randomUUID } from "node:crypto";
import { runId } from "./shared/run-id.ts";
import { INTERNALS_KEY, BRAND, setBrand, setInternals } from "./brand.ts";
import { runOf } from "./shared/run-of.ts";
// `import type` (not `import { type }`): under verbatimModuleSyntax the
// braced form keeps a runtime side-effect import, which closes the module
// cycle exchange -> context -> route -> wrapper -> exchange and leaves
// OperationType uninitialised for ESM loaders that evaluate the cycle in
// that order (vite/vitest; bun's loader happens to tolerate it).
import type { EndingAnswer } from "./kernel/outcome.ts";
import type { CraftContext } from "./context.ts";
import { defaultLogger, scopeBindings, type Logger } from "./logger.ts";
import { lineageOf } from "./lineage.ts";
import type { Route } from "./route.ts";
import type { Adapter, EventName, Step } from "./types.ts";
import type { OnParseError } from "./adapters/shared/parse.ts";
import type { Principal } from "./principal.ts";
import type { DeferRevival } from "./kernel/continuation/handles.ts";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import {
  type DeferralAffordance,
  DeferralHeaders,
  deferralAffordance,
} from "./kernel/continuation/exchange-state.ts";

/**
 * Local alias so the clone path reads at a glance. See
 * {@link DeferralHeaders.OWNER}.
 */
const DEFERRAL_OWNER_HEADER = DeferralHeaders.OWNER;

/**
 * Types of operations that can be performed on an exchange.
 * These values are used in exchange headers to track the current operation.
 */
export enum OperationType {
  /** The exchange was created from a source */
  FROM = "from",
  /**
   * Synthetic step inserted by the runtime when a source adapter attaches a
   * `parse` function to the queued message. Builds a derived exchange via
   * `DefaultExchange.rewrap(exchange, { body: await parse(exchange.body) })`
   * before any user steps so parse failures flow through the route's normal
   * error handling instead of aborting the source. See #187.
   */
  PARSE = "parse",
  /** The exchange was processed by a processor */
  PROCESS = "process",
  /** The exchange was sent to a destination */
  TO = "to",
  /** The exchange was split into multiple exchanges */
  SPLIT = "split",
  /** The exchange was aggregated from multiple exchanges */
  AGGREGATE = "aggregate",
  /** Modify the body of the exchange */
  TRANSFORM = "transform",
  /** Tap an exchange without modifying it */
  TAP = "tap",
  /** Filter an exchange based on a condition and reject the message if the condition is not met */
  FILTER = "filter",
  /** Validate the exchange against a schema and reject the message if the schema is not met */
  VALIDATE = "validate",
  /** Synthetic step that runs one chain slot's plugin hooks. */
  HOOKS = "hooks",
  /** Report on the exchange in the flow without changing it: `.log()` */
  OBSERVE = "observe",
  /** Enrich the exchange with data from another exchange */
  ENRICH = "enrich",
  /** Set or override a header on the exchange */
  HEADER = "header",
  /** Add tags to the exchange (`.tag()` after `.from()`) */
  TAG = "tag",
  /** Conditionally route the exchange through one of several branches */
  CHOICE = "choice",
  /** Fan the exchange out to multiple independent paths in parallel */
  MULTICAST = "multicast",
  /** Run exactly one of several targets, chosen by load-balancing strategy */
  DISPATCH = "dispatch",
  /** Rate limit an operation, pacing exchanges that exceed the rate */
  THROTTLE = "throttle",
  /** Fast-fail an operation while a downstream is known to be failing */
  CIRCUIT_BREAKER = "circuit-breaker",
  /** Bound how many exchanges run an operation simultaneously (bulkhead) */
  CONCURRENCY = "concurrency",
  /** Pass every Nth exchange (or the first per time window), dropping the rest */
  SAMPLE = "sample",
  /** Drop exchanges whose derived key has already been seen */
  DEDUPE = "dedupe",
  /** Join the exchange to another journey: re-stamp its correlation and causation ids */
  CORRELATE = "correlate",
  /** Hold a burst of exchanges and release only the last after a quiet period */
  DEBOUNCE = "debounce",
  /** Short-circuit the pipeline: drop the exchange without further steps */
  HALT = "halt",
  /** Defer the exchange durably and exit the pipeline, to be resumed later at the next step */
  DEFER = "defer",
  /** Revive a deferred exchange addressed by a signed resume token */
  RESUME = "resume",
}

/**
 * Framework-owned header keys present on every exchange.
 *
 * The whole `routecraft.*` header namespace is RESERVED: the framework and
 * its adapters own every key under it. Adapter-specific keys live in
 * per-adapter key objects next to their adapters (e.g. `MailHeaders.UID`,
 * `CronHeaders.EXPRESSION`); each adapter merges its keys into
 * {@link RoutecraftHeaders} via declaration merging so they stay typed on
 * `exchange.headers`. User-defined headers must use their own namespace
 * (e.g. `x-...` or `myapp.*`).
 */
export const HeadersKeys = {
  /** Unique identifier for this exchange. Stored in headers so it survives halt/continue alongside body. */
  ID: "routecraft.id",
  /** The operation type (from, process, to) */
  OPERATION: "routecraft.operation",
  /**
   * The `adapterId` of the `.from()` source that admitted this exchange,
   * `"inline"` for a source that declares none. Stamped at every ingress,
   * never inherited across one. Read it with {@link sourceOf}.
   */
  SOURCE: "routecraft.source",
  /** The route id */
  ROUTE_ID: "routecraft.route",
  /**
   * The id every exchange of one journey shares: a request from outside, a
   * timer firing, a mail arriving starts a chain, and every exchange it leads
   * to carries the same value. Engine-owned for `.header()` and mutate hooks;
   * a source adapter supplies it on `emit`, and `.correlate()` re-stamps it.
   */
  CORRELATION_ID: "routecraft.correlation_id",
  /**
   * The `routecraft.id` of the exchange that caused this one, set by the
   * engine at every hand-off (`direct()`, `forward()`, an agent tool call, a
   * clone, a split child, an `event()` delivery). Absent on a chain root.
   * Correlation groups a journey; causation draws its tree. Engine-owned like
   * the correlation id.
   */
  CAUSATION_ID: "routecraft.causation_id",
  /** The hierarchy of split groups this exchange belongs to */
  SPLIT_HIERARCHY: "routecraft.split_hierarchy",
  /**
   * The tags `.tag()` after `.from()` added to this exchange, in the order
   * they were added. Engine-owned and add-only; read with
   * `exchangeTagsOf(exchange)`.
   */
  TAGS: "routecraft.tags",
  /**
   * Authenticated principal resolved from the request, when available.
   * Carries the structured `Principal` object; `ex.auth.principal` in route
   * callables and `principalOf(ex)` elsewhere read it.
   */
  AUTH_PRINCIPAL: "routecraft.auth.principal",
  /**
   * The caller's network address as the door that admitted the exchange
   * resolved it: the socket's peer, or the client a trusted proxy names
   * when the server declares `trustedProxies`. Set by the `http()` source
   * and ops dispatch; absent on MCP and ACP calls and where no network
   * caller exists. Read it with {@link peerAddressOf}.
   */
  PEER_ADDRESS: "routecraft.peer.address",
  /**
   * What the default cache key folds in beside the body, for a source that
   * delivers several operations into one route: a route proxying a remote
   * MCP server sets it to the remote tool's name, so two tools called with
   * equal arguments never share an entry. A string; absent on most
   * exchanges.
   */
  CACHE_DISCRIMINATOR: "routecraft.cache.discriminator",
} as const satisfies Record<string, string>;

/**
 * Typed map of well-known headers on an exchange. The core interface
 * declares only the framework-owned keys; adapters and ecosystem packages
 * merge their own `routecraft.<adapter>.*` keys in via declaration merging,
 * next to the adapter that owns them:
 *
 * ```ts
 * declare module "@routecraft/routecraft" {
 *   interface RoutecraftHeaders {
 *     "routecraft.myadapter.thing"?: string;
 *   }
 * }
 * ```
 *
 * The `routecraft.*` namespace is reserved for the framework and adapters;
 * see {@link HeadersKeys}.
 */
export interface RoutecraftHeaders {
  /**
   * Unique identifier for this exchange.
   *
   * Stored in headers (not as a separate field) so it travels with the
   * exchange's serializable state. This is the single source of truth for
   * exchange identity; the `ex.id` getter reads from this key.
   */
  "routecraft.id": string;

  /** The current operation being performed (OperationType or DSL label) */
  "routecraft.operation": OperationType | string;

  /** The ID of the route processing this exchange */
  "routecraft.route": string;

  /** Unique identifier for correlating related exchanges */
  "routecraft.correlation_id": string;

  /** The id of the exchange that caused this one; absent on a chain root */
  "routecraft.causation_id"?: string;

  /** The `traceparent` a door adopted for this exchange; engine-owned */
  "routecraft.trace.parent"?: string;

  /**
   * How the exchange joined its journey rather than being called into it
   * (`"door"`, `"correlate"`, `"event"`); absent when it was called into it.
   * Engine-owned.
   */
  "routecraft.journey.joined"?: string;

  /** Hierarchy path for split operations */
  "routecraft.split_hierarchy"?: readonly string[];
  /** Folded into the default cache key beside the body, when a source sets it. */
  "routecraft.cache.discriminator"?: string;
  /** The caller's network address, set by a network door; see {@link HeadersKeys.PEER_ADDRESS}. */
  "routecraft.peer.address"?: string;
}

/**
 * Allowed types for a single header value at the **bag** level.
 *
 * `unknown` lets cross-cutting concerns (auth principal, future tracing
 * spans, tenancy contexts) live in `headers` as a single typed slot rather
 * than being spread across many flat keys. Per-key types are narrowed by
 * {@link RoutecraftHeaders} (which adapters extend via declaration
 * merging); this bag-level type is just the catch-all for unregistered
 * keys.
 *
 * For API surfaces that accept a static header value (e.g. `.header("k",
 * v)`), prefer {@link HeaderLiteral} which excludes function types so user
 * lambdas get correct inference in the value-or-function overload.
 *
 * Array values declared on registered keys are typed `readonly string[]` so
 * they cannot be mutated via `push` / `splice` / index assignment through
 * the (already `Readonly<>`) `ExchangeHeaders` map. The contract is
 * type-level; the constructor freezes array values defensively so a caller
 * who casts away the readonly cannot mutate a shared reference.
 */
export type HeaderValue = unknown;

/**
 * Allowed types for a header value when supplied as a literal at an API
 * boundary that also accepts a callback (e.g. `.header("k", v)` /
 * `.header("k", ex => ...)`). Excludes function types so the callback arm
 * of the union infers parameters correctly.
 *
 * Includes the original primitive types for source-compat plus
 * `Readonly<Record<string, unknown>>` so structured values (Principal,
 * future Span, etc.) can be assigned directly when they aren't mediated by
 * a callback.
 */
export type HeaderLiteral =
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly string[]
  | Readonly<Record<string, unknown>>;

/**
 * Complete set of headers for an exchange. Read-only by contract: produce
 * derived headers via spread (`{ ...exchange.headers, key: value }`) and the
 * framework re-wraps the resulting exchange when the operation hands it back.
 *
 * Includes standard Routecraft headers, adapter-declared headers (merged
 * into {@link RoutecraftHeaders}), and custom headers.
 */
export type ExchangeHeaders = Readonly<
  Partial<RoutecraftHeaders> & Record<string, HeaderValue>
>;

/**
 * Represents a message being processed through a route.
 *
 * An exchange has two kinds of state:
 *
 * 1. **Stored fields** (`body`, `headers`) carry the data and metadata that
 *    must survive halt/continue. Persistence serializes exactly these two
 *    slots; rehydration constructs a new instance around them.
 * 2. **Derived accessors** (`id`, `logger`, and each installed plugin's
 *    facet, `ex.<namespace>`) read from `headers` (or runtime services)
 *    and look like properties at the call site. They are not stored
 *    separately. `id` reads `headers["routecraft.id"]`; `logger` builds a
 *    child logger lazily from the framework's logger and the exchange's id;
 *    `ex.auth.principal` reads `headers["routecraft.auth.principal"]`.
 *
 * Cross-cutting concerns (auth, tracing, tenancy) all live as keys in
 * `headers` rather than as top-level fields. This keeps the serialization
 * surface small and avoids a "special field" precedent for every new
 * concern.
 *
 * Exchanges are immutable. Operations that change body or headers must
 * produce a new exchange (typically via spread) and return it; the
 * framework re-wraps the result via {@link DefaultExchange.rewrap} so it
 * preserves internal bindings (context, route). Body is not deep-frozen so
 * adapter authors can attach arbitrary user payloads, but the framework
 * will not mutate it and authors should treat it the same way.
 *
 * @template T The type of data in the body
 */
export type Exchange<T = unknown> = {
  /**
   * Unique identifier for this exchange.
   *
   * Reads from `headers["routecraft.id"]`. Stable across `rewrap`s so
   * pipeline steps see the same id throughout a route.
   */
  readonly id: string;

  /** Headers containing metadata, including cross-cutting concerns like the authenticated principal. */
  readonly headers: ExchangeHeaders;

  /** The data being processed */
  readonly body: T;

  /**
   * Logger for this exchange: a child of the context's.
   *
   * Built lazily from the framework's base logger and the exchange's id /
   * route / correlation. Not stored as serializable state; rehydrated
   * exchanges build a fresh child logger on first access.
   */
  readonly logger: Logger;
};

/**
 * The authenticated principal of an exchange, when one has been resolved.
 *
 * What `ex.auth.principal` reads, for library code that holds a plain
 * {@link Exchange} rather than a route's typed one. Lives in headers, so
 * any operation that spreads `prev.headers` keeps it.
 */
export function principalOf(exchange: {
  readonly headers: ExchangeHeaders;
}): Principal | undefined {
  return exchange.headers[HeadersKeys.AUTH_PRINCIPAL] as Principal | undefined;
}

/**
 * The caller's network address, when a network door admitted the exchange.
 *
 * A selector for limits and logs, never authentication: an address says
 * where a request came from, not who sent it.
 */
export function peerAddressOf(exchange: {
  readonly headers: ExchangeHeaders;
}): string | undefined {
  const address = exchange.headers[HeadersKeys.PEER_ADDRESS];
  return typeof address === "string" ? address : undefined;
}

/**
 * A `.throttle()` or `.concurrency()` key that partitions the limit per
 * caller address. Exchanges with no address share one `"unknown"` bucket.
 *
 * @example
 * ```ts
 * craft().throttle({ rate: 10, per: "minute", mode: "reject", key: byPeerAddress })
 * ```
 */
export function byPeerAddress(exchange: {
  readonly headers: ExchangeHeaders;
}): string {
  return peerAddressOf(exchange) ?? "unknown";
}

/**
 * Which `.from()` source admitted the exchange: the source's `adapterId`
 * (`"routecraft.adapter.argv"`, `"routecraft.adapter.direct"`), or
 * `"inline"` for a source that declares none.
 *
 * It names the first admission. A resumed exchange keeps the source it was
 * admitted through, whatever door the resume arrived at, and the children of
 * `.split()`, `.multicast()` and `.dispatch()` carry their parent's. A
 * hand-off to another route is a new admission there, through that route's
 * own source.
 *
 * A selector, never authentication: code in the process can build an
 * exchange with any headers.
 *
 * @returns `undefined` for an exchange no route's source admitted
 */
export function sourceOf(exchange: {
  readonly headers: ExchangeHeaders;
}): string | undefined {
  const source = exchange.headers[HeadersKeys.SOURCE];
  return typeof source === "string" ? source : undefined;
}

/**
 * The durable-deferral view of an exchange: the id and signed token it would
 * defer as, and after a resume the payload that revived it.
 *
 * What `ex.deferral` reads, for library code that holds a plain
 * {@link Exchange}. Built per call rather than cached, because a resume
 * rewrites the headers it derives from; minting a token runs only if the
 * caller reads `token`.
 */
export function deferralOf(exchange: Exchange): DeferralAffordance {
  return deferralAffordance(
    getExchangeContext(exchange),
    exchange.headers,
    exchange.id,
    asideSequenceOf(exchange),
  );
}

/**
 * Internal state for exchanges.
 * Stored in WeakMap so it is not exposed on the public Exchange interface.
 *
 * @internal
 */
type ExchangeInternals = {
  context: CraftContext;
  route?: Route;
  /**
   * The sequence the next deferral in this run must use, set by an aside deferral
   * (`deferAside`). The aside stores the successor sequence on the record
   * it writes, as a `.defer()` deferral does, but the live exchange runs
   * on with its headers unchanged, so a later deferral in the same run would
   * derive the id the aside just took. Shared across rewraps like the
   * flags above.
   *
   * @internal
   */
  deferralSequence?: number;
  /**
   * Optional parser the runtime applies as a synthetic first pipeline step.
   * Set by `DefaultRoute` from the queue `Message.parse` when a source
   * adapter attaches one (see `CallableSource.handler` parse argument and
   * #187). The runtime clears this after running it so it does not run
   * twice.
   *
   * @internal
   */
  parse?: (raw: unknown) => unknown | Promise<unknown>;
  /**
   * The step each error was thrown by, for this exchange's run.
   *
   * Written by the pipeline executor's catch and read when an error handler
   * asks to park, which needs the position the failure came from. It lives on
   * internals because a nested resilience-segment run shares them with the
   * outer run, which is the one case the executor cannot answer from the step
   * it is holding.
   */
  failingSteps?: WeakMap<object, Step<Adapter>>;
  /**
   * How the synthetic parse step should handle a parse failure.
   * - `"fail"` / `"abort"`: throw `RC5016` so `route:exchange:failed` fires (and
   *   for `"abort"` the adapter rethrows out of subscribe).
   * - `"drop"`: emit `route:exchange:dropped` with `reason: "parse-failed"`,
   *   matching filter/validate drop semantics; the pipeline halts cleanly
   *   without invoking `.error()`. See #187.
   *
   * @internal
   */
  parseFailureMode?: OnParseError;
  /**
   * Optional input-schema validation deferred to run inside the synthetic
   * parse step. Used when a route has both `.input()` schemas and a
   * parsing source: validation must see the parsed body, not the raw
   * bytes. `DefaultRoute` populates this alongside `parse`. See #187.
   *
   * Returns the validated exchange (with body and/or headers updated)
   * so the parse step can thread the new immutable instance forward.
   *
   * @internal
   */
  applyValidation?: (exchange: Exchange) => Promise<Exchange>;
  /**
   * Route-scope cache key captured by the `cache-check` filter and
   * read back by the `cache-store` filter at the tail of the chain.
   * Lives on internals so the filters can be constructed once at
   * builder time (rather than per-`runPipeline` closures); each exchange
   * carries its own key via this slot. Unset when the route has no
   * `.cache()` configured. See `.standards/pre-from-filter-chain.md`.
   *
   * @internal
   */
  cacheKey?: string;
  /**
   * The timer of a split child, started when the engine first meets it in the
   * step loop, for the duration on its terminal event. On internals so it
   * survives `rewrap` and the aggregate can read it.
   *
   * @internal
   */
  elapsed?: () => number;
  /**
   * Set when an exchange is dropped (filter, choice halt / unmatched,
   * parse drop, input-validation drop, `outcome.drop()` directives; see
   * {@link emitExchangeDropped}). The runtime engine reads this
   * after `runPipeline` completes to skip `route:exchange:completed` emission.
   * Stored on internals so the flag survives `rewrap`: the engine
   * rewraps an exchange before each step (to update the operation
   * header), so an operation that calls `markDropped(exchange)` is
   * marking the rewrapped instance, but the engine's outer parameter
   * is the pre-rewrap original. Both share the same internals object
   * via {@link DefaultExchange.rewrap}'s `rewrapState`, so the flag is
   * visible from either reference.
   *
   * @internal
   */
  dropped?: boolean;
  /**
   * The schema the route's `.output({ body })` validation accepted this
   * exchange's body against. Stored on internals so it survives the `rewrap`
   * that carries the validated value, and so a request/reply adapter can tell
   * a body the route vouched for from one that reached it another way.
   *
   * The schema itself rather than a boolean: "some schema accepted this" is
   * not the question a downstream enforcer is asking. It wants to know
   * whether *its* contract was the one checked, so an exchange validated
   * elsewhere cannot walk past a different contract unexamined.
   *
   * Load-bearing beyond bookkeeping: validation replaces the body with the
   * schema's output, and a schema whose output type differs from its input
   * type rejects its own output, so anything downstream that re-runs the
   * same schema must know not to.
   *
   * @internal
   */
  outputValidatedAgainst?: StandardSchemaV1;
  /**
   * Set when the exchange deferred at a `.defer()`. Read after
   * `runPipeline` returns to skip `.output()` validation and
   * `route:exchange:completed`: execution one ends with the `Deferred`
   * acknowledgment as its body, which is deliberately NOT the route's
   * declared output, and its terminal event is `route:exchange:deferred`.
   *
   * On internals for the same reason as {@link ExchangeInternals.dropped}:
   * the flag is set on the exchange a step was handed (already rewrapped),
   * while the run that has to read it holds the pre-rewrap reference, and a
   * nested run (a route-scope retry / timeout / bulkhead segment) holds yet
   * another. All of them share one internals object.
   *
   * @internal
   */
  deferred?: boolean;
  /**
   * What a deferral record handed back for the `"this-step"` step about to
   * run again, set by the resume path. The step reads it through
   * `ctx.defer.revived` and the executor clears it when that step settles,
   * so a retried attempt still sees it while a later step, or a second
   * dispatch of the same one, starts fresh.
   *
   * On internals, not headers: it is for one step execution on this
   * process, and must not be serialized into the next deferral.
   *
   * @internal
   */
  revival?: DeferRevival;
  /**
   * The resume decision for the `step` hook that parked this exchange,
   * taken by the first step the revived run reaches. In-process only.
   *
   * @internal
   */
  stepHookResume?: { readonly hook: string; readonly input: unknown };
  /**
   * How a dropped or parked run ended, for the door that answers it. In this
   * process only: a second deferral must not carry the first one's answer.
   *
   * @internal
   */
  ending?: RunEnding;
  /**
   * The run this exchange was derived from, on a split child or a clone. A
   * retried route derives new ones each time, and they still belong to it.
   *
   * @internal
   */
  origin?: object;
};

/**
 * WeakMap storing internal state for exchanges.
 * Used to hide context and task tracking from external access.
 *
 * @internal
 */
export const EXCHANGE_INTERNALS = new WeakMap<Exchange, ExchangeInternals>();

/**
 * Get the CraftContext for an exchange, if it has internals.
 * Reads from symbol-keyed storage first (cross-instance safe), then WeakMap.
 *
 * @param exchange The exchange
 * @returns The context or undefined
 * @internal
 */
export function getExchangeContext(
  exchange: Exchange,
): CraftContext | undefined {
  return internalsOf(exchange)?.context;
}

/**
 * Whether an exchange is one a route is running, as opposed to an envelope
 * built outside any route (a client call, a tool dispatch, a tap's copy).
 *
 * @internal
 */
export function isRouteBound(exchange: Exchange): boolean {
  return internalsOf(exchange)?.route !== undefined;
}

/**
 * Resolve an exchange's internals: symbol-keyed slot first (which works
 * across duplicate copies of the package in one process), WeakMap second.
 *
 * One accessor rather than the lookup written out at each call site. The
 * two-step rule is load-bearing (a `rewrap` shares the internals object by
 * reference, which is what makes the dropped and deferred flags visible
 * from every derivation of one logical exchange), and a site that got it
 * wrong would silently read `undefined` and lose the flag.
 *
 * @internal
 */
export function internalsOf(exchange: Exchange): ExchangeInternals | undefined {
  return (
    (exchange as Exchange & { [INTERNALS_KEY]?: ExchangeInternals })[
      INTERNALS_KEY
    ] ?? EXCHANGE_INTERNALS.get(exchange)
  );
}

/**
 * Get the route for an exchange, if it has internals.
 * Reads from symbol-keyed storage first (cross-instance safe), then WeakMap.
 *
 * @param exchange The exchange
 * @returns The route or undefined
 * @internal
 */
export function getExchangeRoute(exchange: Exchange): Route | undefined {
  return internalsOf(exchange)?.route;
}

/**
 * The id of the route an exchange runs on: the route the framework attached,
 * or the route id header for an exchange built outside a route.
 *
 * @param exchange The exchange
 * @returns The route id
 * @internal
 */
export function routeIdOf(exchange: Exchange): string {
  return (
    getExchangeRoute(exchange)?.definition.id ??
    (exchange.headers[HeadersKeys.ROUTE_ID] as string)
  );
}

/**
 * Bind a route onto an exchange's internals. Symbol-key first (cross-instance
 * safe), WeakMap fallback -- the symmetric write half of {@link
 * getExchangeRoute}. Used wherever an exchange is constructed outside the
 * normal source path and must be made executor-ready (split children,
 * {@link cloneExchange}). The internals object is mutable post-construction
 * (the wrapper is frozen, the internals are not), so this is safe after the
 * exchange has been created.
 *
 * @internal
 */
export function setExchangeRoute(exchange: Exchange, route: Route): void {
  const internals = internalsOf(exchange);
  if (internals) internals.route = route;
}

/**
 * Record that `child` was derived within the run of `parent`; see
 * {@link runOf}.
 *
 * @internal
 */
export function setExchangeOrigin(child: Exchange, parent: Exchange): void {
  const internals = internalsOf(child);
  if (internals) internals.origin = runOf(parent);
}

/**
 * Attach what a revival hands the `"this-step"` step about to run again.
 *
 * @internal
 */
export function setRevival(exchange: Exchange, revival: DeferRevival): void {
  const internals = internalsOf(exchange);
  if (internals) internals.revival = revival;
}

/**
 * What a revival attached for the step about to run again, or `undefined`
 * on a first run. Reading does not consume it: the executor clears it when
 * the step settles, so a `.retry()` re-running a failed attempt still sees
 * it.
 *
 * @internal
 */
export function peekRevival(exchange: Exchange): DeferRevival | undefined {
  return internalsOf(exchange)?.revival;
}

/**
 * Drop the revival once the step it was for has settled. A thrown failure
 * leaves it in place so a retry of the attempt still resumes.
 *
 * @internal
 */
export function clearRevival(exchange: Exchange): void {
  const internals = internalsOf(exchange);
  if (internals) delete internals.revival;
}

/**
 * Hand a revived exchange the resume decision for the `step` hook that
 * parked it.
 *
 * @internal
 */
export function setStepHookResume(
  exchange: Exchange,
  resume: { readonly hook: string; readonly input: unknown },
): void {
  const internals = internalsOf(exchange);
  if (internals) internals.stepHookResume = resume;
}

/**
 * Take the resume decision a revival attached, once: the step the run
 * re-enters is the only one it is for.
 *
 * @internal
 */
export function takeStepHookResume(
  exchange: Exchange,
): { readonly hook: string; readonly input: unknown } | undefined {
  const internals = internalsOf(exchange);
  const resume = internals?.stepHookResume;
  if (internals && resume) delete internals.stepHookResume;
  return resume;
}

/**
 * Deep-clone an exchange for fan-out operations (the `tap` snapshot and
 * `multicast` paths). ONLY the body is deep-copied (`structuredClone`), so a
 * clone-side body mutation can never race the original. Headers are spread
 * SHALLOWLY: framework headers are immutable and safe to share by reference,
 * but object-valued user headers (e.g. `.header("x", { ... })`) remain shared
 * between the clone and the source -- mutating a nested header field is an
 * anti-pattern that is NOT isolated. The clone gets a fresh `routecraft.id`
 * (so logs and identity-aware tooling distinguish it), preserves the
 * correlation id so it stays traceable to the same logical request, and
 * records the original as its cause. It is attached to the lineage index
 * under the original's root, so an `event()` route recognises its events
 * while the original is in flight.
 *
 * When `route` is supplied it is bound onto the clone's internals so the
 * clone can run through the pipeline executor (multicast paths need this). It
 * is left unset by default so a detached snapshot (tap) stays route-less and
 * route-reading adapters see no binding, matching tap's isolation contract.
 *
 * @internal
 */
export function cloneExchange<T>(
  exchange: Exchange<T>,
  context: CraftContext,
  route?: Route,
): Exchange<T> {
  const clone = new DefaultExchange<T>(context, {
    body: structuredClone(exchange.body),
    headers: {
      ...exchange.headers,
      [HeadersKeys.ID]: runId(),
      // The fresh id above is what makes a clone distinguishable in logs,
      // but it would also point `ex.deferral` at a deferral that never
      // defers. Record which exchange this is a snapshot OF so a `.tap()`
      // notification can mint the resume token for the exchange that will.
      [DEFERRAL_OWNER_HEADER]:
        exchange.headers[DEFERRAL_OWNER_HEADER] ?? exchange.id,
      [HeadersKeys.CAUSATION_ID]: exchange.id,
    },
  });
  if (route) setExchangeRoute(clone, route);
  setExchangeOrigin(clone, exchange);
  lineageOf(context).attach(
    clone.id,
    route?.definition.id ?? (exchange.headers[HeadersKeys.ROUTE_ID] as string),
    exchange.id,
  );
  return clone;
}

/**
 * Mark an exchange as dropped. Idempotent. Drop sites that also emit
 * `route:exchange:dropped` go through {@link emitExchangeDropped}, which
 * wraps this; call this directly only when there is no emission to pair
 * with (e.g. the cache wrapper's loader-drop path, or marking ahead of an
 * earlier event that carries the exchange).
 *
 * The drop flag lives on the exchange's internals object (which is shared
 * by reference across `rewrap`) rather than a per-instance WeakSet, so a
 * filter that marks the rewrapped exchange the engine handed it remains
 * visible to the engine's final `isDropped` check on the outer parameter:
 * both reference the same internals.
 *
 * @internal
 */
export function markDropped(exchange: Exchange): void {
  const internals = internalsOf(exchange);
  if (internals) internals.dropped = true;
}

/** What a dropped or parked exchange tells the door beside its mark. */
export interface RunEnding {
  /** Why it was dropped, for operators. */
  readonly reason?: string;
  /** What the ending prescribed for the caller. */
  readonly answer?: EndingAnswer;
}

/**
 * Record how the exchange ended, for the door.
 *
 * @internal
 */
export function setEnding(exchange: Exchange, ending: RunEnding): void {
  const internals = internalsOf(exchange);
  if (internals) internals.ending = ending;
}

/**
 * What {@link setEnding} recorded, if anything.
 *
 * @internal
 */
export function endingOf(exchange: Exchange): RunEnding | undefined {
  return internalsOf(exchange)?.ending;
}

/**
 * The events a run can end with. Every run emits exactly one of them, so a
 * listener that counts or waits for endings subscribes to all five.
 *
 * @example
 * ```ts
 * for (const event of TERMINAL_EXCHANGE_EVENTS) {
 *   context.on(event, () => running.dec());
 * }
 * ```
 */
export const TERMINAL_EXCHANGE_EVENTS = [
  "route:exchange:completed",
  "route:exchange:dropped",
  "route:exchange:deferred",
  "route:exchange:refused",
  "route:exchange:failed",
] as const satisfies readonly EventName[];

/**
 * Emit `route:exchange:started` for an exchange. With its siblings and
 * {@link emitExchangeDropped}, the one way a lifecycle event is emitted: the
 * exchange is handed over beside the details, which is what `principal` and
 * the snapshot are built from, so no site can leave it out.
 *
 * @internal
 */
export function emitExchangeStarted(
  context: CraftContext | undefined,
  routeId: string,
  exchange: Exchange,
): void {
  context?.emit(
    "route:exchange:started",
    {
      routeId,
      exchangeId: exchange.id,
      correlationId: correlationOf(exchange),
    },
    exchange,
  );
}

/**
 * Emit `route:exchange:completed` for an exchange.
 *
 * @param exchange - The exchange that ran, whose id the event names
 * @param ended - The exchange as the pipeline left it, when that is another
 *   one (a join's output): its correlation id, which a `.correlate()` may
 *   have re-stamped, and what the snapshot is copied from
 *
 * @internal
 */
export function emitExchangeCompleted(
  context: CraftContext | undefined,
  routeId: string,
  exchange: Exchange,
  duration: number,
  ended: Exchange = exchange,
): void {
  context?.emit(
    "route:exchange:completed",
    {
      routeId,
      exchangeId: exchange.id,
      correlationId: correlationOf(ended),
      duration,
    },
    ended,
  );
}

/**
 * Emit `route:exchange:failed` for an exchange.
 *
 * @param ended - See {@link emitExchangeCompleted}
 *
 * @internal
 */
export function emitExchangeFailed(
  context: CraftContext | undefined,
  routeId: string,
  exchange: Exchange,
  duration: number,
  error: unknown,
  failedChildren?: readonly string[],
  ended: Exchange = exchange,
): void {
  context?.emit(
    "route:exchange:failed",
    {
      routeId,
      exchangeId: exchange.id,
      correlationId: correlationOf(ended),
      duration,
      error,
      ...(failedChildren ? { failedChildren } : {}),
    },
    ended,
  );
}

/**
 * Emit `route:exchange:refused`: the exchange's own route refused its caller.
 *
 * @param ended - See {@link emitExchangeCompleted}
 *
 * @internal
 */
export function emitExchangeRefused(
  context: CraftContext | undefined,
  routeId: string,
  exchange: Exchange,
  duration: number,
  error: unknown,
  ended: Exchange = exchange,
): void {
  context?.emit(
    "route:exchange:refused",
    {
      routeId,
      exchangeId: exchange.id,
      correlationId: correlationOf(ended),
      duration,
      error,
    },
    ended,
  );
}

function correlationOf(exchange: Exchange): string {
  return exchange.headers[HeadersKeys.CORRELATION_ID] as string;
}

/**
 * Drop an exchange: mark it dropped, then emit `route:exchange:dropped`.
 *
 * This is the single sanctioned way to drop an exchange from a step or
 * pipeline site. The runtime engine reads the flag after `runPipeline` to skip
 * `route:exchange:completed` (see `pipeline/executor.ts`). The mark is
 * unconditional ({@link markDropped} is idempotent); the emission is
 * skipped when no context is bound, which keeps the drop flag correct
 * for synthetic exchanges in unit tests.
 *
 * Sites that emit additional events before the drop (`route:step:completed`,
 * `route:step:failed`, `operation:choice:unmatched`, error-handler events)
 * keep those emissions local and call this helper last, so
 * `route:exchange:dropped` stays the final event for the exchange.
 *
 * @internal
 */
export function emitExchangeDropped(
  context: CraftContext | undefined,
  details: {
    routeId: string;
    correlationId: string;
    reason: string;
    exchange: Exchange;
    /** See {@link emitExchangeCompleted}. */
    ended?: Exchange;
    /** What an `outcome.drop()` prescribed for the caller. */
    answer?: EndingAnswer | undefined;
  },
): void {
  const { routeId, correlationId, reason, exchange, answer } = details;
  markDropped(exchange);
  setEnding(exchange, { reason, ...(answer !== undefined ? { answer } : {}) });
  context?.emit(
    "route:exchange:dropped",
    {
      routeId,
      exchangeId: exchange.id,
      correlationId,
      reason,
    },
    details.ended ?? exchange,
  );
}

/**
 * Record the schema the route's declared output validation accepted this
 * exchange's body against. Idempotent. Called by `applyOutputValidation` only.
 *
 * @internal
 */
export function markOutputValidated(
  exchange: Exchange,
  schema: StandardSchemaV1,
): void {
  const internals = internalsOf(exchange);
  if (internals) internals.outputValidatedAgainst = schema;
}

/**
 * Returns true if the route's `.output({ body })` validation accepted this
 * exchange's body against `schema` specifically.
 *
 * A request/reply source adapter that enforces the same schema at its own
 * protocol boundary reads this to avoid validating twice. The second run is
 * not merely redundant: validation replaces the body with the schema's
 * output value, so a schema that transforms (`z.string().transform(...)`,
 * `.pipe()`) rejects the very value it just produced.
 *
 * The schema is compared by identity, so an exchange validated against some
 * other contract does not count as validated against this one.
 *
 * @param exchange - The exchange to test, or any rewrap of it
 * @param schema - The schema the caller is about to enforce
 * @returns Whether the route already validated this body against that schema
 */
export function wasOutputValidated(
  exchange: Exchange,
  schema: StandardSchemaV1,
): boolean {
  return internalsOf(exchange)?.outputValidatedAgainst === schema;
}

/**
 * Mark an exchange as deferred at a `.defer()`. Idempotent. Called by the
 * executor once the deferral is durably stored, never before: the flag
 * suppresses the exchange's completion accounting, so setting it for a deferral
 * that then failed to write would lose the exchange from every ledger.
 *
 * @internal
 */
export function markDeferred(exchange: Exchange): void {
  const internals = internalsOf(exchange);
  if (internals) internals.deferred = true;
}

/**
 * Record the sequence the next deferral in this run must use, after an aside
 * deferral took the current one. See `ExchangeInternals.deferralSequence`.
 *
 * @internal
 */
export function noteAsideSequence(exchange: Exchange, next: number): void {
  const internals = internalsOf(exchange);
  if (internals) internals.deferralSequence = next;
}

/**
 * The sequence an aside deferral in this run advanced to, or `undefined` when
 * none did and the header is the whole truth.
 *
 * @internal
 */
export function asideSequenceOf(exchange: Exchange): number | undefined {
  return internalsOf(exchange)?.deferralSequence;
}

/**
 * Returns true if the exchange (or any rewrap of it sharing the same
 * internals) deferred at a `.defer()` during this run.
 *
 * @internal
 */
export function isDeferredRun(exchange: Exchange): boolean {
  return internalsOf(exchange)?.deferred === true;
}

/**
 * Returns true if the exchange (or any rewrap of it sharing the same
 * internals) has been marked as dropped.
 *
 * A request/reply source adapter reads this to tell "the route declined
 * this request" apart from "the route produced this result": a dropped
 * exchange resolves with the body it came in with, so an adapter that does
 * not check hands the caller its own request back as if it were an answer.
 * `CraftClient.sendDirect` and the route-scope `forward` both raise RC5031
 * on it; an adapter outside core translates it into whatever its protocol
 * uses to decline.
 *
 * @param exchange - The exchange to test, or any rewrap of it
 * @returns Whether the exchange was dropped rather than completed
 */
export function isDropped(exchange: Exchange): boolean {
  return internalsOf(exchange)?.dropped === true;
}

/**
 * Keep the running timer of a split child; {@link elapsedOf} reads it.
 *
 * @internal
 */
export function setElapsedTimer(
  exchange: Exchange,
  elapsed: () => number,
): void {
  const internals = internalsOf(exchange);
  if (internals) internals.elapsed = elapsed;
}

/**
 * The open splits an exchange is inside of, outermost first.
 *
 * @internal
 */
export function splitHierarchyOf(exchange: Exchange): readonly string[] {
  return (
    (exchange.headers[HeadersKeys.SPLIT_HIERARCHY] as string[] | undefined) ??
    []
  );
}

/**
 * The split group an exchange is a child of: the innermost open split.
 *
 * @internal
 */
export function splitGroupOf(exchange: Exchange): string | undefined {
  return splitHierarchyOf(exchange).at(-1);
}

/**
 * Milliseconds since a split child started, for its terminal event.
 *
 * @internal
 */
export function elapsedOf(exchange: Exchange): number | undefined {
  return internalsOf(exchange)?.elapsed?.();
}

/**
 * Internal options accepted by {@link DefaultExchange}'s constructor.
 * The constructor freezes whatever it produces; callers can supply either a
 * `Readonly<...>` headers object (e.g. from another exchange) or a plain
 * literal.
 *
 * `id` and `principal` are NOT options here: they live inside `headers`
 * (`headers["routecraft.id"]` and `headers["routecraft.auth.principal"]`).
 * Callers that want to control them set the corresponding header keys when
 * building `headers`.
 *
 * @internal
 */
type DefaultExchangeOptions<T> = {
  body?: T;
  headers?: ExchangeHeaders;
};

/**
 * Internal payload used by {@link DefaultExchange.rewrap} to thread state
 * from the previous exchange into the new instance without going through
 * the public constructor's default-injection / fresh-logger paths.
 *
 * - `internals` is shared by reference so any post-construction write
 *   (route binding, child timer, parse hooks) is visible on every
 *   rewrap of the same logical exchange.
 * - `logger` is reused because its child bindings (contextId, route,
 *   correlationId, exchangeId) are unchanged across `rewrap` (rewrap
 *   preserves `id`). Pre-populating the lazy `#logger` slot avoids
 *   rebuilding the same child on every rewrap of a long pipeline.
 * - `headers` are the new exchange's, checked and frozen already, so the
 *   constructor takes them over instead of copying the supplied ones.
 *
 * @internal
 */
type RewrapState = {
  readonly internals: ExchangeInternals;
  readonly logger: Logger | undefined;
  readonly headers?: ExchangeHeaders;
};

/**
 * Module-private hand-off slot for the rewrap fast path. `rewrap` writes
 * the previous exchange's state here immediately before calling the
 * constructor, which consumes (and clears) it as its first action; the
 * construction is synchronous, so nothing can interleave. Threading the
 * state through a slot instead of a constructor parameter keeps the
 * exported constructor surface at `(context, options?)`: no internal type
 * appears in the published declarations and external code has no way to
 * supply rewrap state.
 */
let pendingRewrap: RewrapState | undefined;

/**
 * Freeze a header object the framework owns, and the values in it a caller
 * could still change by reference. Works in place.
 *
 * Arrays and a plain principal are copied before they are frozen, so the
 * caller's own object stays as it was. Other objects are the caller's payload
 * and are left alone, as `body` is, and a principal's nested claims are not
 * frozen.
 *
 * This is only a defence against changes. Trust in a principal comes solely
 * from the private WeakSet in `auth/authentic.ts`, which a copy made here
 * does not carry; authentic principals arrive frozen already.
 */
function freezeHeaders(headers: Record<string, HeaderValue>): ExchangeHeaders {
  for (const key in headers) {
    const value = headers[key];
    if (Array.isArray(value) && !Object.isFrozen(value)) {
      headers[key] = Object.freeze([...value]);
    }
  }
  const principal = headers[HeadersKeys.AUTH_PRINCIPAL];
  if (
    principal !== undefined &&
    typeof principal === "object" &&
    principal !== null &&
    !Object.isFrozen(principal)
  ) {
    headers[HeadersKeys.AUTH_PRINCIPAL] = Object.freeze({
      ...(principal as Principal),
    });
  }
  return Object.freeze(headers);
}

/**
 * A frozen copy of the headers a caller supplied, with each required one it
 * left out filled in. The supplied headers come first, so an explicit
 * `undefined` never leaves a required header missing.
 */
function ownedHeaders(supplied: ExchangeHeaders | undefined): ExchangeHeaders {
  return freezeHeaders({
    ...supplied,
    [HeadersKeys.ID]: supplied?.[HeadersKeys.ID] ?? runId(),
    [HeadersKeys.ROUTE_ID]: supplied?.[HeadersKeys.ROUTE_ID] ?? randomUUID(),
    [HeadersKeys.OPERATION]:
      supplied?.[HeadersKeys.OPERATION] ?? OperationType.FROM,
    [HeadersKeys.CORRELATION_ID]:
      supplied?.[HeadersKeys.CORRELATION_ID] ?? runId(),
  });
}

/**
 * Default implementation of the Exchange interface.
 *
 * The implementation stores exactly two fields, `body` and `headers`.
 * Everything else surfaced on the public `Exchange<T>` API (`id`,
 * `principal`, `logger`) is exposed through getters that derive from
 * `headers` plus runtime services. This keeps the serialization surface
 * for halt/continue narrow (just `{ body, headers }`) and removes the
 * "special field" precedent for cross-cutting concerns.
 *
 * Instances are immutable: the constructor freezes the wrapper and headers
 * (and any non-primitive header values, defensively). Body is left
 * unfrozen so user payloads of any shape can flow through; the framework
 * does not mutate it.
 *
 * @template T The type of data in the body
 *
 * @example
 * ```typescript
 * // Create a simple exchange with a string body
 * const exchange = new DefaultExchange<string>(context, {
 *   body: "Hello, World!"
 * });
 *
 * // Access exchange properties
 * console.log(exchange.id);        // Unique UUID (read from headers["routecraft.id"])
 * console.log(exchange.body);      // "Hello, World!"
 * console.log(exchange.headers);   // Headers object with standard fields
 * ```
 */
export class DefaultExchange<T = unknown> implements Exchange<T> {
  /** Headers containing metadata, including the exchange id and (when set) the authenticated principal. */
  readonly headers: ExchangeHeaders;

  /** The data being processed */
  readonly body: T;

  /**
   * Lazily-built child logger. Filled on first access by the `logger`
   * getter, or pre-populated by `rewrap` so a long pipeline reuses the
   * parent exchange's child instead of rebuilding it on every step.
   *
   * Private fields are stored in a hidden internal slot, not as own
   * properties, so writes to `#logger` are unaffected by `Object.freeze(this)`.
   */
  #logger: Logger | undefined;

  /**
   * Create a new exchange.
   *
   * @param context The CraftContext this exchange belongs to
   * @param options Optional configuration for the exchange. Set the exchange
   *   id by including `headers["routecraft.id"]`; set the principal by
   *   including `headers["routecraft.auth.principal"]`. Both default to
   *   sensible runtime values when omitted (id: a time-ordered UUID).
   */
  constructor(context: CraftContext, options?: DefaultExchangeOptions<T>) {
    // Consume the rewrap hand-off slot first so it can never leak into a
    // later construction (including when this constructor throws). When
    // {@link DefaultExchange.rewrap} is building a derived instance, the
    // slot threads the previous exchange's internals and logger through so
    // they are genuinely shared (not just copied) and the constructor
    // skips `logger.child(...)` work the rewrap path would otherwise
    // repeat. The slot is module-private, so this path is unreachable
    // from outside the framework.
    const rewrapState = pendingRewrap;
    pendingRewrap = undefined;
    this.headers = rewrapState?.headers ?? ownedHeaders(options?.headers);
    // Honour an explicit `body: undefined` from the caller (e.g. a
    // transform that intentionally returns undefined for a missing JSON
    // path). Only fall back to `{}` when the caller did not pass a body
    // key at all.
    this.body = options && "body" in options ? (options.body as T) : ({} as T);

    // Internals live BEFORE the wrapper is frozen because freeze prevents
    // adding new own properties; symbol-keyed `[INTERNALS_KEY]` must be
    // attached now. The internals OBJECT itself stays mutable (split.ts
    // sets `internals.route` after construction; that mutates the object,
    // not the exchange). When `rewrapState` is supplied, the previous
    // exchange's internals object is reused by reference so any post-
    // construction writes (route binding, child timer, parse hooks)
    // are visible on every rewrap of the same logical exchange.
    const internals: ExchangeInternals = rewrapState?.internals ?? { context };
    setInternals(this, INTERNALS_KEY, internals);
    setBrand(this, BRAND.Exchange);
    // Pre-populate the lazy logger slot when rewrapping. The child
    // bindings (contextId, route, correlationId, exchangeId) are
    // unchanged because rewrap preserves id, so the parent's logger
    // stays correctly scoped. Fresh exchanges leave `#logger` undefined
    // so the first read of `.logger` builds the child on demand.
    if (rewrapState?.logger) {
      this.#logger = rewrapState.logger;
    }

    // Freeze the wrapper itself last so own properties (including the
    // symbol-keyed internals slot and the brand) are sealed against
    // reassignment. Mutating user code via `as any` casts now produces a
    // TypeError in strict mode, which the package runs in. Private fields
    // (`#logger`) live in a hidden internal slot and are unaffected by
    // freeze, so the lazy-build path keeps working post-freeze.
    Object.freeze(this);
  }

  /**
   * Unique identifier for this exchange. Reads from
   * `headers["routecraft.id"]` so the id travels with the serializable
   * state and survives halt/continue.
   */
  get id(): string {
    return this.headers[HeadersKeys.ID] as string;
  }

  /**
   * A child of the context's logger scoped to this exchange. Built lazily; rebuilt on a rehydrated exchange because the
   * logger is not part of the serializable state.
   */
  get logger(): Logger {
    if (this.#logger === undefined) {
      const context = getExchangeContext(this);
      this.#logger =
        context !== undefined
          ? context.logger.child(scopeBindings(this))
          : defaultLogger();
    }
    return this.#logger;
  }

  /**
   * Construct a new {@link DefaultExchange} that combines internals from a
   * previous exchange (context, route binding, parse hooks) with field
   * overrides from a partial. Used by the engine to normalise plain
   * objects user code returns from `.process()` (or any `with*`-style
   * spread) back into proper instances without losing the framework's
   * back-channel state.
   *
   * - `headers` defaults to `prev.headers`. Identity (`routecraft.id`) is
   *   forced to `prev.id` so it survives a caller-supplied headers object
   *   that came from a different exchange. Cross-cutting concerns
   *   (`routecraft.auth.principal`, future tracing/tenancy keys) flow
   *   through naturally because they live in the same headers bag.
   * - `body` defaults to `prev.body`.
   *
   * Identity-changing operations (split, aggregate restoring a parent)
   * construct a new `DefaultExchange` directly with fresh headers rather
   * than calling `rewrap`.
   *
   * @internal
   */
  static rewrap<T>(
    prev: Exchange,
    partial: {
      readonly body?: T;
      readonly headers?: ExchangeHeaders;
    } = {},
  ): DefaultExchange<T> {
    const prevInternals = internalsOf(prev);
    const context = prevInternals?.context;
    if (!context) {
      throw new Error(
        "DefaultExchange.rewrap: previous exchange has no context binding; " +
          "cannot construct a derived exchange. This usually means an " +
          "adapter constructed an Exchange-shaped plain object outside the " +
          "framework. Use `new DefaultExchange(context, { ... })` instead.",
      );
    }

    // Force prev's id into the new headers so a caller-supplied `headers`
    // object that came from a foreign exchange (e.g. user code returning
    // `{ ...someOtherExchange, body: x }` from `.process()`) does not
    // silently change the exchange identity mid-route. Identity is owned
    // by the framework and is preserved across rewraps. Identity-changing
    // operations (split, aggregate-restore-parent) construct a new
    // `DefaultExchange` directly rather than going through `rewrap`.
    //
    // The source marker is forced the same way: hooks select by it, so a
    // step that returns its own headers (`.process()`, an `.enrich()` or
    // `.aggregate()` aggregator) must not be able to rename the source.
    //
    // For body, use `'body' in partial` so an explicit `body: undefined`
    // (e.g. `transform(() => undefined)` or `json({ path: missingKey })`)
    // sets the new body to undefined rather than inheriting prev's.
    //
    // Internals are shared by reference (not copied) via `rewrapState` so a
    // post-construction write on either prev or next is visible on the
    // other. The logger goes along too, so every line of a run names the
    // route, journey and caller it started with.
    const body = ("body" in partial ? partial.body : prev.body) as T;
    if (partial.headers === undefined && prev instanceof DefaultExchange) {
      pendingRewrap = {
        internals: prevInternals,
        logger: DefaultExchange.#loggerOf(prev),
        headers: prev.headers,
      };
      return new DefaultExchange<T>(context, { body });
    }
    const baseHeaders = partial.headers ?? prev.headers;
    const prevSource = prev.headers[HeadersKeys.SOURCE];
    const prevTags = prev.headers[HeadersKeys.TAGS];
    const tagsKept = keepsTags(prevTags, baseHeaders[HeadersKeys.TAGS]);
    let newHeaders = baseHeaders;
    if (
      baseHeaders[HeadersKeys.ID] !== prev.id ||
      baseHeaders[HeadersKeys.SOURCE] !== prevSource ||
      !tagsKept
    ) {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars -- destructure to omit
      const { [HeadersKeys.SOURCE]: _source, ...rest } = baseHeaders;
      newHeaders = {
        ...rest,
        [HeadersKeys.ID]: prev.id,
        ...(prevSource === undefined
          ? {}
          : { [HeadersKeys.SOURCE]: prevSource }),
        ...(tagsKept ? {} : { [HeadersKeys.TAGS]: prevTags }),
      };
    }
    // Built now: the new headers may name another route, journey or caller.
    pendingRewrap = { internals: prevInternals, logger: prev.logger };
    return new DefaultExchange<T>(context, { headers: newHeaders, body });
  }

  /**
   * The same exchange, stamped with the step that is about to run.
   *
   * @internal
   */
  static atOperation<T>(prev: Exchange<T>, operation: string): Exchange<T> {
    const headers = { ...prev.headers, [HeadersKeys.OPERATION]: operation };
    const internals = internalsOf(prev);
    if (internals === undefined || !(prev instanceof DefaultExchange)) {
      return DefaultExchange.rewrap<T>(prev, { headers });
    }
    pendingRewrap = {
      internals,
      logger: DefaultExchange.#loggerOf(prev),
      headers: Object.freeze(headers),
    };
    return new DefaultExchange<T>(internals.context, { body: prev.body });
  }

  /**
   * An exchange over headers the framework built for it, which it takes over
   * instead of copying. The caller supplies every required header.
   *
   * @internal
   */
  static fromOwnedHeaders<T>(
    context: CraftContext,
    headers: Record<string, HeaderValue>,
    body: T,
  ): DefaultExchange<T> {
    pendingRewrap = {
      internals: { context },
      logger: undefined,
      headers: freezeHeaders(headers),
    };
    return new DefaultExchange<T>(context, { body });
  }

  /** The logger an exchange already built, so handing it on builds none. */
  static #loggerOf(exchange: Exchange): Logger | undefined {
    return exchange instanceof DefaultExchange && #logger in exchange
      ? exchange.#logger
      : exchange.logger;
  }
}

/**
 * The same exchange under new correlation or causation ids, with a logger
 * rebound to them.
 *
 * A {@link DefaultExchange.rewrap} reuses the previous logger because its
 * bindings never change across one; `.correlate()` is the one step that
 * changes them, so it builds the next exchange here, sharing internals as a
 * rewrap does but leaving the logger to be rebuilt on first use.
 *
 * @param prev - The exchange to re-stamp
 * @param headers - Its headers with the new ids
 * @internal
 */
export function restampExchange<T>(
  prev: Exchange<T>,
  headers: ExchangeHeaders,
): DefaultExchange<T> {
  const internals = internalsOf(prev);
  if (!internals) {
    throw new Error(
      "restampExchange: the exchange has no context binding; cannot re-stamp it.",
    );
  }
  pendingRewrap = { internals, logger: undefined };
  return new DefaultExchange<T>(internals.context, {
    headers: { ...headers, [HeadersKeys.ID]: prev.id },
    body: prev.body,
  });
}

/**
 * The tags `.tag()` after `.from()` added to this exchange, in the order
 * they were added; empty when none did. The route's own tags are on its
 * definition, and hooks see both, as `info.tags` and `info.exchangeTags`.
 *
 * @param exchange - The exchange to read
 * @returns The exchange's tags
 */
export function exchangeTagsOf(exchange: Exchange): readonly string[] {
  const tags = exchange.headers[HeadersKeys.TAGS];
  return Array.isArray(tags) ? (tags as readonly string[]) : [];
}

/**
 * `held` followed by each tag of `added` it does not hold yet, in order;
 * `held` itself when nothing is new.
 *
 * @internal
 */
export function mergeTags(
  held: readonly string[],
  added: readonly string[],
): readonly string[] {
  const fresh = added.filter(
    (tag, i) => !held.includes(tag) && added.indexOf(tag) === i,
  );
  return fresh.length === 0 ? held : [...held, ...fresh];
}

/** Whether `next` still holds every tag of `held`, in the same order. */
function keepsTags(held: unknown, next: unknown): boolean {
  if (!Array.isArray(held)) return true;
  if (!Array.isArray(next) || next.length < held.length) return false;
  return held.every((tag, i) => next[i] === tag);
}
