import { createHash, randomUUID } from "node:crypto";
import { type Duration, parseDuration } from "../shared/duration.ts";
import {
  type Exchange,
  DefaultExchange,
  emitExchangeDropped,
  endingOf,
  getExchangeContext,
  isDropped,
  markDropped,
  principalOf,
  HeadersKeys,
} from "../exchange.ts";
import { refusalFor } from "../kernel/hooks.ts";
import { wrapperEventScope } from "./event-scope.ts";
import { rcError } from "../error.ts";
import { isRoutecraftError } from "../brand.ts";
import { isThenable } from "../shared/thenable.ts";
import { hashExchangeBody } from "./hash-body.ts";
import { principalIdentity } from "./principal-identity.ts";
import type {
  Adapter,
  EventDetailsMap,
  EventName,
  Step,
  StepContext,
  StepOutcome,
} from "../types.ts";
import type { RouteDefinition } from "../route.ts";
import { WrapperStep, type RequiredPosition } from "./wrapper.ts";
import type {
  Identity,
  InferredNode,
} from "../kernel/continuation/identity.ts";
import { nestedStepsOf } from "../kernel/continuation/sites.ts";
import { describeSteps } from "../kernel/continuation/identity.ts";
import type { CacheProvider } from "./cache-provider.ts";
import { CACHE_STORE } from "../kernel/positions.ts";
import type { PositionScope } from "../kernel/positions.ts";
import type { PortLookup } from "../kernel/port.ts";

/**
 * Options for `.cache()`, at route scope (before `.from()`) and step scope
 * (after `.from()`).
 *
 * @template Current Body type entering the cached route or step.
 */
export interface CacheOptions<Current = unknown> {
  /**
   * Derive the cache key from the exchange. The returned string is the
   * identity used by the provider's `get` / `set`.
   *
   * When omitted, the key is a SHA-256 over the route id (plus, at step
   * scope, the cache's site, and at route scope, the identity digest of the
   * cached pipeline: see `CacheKeyScope`), the principal's
   * `issuer` and `subject` plus those of every `actor` hop when the
   * exchange carries one, and a SHA-256 of `JSON.stringify(body)`. Two routes, two cached steps, or two
   * callers therefore never share an entry by accident. The route id is
   * part of the key, so give the route an `.id()`: an unnamed route gets
   * a fresh id on every start, and its entries in an external provider
   * stop matching after a restart.
   *
   * The default needs a body. An exchange whose body is `undefined` (a
   * bodiless `http()` GET, whose input lives in the
   * `routecraft.http.params` / `routecraft.http.query` headers) fails
   * with `RC5029`, as does a body `JSON.stringify` cannot represent
   * (a top-level function or symbol, a circular reference, a `BigInt`).
   * Nested functions and symbols are silently dropped by `JSON.stringify`,
   * so bodies differing only there share a key. Supply `key` for those. A
   * `null` body is keyable.
   *
   * A custom `key` is used VERBATIM: nothing is added to it. Every route
   * and step on the same provider shares entries for equal keys, and so
   * does every caller, so put the route (`ex.headers[HeadersKeys.ROUTE_ID]`)
   * and the caller's identity (`principalOf(ex)?.issuer` and `subject`)
   * in the key, and drop the principal only when every caller sees the same
   * answer. On a route that admits delegation, add the current actor
   * (`principalOf(ex)?.actor?.issuer` and `subject`) as well, or two
   * delegates acting for the same subject share entries.
   *
   * Performance: the default hashes a JSON serialisation of the body on
   * every exchange. For hot paths or large bodies (file contents, large
   * payloads), supply a `key` that returns a stable identifier already
   * to hand (an id field, a content hash in a header, a tuple of the
   * relevant fields) to avoid re-serialising and re-hashing.
   */
  key?: (exchange: Exchange<Current>) => string;
  /**
   * Time to live. After expiry, the next execution with the same key
   * recomputes the value. When omitted, the provider's default applies
   * (the bundled in-memory provider keeps entries until LRU eviction).
   */
  ttl?: Duration;
  /**
   * Cache backend. Defaults to the application's own in-memory provider,
   * one per context kept by the default `routecraft.cache` plugin, so two applications
   * in one process never share entries by accident. Pass
   * a custom provider (Redis, multi-tier, file-backed, etc.) by
   * constructing an implementation of {@link CacheProvider} and
   * handing it in here.
   */
  provider?: CacheProvider;
  /**
   * Decide per exchange whether the cache takes part at all. Evaluated
   * before the key is derived; a `false` skips both the read and the write
   * for this exchange, with a `route:cache:bypassed` event in place of a
   * hit or a miss, and the route or step runs as if no cache were declared.
   *
   * For the cases a key cannot express: an operation that is only sometimes
   * safe to cache (a lookup, but not with `force: true`; a proxied remote
   * tool whose annotations say read-only, but not the writing tools beside
   * it under the same route), or a caller who must always see a fresh
   * answer. The condition decides synchronously: one that throws, or
   * returns a promise, fails the exchange with `RC5069`, while a
   * `RoutecraftError` it throws on purpose keeps its own code, as one a
   * `key` throws does.
   */
  when?: (exchange: Exchange<Current>) => boolean;
}

/**
 * Where a cache sits, which the default key namespaces its entries by.
 *
 * `site` is the JSON of `[index, stackIndex, digest]`: the step's
 * pre-order index in the route's step tree, the cache's index in that
 * step's full wrapper stack, and the identity digest of everything the
 * cache wraps (the wrappers below it and the innermost step). It derives
 * from the route definition alone,
 * so every process running the same route source computes the same site
 * and shares entries in an external provider. Moving a step, reordering
 * its wrappers, or changing its definition or the options of a wrapper
 * below the cache (an `.error()` handler, a `.retry()` policy) changes the
 * site, so those edits cause misses rather than replays of entries the old
 * definition produced.
 *
 * Wrappers above the cache contribute their count (through `stackIndex`)
 * but not their options: they run outside the cached computation and none
 * rewrites the exchange it passes inward, so they cannot change what is
 * stored for a key. The digest does not cover what a callable closes
 * over or config read at run time; put those in an explicit key when they
 * change the output.
 *
 * At route scope there is no site; `pipeline` is the
 * digest (`stepsDigest`) of every step a hit skips, nested branches
 * and wrapper options included, so editing any of them misses rather than
 * replaying what the old pipeline produced. The route's `.input()` and
 * `.output()` schemas stay out: input validation runs before the cache
 * check (its result is the body the key hashes) and output validation runs
 * after the pipeline on a hit as on a miss, so neither shapes a stored
 * entry.
 *
 * @internal
 */
export type CacheKeyScope =
  | {
      readonly kind: "route";
      readonly routeId: string;
      readonly pipeline: string;
    }
  | { readonly kind: "step"; readonly routeId: string; readonly site: string };

/**
 * {@link CacheOptions} with every field populated, defaults filled in: what
 * the cache runs with, at route scope and at step scope alike.
 */
export interface ResolvedCacheOptions<Current = unknown> {
  key: (exchange: Exchange<Current>, scope: CacheKeyScope) => string;
  /** No custom `key` was supplied, so `key` is {@link defaultCacheKey}. */
  usesDefaultKey: boolean;
  ttl: number | undefined;
  /** The per-exchange condition, or `undefined` when the cache always takes part. */
  when: ((exchange: Exchange<Current>) => boolean) | undefined;
  /**
   * The provider the call site supplied, or `undefined` when it supplied
   * none: the cache then runs against the application's `CACHE_STORE`.
   */
  provider: CacheProvider | undefined;
}

/**
 * {@link ResolvedCacheOptions} with the provider settled: what a cache
 * position runs with.
 */
export interface BoundCacheOptions<
  Current = unknown,
> extends ResolvedCacheOptions<Current> {
  provider: CacheProvider;
}

/** One run of a step-scope cache: the derived key, and the wrapped step to run on a miss. */
interface CacheRun extends PositionScope {
  readonly exchange: Exchange;
  readonly key: string;
  attempt(): Promise<StepOutcome>;
  emit<K extends EventName>(event: K, details: EventDetailsMap[K]): void;
}

interface CacheStep {
  run(run: CacheRun): Promise<StepOutcome>;
}

const CACHE_PROVIDER_MEMBERS = [
  "get",
  "set",
  "delete",
  "has",
  "getOrCompute",
] as const satisfies ReadonlyArray<keyof CacheProvider>;

/**
 * Settle the store a cache runs against: the call site's own `provider`,
 * else the application's `CACHE_STORE`. There is no third store: a cache
 * that names none, in an application that provides none, is refused rather
 * than served from one nobody configured.
 *
 * @param uses - The site, for the refusal: `Route "orders" uses .cache()`
 * @throws RC1111 when no store is provided, or the installed one is not a cache provider
 * @internal
 */
export function bindCacheStore<Current = unknown>(
  options: ResolvedCacheOptions<Current>,
  lookup: PortLookup | undefined,
  uses: string,
): BoundCacheOptions<Current> {
  if (options.provider) return options as BoundCacheOptions<Current>;
  const installed = lookup?.lookup(CACHE_STORE);
  if (installed === undefined) {
    throw rcError("RC1111", undefined, {
      message: `${uses}, and ${lookup === undefined ? "the exchange belongs to no application" : `no installed plugin provides "${CACHE_STORE.name}"`}. The default routecraft.cache plugin provides it; otherwise pass .cache({ provider }).`,
    });
  }
  const missing = CACHE_PROVIDER_MEMBERS.filter(
    (member) => typeof installed[member] !== "function",
  );
  if (missing.length > 0) {
    const by = lookup?.providerOf?.(CACHE_STORE);
    throw rcError("RC1111", undefined, {
      message: `${uses}, which keeps its entries in "${CACHE_STORE.name}", and its provider${by === undefined ? "" : ` (plugin "${by}")`} is not a cache provider: it has no ${missing.map((member) => `${member}()`).join(", ")}.`,
    });
  }
  return { ...options, provider: installed };
}

/**
 * Resolve a user-supplied {@link CacheOptions} into a fully populated
 * {@link ResolvedCacheOptions}, filling defaults: {@link defaultCacheKey}
 * for `key` and no TTL. A custom `key` ignores the scope. The provider is
 * left as supplied; {@link bindCacheStore} settles it.
 *
 * @internal
 */
export function resolveCacheOptions<Current = unknown>(
  options: CacheOptions<Current> = {},
): ResolvedCacheOptions<Current> {
  const custom = options.key;
  return {
    key: custom ? (exchange) => custom(exchange) : defaultCacheKey,
    usesDefaultKey: custom === undefined,
    ttl:
      options.ttl === undefined
        ? undefined
        : parseDuration(options.ttl, "cache({ ttl })"),
    when: options.when,
    provider: options.provider,
  };
}

/** Where a cache sits, as its events name it. */
export interface CacheEventScope {
  routeId: string;
  exchangeId: string;
  correlationId: string;
  stepLabel: string;
  scope: "route" | "step";
}

/** The two cache events `when` decides between, with their payloads. */
type CacheConditionEmit = (
  ...args:
    | ["route:cache:bypassed", CacheEventScope]
    | ["route:cache:failed", CacheEventScope & { phase: "when"; error: string }]
) => void;

/**
 * Whether a cache with `when` sits this exchange out, emitting
 * `route:cache:bypassed` when it does. The condition decides synchronously,
 * so a promise is refused rather than read as truthy: a `when` that throws
 * or returns one is the author's bug, reported as `RC5069` with the site
 * named and `route:cache:failed` in phase `when`.
 *
 * @internal
 */
export function cacheBypassed(
  options: Pick<ResolvedCacheOptions, "when">,
  exchange: Exchange,
  scope: CacheEventScope,
  emit: CacheConditionEmit | undefined,
): boolean {
  if (options.when === undefined) return false;
  const site =
    scope.scope === "route"
      ? `route "${scope.routeId}"`
      : `"${scope.stepLabel}"`;
  let decision: unknown;
  try {
    decision = options.when(exchange);
    if (isThenable(decision)) {
      // The promise is refused, not awaited, so its own rejection would be
      // nobody's; observing it keeps that off the process.
      void Promise.resolve(decision).catch(() => undefined);
      throw rcError("RC5069", undefined, {
        message: `cache({ when }) for ${site} returned a promise; the condition decides synchronously`,
      });
    }
  } catch (err) {
    const error = isRoutecraftError(err)
      ? err
      : rcError("RC5069", err, {
          message: `cache({ when }) for ${site} threw while deciding whether to cache`,
        });
    emit?.("route:cache:failed", {
      ...scope,
      phase: "when",
      error: error.message,
    });
    throw error;
  }
  if (decision !== false) return false;
  emit?.("route:cache:bypassed", scope);
  return true;
}

/**
 * The default cache key: a SHA-256 over the JSON tuple
 * `[scope.kind, routeId, site | pipeline, principalChain | null, bodyHash, discriminator | null]`,
 * where `principalChain` is `[issuer | null, subject]` for the principal
 * and each `actor` hop, and `discriminator` is the
 * `routecraft.cache.discriminator` header when a source set one.
 * Encoding the tuple as JSON keeps the fields from running into each
 * other; hashing the body first keeps a large body out of the second
 * serialisation.
 *
 * @throws RC5029 when the body is `undefined` (nothing to key on) or is
 *   not JSON-serialisable.
 * @internal
 */
export function defaultCacheKey(
  exchange: Exchange<unknown>,
  scope: CacheKeyScope,
): string {
  if (exchange.body === undefined) {
    throw rcError("RC5029", undefined, {
      message:
        `Default cache key for route "${scope.routeId}" has nothing to key on: the exchange body is undefined. ` +
        "A bodiless request such as an http() GET carries its input in the routecraft.http.params and " +
        "routecraft.http.query headers, which the default key does not read. Supply a key, e.g. " +
        "cache({ key: (ex) => JSON.stringify([ex.headers['routecraft.route'], principalOf(ex)?.issuer, " +
        "principalOf(ex)?.subject, ex.headers['routecraft.http.params'], ex.headers['routecraft.http.query']]) }). " +
        "A custom key is used verbatim: drop the principal only when every caller sees the same answer, " +
        "and on a route that admits delegation add each principalOf(ex)?.actor hop as well.",
    });
  }
  let bodyHash: string;
  try {
    bodyHash = hashExchangeBody(exchange.body);
  } catch (err) {
    throw rcError("RC5029", err, {
      message:
        "Default cache key derivation failed: the exchange body is not JSON-serialisable. " +
        "Supply an explicit `key` function in cache({ key: ... }).",
    });
  }
  const discriminator = exchange.headers[HeadersKeys.CACHE_DISCRIMINATOR];
  const identity = JSON.stringify([
    scope.kind,
    scope.routeId,
    scope.kind === "step" ? scope.site : scope.pipeline,
    principalIdentity(principalOf(exchange)),
    bodyHash,
    typeof discriminator === "string" ? discriminator : null,
  ]);
  return createHash("sha256").update(identity).digest("hex");
}

/**
 * Give every step-scope cache in a finalised route its
 * {@link CacheKeyScope} site. Runs from `RouteBuilder.build()`, walking the
 * step tree in pre-order and looking through wrapper stacks, so a cache
 * inside a `.choice()` branch or under an outer `.retry()` is found too.
 *
 * @returns Whether any step-scope cache in the route uses the default key,
 *   and what the digests behind those keys could not see into.
 * @internal
 */
export function assignCacheSites(route: RouteDefinition): {
  usesDefaultKey: boolean;
  inferred: InferredNode[];
} {
  let next = 0;
  let usesDefaultKey = false;
  const inferred: InferredNode[] = [];
  const visit = (steps: ReadonlyArray<Step<Adapter>>): void => {
    for (const step of steps) {
      const position = next++;
      let index = 0;
      for (
        let current: Step<Adapter> = step;
        current instanceof WrapperStep;
        current = current.wrapped
      ) {
        if (current instanceof CacheWrapperStep) {
          // What a hit skips: every wrapper below the cache, and the step.
          const below = describeSteps([current.wrapped]);
          current.assignSite(JSON.stringify([position, index, below.digest]));
          usesDefaultKey ||= current.usesDefaultKey;
          if (current.usesDefaultKey) {
            inferred.push(
              ...below.inferred.map((node) => ({
                ...node,
                path: `position ${position}: ${node.path}`,
              })),
            );
          }
        }
        index++;
      }
      for (const nested of nestedStepsOf(step)) visit(nested.steps);
    }
  };
  visit(route.steps);
  return { usesDefaultKey, inferred };
}

/**
 * Sentinel error thrown by the cache loader when the wrapped step
 * dropped the exchange (filter rejection, halt, etc.). Used to abort
 * the provider's `getOrCompute` so nothing is written to the cache,
 * while letting concurrent waiters observe the drop and mark their
 * own exchanges accordingly. Internal; never escapes the wrapper.
 */
class CacheLoaderDrop extends Error {
  constructor(readonly ending: ReturnType<typeof endingOf>) {
    super("routecraft.cache.drop");
    this.name = "CacheLoaderDrop";
  }
}

/** Carries an ending of the leader's step out of the loader, to it and to every waiter. */
class CacheLoaderEnding extends Error {
  constructor(
    readonly ending: Extract<StepOutcome, { kind: "refuse" | "fail" | "park" }>,
  ) {
    super("routecraft.cache.ending");
  }
}

/**
 * Step-scope `.cache()` wrapper. On a cache hit, replaces
 * `exchange.body` with the cached value and skips the wrapped step. On
 * a miss, runs the wrapped step, caches its produced body, and lets
 * the pipeline continue normally. Errors from the wrapped step are
 * NOT cached and propagate to outer wrappers / route-level handlers; an
 * error reply the step returns without throwing is cached (see
 * `StepBuilderBase.cache`).
 *
 * The default key is namespaced by route id and by this wrapper's site
 * ({@link CacheKeyScope}), assigned by {@link assignCacheSites} when the
 * route is built. A wrapper
 * that never went through `RouteBuilder.build()` (constructed by hand)
 * gets a random site on first use, so it never shares entries with
 * another cache, at the cost of not sharing them across restarts either.
 *
 * Concurrent exchanges with the same derived key share a single
 * computation via the provider's `getOrCompute`, so a slow underlying
 * operation runs at most once per key per TTL window.
 *
 * Emits cache lifecycle events on the route's event bus:
 * - `route:cache:hit` when a cached value is reused.
 * - `route:cache:miss` when the wrapped step runs.
 * - `route:cache:stored` when a fresh value is written.
 * - `route:cache:failed` when key derivation or the provider throws.
 *
 * Known limitation: concurrent exchanges that share a single
 * `getOrCompute` computation (stampede dedupe) currently report
 * `route:cache:hit` for the waiters rather than a distinct "deduped" signal,
 * which can inflate hit-rate metrics. Tracked separately; needs a
 * provider-interface change to report whether the current call ran the
 * loader.
 *
 * Ordering note: a step-scope `.error()` placed INSIDE the cache
 * (`.cache().error(h).to(d)`) feeds the handler's recovery value into
 * the cache, so a fallback becomes the permanent cached answer for that
 * key. Put `.error()` OUTSIDE the cache (`.error(h).cache().to(d)`)
 * unless caching recovery results is intended.
 *
 * Route scope (`.cache()` before `.from()`) does not use this class; it
 * runs as the `cacheCheck` / `cacheStore` filter steps.
 */
export class CacheWrapperStep<
  T extends Adapter = Adapter,
> extends WrapperStep<T> {
  readonly #options: ResolvedCacheOptions;
  // The resolved `key` is one adapter lambda for every cache; the identity states the original.
  readonly #customKey: CacheOptions["key"];
  readonly #customWhen: CacheOptions["when"];
  #site: string | undefined;
  readonly #runs = new WeakMap<object, CacheStep>();

  constructor(inner: Step<T>, options: CacheOptions = {}) {
    super(inner);
    this.#options = resolveCacheOptions(options);
    this.#customKey = options.key;
    this.#customWhen = options.when;
  }

  protected override readonly wrapperKind = "routecraft.cache";

  protected override identityOptions(): Omit<Identity, "kind"> {
    return {
      options: {
        key: this.#customKey ?? null,
        when: this.#customWhen ?? null,
        ttl: this.#options.ttl ?? null,
      },
    };
  }

  /**
   * Whether this cache derives its key with {@link defaultCacheKey}, which
   * depends on the route id.
   *
   * @internal
   */
  get usesDefaultKey(): boolean {
    return this.#options.usesDefaultKey;
  }

  /** A cache with its own `provider` needs nothing of the application. */
  override get requiredPosition(): RequiredPosition | undefined {
    return this.#options.provider
      ? undefined
      : { port: CACHE_STORE, method: "cache", member: "getOrCompute" };
  }

  /**
   * Record this wrapper's position in its route. Called by
   * {@link assignCacheSites}; see {@link CacheKeyScope}.
   *
   * @internal
   */
  assignSite(site: string): void {
    this.#site = site;
  }

  protected override async runInner(
    exchange: Exchange,
    ctx: StepContext,
  ): Promise<StepOutcome> {
    const { context, routeId, stepLabel, correlationId } = wrapperEventScope(
      exchange,
      this,
    );
    const site = (this.#site ??= `unbuilt:${randomUUID()}`);

    const bypassed = cacheBypassed(
      this.#options,
      exchange,
      {
        routeId,
        exchangeId: exchange.id,
        correlationId,
        stepLabel,
        scope: "step",
      },
      context ? (event, details) => context.emit(event, details) : undefined,
    );
    if (bypassed) return this.runStep(exchange, ctx);

    let key: string;
    try {
      key = this.#options.key(exchange, { kind: "step", routeId, site });
    } catch (err) {
      context?.emit("route:cache:failed", {
        routeId,
        exchangeId: exchange.id,
        correlationId,
        stepLabel,
        scope: "step",
        phase: "key",
        error: err instanceof Error ? err.message : String(err),
      });
      throw isRoutecraftError(err)
        ? err
        : rcError("RC5029", err, {
            message: `cache({ key }) for "${stepLabel}" threw while deriving the cache key`,
          });
    }

    const owner = context ?? this;
    let cache = this.#runs.get(owner);
    if (cache === undefined) {
      cache = cacheStepRun(
        bindCacheStore(
          this.#options,
          context,
          `Step "${stepLabel}" is wrapped in .cache()`,
        ),
      );
      this.#runs.set(owner, cache);
    }
    return cache.run({
      routeId,
      scope: "step",
      stepLabel,
      exchange,
      key,
      emit: (event, details) => context?.emit(event, details),
      attempt: () => this.runStep(exchange, ctx),
    });
  }
}

/**
 * The step-scope cache over a settled store. One `getOrCompute` per key, so a
 * stampede computes once and every waiter gets the value; a drop inside the
 * loader caches nothing and drops every waiter; a fan-out, branch or defer
 * outcome is refused, since the cache replays a single output.
 *
 * @internal
 */
export function cacheStepRun(options: BoundCacheOptions): CacheStep {
  return {
    async run(run) {
      const { exchange, key, routeId, stepLabel, scope } = run;
      const correlationId = exchange.headers[
        HeadersKeys.CORRELATION_ID
      ] as string;
      const scoped = {
        routeId,
        exchangeId: exchange.id,
        correlationId,
        stepLabel,
        scope,
      };

      let ranInner = false;
      // Flips true once the inner step has produced its value inside the
      // loader, so the catch below tells an inner-step failure (loader not
      // yet resolved) from a provider write failure (loader resolved,
      // `getOrCompute` rejected while caching).
      let loaderResolved = false;
      // Set only by the call that runs the loader (the cache miss). On a hit
      // or stampede-dedup this stays undefined and the current exchange is
      // rewrapped with the cached body instead.
      let producedExchange: Exchange | undefined;
      let computed: unknown;

      try {
        computed = await options.provider.getOrCompute(
          key,
          async () => {
            ranInner = true;
            const outcome = await run.attempt();
            // A genuine drop is signalled by the drop outcome, never by an
            // undefined body: `transform(() => undefined)` is a value.
            if (
              outcome.kind === "refuse" ||
              outcome.kind === "fail" ||
              outcome.kind === "park"
            ) {
              throw new CacheLoaderEnding(outcome);
            }
            if (outcome.kind === "drop" || isDropped(exchange)) {
              throw new CacheLoaderDrop(endingOf(exchange));
            }
            if (
              outcome.kind === "fanOut" ||
              outcome.kind === "branch" ||
              outcome.kind === "defer"
            ) {
              throw rcError("RC5003", undefined, {
                message:
                  `.cache() cannot wrap "${stepLabel}": the step produced a "${outcome.kind}" ` +
                  `outcome, but cache replays a single output. Wrap a single-output step instead.`,
              });
            }
            producedExchange = outcome.exchange;
            loaderResolved = true;
            return outcome.exchange.body;
          },
          options.ttl,
        );
      } catch (err) {
        if (err instanceof CacheLoaderDrop) {
          run.emit("route:cache:miss", { ...scoped, key, dropped: true });
          // The step announced the drop of the exchange it ran for; a waiter's is announced here.
          if (ranInner) markDropped(exchange);
          else {
            emitExchangeDropped(getExchangeContext(exchange), {
              routeId,
              correlationId,
              reason: err.ending?.reason ?? "dropped",
              exchange,
              answer: err.ending?.answer,
            });
          }
          return { kind: "drop" };
        }
        if (err instanceof CacheLoaderEnding) {
          run.emit("route:cache:miss", { ...scoped, key, dropped: true });
          const { ending } = err;
          return ending.kind === "refuse"
            ? {
                ...ending,
                exchange,
                error: refusalFor(ending.error, exchange.id),
              }
            : { ...ending, exchange };
        }
        // `"get"`: the provider read threw before the inner ran; `"inner"`:
        // the wrapped step threw; `"set"`: the inner succeeded and the
        // provider write threw.
        const phase = !ranInner ? "get" : loaderResolved ? "set" : "inner";
        run.emit("route:cache:failed", {
          ...scoped,
          phase,
          key,
          error: err instanceof Error ? err.message : String(err),
        });
        // Inner-step failures propagate unchanged so route-level handlers
        // see the real cause. Provider read and write failures map to the
        // retryable RC5028 unless the provider already threw a RoutecraftError.
        if (phase !== "inner" && !isRoutecraftError(err)) {
          throw rcError("RC5028", err, {
            message: `cache() provider ${phase === "get" ? "read" : "write"} failed for "${stepLabel}"`,
          });
        }
        throw err;
      }

      run.emit(ranInner ? "route:cache:miss" : "route:cache:hit", {
        ...scoped,
        key,
      });
      if (ranInner) {
        run.emit("route:cache:stored", {
          ...scoped,
          key,
          ...(options.ttl !== undefined ? { ttl: options.ttl } : {}),
        });
      }

      // On a miss this call ran the inner, so its produced exchange carries
      // its header writes and body. On a hit or stampede-dedup the inner did
      // not run for THIS exchange, so the current exchange is rewrapped with
      // the cached body: the wrapped step's side effects did not happen.
      const forwarded =
        ranInner && producedExchange !== undefined
          ? producedExchange
          : DefaultExchange.rewrap(exchange, { body: computed });
      return { kind: "continue", exchange: forwarded };
    },
  };
}
