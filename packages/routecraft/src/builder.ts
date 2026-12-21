import { randomUUID } from "node:crypto";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { type Duration, parseDuration } from "./shared/duration.ts";
import {
  RENAMED_TO_INPUT,
  rejectStaleOptions,
} from "./shared/stale-options.ts";
import {
  isCronCadence,
  MANUAL_REFRESH,
  NEVER_FORCE,
  type EnablementOptions,
  type EnablementPredicate,
  type RouteEnablement,
} from "./enablement.ts";
import { BRAND, setBrand } from "./brand.ts";
import {
  StepBuilderBase,
  type BuilderState,
  type PathState,
  type Retyped,
  type SetBody,
} from "./step-builder-base.ts";
import { BUILDER_KIND, CATALOGUE } from "./dsl-symbol.ts";
import type { PluginRouteOptions, StepCatalogue } from "./kernel/steps.ts";
import { shippedCatalogue, type ShippedPlugins } from "./kernel/steps.ts";
import {
  type RouteDefinition,
  type ErrorHandler,
  type RouteErrorOptions,
  type RouteDiscovery,
  type RouteVisibility,
  type RouteSchemas,
  type Tag,
} from "./route.ts";
import {
  CraftContext,
  type StoreRegistry,
  type CraftConfig,
} from "./context.ts";
import { rcError } from "./error.ts";
import { configuredHandlers } from "./context.ts";
import { CraftClient } from "./client.ts";
import type { EventHandler, EventName, SubscribeOptions } from "./types.ts";
import { SimpleConsumer } from "./consumers/simple.ts";
import { BatchConsumer } from "./consumers/batch.ts";
import {
  type Source,
  type SourceLike,
  type SourceList,
  toSource,
} from "./operations/from.ts";
import type { Adapter, Step, Consumer, ConsumerType } from "./types.ts";
import { OperationType } from "./exchange.ts";
import {
  alwaysDefers,
  applyResolvedSites,
  nestedStepsOf,
} from "./kernel/continuation/sites.ts";
import type { WrapperStep } from "./operations/wrapper.ts";
import {
  AUTHENTICATES,
  SOURCE_TRAITS,
  type SourceTraits,
} from "./dsl-symbol.ts";
import {
  type Splitter,
  type CallableSplitter,
  SplitStep,
} from "./operations/split.ts";
import {
  type Aggregator,
  type CallableAggregator,
  AggregateStep,
  defaultAggregate,
} from "./operations/aggregate.ts";
import {
  buildChoiceStep,
  compilePath,
  type ChoiceDescriptor,
  type Path,
} from "./operations/choice.ts";
import { MulticastStep } from "./operations/multicast.ts";
import {
  buildDispatchStep,
  type DispatchStrategy,
  type DispatchTarget,
} from "./operations/dispatch.ts";
import {
  buildDebounceStep,
  type DebounceOptions,
} from "./operations/debounce.ts";
import type { AuthorizeOptions } from "./authorize-options.ts";
import { identified, stepsDigest } from "./kernel/continuation/identity.ts";
import {
  type CacheOptions,
  assignCacheSites,
  resolveCacheOptions,
  type ResolvedCacheOptions,
} from "./operations/cache-wrapper.ts";
import {
  type RetryOptions,
  type ResolvedRetryOptions,
  resolveRetryOptions,
} from "./operations/retry-wrapper.ts";
import {
  type ResolvedTimeoutOptions,
  resolveTimeoutOptions,
} from "./operations/timeout-wrapper.ts";
import {
  type ThrottleOptions,
  type ResolvedThrottleOptions,
  resolveThrottleOptions,
} from "./operations/throttle-wrapper.ts";
import {
  type CircuitBreakerOptions,
  type ResolvedCircuitBreakerOptions,
  resolveCircuitBreakerOptions,
} from "./operations/circuit-breaker-wrapper.ts";
import {
  type ConcurrencyOptions,
  type ResolvedConcurrencyOptions,
  resolveConcurrencyOptions,
} from "./operations/concurrency-wrapper.ts";

/**
 * Builder for creating a Routecraft context with routes and configuration.
 *
 * This builder provides a fluent API for configuring and creating a CraftContext
 * with routes, startup/shutdown handlers, and initial store values.
 *
 * @example
 * ```typescript
 * // Create a context with routes and handlers
 * const { context, client } = await new ContextBuilder()
 *   .with({ store: new Map() })
 *   .on('context:starting', ({ ts }) => console.log('Starting at', ts))
 *   .store('routecraft.adapter.channel.store', new Map())
 *   .routes(routes1)
 *   .routes([routes2, routes3])
 *   .build();
 *
 * // Start the context to begin processing
 * await context.start();
 *
 * // Dispatch messages programmatically
 * await client.sendDirect('my-endpoint', { data: 'hello' });
 * ```
 *
 * Plugins run before routes are registered, allowing them to:
 * - Set up stores and state
 * - Dynamically register additional routes
 * - Subscribe to lifecycle events
 * - Perform other initialization
 */
/** The handlers a builder holds for one event, each with its options. */
type BuilderSubscriptions = Map<
  EventHandler<EventName>,
  SubscribeOptions | undefined
>;

export class ContextBuilder {
  protected config?: CraftConfig;
  protected definitions: RouteDefinition[] = [];
  protected initialStores = new Map<
    keyof StoreRegistry,
    StoreRegistry[keyof StoreRegistry]
  >();
  protected eventHandlers = new Map<EventName, BuilderSubscriptions>();
  protected onceHandlers = new Map<EventName, BuilderSubscriptions>();
  protected plugins: Array<import("./kernel/plugin.ts").Plugin> = [];

  constructor() {}

  /**
   * Configure the context with the provided config object.
   *
   * Merge semantics across multiple `with()` calls are not symmetric:
   *
   * - `plugins` accumulates: every `with()` call appends its `plugins[]`
   *   to a builder-side list. Builder stores and event handlers also
   *   accumulate.
   * - Every other key (`store`'s value map aside, plus `cron`, `direct`,
   *   `http`, `mail`, `telemetry`, and any ecosystem-augmented keys such
   *   as `llm`, `mcp`) is last-writer-wins: a second `with()` replaces
   *   the previously stored config object, and only the most recent
   *   non-`plugins` keys reach the constructor.
   *
   * If you need to combine non-`plugins` keys across sources, merge them
   * into a single object before calling `with()` (or call `with()` once).
   *
   * @param config The configuration object for the context
   * @returns This builder instance for method chaining
   */
  with(config: CraftConfig): this {
    this.config = config;

    // Extract store entries if provided
    if (config.store) {
      for (const [key, value] of config.store.entries()) {
        this.initialStores.set(key, value);
      }
    }

    // Extract event handlers if provided
    for (const [event, given] of Object.entries(config.on ?? {})) {
      for (const { handler, options } of configuredHandlers(given)) {
        this.on(event as EventName, handler, options);
      }
    }

    // Accumulate plugins across multiple with() calls. The CraftContext
    // constructor handles config.cron, config.direct, config.http,
    // config.mail, and config.telemetry from `this.config`; we don't
    // duplicate those conversions here. Only `plugins` needs to be
    // accumulated because successive with() calls overwrite this.config.
    if (config.plugins) {
      this.plugins.push(...config.plugins);
    }

    return this;
  }

  // binders(...) API removed

  /**
   * Register an event listener to be attached to the built context.
   */
  on<K extends EventName>(
    event: K,
    handler: EventHandler<K>,
    options?: SubscribeOptions,
  ): this {
    const subscriptions: BuilderSubscriptions =
      this.eventHandlers.get(event) ?? new Map();
    subscriptions.set(handler as unknown as EventHandler<EventName>, options);
    this.eventHandlers.set(event, subscriptions);
    return this;
  }

  /**
   * Register a one-time event listener to be attached to the built context.
   * The handler fires once and then auto-unsubscribes.
   */
  once<K extends EventName>(
    event: K,
    handler: EventHandler<K>,
    options?: SubscribeOptions,
  ): this {
    const subscriptions: BuilderSubscriptions =
      this.onceHandlers.get(event) ?? new Map();
    subscriptions.set(handler as unknown as EventHandler<EventName>, options);
    this.onceHandlers.set(event, subscriptions);
    return this;
  }

  /**
   * Add an initial value to the context store.
   *
   * @template K The store key type
   * @param key The store key
   * @param value The initial value for the store
   * @returns This builder instance for method chaining
   *
   * @example
   * ```typescript
   * // Add an initial channel store
   * builder.store('routecraft.adapter.channel.store', new Map());
   * ```
   */
  store<K extends keyof StoreRegistry>(key: K, value: StoreRegistry[K]): this {
    this.initialStores.set(key, value);
    return this;
  }

  /**
   * Add routes to the context.
   *
   * Routes can be added as individual RouteDefinitions, RouteBuilders, or arrays of either.
   * RouteBuilder-like objects (duck-typed by having a .build() that returns RouteDefinition[])
   * are supported so that builders from another copy of the package (e.g. CLI vs user module)
   * are still recognized.
   *
   * Every argument counts, so `routes(a, b)` adds both. Taking only the
   * first would drop the rest without a word anywhere types are not
   * checked: plain JavaScript, esbuild, `node --experimental-strip-types`.
   *
   * @param routes Route definitions/builders to add, individually or in arrays
   * @returns This builder instance for method chaining
   *
   * @example
   * ```typescript
   * // Add a single route
   * builder.routes(myRoute);
   *
   * // Add multiple routes
   * builder.routes(route1, route2, route3);
   * builder.routes([route1, route2, route3]);
   *
   * // Add a route builder
   * builder.routes(
   *   craft()
   *     .from(simple("hello"))
   *     .log("info", "Done")
   * );
   * ```
   */
  routes(...routes: RoutesArgument[]): this {
    const addOne = (route: RouteDefinition | AnyRouteBuilder): void => {
      // Structural check, matching `AnyRouteBuilder` (and the duck-typing
      // promise above): anything with a callable `.build()` is treated as
      // a builder. The brand check alone would misclassify unbranded
      // structural builders as RouteDefinitions; RouteDefinition has no
      // `build`, so the duck-type cannot misfire the other way.
      if (typeof (route as Partial<AnyRouteBuilder>).build === "function") {
        this.definitions.push(...(route as AnyRouteBuilder).build());
      } else {
        this.definitions.push(route as RouteDefinition);
      }
    };

    routes.flat().forEach(addOne);
    return this;
  }

  /**
   * Build and return a configured CraftContext and CraftClient.
   *
   * This finalizes the configuration, runs plugins, and creates a ready-to-use
   * context with all the configured routes, handlers, and store values.
   * The client provides a programmatic API for dispatching messages into routes.
   *
   * @returns A promise resolving to `{ context, client }`
   *
   * @example
   * ```typescript
   * const { context, client } = await new ContextBuilder()
   *   .routes(capabilities)
   *   .build();
   *
   * await context.start();
   * await client.sendDirect('greet', { name: 'World' });
   * ```
   */
  async build(): Promise<{ context: CraftContext; client: CraftClient }> {
    // The builder accumulates plugins across multiple with() calls into
    // `this.plugins`; replace `config.plugins` with the accumulated list so
    // the constructor sees the union, not just the last with()'s plugins.
    // Config keys like `telemetry`, `mail`, and registered config appliers
    // (e.g. `llm`, `mcp`) are converted into plugins inside the constructor
    // and run before user `plugins[]`; see CraftContext.constructor.
    const mergedConfig: CraftConfig = {
      ...this.config,
      plugins: this.plugins,
    };
    const ctx = new CraftContext(mergedConfig);

    // Add stores from builder (config stores already added in constructor)
    for (const [key, value] of this.initialStores) {
      if (!this.config?.store?.has(key)) {
        ctx.setStore(key, value);
      }
    }

    // Attach event handlers from builder. `config.on` handlers are already
    // registered by the constructor, but the builder's `eventHandlers` map
    // also contains them (with the same handler references), so the
    // CraftContext's Set-based registry deduplicates.
    for (const [event, subscriptions] of this.eventHandlers.entries()) {
      for (const [handler, options] of subscriptions) {
        ctx.on(event, handler, options);
      }
    }

    // Attach one-time event handlers from builder (config once handlers already added in constructor)
    for (const [event, subscriptions] of this.onceHandlers.entries()) {
      for (const [handler, options] of subscriptions) {
        ctx.once(event, handler, options);
      }
    }

    // Run plugins before routes are registered (context runs config.plugins),
    // then register the routes. A failure in EITHER leaves plugins applied
    // that nobody can reach, because build() returns no context to tear down:
    // unwind them here and rethrow the original error unchanged.
    try {
      await ctx.initPlugins();
      ctx.registerRoutes(...this.definitions);
    } catch (err) {
      await ctx.unwindFailedBuild();
      throw err;
    }

    return { context: ctx, client: new CraftClient(ctx) };
  }
}

/**
 * Any route builder, regardless of its tracked {@link BuilderState}.
 *
 * `RouteBuilder<S>` is invariant in its state bag (the body type appears in
 * both parameter and return positions), so a fully chained
 * `RouteBuilder<{ body: X }>` is not assignable to
 * `RouteBuilder<BuilderState>`. Positions that accept "some finished route
 * builder" (`ContextBuilder.routes`, the CLI loader, test harnesses) only
 * ever call `.build()`, which does not involve the bag at all, so this
 * minimal structural alias is the correct parameter type for them.
 */
export type AnyRouteBuilder = Pick<RouteBuilder, "build">;

/** One argument to {@link ContextBuilder.routes}: a route, a builder, or a list of either. */
export type RoutesArgument =
  | RouteDefinition
  | AnyRouteBuilder
  | readonly (RouteDefinition | AnyRouteBuilder)[];

/**
 * Options for configuring a route.
 */
export type RouteOptions = Partial<Pick<RouteDefinition, "consumer">> & {
  /**
   * Unique identifier for the route.
   */
  id: string;
};

/**
 * Builder for creating route definitions with a fluent API.
 *
 * This builder provides methods for defining the steps in a route,
 * including sources, transformations, filters, destinations, and more.
 *
 * The type parameter tracks the data type flowing through the route
 * at each step, providing type safety throughout the route definition.
 *
 * @template S The {@link BuilderState} bag tracking the data flowing through the route
 *
 * @example
 * ```typescript
 * // Create a simple route that processes a string
 * const route = craft()
 *   .from(simple("Hello, World!"))
 *   .transform(msg => msg.toUpperCase())
 *   .log("info", "Done")
 * ```
 */

/**
 * @internal
 *
 * Verifies a finalised route honours the route-scope `.cache()` contract.
 *
 * Route-scope `.cache()` caches a single terminal body per source message.
 * A bare `.split()` produces N terminal exchanges with no fold-back, so
 * there is no single value to cache. A `.split()` that is balanced by a
 * matching `.aggregate()` collapses the children back into one terminal
 * body, which is cacheable.
 *
 * The check counts nesting depth across the step list: every `split`
 * increments, every `aggregate` decrements. A non-zero depth at the end
 * of the route means at least one `split` was not aggregated, so the
 * route is rejected with `RC5003`.
 *
 * A reachable `.defer()` is refused for a related reason: the cache
 * filters sit OUTSIDE the user pipeline (check before it, store after it),
 * while a deferral exits the pipeline and a resume re-enters it partway down.
 * Neither filter would run on either execution, so the route would carry a
 * `.cache()` that silently never caches.
 *
 * A reachable `.authenticate()` is refused because the cache check runs
 * before the pipeline: a hit would return a stored response without
 * running authentication, and the key could not see the principal it would
 * have minted. This holds for a custom key too.
 *
 * Step-scope `.cache()` is unaffected; it wraps a single inner step and
 * never participates in this check.
 */
function assertRouteScopeCacheCompatibility(route: RouteDefinition): void {
  if (route.cache === undefined) return;

  if (containsAuthenticate(route.steps)) {
    throw rcError("RC5003", undefined, {
      message:
        `Route "${route.id}" has route-scope .cache() and an .authenticate() step. ` +
        `The cache check runs before the pipeline, so a hit would return a cached response ` +
        `without running .authenticate(). Cache the expensive step with a step-scope ` +
        `.cache() placed after .authenticate() instead.`,
    });
  }

  if (alwaysDefers(route)) {
    throw rcError("RC5003", undefined, {
      message:
        `Route "${route.id}" has route-scope .cache() and a reachable .defer(). ` +
        `The cache filters wrap the user pipeline, but a deferred exchange exits it and ` +
        `resumes partway down, so neither the check nor the store would ever run and the ` +
        `cache would silently do nothing. Cache the expensive step with a step-scope ` +
        `.cache() instead, or drop the route-scope one.`,
    });
  }

  let depth = 0;
  for (const step of route.steps) {
    if (step.operation === OperationType.SPLIT) {
      depth++;
    } else if (step.operation === OperationType.AGGREGATE && depth > 0) {
      depth--;
    }
  }

  if (depth > 0) {
    throw rcError("RC5003", undefined, {
      message:
        `Route "${route.id}" has route-scope .cache() and an unbalanced .split() ` +
        `(no matching .aggregate()). A fire-and-forget split produces multiple ` +
        `terminal exchanges, so there is no single body to cache. ` +
        `Add an .aggregate() to fold the children back into one terminal ` +
        `value, or use step-scope .cache() to wrap the expensive operation.`,
    });
  }
}

/**
 * Apply what each source declares about its route (see {@link SourceTraits}):
 * refuse a sole source beside another one and a route-scope cache the source
 * cannot live with, and add its tags to the route's.
 *
 * @throws RC2001 for either refusal
 */
function applySourceTraits(
  id: string,
  sources: ReadonlyArray<Source<unknown>>,
  discovery: RouteDiscovery | undefined,
  hasRouteCache: boolean,
): RouteDiscovery | undefined {
  let tags = discovery?.tags ?? [];
  for (const source of sources) {
    const traits = (source as { [SOURCE_TRAITS]?: SourceTraits })[
      SOURCE_TRAITS
    ];
    if (traits === undefined) continue;
    if (traits.sole === true && sources.length > 1) {
      throw rcError("RC2001", undefined, {
        message: `Route "${id}": ${(source as { adapterId?: string }).adapterId ?? "this source"} must be the only source of its .from(). Give the other source its own route.`,
      });
    }
    if (traits.routeCache === false && hasRouteCache) {
      throw rcError("RC2001", undefined, {
        message:
          `Route "${id}": route-scope .cache() cannot sit on this route. ${traits.routeCacheRefusal ?? ""}`.trim(),
      });
    }
    for (const tag of traits.tags ?? []) {
      if (!tags.includes(tag)) tags = [...tags, tag];
    }
  }
  if (tags.length === 0 || tags === discovery?.tags) return discovery;
  return { ...discovery, tags };
}

/**
 * Whether any step in the tree, looking through wrapper stacks and into
 * nested sub-pipelines, establishes the principal.
 *
 * By mark and by shape rather than by class: the shipped step from the
 * package's other copy (a second install) is another class with the same
 * mark, and a class check would let a route-scope cache through on it.
 */
function containsAuthenticate(steps: ReadonlyArray<Step<Adapter>>): boolean {
  const wrappedOf = (step: Step<Adapter>): Step<Adapter> | undefined => {
    const inner = (step as Partial<WrapperStep>).wrapped;
    return typeof inner === "object" && inner !== null ? inner : undefined;
  };
  return steps.some((step) => {
    const seen = new Set<Step<Adapter>>();
    for (
      let current: Step<Adapter> | undefined = step;
      current !== undefined && !seen.has(current);
      current = wrappedOf(current)
    ) {
      seen.add(current);
      if ((current as { [AUTHENTICATES]?: unknown })[AUTHENTICATES] === true) {
        return true;
      }
    }
    return nestedStepsOf(step).some((nested) =>
      containsAuthenticate(nested.steps),
    );
  });
}

/**
 * Route-scope staging methods shared by both pre-`.from()` surfaces
 * ({@link PreFromBuilder} and {@link PreFromTypedBuilder}). Methods return
 * `this` so the chain keeps whichever surface it is on: staging calls after
 * a typed `.input()` do not lose the staged body type.
 *
 * @template S - The {@link BuilderState} bag carried into the next route
 */
export interface PreFromStaging<S extends BuilderState = BuilderState> {
  /** Set the route id for the next route. See {@link RouteBuilder.id}. */
  id(id: string): this;
  /** Set a human-readable title for the next route. See {@link RouteBuilder.title}. */
  title(value: string): this;
  /** Set a human-readable description for the next route. See {@link RouteBuilder.description}. */
  description(value: string): this;
  /** Gate the next route on a predicate. See {@link RouteBuilder.enabled}. */
  enabled(predicate: EnablementPredicate, options?: EnablementOptions): this;
  /** Set who may find the next route. See {@link RouteBuilder.visibility}. */
  visibility(level: RouteVisibility): this;
  /**
   * Declare input schemas for the next route and retype the chain. When a
   * body schema is given (bare, or as `{ body }`), the schema's inferred
   * output type becomes the body type the following `.from(source)` opens
   * the pipeline with, so no duplicated `.from<T>()` generic is needed.
   * See {@link RouteBuilder.input}.
   */
  input<Schema extends StandardSchemaV1>(
    schemas: Schema | (RouteSchemas & { body: Schema }),
  ): PreFromTypedBuilder<SetBody<S, StandardSchemaV1.InferOutput<Schema>>>;
  /** Declare input schemas (no body schema, so no retyping). See {@link RouteBuilder.input}. */
  input(schemas: RouteSchemas): this;
  /** Declare output schemas for the next route. See {@link RouteBuilder.output}. */
  output(schemas: RouteSchemas | StandardSchemaV1): this;
  /** Tag the next route. See {@link RouteBuilder.tag}. */
  tag(value: Tag | Tag[]): this;
  /** Configure batch processing for the next route. See {@link RouteBuilder.batch}. */
  batch(options?: { size?: number; flushInterval?: Duration }): this;
  /**
   * Attach a ROUTE-SCOPE error handler (catch-all) to the next route. The
   * step-scope variant lives on the post-`.from()` builder; position picks
   * the mode. See {@link RouteBuilder.error}.
   */
  error(handler: ErrorHandler, options?: RouteErrorOptions): this;
  /**
   * Configure ROUTE-SCOPE caching for the next route (whole-pipeline
   * memoisation); a failed exchange is never stored. After `.from()` only
   * the next step's output is cached, see {@link RouteBuilder.cache}.
   */
  cache(options?: CacheOptions<unknown>): this;
  /**
   * Configure a ROUTE-SCOPE retry for the next route (re-run the whole
   * pipeline on failure, chain position 7). The step-scope variant
   * lives on the post-`.from()` builder. See {@link RouteBuilder.retry}.
   */
  retry(options?: RetryOptions): this;
  /**
   * Configure a ROUTE-SCOPE timeout for the next route (per-attempt
   * deadline over the whole pipeline, chain position 8). The
   * step-scope variant lives on the post-`.from()` builder. See
   * {@link RouteBuilder.timeout}.
   */
  timeout(duration: Duration): this;
  /**
   * Configure a ROUTE-SCOPE throttle for the next route (rate-limit the
   * whole pipeline, chain position 5). The step-scope variant lives on
   * the post-`.from()` builder. See {@link RouteBuilder.throttle}.
   */
  throttle(options: ThrottleOptions): this;
  /**
   * Configure a ROUTE-SCOPE circuit breaker for the next route (protect
   * the whole pipeline, chain position 6). The step-scope variant lives
   * on the post-`.from()` builder. See {@link RouteBuilder.circuitBreaker}.
   */
  circuitBreaker(options: CircuitBreakerOptions): this;
  /**
   * Configure a ROUTE-SCOPE concurrency limiter (bulkhead) for the next
   * route (bound how many exchanges run the whole pipeline at once,
   * innermost resilience position). The step-scope variant lives on the
   * post-`.from()` builder. See {@link RouteBuilder.concurrency}.
   */
  concurrency(options: ConcurrencyOptions): this;
  /** Declare an authorization requirement on the next route. See {@link RouteBuilder.authorize}. */
  authorize(options?: AuthorizeOptions): this;
  /** Finalize and return the route definition(s). See {@link RouteBuilder.build}. */
  build: RouteBuilder<S>["build"];
}

/**
 * The route builder BEFORE `.from()`: only route-scope staging is reachable.
 *
 * `craft()` returns this type, and every staging method on the full
 * {@link RouteBuilder} (`.id()`, `.title()`, ...) flips the chain back into
 * it, so calling a pipeline operation (`.to()`, `.transform()`, `.split()`,
 * ...) before `.from()` is a COMPILE error rather than only the runtime
 * RC2001/RC2002 it has always been. The runtime guards remain for plain
 * JavaScript users; this interface is the type-level mirror of the same
 * contract.
 *
 * There is no separate runtime class: the value behind this type is the one
 * `RouteBuilder` instance, re-surfaced. `.from()` opens the route and hands
 * back the full pipeline surface. A `.input()` call with a body schema
 * flips the chain into {@link PreFromTypedBuilder} instead, which seeds
 * `.from()` with the schema's inferred body type.
 *
 * @template S - The {@link BuilderState} bag carried into the next route
 */
export type PreFromBuilder<S extends BuilderState = BuilderState> =
  PreFromSurface<S> & PluginRouteOptions<S>;

/** {@link PreFromBuilder} without the plugins' route options. */
export interface PreFromSurface<
  S extends BuilderState = BuilderState,
> extends PreFromStaging<S> {
  /**
   * Open the route: define its source(s) and enter the pipeline surface.
   * Derived from the class via an indexed-access type so the (ordering
   * sensitive) overload set is defined exactly once, on
   * {@link RouteBuilder.from}; a future overload change cannot diverge
   * between the pre-`from` and post-`from` surfaces.
   */
  from: RouteBuilder<S>["from"];
}

/**
 * The pre-`.from()` surface after `.input()` declared a body schema: the
 * schema's inferred output type is staged in `S`, and `.from(source)` opens
 * the pipeline with that body type instead of inferring (typically
 * `unknown`) from the source adapter. The engine validates every inbound
 * body against the schema before the first step runs, which is what makes
 * seeding the static type from the schema sound.
 *
 * An explicit `.from<T>(source)` generic still overrides the staged type.
 *
 * @template S - The {@link BuilderState} bag, body already set from the schema
 */
export type PreFromTypedBuilder<S extends BuilderState = BuilderState> =
  PreFromTypedSurface<S> & PluginRouteOptions<S>;

/** {@link PreFromTypedBuilder} without the plugins' route options. */
export interface PreFromTypedSurface<
  S extends BuilderState = BuilderState,
> extends PreFromStaging<S> {
  /**
   * Open the route with the body type staged by `.input()`. Accepts one or
   * more sources; multi-ingress routes require the `.input()` body schema
   * anyway (RC2001), so every channel validates to this one type. The
   * spread forms of {@link RouteBuilder.from} apply here too.
   */
  from(...sources: SourceList): Retyped<RouteBuilder<S>, S>;
  /**
   * Open the route with an explicit body type, overriding the staged one.
   */
  from<T>(...sources: SourceList): Retyped<RouteBuilder<S>, SetBody<S, T>>;
}

export class RouteBuilder<
  S extends BuilderState = BuilderState,
> extends StepBuilderBase<S> {
  declare readonly [BUILDER_KIND]: "route";
  protected currentRoute?: RouteDefinition;
  protected routes: RouteDefinition[] = [];
  /**
   * Routes whose id was generated because no `.id()` was staged, mapped to
   * whether their route-scope `.cache()` uses the default key.
   */
  private readonly unnamedRoutes = new WeakMap<RouteDefinition, boolean>();

  // Pending options set via .id() / .batch() / .error() / .description() / ... before .from()
  protected pendingOptions?:
    | {
        id?: string;
        consumer?: {
          type: ConsumerType<Consumer>;
          options?: unknown;
        };
        errorHandler?: ErrorHandler;
        errorPathSchema?: StandardSchemaV1;
        cacheConfig?: ResolvedCacheOptions;
        retryConfig?: ResolvedRetryOptions;
        timeoutConfig?: ResolvedTimeoutOptions;
        throttleConfigs?: ResolvedThrottleOptions[];
        circuitBreakerConfig?: ResolvedCircuitBreakerOptions;
        concurrencyConfigs?: ResolvedConcurrencyOptions[];
        discovery?: RouteDiscovery;
        enablement?: RouteEnablement;
        authorizers?: AuthorizeOptions[];
        visibility?: RouteVisibility;
        pluginOptions?: Record<string, Record<string, unknown[]>>;
      }
    | undefined;

  constructor(catalogue?: StepCatalogue) {
    super(catalogue);
    setBrand(this, BRAND.RouteBuilder);
    this.installSteps();
  }

  protected override atRouteScope(): boolean {
    return this.currentRoute === undefined || this.pendingOptions !== undefined;
  }

  protected override stageRouteOption(
    plugin: string,
    name: string,
    value: unknown,
  ): void {
    this.assertNoPendingWrappers(name);
    const all = { ...(this.pendingOptions?.pluginOptions ?? {}) };
    const own = { ...(all[plugin] ?? {}) };
    own[name] = [...(own[name] ?? []), value];
    all[plugin] = own;
    this.pendingOptions = {
      ...(this.pendingOptions ?? {}),
      pluginOptions: all,
    };
  }

  /**
   * Set the route id for the next route to be created.
   * Stages the id; does not affect the current route if one already exists.
   *
   * @param id - Unique route identifier (used in logs and context.getRouteById())
   * @returns This builder for chaining
   *
   * @example
   * ```typescript
   * craft().id('ingest-api').from(http({ path: '/ingest', method: 'POST' })).log("info", "Done").build();
   * ```
   */
  id(id: string): PreFromBuilder<NextRouteState<S>> {
    this.assertNoPendingWrappers("id");
    this.pendingOptions = { ...(this.pendingOptions ?? {}), id };
    return this.prelude();
  }

  /**
   * Set a human-readable title for the next route. Mirrored into the
   * direct / mcp registries so discovery consumers (agents, docs) can
   * display it alongside the id.
   */
  title(value: string): PreFromBuilder<NextRouteState<S>> {
    this.mergeDiscovery({ title: value });
    return this.prelude();
  }

  /**
   * Set a human-readable description for the next route. Used by
   * discovery-aware adapters when exposing the route to external consumers
   * (agents, MCP clients).
   */
  description(value: string): PreFromBuilder<NextRouteState<S>> {
    this.mergeDiscovery({ description: value });
    return this.prelude();
  }

  /**
   * Set who may find the next route and which implicit doors reach it.
   *
   * `"public"` is listed by the ops route listing, OpenAPI and the agent
   * catalogue. `"hidden"` is left out of those listings while ops dispatch by
   * id and `directTool` still reach it. `"internal"` is hidden and closed to
   * both, so only another route calls it. Sources the route declares itself
   * serve at every level, and public means listed, not unauthenticated.
   *
   * Without it, a route the application registers is `"public"` and one a
   * plugin registers is `"hidden"`.
   *
   * @example
   * ```typescript
   * craft()
   *   .id('transcribe-turn')
   *   .visibility('internal')
   *   .from(direct())
   *   .to(transcribe);
   * ```
   */
  visibility(level: RouteVisibility): PreFromBuilder<NextRouteState<S>> {
    if (level !== "public" && level !== "hidden" && level !== "internal") {
      throw rcError("RC2001", undefined, {
        message: `.visibility() takes "public", "hidden" or "internal", got ${JSON.stringify(level)}.`,
      });
    }
    if (this.pendingOptions?.visibility !== undefined) {
      throw rcError("RC2001", undefined, {
        message: `Route metadata already declared: .visibility() can only be called once per route.`,
      });
    }
    this.pendingOptions = { ...(this.pendingOptions ?? {}), visibility: level };
    return this.prelude();
  }

  /**
   * Gate the next route on a predicate. A route whose predicate is false is
   * `disabled`: registered and known to the context, not started, not
   * intaking, and not advertised as an agent tool.
   *
   * This is what makes "the agent cannot call this until I supply
   * credentials" true by construction. The tool surface is derived from what
   * the context has enabled, so a disabled capability is never offered to
   * the model rather than being offered and failing when called.
   *
   * Returning `true` enables the route. Returning a STRING disables it and
   * that string is the reason ops reports, which is why there is no separate
   * reason argument: one declaration cannot drift from the other. A
   * predicate that throws leaves the route disabled with the error message
   * as its reason and never fails the boot, because a missing credential is
   * a configuration state and not a reason to take the process down.
   *
   * Route metadata, not a filter: this decides whether the route runs at
   * all, so it sits beside `.id()` and `.description()` and never enters the
   * pre-from filter chain. It is evaluated per route lifecycle, never per
   * exchange.
   *
   * @param predicate - Returns `true`, or a string naming why it is off.
   * @param options - `refresh` re-evaluates on an interval or a cron
   *   schedule. Omitted (or `"manual"`) is MANUAL: evaluated once as the
   *   route starts and never again until something explicitly asks, which
   *   keeps the common environment-variable case free of any recurring cost.
   *
   * @example
   * ```typescript
   * craft()
   *   .id('mail-inbound')
   *   .description('Triage inbound mail')
   *   .enabled(() =>
   *     env.MAIL_USER && env.MAIL_APP_PASSWORD
   *       ? true
   *       : 'MAIL_USER and MAIL_APP_PASSWORD are not set',
   *   )
   *   .from(mail({ account: 'default', folder: 'INBOX' }))
   *   .to(direct('triage'));
   * ```
   */
  enabled(
    predicate: EnablementPredicate,
    options?: EnablementOptions,
  ): PreFromBuilder<NextRouteState<S>> {
    if (typeof predicate !== "function") {
      throw rcError("RC2001", undefined, {
        message: `.enabled() takes a predicate function returning true or a reason string, got ${typeof predicate}.`,
      });
    }
    if (this.pendingOptions?.enablement !== undefined) {
      throw rcError("RC2001", undefined, {
        message: `Route metadata already declared: .enabled() can only be called once per route.`,
      });
    }
    // Resolved here rather than at start so a malformed cadence fails while
    // the route is being built, which is where every other staged option
    // fails, instead of surfacing as a dead refresh timer at boot.
    if (
      options?.refresh !== undefined &&
      options.refresh !== MANUAL_REFRESH &&
      !isCronCadence(options.refresh)
    ) {
      parseDuration(options.refresh as Duration, ".enabled({ refresh })");
    }
    // Resolved here for the same reason the cadence is: a malformed grace
    // must fail while the route is being built, not when a transition
    // eventually needs it.
    if (
      options?.drainGrace !== undefined &&
      options.drainGrace !== NEVER_FORCE
    ) {
      parseDuration(options.drainGrace, ".enabled({ drainGrace })", 0);
    }
    this.pendingOptions = {
      ...(this.pendingOptions ?? {}),
      enablement: {
        predicate,
        ...(options?.refresh !== undefined ? { refresh: options.refresh } : {}),
        ...(options?.drainGrace !== undefined
          ? { drainGrace: options.drainGrace }
          : {}),
      },
    };
    return this.prelude();
  }

  /**
   * Declare input schemas for the next route. The engine validates incoming
   * message bodies and headers against these schemas before any pipeline
   * step runs, so the pipeline never sees an invalid message. A failure
   * throws `RC5065`, which a route `.error()` handler can recover;
   * unrecovered, it emits `route:exchange:failed`. Accepts either a bundle
   * (`{ body, headers }`) or a bare Standard Schema as a body-only shorthand.
   *
   * Issue messages are client-facing. The `http()` source and the ops
   * dispatch door answer an unrecovered failure with 400 carrying each
   * issue's path and message verbatim, so a custom message on a refinement
   * or an async validator reaches the caller as written: keep internal
   * detail out of it.
   *
   * When a body schema is given, the chain is retyped: the following
   * `.from(source)` opens the pipeline with the schema's inferred output
   * type, so the type does not have to be repeated as a `.from<T>()`
   * generic. An explicit `.from<T>()` still overrides the staged type.
   *
   * @example
   * ```typescript
   * craft()
   *   .id('lookup-user')
   *   .input({ body: UserQuerySchema })
   *   .from(direct())
   *   // the body is already typed as the schema output
   *   .transform((body) => findUser(body.userId))
   * ```
   */
  input<Schema extends StandardSchemaV1>(
    schemas: Schema | (RouteSchemas & { body: Schema }),
  ): PreFromTypedBuilder<SetBody<S, StandardSchemaV1.InferOutput<Schema>>>;
  input(schemas: RouteSchemas): PreFromBuilder<NextRouteState<S>>;
  input(
    schemas: RouteSchemas | StandardSchemaV1,
  ):
    | PreFromBuilder<NextRouteState<S>>
    | PreFromTypedBuilder<SetBody<S, unknown>> {
    this.mergeDiscovery({ input: this.normalizeSchemas(schemas) });
    return this.prelude();
  }

  /**
   * Declare output schemas for the next route. The engine validates the
   * final exchange against these schemas before the primary destination
   * fires; a validation failure is routed to the error handler. Accepts
   * either a bundle (`{ body, headers }`) or a bare Standard Schema as a
   * body-only shorthand.
   */
  output(
    schemas: RouteSchemas | StandardSchemaV1,
  ): PreFromBuilder<NextRouteState<S>> {
    this.mergeDiscovery({ output: this.normalizeSchemas(schemas) });
    return this.prelude();
  }

  /**
   * Tag the next route. Accepts a single tag or an array; multiple
   * `.tag()` calls before `.from()` accumulate (deduplicated, insertion
   * order preserved). Empty strings are rejected.
   *
   * Tags drive selectors like `tools({ tagged: "read-only" })` in
   * `@routecraft/ai`; use the `KnownTag` literals (`"read-only"`,
   * `"destructive"`, `"idempotent"`, `"open-world"`) where they fit, and any
   * string otherwise. On a route exposed via `.from(mcp())`, these four tags
   * also derive the MCP tool annotation hints (`readOnlyHint`,
   * `destructiveHint`, `idempotentHint`, `openWorldHint`), so the same fact is
   * declared once; explicit `annotations` on `mcp()` still override per-key.
   */
  tag(value: Tag | Tag[]): PreFromBuilder<NextRouteState<S>> {
    const incoming = (Array.isArray(value) ? value : [value]).map((t) => {
      if (typeof t !== "string" || t.trim() === "") {
        throw rcError("RC2001", undefined, {
          message: `Route .tag() value must be a non-empty string.`,
        });
      }
      return t.trim();
    });
    const existing = this.pendingOptions?.discovery?.tags ?? [];
    const merged = [...existing];
    for (const t of incoming) if (!merged.includes(t)) merged.push(t);
    this.mergeDiscovery({ tags: merged });
    return this.prelude();
  }

  private mergeDiscovery(partial: Partial<RouteDiscovery>): void {
    const existing = this.pendingOptions?.discovery;
    if (partial.input !== undefined && existing?.input !== undefined) {
      throw rcError("RC2001", undefined, {
        message: `Route metadata already declared: .input() can only be called once per route.`,
      });
    }
    if (partial.output !== undefined && existing?.output !== undefined) {
      throw rcError("RC2001", undefined, {
        message: `Route metadata already declared: .output() can only be called once per route.`,
      });
    }
    this.pendingOptions = {
      ...(this.pendingOptions ?? {}),
      discovery: { ...(existing ?? {}), ...partial },
    };
  }

  private normalizeSchemas(
    value: RouteSchemas | StandardSchemaV1,
  ): RouteSchemas {
    return "~standard" in value ? { body: value as StandardSchemaV1 } : value;
  }

  /**
   * Configure batch processing for the next route to be created.
   * Stages the batch consumer; does not affect the current route if one already exists.
   *
   * @param options - Optional `size` (batch size) and `flushInterval`
   * @returns This builder for chaining
   *
   * @example
   * ```typescript
   * craft().batch({ size: 10, flushInterval: "1s" }).from(timer({ interval: "1s" })).log("info", "Done").build();
   * ```
   */
  batch(options?: {
    size?: number;
    flushInterval?: Duration;
  }): PreFromBuilder<NextRouteState<S>> {
    rejectStaleOptions(options, "batch");
    const mapped = {
      size: options?.size,
      time:
        options?.flushInterval === undefined
          ? undefined
          : parseDuration(options.flushInterval, "batch({ flushInterval })"),
    };
    this.pendingOptions = {
      ...(this.pendingOptions ?? {}),
      consumer: {
        type: BatchConsumer,
        options: mapped,
      },
    };
    return this.prelude();
  }

  /**
   * Attach an error handler. Dual-mode based on position relative to
   * `.from()`:
   *
   * - **Before `.from()`** (route scope): stages a catch-all for the
   *   route's pipeline. When any step throws an unhandled error the
   *   handler runs and the pipeline does NOT resume; the handler's
   *   return value becomes the route's final exchange body.
   * - **After `.from()`** (step scope): wraps the immediately next
   *   step. When that step throws the handler runs, its return value
   *   replaces `exchange.body`, and the pipeline continues with the
   *   next step. Subsequent steps see the recovery as if nothing went
   *   wrong.
   *
   * The handler signature is identical in both positions
   * (`(error, exchange, forward) => unknown`). When a step-scope
   * handler itself throws, the wrapper rethrows so a route-scope
   * handler (when set) catches it; otherwise the default error path
   * fires (`route:error`, `context:error`, `route:exchange:failed`). The
   * route is NOT stopped.
   *
   * @param handler - Receives the error, the exchange at the point of
   *   failure, and a `forward` function to delegate to another route
   *   via the direct adapter.
   * @returns This builder for chaining
   *
   * @example Route-scope catch-all
   * ```ts
   * craft()
   *   .id('process-orders')
   *   .error((err, ex, forward) => forward('error-route', { reason: String(err) }))
   *   .from(timer({ interval: "1m" }))
   *   .to(dangerousDestination)
   * ```
   *
   * @example Step-scope recovery (pipeline continues)
   * ```ts
   * craft()
   *   .id('resilient-pipeline')
   *   .from(timer({ interval: "1m" }))
   *   .transform(prepareRequest)
   *   .error((err) => ({ fallback: true, reason: String(err) }))
   *   .to(http({ url: 'https://flaky.api/endpoint' }))
   *   .to(database())
   * ```
   *
   * wrapper pattern. See `.standards/resilience-wrappers.md`.
   *
   * @param options - Route scope only. `input`: what a resume payload must
   *   satisfy when the handler parks the exchange with `recovery.defer()`,
   *   validated at the resume door. A step-scope handler cannot park, so
   *   declaring one there is `RC5003`.
   */
  override error(handler: ErrorHandler, options: RouteErrorOptions = {}): this {
    rejectStaleOptions(options, "error(handler, ...)", RENAMED_TO_INPUT);
    if (this.currentRoute === undefined || this.pendingOptions !== undefined) {
      // Pre-`.from()` for the FIRST route, OR staging for the NEXT
      // route in a chained `craft().id(a).from(...).to(...).id(b)
      // .error(h)...` pattern. In both cases `.error()` configures
      // route-scope behaviour for the route currently being staged
      // by `pendingOptions`. The base-class wrapper stack stays empty.
      this.pendingOptions = {
        ...(this.pendingOptions ?? {}),
        errorHandler: handler,
        ...(options.input !== undefined
          ? { errorPathSchema: options.input }
          : {}),
      };
      return this;
    }
    if (options.input !== undefined) {
      throw rcError("RC5003", undefined, {
        message:
          "A step-scope .error() cannot park an exchange, so it declares no resume schema. Declare { input } on the route-scope .error() (before .from()), which is where recovery.defer() parks from.",
      });
    }
    // Post-`.from()` on the current route: delegate to the base-class
    // step-scope path so the next pushed step is wrapped in
    // `ErrorWrapperStep`.
    return super.error(handler);
  }

  /**
   * Cache. Dual-mode, and the position decides what is cached:
   *
   * - **Before `.from()` (route scope):** caches the whole route. The
   *   route looks up its provider before any pipeline step runs. On a
   *   hit, the entire pipeline is skipped and the cached body is
   *   returned to the source as the route's final exchange body. On a
   *   miss, the pipeline runs and the terminal body is stored only when
   *   the exchange completes; a failed exchange is never stored. Side
   *   effects (e.g. `.to(destination)` calls) do NOT replay on a hit.
   *
   * - **After `.from()` (step scope):** caches only the output of the
   *   immediately-next step, whatever the rest of the route does. A step
   *   that returns an error reply without throwing (an `http()` enricher
   *   with `throwOnHttpError: false` answering 503) has that reply
   *   cached. See {@link StepBuilderBase.cache} for the step-scope
   *   contract.
   *
   * The default key is namespaced by route id (plus the cache's site at
   * step scope) and by the principal's issuer and subject with its actor
   * chain, then the body; a bodiless exchange needs an explicit `key`,
   * which is used verbatim. See {@link CacheOptions.key}.
   *
   * Route scope is refused at build (`RC5003`) on a route whose pipeline
   * contains `.authenticate()`: the cache check runs before the pipeline,
   * so a hit would skip authentication.
   *
   * Routes with an unbalanced `.split()` are not supported at route
   * scope (the pipeline produces N terminals rather than one) and throw
   * `RC5003` at build time. Use step-scope `.cache()` to wrap the
   * expensive step inside such a route.
   */
  override cache(options: CacheOptions<S["body"]> = {}): this {
    if (this.currentRoute === undefined || this.pendingOptions !== undefined) {
      // Route scope: stage the resolved config onto pendingOptions so
      // the next `.from()` writes it into the new RouteDefinition.
      this.pendingOptions = {
        ...(this.pendingOptions ?? {}),
        cacheConfig: resolveCacheOptions(options as CacheOptions),
      };
      return this;
    }
    return super.cache(options);
  }

  /**
   * Timeout. Dual-mode:
   *
   * - **Before `.from()` (route scope):** bounds each run of the whole
   *   pipeline with a deadline at pre-from filter chain position 8
   *   (inside `.retry()`, so every attempt gets its own deadline). On
   *   expiry the pipeline throws `RC5011`, which a route-scope
   *   `.error()` handler catches like any other failure.
   *
   * - **After `.from()` (step scope):** wraps the immediately-next
   *   step; see {@link StepBuilderBase.timeout} for the step-scope
   *   contract.
   *
   * The bounded work is not cancelled on expiry (promises cannot be
   * cancelled); the timeout bounds how long the route waits, not the
   * work itself.
   */
  override timeout(duration: Duration): this {
    if (this.currentRoute === undefined || this.pendingOptions !== undefined) {
      // Route scope: stage the resolved config (validates the deadline
      // at staging time) so the next `.from()` writes it into the new
      // RouteDefinition.
      this.pendingOptions = {
        ...(this.pendingOptions ?? {}),
        timeoutConfig: resolveTimeoutOptions(duration),
      };
      return this;
    }
    return super.timeout(duration);
  }

  /**
   * Retry. Dual-mode:
   *
   * - **Before `.from()` (route scope):** re-runs the whole pipeline
   *   on failure at pre-from filter chain position 7 (outside
   *   `.timeout()`, inside `.error()`). Every attempt re-runs the
   *   chain tail including the cache check, so a value cached by a
   *   previous attempt short-circuits the next one. After the final
   *   attempt fails, the error reaches the route-scope `.error()`
   *   handler (when set) or the default error path.
   *
   * - **After `.from()` (step scope):** wraps the immediately-next
   *   step; see {@link StepBuilderBase.retry} for the step-scope
   *   contract.
   *
   * Route-scope re-attempts re-run user steps and their side effects;
   * wrap only the flaky step with step-scope `.retry()` when the rest
   * of the pipeline must not repeat.
   *
   * With a `.split()` in the pipeline, every child still processes to
   * completion on each attempt, but only a failure of the MAIN
   * exchange triggers a re-attempt: a failed split child resolves
   * through the per-child failure events exactly as it would without
   * `.retry()`. Wrap a flaky per-child step with step-scope `.retry()`
   * after the split instead.
   */
  override retry(options: RetryOptions = {}): this {
    if (this.currentRoute === undefined || this.pendingOptions !== undefined) {
      // Route scope: stage the resolved config (validates maxAttempts
      // at staging time) so the next `.from()` writes it into the new
      // RouteDefinition, mirroring the `.cache()` staging convention.
      this.pendingOptions = {
        ...(this.pendingOptions ?? {}),
        retryConfig: resolveRetryOptions(options),
      };
      return this;
    }
    return super.retry(options);
  }

  /**
   * Throttle. Dual-mode:
   *
   * - **Before `.from()` (route scope):** rate-limits the whole pipeline
   *   at pre-from filter chain position 5, OUTSIDE the resilience
   *   wrappers (a throttled request never reaches retry / timeout). The
   *   gate runs before the cache check, so a paced request does not
   *   consume a cache lookup until it is admitted. Each gate's limiter
   *   is built per Route, so a definition reused across contexts does
   *   not share buckets.
   *
   *   Stacking is supported: multiple `.throttle()` calls before
   *   `.from()` AND-combine into independent gates (e.g. a global
   *   ceiling plus a per-principal `key` limit); the exchange must be
   *   admitted by all of them.
   *
   *   This gate paces exchanges WITHIN the pipeline: it rate-limits the
   *   downstream work but does not pause the source consumer, so under
   *   high concurrency exchanges queue in flight while they wait for a
   *   token. True source backpressure (a consumer that stops pulling) is
   *   a follow-up; see `.standards/resilience-wrappers.md` section 7.
   *
   * - **After `.from()` (step scope):** wraps the immediately-next step;
   *   see {@link StepBuilderBase.throttle} for the step-scope contract.
   */
  override throttle(options: ThrottleOptions): this {
    if (this.currentRoute === undefined || this.pendingOptions !== undefined) {
      // Route scope: append the resolved config (validates at staging
      // time) so the next `.from()` builds one gate per config. Stacking
      // accumulates rather than overwriting, so independent limits
      // compose.
      this.pendingOptions = {
        ...(this.pendingOptions ?? {}),
        throttleConfigs: [
          ...(this.pendingOptions?.throttleConfigs ?? []),
          resolveThrottleOptions(options),
        ],
      };
      return this;
    }
    return super.throttle(options);
  }

  /**
   * Circuit breaker. Dual-mode:
   *
   * - **Before `.from()` (route scope):** protects the whole pipeline at
   *   pre-from filter chain position 6, OUTSIDE `.retry()` (#7) and
   *   `.timeout()` (#8) and INSIDE `.throttle()` (#5). When the breaker
   *   is open the pipeline is skipped entirely and the configured
   *   `fallback` becomes the body (or `RC5025` is thrown when no fallback
   *   is set, which a route-scope `.error()` handler can catch). Because
   *   it sits outside retry, one fully exhausted attempt is recorded as a
   *   single breaker failure rather than one per retry. State is per
   *   Route, so a definition reused across contexts does not share a
   *   circuit.
   *
   * - **After `.from()` (step scope):** wraps the immediately-next step;
   *   see {@link StepBuilderBase.circuitBreaker} for the step-scope
   *   contract.
   *
   * Unlike `.throttle()`, circuit breakers do not stack: a single breaker
   * per route protects the pipeline. A second `.circuitBreaker()` before
   * `.from()` overwrites the first.
   */
  override circuitBreaker(options: CircuitBreakerOptions): this {
    if (this.currentRoute === undefined || this.pendingOptions !== undefined) {
      // Route scope: stage the resolved config (validates the options at
      // staging time) so the next `.from()` builds one controller per
      // RouteDefinition.
      this.pendingOptions = {
        ...(this.pendingOptions ?? {}),
        circuitBreakerConfig: resolveCircuitBreakerOptions(options),
      };
      return this;
    }
    return super.circuitBreaker(options);
  }

  /**
   * Concurrency limiter (bulkhead). Dual-mode:
   *
   * - **Before `.from()` (route scope):** bounds the whole pipeline to
   *   `max` simultaneous in-flight exchanges at the INNERMOST resilience
   *   position, inside `.retry()` (#7) and `.timeout()` (#8) and inside
   *   `.circuitBreaker()` (#6) / `.throttle()` (#5). Innermost means a slot
   *   is acquired per attempt and released between retry backoffs, so a
   *   scarce slot is never held while a retry sleeps; it also means an
   *   outer `.retry()` can re-acquire a slot after a `reject`-mode
   *   `RC5026`. State is per Route, so a definition reused across contexts
   *   does not share a slot pool. Multiple `.concurrency()` calls stack and
   *   nest (e.g. a global `max` plus a per-key `max`).
   *
   * - **After `.from()` (step scope):** wraps the immediately-next step;
   *   see {@link StepBuilderBase.concurrency} for the step-scope contract.
   */
  override concurrency(options: ConcurrencyOptions): this {
    if (this.currentRoute === undefined || this.pendingOptions !== undefined) {
      // Route scope: append the resolved config (validates at staging time)
      // so the next `.from()` builds one controller per config. Stacking
      // accumulates rather than overwriting, so independent limits compose.
      this.pendingOptions = {
        ...(this.pendingOptions ?? {}),
        concurrencyConfigs: [
          ...(this.pendingOptions?.concurrencyConfigs ?? []),
          resolveConcurrencyOptions(options),
        ],
      };
      return this;
    }
    return super.concurrency(options);
  }

  /**
   * Declare an authorization requirement on the next route. **Route-only**:
   * stages the authorizer onto the next-route options and runs at route
   * entry, before any pipeline step. Same staging convention as `.id`,
   * `.title`, `.description`, `.input`, `.output`, `.tag`, and `.batch`:
   * a route-level pipeline op (e.g. `.to()`, `.transform()`) called while
   * authorizers are staged but no new `.from()` has opened a route throws
   * RC2001. For a mid-pipeline check use `.validate(authorize({...}))`
   * directly.
   *
   * The check verifies that the inbound exchange carries an authenticated
   * principal and (optionally) that the principal has every required role
   * and scope. It does NOT issue, mint, or attach any credential: it
   * asserts an existing identity meets the criteria.
   *
   * Multiple `.authorize()` calls stack and AND-combine: each runs in
   * declaration order, so a missing role in the first call short-circuits
   * before later predicates run.
   *
   * Failures throw RC5012 (no principal) or RC5015 (principal failed the
   * role / scope / predicate check). A route-level `.error()` handler
   * catches both like any other validation failure.
   *
   * @param options - Required roles, scopes, or a custom predicate. When
   *   omitted, only existence of an authenticated principal is checked.
   *
   * @example Route-entry guard on an MCP tool
   * ```ts
   * craft()
   *   .id('delete-user')
   *   .description('Delete a user by id')
   *   .authorize({ roles: ['admin'] })
   *   .from(mcp({ annotations: { destructiveHint: true } }))
   *   .to(deleteUserDestination)
   * ```
   *
   * @example Stacked authorizers on an HTTP route
   * ```ts
   * craft()
   *   .id('admin-billing')
   *   .authorize({ roles: ['admin'] })
   *   .authorize({ scopes: ['billing:write'] })
   *   .from(http({ path: '/admin/billing', method: 'POST' }))
   *   .to(billingDestination)
   * ```
   *
   * @example Chained routes
   * ```ts
   * craft()
   *   .id('public').from(simple('hi')).to(noop())
   *   .id('admin').authorize({ roles: ['admin'] }).from(adminSrc).to(noop())
   * ```
   */
  authorize(options?: AuthorizeOptions): PreFromBuilder<NextRouteState<S>> {
    const next = this.pendingOptions ?? {};
    const existing = next.authorizers ?? [];
    this.pendingOptions = {
      ...next,
      authorizers: [...existing, options ?? {}],
    };
    return this.prelude();
  }

  /**
   * Define the source of data for this route.
   * This is typically the first step in defining a route.
   *
   * @template T The type of data produced by the source
   * @param sources One or more source adapters or functions. Multiple
   *   sources require `.input({ body })` declared first (RC2001) so every
   *   ingress validates to the same body type.
   * @returns A RouteBuilder with the specified type T
   * @example
   * // Simple source with inferred type
   * .from<string[]>(http({ path: '/api/data', method: 'GET' }))
   *
   * // Source with callable function
   * .from<User[]>(async () => {
   *   const response = await fetch('https://api.example.com/users');
   *   return response.json();
   * })
   *
   * // After `.input({ body: schema })`, the schema's inferred output type
   * // flows through the chain automatically (see PreFromTypedBuilder):
   * // .input({ body: MySchema }).from(direct())
   *
   * // Expose one capability on several ingresses (internal + agents +
   * // integrations) that all feed the same pipeline. Multi-ingress requires
   * // `.input()` so every channel validates and normalizes to one body type:
   * // .input(QuerySchema).from(direct(), mcp(), http({ path: '/q', method: 'POST' }))
   *
   * // Spread sources in; `.from(list)` without the spread is ONE Iterable
   * // source that emits each element as a body. A spread on its own needs a
   * // `SourceList` return type:
   * // .input(QuerySchema).from(direct(), ...extraIngresses)
   * // .input(QuerySchema).from(...ingresses())
   *
   * The multiple-source `.input()` requirement is a deliberate build-time
   * precondition, enforced at `.from()` with RC2001 rather than in the type
   * system: the variadic overload is statically reachable on THIS class.
   * Chains that declare `.input({ body })` first go through
   * {@link PreFromTypedBuilder.from} instead, where the staged schema type
   * seeds the body so multi-ingress is typed without an explicit generic.
   */
  from<T>(source: SourceLike<T>): Retyped<this, SetBody<S, T>>;
  // Stays last so a single source still resolves to the inferring overload above.
  from<T>(...sources: SourceList): Retyped<this, SetBody<S, T>>;
  from<T>(...sources: Array<SourceLike<T>>): Retyped<this, SetBody<S, T>> {
    this.assertNoPendingWrappers("from");
    if (sources.length === 0) {
      throw rcError("RC2001", undefined, {
        message: `Route .from() requires at least one source.`,
      });
    }
    const id = this.pendingOptions?.id ?? randomUUID();
    const consumer = this.pendingOptions?.consumer ?? {
      type: SimpleConsumer,
      options: undefined,
    };
    const errorHandler = this.pendingOptions?.errorHandler;
    const errorPathSchema = this.pendingOptions?.errorPathSchema;
    const cacheConfig = this.pendingOptions?.cacheConfig;
    const retryConfig = this.pendingOptions?.retryConfig;
    const timeoutConfig = this.pendingOptions?.timeoutConfig;
    const throttleConfigs = this.pendingOptions?.throttleConfigs;
    const circuitBreakerConfig = this.pendingOptions?.circuitBreakerConfig;
    const concurrencyConfigs = this.pendingOptions?.concurrencyConfigs;
    const declared = this.pendingOptions?.discovery;
    const enablement = this.pendingOptions?.enablement;
    const authorizers = this.pendingOptions?.authorizers ?? [];
    const visibility = this.pendingOptions?.visibility;
    const pluginOptions = this.pendingOptions?.pluginOptions;

    const normalizedSources: Source<T>[] = sources.map((source) =>
      toSource(source),
    );
    const discovery = applySourceTraits(
      id,
      normalizedSources,
      declared,
      cacheConfig !== undefined,
    );

    // Multi-ingress routes feed one shared pipeline, so they need one shared
    // input contract. Require `.input()` (with a body schema) so every
    // ingress validates and normalizes its heterogeneous raw body (direct
    // `unknown`, mcp `McpMessage`, http `HttpRequestBody`) to the same type
    // before the pipeline runs. Without it the pipeline body would be an
    // unsound union of the raw source types. A single source keeps the
    // existing behaviour (type flows from `.from<T>()` or the source).
    if (sources.length > 1 && !declared?.input?.body) {
      throw rcError("RC2001", undefined, {
        message: `Route "${id}": .from() with multiple sources requires .input({ body }) so every ingress validates to one shared body type. Declare .input() before .from(), or expose each channel as its own single-source route.`,
      });
    }

    this.currentRoute = {
      id,
      sources: normalizedSources,
      steps: [],
      consumer: {
        type: consumer.type,
        options: consumer.options ?? undefined,
      },
      ...(errorHandler ? { errorHandler } : {}),
      ...(errorPathSchema ? { errorPathSchema } : {}),
      ...(discovery ? { discovery } : {}),
      ...(enablement ? { enablement } : {}),
      ...(visibility ? { visibility } : {}),
      ...(pluginOptions ? { pluginOptions } : {}),
      // The definition carries what each position should do, never the
      // thing that does it: providers fill the positions per application,
      // in the order `.standards/pre-from-filter-chain.md` fixes.
      ...(authorizers.length > 0
        ? { authorize: authorizers, requiresPrincipal: true }
        : {}),
      ...(cacheConfig ? { cache: cacheConfig } : {}),
      ...(retryConfig ? { retry: retryConfig } : {}),
      ...(timeoutConfig ? { timeout: timeoutConfig } : {}),
      ...(throttleConfigs && throttleConfigs.length > 0
        ? { throttle: throttleConfigs }
        : {}),
      ...(circuitBreakerConfig ? { circuitBreaker: circuitBreakerConfig } : {}),
      ...(concurrencyConfigs && concurrencyConfigs.length > 0
        ? { concurrency: concurrencyConfigs }
        : {}),
    };
    setBrand(this.currentRoute, BRAND.RouteDefinition);
    if (this.pendingOptions?.id === undefined) {
      this.unnamedRoutes.set(
        this.currentRoute,
        cacheConfig?.usesDefaultKey ?? false,
      );
    }

    // Clear staged options once used
    this.pendingOptions = undefined;

    this.routes.push(this.currentRoute);
    return this.retype<T>();
  }

  /**
   * Re-surface this instance as the pre-`.from()` staging type. The single
   * cast point for the route-scope staging methods, mirroring `retype()` on
   * the base class: there is one runtime object, and position in the chain
   * decides which type-level surface is reachable.
   */
  private prelude(): PreFromBuilder<NextRouteState<S>> {
    return this as unknown as PreFromBuilder<NextRouteState<S>>;
  }

  /**
   * Internal method to ensure a source has been defined for the current route.
   * Throws an error if no source has been defined.
   *
   * @returns The current route definition
   * @throws Error if no source has been defined
   * @private
   */
  private requireSource(): RouteDefinition {
    if (!this.currentRoute) {
      throw rcError("RC2002");
    }
    if (this.pendingOptions !== undefined) {
      throw rcError("RC2001", undefined, {
        message:
          `Route metadata staged but no .from() called: route-level configuration ` +
          `(.id / .title / .description / .input / .output / .batch / .error / .authorize / ` +
          `.cache / .retry / .timeout / .throttle / .circuitBreaker / .concurrency) must be ` +
          `followed by .from() before pipeline operations on the next route.`,
      });
    }
    return this.currentRoute;
  }

  /**
   * Append a step to the current route. Implements the abstract hook from
   * {@link StepBuilderBase}, so every inherited pipeline operation (and
   * every registered DSL sugar) flows through this method. The route-only
   * operations that stay on `RouteBuilder` (`split`, `aggregate`, `choice`)
   * call it too.
   *
   * @param step - The step to append
   * @throws {RoutecraftError} RC2002 if `.from()` has not been called yet
   */
  protected override pushStep<T extends Adapter>(step: Step<T>): void {
    const route = this.requireSource();
    const wrapped = this.applyPendingWrappers(step);
    // Route-scope `.cache()` + `.split()` compatibility is checked at
    // build time: a balanced `split + aggregate` route is cacheable
    // (the aggregated body is the single terminal value), but a
    // fire-and-forget split has no single result to cache. See
    // {@link assertRouteScopeCacheCompatibility} -- it walks each
    // finalised route in `build()` and throws `RC5003` for unbalanced
    // shapes. Per-step rejection at push time would refuse the
    // balanced case before the user gets a chance to add the matching
    // aggregate.
    route.steps.push(wrapped);
  }

  /**
   * Split into multiple exchanges for fan-out. Each returned exchange is processed independently.
   * If no splitter is provided: array bodies are split into one exchange per element; non-array bodies
   * are treated as a single item (one exchange). Framework maintains `routecraft.split_hierarchy`
   * headers for aggregation.
   *
   * Splitters return the child BODIES (or `splitChild(body, headers)`
   * envelopes for per-child header overrides); the framework constructs the
   * child exchanges, assigns fresh ids, and inherits the parent's headers.
   *
   * @template ItemType The type of items in the array (inferred from array if not specified)
   * @param splitter Optional adapter or function `(exchange) => SplitResult<ItemType>[]`
   * @returns A RouteBuilder with the item type
   * @example
   * // Automatically split an array of numbers
   * .from<number[]>(source)
   * .split() // ItemType is inferred as number
   *
   * // Custom splitting logic - return the child bodies
   * .from(source)
   * .split<User>((exchange) => exchange.body.users)
   *
   * // Split a string by delimiter, with per-child header overrides
   * .split<string>((exchange) =>
   *   exchange.body.split(",").map((part, i) => splitChild(part, { "x-part": i })))
   */
  split<ItemType = S["body"] extends Array<infer U> ? U : S["body"]>(
    splitter?:
      Splitter<S["body"], ItemType> | CallableSplitter<S["body"], ItemType>,
  ): Retyped<this, SetBody<S, ItemType>> {
    // If no splitter is provided, use default splitter: arrays are split, non-arrays as single item
    if (!splitter) {
      const defaultSplitter: CallableSplitter<S["body"], ItemType> = (
        exchange,
      ) => {
        const body = exchange.body;
        return Array.isArray(body)
          ? (body as ItemType[])
          : [body as unknown as ItemType];
      };

      this.pushStep(
        new SplitStep<S["body"], ItemType>(
          identified(defaultSplitter, {
            kind: "routecraft.split.default",
            version: 1,
          }),
        ),
      );
    } else {
      this.pushStep(new SplitStep<S["body"], ItemType>(splitter));
    }

    return this.retype<ItemType>();
  }

  /**
   * Aggregate multiple items into a single result.
   * This is often used after a split operation to collect and combine the results.
   * If no aggregator is provided, items are collected into an array.
   *
   * @template ResultType The resulting type after aggregation
   * @param aggregator Optional function that combines multiple items into a single result
   * @returns A RouteBuilder with the new aggregated type
   * @example
   * // Automatically collect items into an array
   * .split()
   * .process((exchange) => ({ ...exchange, body: exchange.body * 2 }))
   * .aggregate() // Returns array of processed items
   *
   * // Custom aggregation logic
   * .aggregate<number>((exchanges) => {
   *   const sum = exchanges.reduce((acc, ex) => acc + ex.body, 0);
   *   return { body: sum, headers: exchanges[0].headers };
   * })
   */
  aggregate<ResultType = Array<S["body"]>>(
    aggregator?:
      | Aggregator<S["body"], ResultType>
      | CallableAggregator<S["body"], ResultType>,
  ): Retyped<this, SetBody<S, ResultType>> {
    if (!aggregator) {
      // Use default aggregator which collects bodies into an array
      this.pushStep(
        new AggregateStep<S["body"], ResultType>(
          defaultAggregate as CallableAggregator<S["body"], ResultType>,
        ),
      );
    } else {
      this.pushStep(new AggregateStep<S["body"], ResultType>(aggregator));
    }
    return this.retype<ResultType>();
  }

  /**
   * Conditionally route the exchange through one of several branches.
   *
   * Branches are passed variadically as {@link when} / {@link otherwise}
   * descriptors built from the standalone helpers, the same path surface
   * shared with `multicast`. Predicates are evaluated in registration order;
   * the first match wins. An optional `otherwise` branch catches exchanges
   * that no `when` matched. If no branch matches and no `otherwise` is
   * registered, the exchange is dropped with `reason: "unmatched"`.
   *
   * By default, a matched branch's steps are inlined before the remaining
   * main-pipeline steps, so the exchange converges back into the main flow
   * after the choice. A branch that ends in `b.halt()` short-circuits: the
   * exchange is dropped with `reason: "halted"` and the main pipeline does
   * not resume for it.
   *
   * Every branch's output (a sub-pipeline's final body, or a bare
   * destination's `.to()` result) is checked against `Out`, which becomes the
   * builder's body type after the choice. `Out` defaults to the current body,
   * so when all branches keep or converge on one type you write nothing
   * extra. When branches produce DIFFERENT types, name `Out` as the union and
   * narrow downstream:
   * `.choice<Report | Audit>(when(p, b => b.transform(toReport)), otherwise(...))`.
   * Each branch must produce a member of the union; the downstream sees the
   * union and must narrow it. The compiler enforces both.
   *
   * @template Out - Body type the choice produces (union of the branch outputs;
   *   defaults to the current body and is checked against every branch)
   * @param descriptors - `when(...)` / `otherwise(...)` branch descriptors
   * @returns A RouteBuilder typed at `Out`
   *
   * @example
   * ```ts
   * .choice(
   *   when(ex => ex.body.priority === 'urgent', b => b.to(urgentQueue)),
   *   when(ex => ex.body.amount > 1000,         b => b.to(reviewQueue)),
   *   otherwise(                                b => b.to(errorSink).halt()),
   * )
   * .to(finalDest)
   * ```
   */
  choice<Out = S["body"]>(
    ...descriptors: ChoiceDescriptor<S["body"], Out, S["plugins"]>[]
  ): Retyped<this, SetBody<S, Out>> {
    this.pushStep(
      buildChoiceStep(
        descriptors as ChoiceDescriptor<unknown, unknown, unknown>[],
        this[CATALOGUE],
      ),
    );
    return this.retype<Out>();
  }

  /**
   * Fan the exchange out to multiple independent paths in parallel.
   *
   * Each path is either a bare destination or a sub-pipeline callback (the
   * same path surface as `choice`). Every path receives its own deep clone
   * of the exchange (fresh id, preserved correlation id) and runs as an
   * isolated nested pipeline; all paths run concurrently and the step waits
   * for every one to settle (`Promise.allSettled` semantics). A path that
   * throws fires its own clone's error events but does not fail the route or
   * its sibling paths, and a path that `.halt()`s only stops itself. Once
   * every path has settled, the ORIGINAL exchange continues downstream
   * unchanged, so the body type is preserved.
   *
   * Fire-and-forget is intentionally not offered; use `tap` (already
   * fire-and-forget) for that.
   *
   * A path output type is unconstrained (`Path<S["body"], unknown>`): a path
   * may reshape the body however it likes because its result is discarded;
   * only the original exchange continues. This differs from `choice`, where
   * branches must converge on one `Out`.
   *
   * Notes and limitations:
   * - The route-scope `.error()` handler does NOT fire for a path failure: a
   *   path that throws resolves through its own clone's default error events
   *   (`route:error` / `context:error` / `route:exchange:failed`). Wrap
   *   per-path recovery inside the path (`b => b.error(...).to(...)`) if you
   *   need it.
   * - Only the body is deep-copied. Object-valued user headers are shared by
   *   reference across the clones and the original; mutating a nested header
   *   field from a path is not isolated (an anti-pattern, as for `tap`).
   * - The body must be structured-cloneable (`structuredClone`); a body that
   *   cannot be cloned (class instances with methods, streams, functions)
   *   fails the multicast step.
   *
   * @param paths - Bare destinations or sub-pipeline callbacks to fan out to
   * @returns This RouteBuilder, body type unchanged
   *
   * @example
   * ```ts
   * .from(http('/orders'))
   * .multicast(
   *   queue('audit'),                                // bare destination
   *   b => b.transform(toWarehouse).to(http('/wh')), // sub-pipeline path
   * )
   * .to(next); // runs on the original exchange after all paths settle
   * ```
   */
  multicast(...paths: Path<S["body"], unknown, S["plugins"]>[]): this {
    this.pushStep(
      new MulticastStep(
        paths.map((path) =>
          compilePath(path as Path<unknown, unknown, unknown>, this[CATALOGUE]),
        ),
      ),
    );
    return this;
  }

  /**
   * Run EXACTLY ONE of several targets, chosen by a load-balancing strategy.
   * The sibling of `multicast` (all targets) and `choice` (one target by
   * predicate); dispatch is one target by strategy.
   *
   * The required leading argument is the strategy; the rest are the targets.
   * A target is a bare destination, a sub-pipeline callback `(b) => b...` (the
   * same path surface as `multicast`), or either wrapped in {@link weighted}
   * to co-locate a relative weight. There is no safe default strategy, so it
   * is required:
   *
   * - `"failover"` -- try targets in order until one succeeds; pairs with
   *   per-target `.retry()` / `.circuitBreaker()`.
   * - `"round-robin"` -- cycle through targets in order.
   * - `"weighted"` -- distribute by the `weighted()` weights (smooth weighted
   *   round-robin, deterministic).
   * - `{ strategy: "sticky", key }` -- exchanges sharing a `key` stick to one
   *   target. Object form only, because `key` is required.
   *
   * Side-effect-only, like `multicast`: the selected target runs on its own
   * deep clone, and the ORIGINAL exchange continues downstream unchanged, so
   * the body type is preserved and a target's output is unconstrained. A
   * target that throws fires its own clone's error events but does not fail
   * the route or the dispatch step (for `failover`, a failure advances to the
   * next target instead; if all fail, `route:operation:dispatch:exhausted`
   * fires and the original still continues).
   *
   * @param strategy - The selection strategy (string or object form)
   * @param targets - Destinations, sub-pipeline callbacks, or `weighted(...)`
   * @returns This RouteBuilder, body type unchanged
   *
   * @example
   * ```ts
   * .dispatch("failover", primary, secondary)
   * .dispatch("round-robin", workerA, workerB, workerC)
   * .dispatch("weighted", weighted(stable, 95), weighted(canary, 5))
   * .dispatch({ strategy: "sticky", key: (ex) => ex.body.userId }, a, b)
   * ```
   */
  dispatch(
    strategy: DispatchStrategy<S["body"]>,
    ...targets: DispatchTarget<S["body"], unknown, S["plugins"]>[]
  ): this {
    this.pushStep(
      buildDispatchStep(
        strategy as DispatchStrategy<unknown>,
        targets as DispatchTarget<unknown, unknown, unknown>[],
        this[CATALOGUE],
      ),
    );
    return this;
  }

  /**
   * Suppress bursts of exchanges, releasing only the LAST one in a burst
   * after a quiet period. The archetypal use is collapsing a flurry of
   * file-change or search-as-you-type events down to their final state.
   *
   * Each arrival is held (not passed downstream) and resets a `waitMs` quiet
   * timer; a newer arrival supersedes and drops the one being held. When the
   * timer fires (or the optional `maxWait` cap elapses from the burst's
   * start, guaranteeing progress under continuous activity), the held
   * exchange is released through the steps after `.debounce()`. An optional
   * `key` selector debounces independently per group.
   *
   * Unlike the other flow-control operations, debounce holds an exchange
   * OUTSIDE the pipeline queue and re-runs it later, so a released exchange
   * runs the downstream steps as a fresh exchange (new id, preserved
   * correlation id). A pending exchange is flushed on `drain()` / shutdown
   * rather than being lost. State is per-route; it is a route-scope operation
   * and is deliberately not available inside a fan-out path.
   *
   * @param options - `{ wait }`, plus optional `key` selector and `maxWait` cap
   * @returns This RouteBuilder, body type unchanged
   *
   * @example
   * ```ts
   * .from(file({ path: "./config", watch: true }))
   * .debounce({ wait: "500ms" }) // wait for editing to finish
   * .process(reloadConfig)
   * ```
   */
  debounce(options: DebounceOptions<S["body"]>): this {
    this.pushStep(buildDebounceStep(options));
    return this;
  }

  /**
   * Finalize and return the route definition(s). Call after defining all steps.
   *
   * @returns Array of RouteDefinition (one per `.from()` in this builder chain)
   *
   * @example
   * ```typescript
   * const definitions = craft()
   *   .from<string[]>(source)
   *   .split()
   *   .process((ex) => ({ ...ex, body: (ex.body as string).toUpperCase() }))
   *   .to(destination)
   *   .build();
   * const { context } = await new ContextBuilder().routes(definitions).build();
   * await context.start();
   * ```
   */
  build(): RouteDefinition[] {
    if (this.pendingOptions !== undefined) {
      throw rcError("RC2001", undefined, {
        message: `Route metadata staged but never consumed by .from().`,
      });
    }
    this.assertNoPendingWrappers("build");
    for (const route of this.routes) {
      // Resolving defer sites is also where a `.defer()` in a position
      // that cannot be revived is refused, so it runs on every build rather
      // than only when the route turns out to defer. It runs BEFORE the
      // cache check, which reads what it resolved.
      applyResolvedSites(route);
      assertRouteScopeCacheCompatibility(route);
      const { usesDefaultKey: stepScopeDefaultKey, inferred } =
        assignCacheSites(route);
      if (inferred.length > 0) route.cacheInferred = inferred;
      if (route.cache !== undefined) {
        route.cachePipeline = stepsDigest(route.steps);
      }
      const routeScopeDefaultKey = this.unnamedRoutes.get(route);
      if (
        routeScopeDefaultKey !== undefined &&
        (routeScopeDefaultKey || stepScopeDefaultKey)
      ) {
        route.volatileCacheKey = true;
      }
    }
    return this.routes;
  }

  /**
   * Throw when a step-scope wrapper (`.error()`, `.retry()`, `.timeout()`,
   * `.throttle()`, `.circuitBreaker()`, `.concurrency()`, `.cache()`,
   * `.delay()`) was staged but the user is starting a
   * new route or finalising the build without consuming it. A wrapper
   * attaches to the immediately next pipeline step; if no step
   * follows on the current route, the wrapper would silently leak
   * into the next route's first step. Symmetric with the existing
   * "metadata staged but never consumed" rule.
   *
   * @internal
   */
  private assertNoPendingWrappers(method: string): void {
    if (this.pendingStepWrappers.length > 0) {
      throw rcError("RC2001", undefined, {
        message:
          `Wrapper(s) staged via .error() / .retry() / .timeout() / .throttle() / .circuitBreaker() / .cache() / .delay() / .concurrency() or a plugin wrapper but no step followed before .${method}(). ` +
          `A wrapper attaches to the immediately next pipeline step; orphaning one (or letting it leak into the next route) is almost always a mistake.`,
      });
    }
  }
}

/**
 * Create a new route builder.
 *
 * This is the entry point for defining routes in a fluent way.
 *
 * @returns A new RouteBuilder instance
 *
 * @example
 * ```typescript
 * // Define a route that processes data
 * const myRoute = craft()
 *   .from(simple("Hello, World!"))
 *   .transform(data => data.toUpperCase())
 *   .log("info", "Done")
 * ```
 */
export function craft(): PreFromBuilder<RootState> {
  return new RouteBuilder(
    shippedCatalogue(),
  ) as unknown as PreFromBuilder<RootState>;
}

/**
 * The state the root `craft()` starts a route in: typed by every plugin
 * `@routecraft/routecraft` ships. A route that uses a step of a plugin its
 * application does not install refuses to start (`RC1111`).
 */
export type RootState = PathState<unknown, ShippedPlugins>;

/**
 * The state a staging method (`.id()`, `.title()`, ...) opens the next route
 * in: a fresh body, the same plugins.
 */
export type NextRouteState<S extends BuilderState> = PathState<
  unknown,
  S["plugins"]
>;
