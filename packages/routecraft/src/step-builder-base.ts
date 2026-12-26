import type { Duration } from "./shared/duration.ts";
import {
  exemptFromDigest,
  isDigestExempt,
} from "./kernel/continuation/identity.ts";
import { ENRICH_MERGE_TYPE } from "./brand.ts";
import type { Adapter, Step } from "./types.ts";
import type {
  Exchange,
  ExchangeHeaders,
  HeaderValue,
  HeaderLiteral,
} from "./exchange.ts";
import {
  type Destination,
  type SendContext,
  type ToTarget,
  ToStep,
} from "./operations/to.ts";
import {
  type Transformer,
  type CallableTransformer,
  TransformStep,
} from "./operations/transform.ts";
import {
  EnrichStep,
  type Enricher,
  type CallableEnricher,
  type EnrichAggregator,
  type EnrichMergeShape,
  type EnrichAggregatorOption,
} from "./operations/enrich.ts";
import { ErrorWrapperStep } from "./operations/error-wrapper.ts";
import {
  CacheWrapperStep,
  type CacheOptions,
} from "./operations/cache-wrapper.ts";
import { DelayWrapperStep } from "./operations/delay-wrapper.ts";
import { TimeoutWrapperStep } from "./operations/timeout-wrapper.ts";
import {
  RetryWrapperStep,
  type RetryOptions,
} from "./operations/retry-wrapper.ts";
import {
  ThrottleWrapperStep,
  type ThrottleOptions,
} from "./operations/throttle-wrapper.ts";
import {
  CircuitBreakerWrapperStep,
  type CircuitBreakerOptions,
} from "./operations/circuit-breaker-wrapper.ts";
import {
  ConcurrencyWrapperStep,
  type ConcurrencyOptions,
} from "./operations/concurrency-wrapper.ts";
import {
  type Processor,
  type CallableProcessor,
  ProcessStep,
} from "./operations/process.ts";
import { TapStep, type TapTarget } from "./operations/tap.ts";
import {
  type CallableFilter,
  type Filter,
  FilterStep,
} from "./operations/filter.ts";
import { type SampleOptions, SampleStep } from "./operations/sample.ts";
import { type DedupeOptions, DedupeStep } from "./operations/dedupe.ts";
import {
  type Validator,
  type CallableValidator,
  ValidateStep,
  type Validated,
} from "./operations/validate.ts";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { mapper } from "./operations/transform.ts";
import { schema } from "./operations/validate.ts";
import {
  LogStep,
  type LogStepBindings,
  type LogStepLevel,
} from "./operations/log.ts";
import { HeaderStep, HeadersStep } from "./operations/header.ts";
import { TagStep, tagNames } from "./operations/tag.ts";
import {
  CorrelateStep,
  type CallableCorrelator,
} from "./operations/correlate.ts";
import type { ErrorHandler, RouteErrorOptions, Tag } from "./route.ts";
import {
  RENAMED_TO_INPUT,
  rejectStaleOptions,
} from "./shared/stale-options.ts";
import {
  BUILDER_KIND,
  BUILDER_STATE,
  CATALOGUE,
  PUSH_STEP,
  STEP_PLUGIN,
  STEP_ARGS,
  STEP_NAME,
  STEP_OPTIONS,
  WRAPPED_BY,
} from "./dsl-symbol.ts";
import { rcError } from "./error.ts";
import { WrapperStep } from "./operations/wrapper.ts";
import {
  freezeOptionValues,
  type CatalogueEntry,
  type PluginOptionValues,
  type StepCatalogue,
} from "./kernel/steps.ts";

const EMPTY_CATALOGUE: StepCatalogue = new Map();

/**
 * Builder hook that wraps a single step in a "dual-mode wrapper"
 * (e.g. `.error()`, `.retry()`, `.timeout()`, `.cache()`, `.delay()`).
 * Pushed onto {@link StepBuilderBase}'s pending wrapper stack when the
 * builder method runs in step scope; folded around the next pushed
 * step inside {@link StepBuilderBase.applyPendingWrappers}.
 *
 * @internal
 */
export type StepWrapperFactory = <T extends Adapter>(inner: Step<T>) => Step<T>;

// Type-only imports to avoid a runtime cycle. The `Retyped` conditional below
// resolves `this` into the concrete subclass typed at the new state bag; the
// value side of each subclass is defined in its own module and imports
// StepBuilderBase, not the other way around.
import type { RouteBuilder } from "./builder.ts";
import type { PathBuilder } from "./operations/choice.ts";
import type { FacetsOf, PluginMethods } from "./kernel/steps.ts";
import type { ShippedPlugins } from "./kernel/steps.ts";

/**
 * The type-state bag threaded through the builder chain.
 *
 * Every builder generic (`RouteBuilder<S>`, `PathBuilder<S>`,
 * `StepBuilderBase<S>`) is parameterised by ONE bag rather than by loose
 * type arguments, because declaration merging freezes generic arity: the
 * moment an ecosystem package augments `interface StepBuilderBase<S>`, the
 * parameter list can never change again. With a bag, new tracked facets
 * (typed headers, accumulated tags, ...) become new OPTIONAL fields on this
 * interface, which is a non-breaking change for every augmentation already
 * in the wild.
 *
 * `body` is the only field today: the body type entering the next step.
 */
export interface BuilderState {
  /** Body type entering the next pipeline step. */
  body: unknown;
  /**
   * Type of `ex.deferral.input` for the steps that follow a
   * `.defer({ input: schema })`, threaded in from the declared schema the way
   * `body` is threaded in from `.input()`. `unknown` before any defer.
   *
   * Optional, per the extension rule above: an existing augmentation or a
   * hand-written state bag that predates this field still satisfies the
   * constraint. Framework-internal bags always carry it explicitly, because
   * a bag that OMITS the key is a different shape from one that has it, and
   * the two do not interconvert (the builders are invariant in this bag).
   */
  deferral?: unknown;
  /**
   * The plugins installed where this route runs, as a union of their
   * descriptor types. Their `steps` become methods on the builder and their
   * facets become `ex.<namespace>` in the route's callables. Type-only.
   */
  plugins?: unknown;
}

/**
 * Replace the `body` field of a state bag, preserving every other (current
 * or future) field. The single way builder methods advance the body type;
 * using it everywhere means a new `BuilderState` field flows through every
 * existing chain method untouched.
 *
 * @template S - The incoming state bag
 * @template B - The new body type
 */
export type SetBody<S extends BuilderState, B> = {
  [K in keyof S]: K extends "body" ? B : S[K];
};

/**
 * Replace the `deferral` field of a state bag, preserving every other
 * field. The `.defer()` counterpart of {@link SetBody}: it advances the
 * type of `ex.deferral.input` for the rest of the chain.
 *
 * A homomorphic mapping like {@link SetBody}, with `-?` so that after a
 * `.defer()` the field is known rather than `R | undefined`. Framework bags
 * always carry the key, so mapping over `S` reaches it. Not `Omit` plus an
 * intersection: each `.defer()` would nest another anonymous intersection,
 * which the compiler cannot recognise as the same type and expands without
 * end once the builder's plugin methods reference it.
 *
 * @template S - The incoming state bag
 * @template R - The expected-result type declared by `.defer({ input: schema })`
 */
export type SetDeferral<S extends BuilderState, R> = {
  [K in keyof S]-?: K extends "deferral" ? R : S[K];
};

/**
 * The exchange type a callable sees at this point in the chain: the body
 * type from the bag, plus `ex.<namespace>` for every installed plugin that
 * declares a facet. A facet of a plugin the route's project does not install
 * is not there, so reading it is a compile error.
 *
 * @template S - The state bag at this chain position
 */
export type ExchangeOf<S extends BuilderState> = Exchange<S["body"]> &
  FacetsOf<S>;

/**
 * The body a builder carries into its next step.
 *
 * @template B - A route or branch builder
 * @example
 * ```ts
 * const route = craft().from(simple({ id: 0 })).schema(nameSchema);
 * type Named = BodyOf<typeof route>; // { name: string }
 * ```
 */
export type BodyOf<B> = B extends {
  readonly [BUILDER_STATE]?: infer S extends BuilderState;
}
  ? S["body"]
  : never;

/**
 * A path's state bag: a fresh chain over body `T`.
 *
 * Spelled out (rather than `{ body: T }`) because the builders are
 * invariant in their bag: a sub-pipeline that ends in a `.defer()`
 * produces a bag WITH the `deferral` key, and it is only assignable back
 * to the declared path type if that type has the key too.
 *
 * @template T - Body type entering the path
 */
export type PathState<T, P = ShippedPlugins> = {
  body: T;
  deferral: unknown;
  plugins: P;
};

/**
 * Body type after a bare pull-in step (`.enrich(x)` with no aggregator, or a
 * fetch-only adapter in `.to()`). A fetch that resolves `undefined` means
 * "no value" and leaves the body unchanged at runtime, so a result type that
 * includes `undefined` yields the union of the previous body and the defined
 * results; this keeps the static claim honest for nullable enrichers (a
 * cache miss, `(ex) => map.get(k)`). Return `null` instead when a miss
 * should be an observable replacement value. Result types without
 * `undefined` collapse to plain `R`.
 *
 * `void` is handled first and separately: an enricher declared to produce
 * nothing never replaces the body, so the body carries through as `Current`
 * rather than widening to `Current | void`. This mirrors the callable `.to()`
 * overload, which collapses a `void`-returning function the same way.
 *
 * @template Current - Body type entering the step
 * @template R - Value type the fetch produces
 */
export type FetchedBody<Current, R> = R extends void
  ? Current
  : undefined extends R
    ? Current | Exclude<R, undefined>
    : R;

/**
 * Maps the polymorphic `this` type of a `StepBuilderBase` call to the same
 * concrete subclass re-typed at the new state bag `S2`. Enables methods on
 * the shared base class to return `RouteBuilder<S2>` or `PathBuilder<S2>`
 * automatically based on the receiver at the call site, without each subclass
 * overriding every method to narrow its return.
 *
 * Closed-world on purpose: only the framework-owned subclasses participate.
 * External subclasses fall through to `never`, which is intentional -- the
 * shared base class is not a public extension point today. Any future
 * framework-owned subclass (for example, a `dispatch` target builder) must
 * be added to the union below.
 *
 * @template This - The polymorphic `this` type inside a method on StepBuilderBase
 * @template S2 - The new state bag to re-type the subclass at
 */
// Matched on the kind brand rather than by inferring the state: `This` is
// usually the builder intersected with its plugin methods, which are typed
// through `Retyped` themselves, and inferring a state across them sends the
// compiler around that loop until it gives up with `any`.
export type Retyped<This, S2 extends BuilderState> = This extends {
  readonly [BUILDER_KIND]: "route";
}
  ? RouteBuilder<S2> & PluginMethods<S2, RouteBuilder<S2>>
  : This extends { readonly [BUILDER_KIND]: "path" }
    ? PathBuilder<S2> & PluginMethods<S2, PathBuilder<S2>>
    : never;

/**
 * Shared abstract base for builders that accumulate pipeline steps.
 *
 * Implements the pipeline operations that are identical across
 * `RouteBuilder` and `PathBuilder` (`to`, `transform`, `enrich`). Each
 * subclass provides its own `pushStep` hook describing where steps go --
 * `RouteBuilder` pushes into the current route definition (and enforces
 * that `.from()` has been called via `requireSource`), while
 * `PathBuilder` pushes into its internal step array.
 *
 * Return types are threaded through the polymorphic `this` via
 * {@link Retyped}, so a `.transform()` call on a `RouteBuilder<{ body: A }>`
 * returns `RouteBuilder<{ body: B }>` and the same call on
 * `PathBuilder<{ body: A }>` returns `PathBuilder<{ body: B }>`.
 *
 * The class value is framework-internal and must not be subclassed outside
 * the framework (the {@link Retyped} conditional is closed-world and external
 * subclasses would silently resolve to `never`). Plugins add methods
 * through their `steps`, installed per instance, never by subclassing or
 * patching this class.
 *
 * @template S - The {@link BuilderState} bag for the chain position
 */
export abstract class StepBuilderBase<S extends BuilderState = BuilderState> {
  /**
   * The plugin steps this builder has as methods.
   *
   * @internal
   */
  readonly [CATALOGUE]: StepCatalogue;

  /** The state, for {@link BodyOf}. Type-only. */
  declare readonly [BUILDER_STATE]?: S;

  /**
   * @param catalogue - The plugin steps to install as methods on this
   *   instance. Per instance rather than on the prototype, so two projects
   *   with different plugins never see each other's methods.
   */
  constructor(catalogue: StepCatalogue = EMPTY_CATALOGUE) {
    this[CATALOGUE] = catalogue;
  }

  /**
   * Install the catalogue's methods. Every concrete builder calls it at the
   * end of its constructor, once its own fields exist, so a method named
   * like a field is refused here rather than breaking the field.
   *
   * The step a factory returns is labelled and tagged in place, so a
   * factory builds a new step per call. One handing back a step it already
   * returned is refused rather than having that step claimed twice.
   *
   * @throws RC1116 when a method would shadow a builder method or field, or
   *   a factory returns a step it already returned
   */
  protected installMethods(): void {
    for (const [name, entry] of this[CATALOGUE]) {
      const { plugin } = entry;
      if (name in this) {
        throw rcError("RC1116", undefined, {
          message: `Plugin "${plugin}" declares a method named "${name}", which is already a builder method. Rename it.`,
        });
      }
      const { factory } = entry;
      Object.defineProperty(this, name, {
        enumerable: false,
        value:
          factory !== undefined
            ? (...args: never[]) => {
                const built = factory(...args) as Step<Adapter> & {
                  [STEP_PLUGIN]?: string;
                  [STEP_ARGS]?: readonly unknown[];
                  [STEP_NAME]?: string;
                };
                if (
                  built[STEP_PLUGIN] !== undefined ||
                  Object.isFrozen(built)
                ) {
                  throw rcError("RC1116", undefined, {
                    message: `Step "${name}" of plugin "${plugin}" returned a step object it had already returned, or a frozen one. A step factory builds a new step on every call.`,
                  });
                }
                built.label ??= name;
                built[STEP_PLUGIN] = plugin;
                built[STEP_ARGS] = args;
                built[STEP_NAME] = name;
                this.pushStep(built);
                return this;
              }
            : (...args: never[]) => this.callScoped(name, entry, args),
      });
    }
  }

  /**
   * Run a plugin's wrapper, route option or step option method. Before
   * `.from()` (or while the next route is being staged) a route option
   * stores its value on the route; after it a wrapper folds around the next
   * step and a step option attaches its value to the next step. A method
   * that is only a route option stages the next route wherever it is
   * called, as `.id()` and `.tag()` do.
   */
  private callScoped(name: string, entry: CatalogueEntry, args: never[]): this {
    const { plugin, wrapper: fold, routeOption, stepOption } = entry;
    const stepScoped = fold !== undefined || stepOption !== undefined;
    if (
      routeOption !== undefined &&
      this.stageRouteOption !== undefined &&
      (this.atRouteScope() || !stepScoped)
    ) {
      this.stageRouteOption(plugin, name, routeOption(...args));
      return this;
    }
    if (stepOption !== undefined && !this.atRouteScope()) {
      this.pendingStepOptions.push({
        plugin,
        name,
        value: stepOption(...args),
      });
      return this;
    }
    if (fold !== undefined && !this.atRouteScope()) {
      const made = fold(...args);
      const folding = ((inner: Step<Adapter>) => {
        const wrapped = made(inner);
        if (!(wrapped instanceof WrapperStep)) {
          throw rcError("RC1117", undefined, {
            message: `Wrapper "${name}" of plugin "${plugin}" returned something other than a WrapperStep. Build it with wrapper(), or subclass WrapperStep.`,
          });
        }
        return wrapped;
      }) as StepWrapperFactory & { [WRAPPED_BY]?: string };
      folding[WRAPPED_BY] = plugin;
      this.pendingStepWrappers.push(folding);
      return this;
    }
    throw rcError("RC2001", undefined, {
      message: !stepScoped
        ? `.${name}() of plugin "${plugin}" configures a whole route: call it before .from().`
        : `.${name}() of plugin "${plugin}" applies to the next step: call it after .from().`,
    });
  }

  /**
   * Whether a dual-mode method called now applies to the whole route being
   * staged rather than to the next step. Only a route builder stages routes.
   *
   * @internal
   */
  protected atRouteScope(): boolean {
    return false;
  }

  /**
   * Store a plugin's route option on the route being staged. Only a route
   * builder has routes to stage.
   *
   * @internal
   */
  protected stageRouteOption?(
    plugin: string,
    name: string,
    value: unknown,
  ): void;

  /**
   * Stack of step-scope wrapper factories declared since the last
   * pushed step, in declaration order. Folded around the next pushed
   * step by {@link applyPendingWrappers}; the first-declared wrapper
   * is outermost (`.retry().timeout().process(slow)` means
   * `retry(timeout(process))`). Cleared after each push.
   *
   * @internal
   */
  protected pendingStepWrappers: StepWrapperFactory[] = [];

  /**
   * Plugin step options declared since the last pushed step, in call order.
   * Attached to the next pushed step by {@link applyPendingWrappers}.
   *
   * @internal
   */
  protected pendingStepOptions: {
    readonly plugin: string;
    readonly name: string;
    readonly value: unknown;
  }[] = [];

  /**
   * Refuse to move on while a wrapper or a step option waits for a step:
   * it would be dropped, or leak into the next route's first step.
   * `where` completes "no step followed ...", as in `before .from()`.
   *
   * @throws RC2001 when one is pending
   * @internal
   */
  protected assertNoPendingWrappers(where: string): void {
    if (this.pendingStepWrappers.length > 0) {
      throw rcError("RC2001", undefined, {
        message:
          `Wrapper(s) staged via .error() / .retry() / .timeout() / .throttle() / .circuitBreaker() / .cache() / .delay() / .concurrency() or a plugin wrapper but no step followed ${where}. ` +
          `A wrapper attaches to the immediately next pipeline step; orphaning one (or letting it leak into the next route) is almost always a mistake.`,
      });
    }
    if (this.pendingStepOptions.length > 0) {
      const names = this.pendingStepOptions.map((o) => `.${o.name}()`);
      throw rcError("RC2001", undefined, {
        message: `${[...new Set(names)].join(", ")} applies to the next step, but no step followed ${where}.`,
      });
    }
  }

  /**
   * Fold any wrappers staged since the last push around `step`,
   * returning the (possibly wrapped) step that subclasses should hand
   * to their target collection. Clears the stack on every call so a
   * wrapper attaches to exactly one step.
   *
   * @internal
   */
  protected applyPendingWrappers<T extends Adapter>(step: Step<T>): Step<T> {
    if (
      this.pendingStepWrappers.length === 0 &&
      this.pendingStepOptions.length === 0
    ) {
      return step;
    }
    let wrapped: Step<Adapter> = step as Step<Adapter>;
    for (let i = this.pendingStepWrappers.length - 1; i >= 0; i--) {
      const factory = this.pendingStepWrappers[i]!;
      wrapped = factory(wrapped);
    }
    const wrappedBy = this.pendingStepWrappers
      .map((factory) => (factory as { [WRAPPED_BY]?: string })[WRAPPED_BY])
      .filter((plugin): plugin is string => plugin !== undefined);
    this.pendingStepWrappers = [];
    // The route's start check finds a plugin step by this tag, wrapped or not.
    const tagged = step as { [STEP_PLUGIN]?: string };
    if (tagged[STEP_PLUGIN] !== undefined) {
      (wrapped as typeof tagged)[STEP_PLUGIN] = tagged[STEP_PLUGIN];
    }
    if (wrappedBy.length > 0) {
      (wrapped as { [WRAPPED_BY]?: readonly string[] })[WRAPPED_BY] = wrappedBy;
    }
    if (this.pendingStepOptions.length > 0) {
      const options: Record<string, Record<string, unknown[]>> = {};
      for (const { plugin, name, value } of this.pendingStepOptions) {
        ((options[plugin] ??= {})[name] ??= []).push(value);
      }
      this.pendingStepOptions = [];
      (wrapped as { [STEP_OPTIONS]?: PluginOptionValues })[STEP_OPTIONS] =
        freezeOptionValues(options);
    }
    if (isDigestExempt(step)) exemptFromDigest(wrapped);
    return wrapped as unknown as Step<T>;
  }

  /**
   * Append a step to the builder's pipeline. Implemented by each subclass
   * to route the step into the right collection (current route definition
   * vs. branch step array). Subclass-specific validation (e.g.
   * `RouteBuilder.requireSource`) lives in the implementation. Subclasses
   * MUST run `step` through {@link applyPendingWrappers} so dual-mode
   * wrappers (`.error()`, `.retry()`, `.timeout()`, etc.) attach to the right
   * step.
   *
   * @param step - The step to append
   */
  protected abstract pushStep<T extends Adapter>(step: Step<T>): void;

  /**
   * Attach an error handler to the next step. When the wrapped step
   * throws, the handler runs with `(err, exchange, forward)` (same
   * shape as the route-level handler) and what it returns decides:
   *
   * - a value replaces `exchange.body` and the next step runs;
   * - `outcome.drop()`, `outcome.refuse()` or `outcome.fail()` ends the run
   *   there, and no outer handler is asked;
   * - `outcome.defer()` parks the exchange at this step, which runs again on
   *   resume; `options.input` is what the resume payload must satisfy;
   * - nothing, or a throw, passes the error on.
   *
   * On `RouteBuilder`, this method is dual-mode: when called BEFORE
   * `.from()` it stages a route-level catch-all (existing behaviour);
   * when called AFTER `.from()` it wraps the next step. On
   * `PathBuilder`, it is always step-scope.
   *
   * An error that is passed on reaches the route-level handler when one is
   * set; otherwise the route's default error path fires (`route:error`, `context:error`,
   * `route:exchange:failed`). The route is NOT stopped.
   *
   * Stacks left-to-right: `.error(h1).error(h2).to(dest)` produces
   * `h1` outermost wrapping `h2` wrapping `dest`. `h2` runs first; if
   * it rethrows, `h1` gets a chance.
   *
   * wrapper pattern (see `.standards/resilience-wrappers.md`).
   */
  error(handler: ErrorHandler, options: RouteErrorOptions = {}): this {
    rejectStaleOptions(options, "error(handler, ...)", RENAMED_TO_INPUT);
    this.pendingStepWrappers.push(
      (inner) => new ErrorWrapperStep(inner, handler, options),
    );
    return this;
  }

  /**
   * Cache the result of the next step. When a cached value exists for
   * the derived key, the wrapped step is skipped and the cached body
   * replaces `exchange.body`. On a miss, the step runs and its output
   * body is written to the cache for future calls.
   *
   * Only the next step's output is cached, and only when that step
   * does not throw: a throw propagates and leaves the cache untouched,
   * and dropped exchanges (filter / halt) are not cached. A step that
   * returns an error reply without throwing (an `http()` enricher with
   * `throwOnHttpError: false` answering 503) succeeded as far as the
   * cache can tell, so that reply IS cached. Use route scope, or make
   * the step throw, when a failure must not be remembered.
   *
   * Concurrent exchanges with the same key share one computation via
   * the provider's `getOrCompute`, so a slow underlying operation
   * runs at most once per key per TTL window.
   *
   * On `RouteBuilder`, this method is dual-mode: called BEFORE
   * `.from()` it caches the whole route and never stores a failed
   * exchange (see {@link RouteBuilder.cache}). On `PathBuilder`, it is
   * always step-scope.
   *
   * Stacks left-to-right with other wrappers: `.error(h).cache().to(d)`
   * produces `error(cache(d))`, so the cache runs inside the error
   * handler's recovery scope.
   *
   * @param options Optional `{ key, ttl, provider }`. Defaults: a key
   *   namespaced by route id (plus, at step scope, this cache's site in the
   *   route) and the principal's issuer and subject (with its actor chain),
   *   then a SHA-256 of
   *   `JSON.stringify(body)` (see {@link CacheOptions.key}; a bodiless
   *   exchange needs an explicit `key`, used verbatim); no TTL; the
   *   application's `CACHE_STORE`, in memory unless a plugin replaces
   *   it.
   */
  cache(options: CacheOptions<S["body"]> = {}): this {
    this.pendingStepWrappers.push(
      (inner) => new CacheWrapperStep(inner, options as CacheOptions),
    );
    return this;
  }

  /**
   * Wait a fixed time before the next step runs. Pass-through: the
   * exchange is unchanged by the wait. The wait is cancelled when the
   * route shuts down mid-wait; the wrapped step still runs, so no
   * exchange is silently dropped by a shutdown.
   *
   * Step scope only: there is no route-scope form (a route-scope delay
   * is equivalent to a delay before the first step) and the pre-from
   * filter chain reserves no slot for it.
   *
   * Stacks with other wrappers in declaration order (first-declared
   * outermost): `.retry().delay(1000).process(op)` waits before each
   * attempt, because retry re-runs the delay-wrapped step.
   *
   * @param duration - How long to wait before the next step
   * @returns This builder (same subclass, same body type)
   */
  delay(duration: Duration): this {
    this.pendingStepWrappers.push(
      (inner) => new DelayWrapperStep(inner, duration),
    );
    return this;
  }

  /**
   * Bound the next step with a deadline. When the step settles in time
   * its outcome passes through unchanged; when the deadline fires first
   * the wrapper throws `RC5011` (Request timeout, `retryable: true`),
   * so an outer `.retry()` re-attempts it by default and `.error()`
   * handlers can branch on the code.
   *
   * The step is not cancelled on expiry (promises cannot be
   * cancelled): it keeps running in the background and its eventual
   * result is discarded, so side effects of the abandoned attempt may
   * still happen. The timeout bounds how long the pipeline waits, not
   * the work itself.
   *
   * On `RouteBuilder`, this method is dual-mode: called BEFORE
   * `.from()` it bounds each run of the whole pipeline at pre-from
   * filter chain position 8 (inside `.retry()`, so each attempt gets
   * its own deadline); called AFTER `.from()` it wraps the next step.
   *
   * @param duration - The deadline
   * @returns This builder (same subclass, same body type)
   */
  timeout(duration: Duration): this {
    this.pendingStepWrappers.push(
      (inner) => new TimeoutWrapperStep(inner, duration),
    );
    return this;
  }

  /**
   * Re-attempt the next step on failure with configurable backoff.
   * Each attempt receives the same (frozen) exchange, so a re-attempt
   * always starts from the input that failed. After the final attempt
   * fails, the original error propagates unchanged to outer wrappers
   * or the route-level handler.
   *
   * By default only errors with `retryable: false` (validation, auth,
   * config) are NOT re-attempted; everything else, including timeouts
   * (`RC5011`) and unknown third-party errors, is retried. Override
   * with `retryOn`.
   *
   * On `RouteBuilder`, this method is dual-mode: called BEFORE
   * `.from()` it re-runs the whole pipeline at pre-from filter chain
   * position 7 (outside `.timeout()`, inside `.error()`); called AFTER
   * `.from()` it wraps the next step.
   *
   * Stacks with other wrappers in declaration order (first-declared
   * outermost): `.retry().timeout(5000).to(dest)` gives each attempt
   * its own 5s deadline.
   *
   * @param options - `maxAttempts` (default 3), `backoff` (a `Duration`,
   *   default 1000 ms), `factor` (growth multiplier, default 1 = fixed),
   *   `maxBackoff` (a `Duration`, the wait ceiling), `jitter` (`"none"` | `"full"` |
   *   `0..1`, default `"none"`), `retryOn` (default: skip non-retryable
   *   RoutecraftErrors)
   * @returns This builder (same subclass, same body type)
   */
  retry(options: RetryOptions = {}): this {
    this.pendingStepWrappers.push(
      (inner) => new RetryWrapperStep(inner, options),
    );
    return this;
  }

  /**
   * Rate-limit the next step to `rate` calls per `per` window (token
   * bucket). Exchanges that exceed the rate are paced (delayed) rather
   * than dropped, so backpressure flows back through the pipeline.
   *
   * By default the limiter is one bucket shared across the route (a
   * global limit). Pass a `key` selector to partition it per user / IP /
   * tenant: each distinct key gets its own bucket, bounded by `maxKeys`.
   * After an idle window up to `burst` calls (default `rate`) pass
   * immediately, then admissions settle to the configured rate.
   *
   * On `RouteBuilder`, this method is dual-mode: called BEFORE
   * `.from()` it rate-limits the whole pipeline at pre-from filter chain
   * position 5 (outside the resilience wrappers, so a throttled request
   * never reaches retry / timeout); called AFTER `.from()` it wraps the
   * next step. Multiple `.throttle()` calls AND-combine into independent
   * limits.
   *
   * The pacing wait is cancellable: when the route shuts down mid-wait
   * the exchange is admitted immediately rather than dropped.
   *
   * @param options - `{ rate, per?, burst?, key?, maxKeys? }`
   * @returns This builder (same subclass, same body type)
   */
  throttle(options: ThrottleOptions): this {
    this.pendingStepWrappers.push(
      (inner) => new ThrottleWrapperStep(inner, options),
    );
    return this;
  }

  /**
   * Protect the next step with a circuit breaker. Counts the step's
   * failures over a sliding `windowMs`; once `failureThreshold` failures
   * accumulate the breaker trips OPEN and subsequent calls fast-fail
   * (returning `fallback(exchange)` when set, otherwise throwing
   * `RC5025`) without running the step. After `cooldownMs` the breaker
   * goes HALF-OPEN and admits up to `halfOpenMax` probe calls: one
   * success closes it, one failure re-opens it.
   *
   * Deterministic errors do not count toward the threshold by default
   * (any `RoutecraftError` flagged `retryable: false`, e.g. auth or
   * validation), since they are not evidence the downstream is unhealthy;
   * override with `isFailure`.
   *
   * Only the immediately-next step is protected; later steps run
   * normally. The breaker state is shared per route (one circuit across
   * every exchange on the route), not per exchange.
   *
   * On `RouteBuilder`, this method is dual-mode: called BEFORE `.from()`
   * it protects the whole pipeline at pre-from filter chain position 6
   * (outside `.retry()` / `.timeout()`, so it records one tripped call
   * per fully exhausted attempt); called AFTER `.from()` it wraps the
   * next step.
   *
   * Stacks with other wrappers in declaration order (first-declared
   * outermost).
   *
   * @param options - `failureThreshold` (required), `windowMs` (default
   *   60_000), `cooldownMs` (default 30_000), `halfOpenMax` (default 1),
   *   optional `fallback`, `onStateChange`, `isFailure`, and `label`.
   * @returns This builder (same subclass, same body type)
   */
  circuitBreaker(options: CircuitBreakerOptions): this {
    this.pendingStepWrappers.push(
      (inner) => new CircuitBreakerWrapperStep(inner, options),
    );
    return this;
  }

  /**
   * Bound the next step to `max` simultaneous in-flight exchanges
   * (a bulkhead). Where `.throttle()` caps a RATE (calls per window),
   * `.concurrency()` caps SIMULTANEITY (how many run at once) -- protect a
   * connection pool, a memory-bound step, or a downstream with a hard
   * concurrency cap. The two compose but are not substitutes.
   *
   * When all slots are busy the default `queue` mode makes the exchange
   * wait FIFO for a slot (backpressure), bounded by `maxQueue`; `reject`
   * mode fails fast with `RC5026` instead. Pass a `key` selector to give
   * each user / tenant / pool its own independent slots, bounded by
   * `maxKeys`. The queue wait is cancellable: on route shutdown a waiting
   * exchange is admitted rather than dropped.
   *
   * On `RouteBuilder`, this method is dual-mode: called BEFORE `.from()` it
   * bounds the whole pipeline at the innermost resilience position (inside
   * `.retry()` / `.timeout()`, so a slot is acquired per attempt and
   * released between retry backoffs, never held while sleeping); called
   * AFTER `.from()` it wraps the next step.
   *
   * Stacks with other wrappers in declaration order (first-declared
   * outermost).
   *
   * @param options - `{ max, mode?, maxQueue?, key?, maxKeys?, label? }`
   * @returns This builder (same subclass, same body type)
   */
  concurrency(options: ConcurrencyOptions): this {
    this.pendingStepWrappers.push(
      (inner) => new ConcurrencyWrapperStep(inner, options),
    );
    return this;
  }

  /**
   * Return `this` re-typed to the concrete subclass with the state bag's
   * `body` replaced by `B` (other bag fields preserved).
   *
   * The single cast point used by every pipeline method that changes the
   * body type. Centralising it means `RouteBuilder` and `PathBuilder`
   * do not each need their own `withType<T>()` helper, and the closed-world
   * {@link Retyped} conditional resolves the return type to the caller's
   * concrete subclass.
   *
   * @template B - New body type
   * @returns This instance, re-typed
   */
  protected retype<B>(): Retyped<this, SetBody<S, B>> {
    return this as unknown as Retyped<this, SetBody<S, B>>;
  }

  /**
   * Hand the exchange to a destination (push out) or enricher (pull in).
   *
   * Role resolution: an adapter with a `send` slot is a push-out, and the
   * body continues unchanged (receipts surface via headers, see
   * {@link SendContext}); when an adapter has both `send` and `fetch`,
   * `send` wins ("to a file means save to it"). A fetch-only adapter (e.g.
   * `http({ url })`, `direct("endpoint")`) is a pull-in, and the fetched
   * value replaces the body; a fetch resolving `undefined` means "no value"
   * and leaves the body unchanged (see {@link FetchedBody}). Function forms
   * follow their inferred return type: `(ex) => void` is a send,
   * `(ex) => R` replaces the body with `R`.
   *
   * The Enricher overload comes before the Destination one on purpose: a
   * generic factory such as `llm(..., { user: (ex) => ... })` infers its
   * body type from the contextual type of the first overload tried, and
   * its callback parameters are fixed on that attempt, so `Destination`
   * first would leave every pull-in callback at `Exchange<unknown>`. The
   * `send?: never` member keeps dual-role adapters out of this overload so
   * they still resolve as a send.
   *
   * @param target - Destination, Enricher, or callable
   * @returns The subclass builder re-typed to the step's output body
   * @template R - Fetched result body type for pull-in targets
   */
  to<R>(
    enricher: Enricher<S["body"], R> & { send?: never },
  ): Retyped<this, SetBody<S, FetchedBody<S["body"], R>>>;
  to(destination: Destination<S["body"]>): Retyped<this, S>;
  to<R = void>(
    fn: (exchange: ExchangeOf<S>, ctx?: SendContext) => Promise<R> | R,
  ): Retyped<this, SetBody<S, R extends void ? S["body"] : R>>;
  to(
    target:
      | ToTarget<S["body"], unknown>
      | ((exchange: ExchangeOf<S>, ctx?: SendContext) => unknown),
  ): unknown {
    this.pushStep(
      new ToStep<S["body"], unknown>(target as ToTarget<S["body"], unknown>),
    );
    return this.retype<unknown>();
  }

  /**
   * Transform the exchange body. The transformer receives the current
   * body and returns the replacement body. Headers and exchange identity
   * are preserved. Use `.process()` when the full exchange is needed.
   *
   * @param transformer - Adapter or callable that maps the body to a new value
   * @returns The subclass builder re-typed to the transformer's output
   * @template Return - Result body type
   */
  transform<Return>(
    transformer:
      | Transformer<S["body"], Return>
      | CallableTransformer<S["body"], Return, ExchangeOf<S>>,
  ): Retyped<this, SetBody<S, Return>> {
    this.pushStep(
      new TransformStep<S["body"], Return>(
        transformer as
          | Transformer<S["body"], Return>
          | CallableTransformer<S["body"], Return>,
      ),
    );
    return this.retype<Return>();
  }

  /**
   * Enrich the exchange with data pulled in by an {@link Enricher} (e.g. an
   * HTTP lookup or a file read). With no aggregator the fetched value
   * REPLACES the body. Pass an aggregator to merge instead: `only(...)`
   * carries an `ENRICH_MERGE_TYPE` brand that drives the body-type
   * inference, `none()` keeps the body, and a custom aggregator returns the
   * derived exchange itself.
   *
   * A fetch resolving `undefined` means "no value" and leaves the body
   * unchanged ({@link FetchedBody} reflects this in the inferred type);
   * return `null` when a miss should be an observable replacement value.
   *
   * @param enricher - Enricher adapter or callable that produces the data
   * @param aggregator - Optional merge strategy; omitted = replace the body
   * @returns The subclass builder re-typed to the resulting body shape
   * @template R - Value type produced by the enricher
   * @template A - Aggregator type (drives body shape inference)
   */
  enrich<R>(
    enricher:
      Enricher<S["body"], R> | CallableEnricher<S["body"], R, ExchangeOf<S>>,
  ): Retyped<this, SetBody<S, FetchedBody<S["body"], R>>>;
  enrich<
    R,
    A extends
      | EnrichAggregator<S["body"], R>
      | (EnrichAggregator<unknown, unknown> & {
          [ENRICH_MERGE_TYPE]?: EnrichMergeShape;
        }),
  >(
    enricher:
      Enricher<S["body"], R> | CallableEnricher<S["body"], R, ExchangeOf<S>>,
    aggregator: A,
  ): Retyped<
    this,
    SetBody<
      S,
      A extends { [ENRICH_MERGE_TYPE]: infer M } ? S["body"] & M : S["body"]
    >
  >;
  enrich<R>(
    enricher:
      Enricher<S["body"], R> | CallableEnricher<S["body"], R, ExchangeOf<S>>,
    aggregator?: EnrichAggregatorOption<S["body"], R>,
  ): unknown {
    this.pushStep(
      new EnrichStep<S["body"], R>(
        enricher as Enricher<S["body"], R> | CallableEnricher<S["body"], R>,
        aggregator,
      ),
    );
    return this.retype<unknown>();
  }

  /**
   * Process the exchange with a custom function with full access to
   * headers, body, and context. Use when you need more control than
   * `.transform()` (which only operates on the body).
   *
   * @param processor - Function that receives and returns the exchange
   * @returns The subclass builder re-typed to the processor's output body
   * @template Return - Result body type (defaults to the current body)
   */
  process<Return = S["body"]>(
    processor:
      | Processor<S["body"], Return>
      | CallableProcessor<S["body"], Return, ExchangeOf<S>>,
  ): Retyped<this, SetBody<S, Return>> {
    this.pushStep(
      new ProcessStep<S["body"], Return>(
        processor as
          Processor<S["body"], Return> | CallableProcessor<S["body"], Return>,
      ),
    );
    return this.retype<Return>();
  }

  /**
   * Set or override a single header on the current exchange. Body type is
   * unchanged.
   *
   * @param key - Header key to set (e.g. `x-request-id`, `routecraft.custom`)
   * @param valueOrFn - Static value or a function returning the value from the exchange
   * @returns This builder (same subclass, same body type)
   *
   * @example Several at once, such as the ones `httpResponse()` makes
   * ```ts
   * .header(httpResponse({ status: 201 }))
   * ```
   */
  header(
    key: string,
    valueOrFn:
      | HeaderLiteral
      | ((exchange: ExchangeOf<S>) => HeaderValue | Promise<HeaderValue>),
  ): this;
  header(headers: ExchangeHeaders): this;
  header(
    keyOrHeaders: string | ExchangeHeaders,
    valueOrFn?:
      | HeaderLiteral
      | ((exchange: ExchangeOf<S>) => HeaderValue | Promise<HeaderValue>),
  ): this {
    this.pushStep(
      typeof keyOrHeaders === "string"
        ? new HeaderStep<S["body"]>(
            keyOrHeaders,
            valueOrFn as ConstructorParameters<typeof HeaderStep<S["body"]>>[1],
          )
        : new HeadersStep(keyOrHeaders),
    );
    return this;
  }

  /**
   * Tag the exchange from this point on: every later step and hook of this
   * exchange sees the tags, through a pause and resume too, and a
   * split or multicast child inherits them. Tags only accumulate. Hooks
   * read them as `info.exchangeTags`, beside the route's own `info.tags`;
   * anything else reads them with `exchangeTagsOf(exchange)`.
   *
   * @param value - One tag or several; each a non-empty string
   * @returns This builder (same subclass, same body type)
   *
   * @example
   * ```typescript
   * craft()
   *   .id("report")
   *   .from(direct())
   *   .enrich(invoices())
   *   .tag("finance")
   *   .to(summarise())
   * ```
   */
  tag(value: Tag | readonly Tag[]): this {
    this.pushStep(new TagStep(tagNames(value)));
    return this;
  }

  /**
   * Join the exchange to another journey: re-stamp its correlation id, its
   * causation id, or both. Body type is unchanged.
   *
   * For a channel that cannot carry the trace context itself (a webhook
   * back from GitHub, a reply by mail): look up where the artefact came
   * from in an earlier step, then return its ids here. A falsy result
   * leaves the exchange as it is. The step rebinds the exchange's logger
   * and emits `route:exchange:correlated` with the old and new ids, which
   * is why `.header()` refuses both keys.
   *
   * @param correlator - Returns `{ correlationId?, causationId? }`, or a falsy value to leave the exchange as it is
   * @returns This builder (same subclass, same body type)
   */
  correlate(
    correlator: (
      exchange: ExchangeOf<S>,
    ) => ReturnType<CallableCorrelator<S["body"]>>,
  ): this {
    this.pushStep(
      new CorrelateStep<S["body"]>(correlator as CallableCorrelator<S["body"]>),
    );
    return this;
  }

  /**
   * Write one log line from inside the flow, on the exchange passing
   * through: the line carries that exchange's id and lands in step order.
   * The exchange is unchanged.
   *
   * The message is a fixed string and everything variable goes in
   * `bindings`, so an aggregator can group and count by message. `level`
   * and `bindings` see the exchange read-only, and a throw from either
   * costs the line, never the exchange: it is reported once at `warn` and
   * the route carries on.
   *
   * There is no `error` level here: a failure is logged once, at the
   * boundary that handles it.
   *
   * @param level - `trace`, `debug`, `info` or `warn`, or a function choosing one per exchange
   * @param message - The line's fixed message
   * @param bindings - The fields the line carries, computed from the exchange
   * @example
   * ```ts
   * .log("info", "Order received", (ex) => ({ orderId: ex.body.id }))
   * .log((ex) => (ex.body.items.length === 0 ? "debug" : "info"), "Sweep done")
   * ```
   */
  log(
    level: LogStepLevel<ExchangeOf<S>>,
    message: string,
    bindings?: LogStepBindings<ExchangeOf<S>>,
  ): this {
    const logStep = new LogStep(
      level as LogStepLevel,
      message,
      bindings as LogStepBindings | undefined,
    );
    exemptFromDigest(logStep);
    this.pushLabelled(logStep, "log");
    return this;
  }

  /**
   * Map fields from the current body into a new object. Sugar for
   * `.transform(mapper({...}))`.
   *
   * @template Return - The body after mapping
   * @param fieldMappings - Output field names to extractor functions
   * @example
   * ```ts
   * .map<DbUser>({
   *   id: (apiUser) => apiUser.userId,
   *   name: (apiUser) => apiUser.fullName,
   * })
   * ```
   */
  map<Return>(fieldMappings: {
    [K in keyof Return]: (src: S["body"]) => Return[K];
  }): Retyped<this, SetBody<S, Return>> {
    this.pushLabelled(
      new TransformStep(
        mapper(
          fieldMappings as unknown as Record<string, (src: unknown) => unknown>,
        ),
      ),
      "map",
    );
    return this.retype<Return>();
  }

  /**
   * Validate the body against a Standard Schema and continue with its
   * output. Sugar for `.validate(schema(standardSchema))`; a failure
   * throws RC5002.
   *
   * @param standardSchema - Any Standard Schema v1 (Zod, Valibot, ArkType)
   * @example
   * ```ts
   * craft()
   *   .from(source)
   *   .schema(z.object({ name: z.string() }))
   *   .to(dest)
   * ```
   */
  schema<Schema extends StandardSchemaV1>(
    standardSchema: Schema,
  ): Retyped<this, SetBody<S, StandardSchemaV1.InferOutput<Schema>>> {
    this.pushLabelled(new ValidateStep(schema(standardSchema)), "schema");
    return this.retype<StandardSchemaV1.InferOutput<Schema>>();
  }

  /** Push a step shown under a sugar method's name rather than its operation. */
  private pushLabelled(step: Step<Adapter>, label: string): void {
    step.label = label;
    this.pushStep(step);
  }

  /**
   * Execute a side effect without changing the data. Fire-and-forget --
   * the tap runs asynchronously (tracked for drain) while the main flow
   * continues. Tap receives a snapshot of the exchange (body/headers
   * cloned). Accepts a Destination (send), a fetch-only Enricher (fetch and
   * discard, e.g. `.tap(http({ url }))` as a fire-and-forget call), or a
   * function form. Errors are emitted as events and rethrown for
   * observability, but do not stop the pipeline.
   *
   * @param target - Destination, Enricher, or callable for the side effect
   * @returns This builder (same subclass, same body type)
   */
  tap(target: TapTarget<S["body"], ExchangeOf<S>>): this {
    this.pushStep(new TapStep<S["body"]>(target as TapTarget<S["body"]>));
    return this;
  }

  /**
   * Filter the exchange based on a predicate. Return `true` to keep the
   * exchange, `false` to drop it, or `{ reason: string }` to drop with
   * an explanation recorded in telemetry.
   *
   * @param filter - Filter adapter or callable predicate
   * @returns This builder (same subclass, same body type)
   */
  filter(
    filter: Filter<S["body"]> | CallableFilter<S["body"], ExchangeOf<S>>,
  ): this {
    this.pushStep(
      new FilterStep<S["body"]>(
        filter as Filter<S["body"]> | CallableFilter<S["body"]>,
      ),
    );
    return this;
  }

  /**
   * Sample exchanges by count or time interval, passing the admitted ones
   * and dropping the rest (silently, like a `filter` returning false).
   * Useful for reducing volume from a high-frequency source while staying
   * representative. Pass exactly one of `every` (count-based: every Nth
   * exchange) or `intervalMs` (time-based: the first exchange per window).
   * Sampler state is per-route.
   *
   * @param options - `{ every }` for count-based or `{ intervalMs }` for time-based sampling
   * @returns This builder (same subclass, same body type)
   */
  sample(options: SampleOptions): this {
    this.pushStep(new SampleStep(options));
    return this;
  }

  /**
   * Suppress duplicate exchanges by a derived key, so the same input is not
   * processed more than once. The key is derived from the body by default
   * (SHA-256 of its JSON serialisation) or from an explicit `key` function.
   * A key is reserved on entry and committed when the exchange completes
   * (released on failure, so an errored input may retry); a duplicate is
   * dropped silently. State is in-memory and per-route.
   *
   * @param options - Optional `key` deriver, `ttl` (ms), and `maxKeys` bound
   * @returns This builder (same subclass, same body type)
   */
  dedupe(options?: DedupeOptions): this {
    this.pushStep(new DedupeStep(options));
    return this;
  }

  /**
   * Validate the exchange body using a Validator adapter or callable. On
   * success the (possibly coerced) return value replaces the body. On
   * failure the adapter throws and the route error handler (if configured)
   * or the default error path handles it. For Standard Schema, prefer the
   * `.schema()` sugar or pass the `schema()` factory.
   *
   * A validator that returns or throws `outcome.refuse(reason, { kind })`
   * refuses the caller: the run ends as refused, and the door that
   * dispatched it answers with the kind and the reason, as it does a
   * validate hook's refusal. `.error()` is not asked, since nothing failed. A plain throw stays the instance's failure and
   * reaches a caller as at most its code.
   *
   * @example
   * ```ts
   * craft()
   *   .from(direct<{ title: string; existing?: Page }>())
   *   .validate((exchange) =>
   *     exchange.body.existing === undefined
   *       ? exchange.body
   *       : outcome.refuse("A page with this title already exists.", { kind: "conflict" }),
   *   )
   *   .to(writePage);
   * ```
   *
   * @param validator - Validator adapter or callable
   * @returns The subclass builder re-typed to the validator's output body
   * @template R - Output body type after validation (defaults to the current body)
   */
  validate<R = S["body"]>(
    validator:
      Validator<S["body"], R> | CallableValidator<S["body"], R, ExchangeOf<S>>,
  ): Retyped<this, SetBody<S, Validated<S["body"], R>>> {
    this.pushStep(
      new ValidateStep<S["body"], R>(
        validator as Validator<S["body"], R> | CallableValidator<S["body"], R>,
      ),
    );
    return this.retype<Validated<S["body"], R>>();
  }

  /**
   * Symbol-keyed append, so code outside the builder can push a step
   * without `pushStep` becoming public API.
   *
   * @internal
   */
  [PUSH_STEP]<T extends Adapter>(step: Step<T>): this {
    this.pushStep(step);
    return this;
  }
}
