import { pluginsUsedBy } from "./kernel/route-uses.ts";
import { AUTHORITY } from "./kernel/authority.ts";
import { ENFORCEMENT } from "./kernel/positions.ts";
import { type Duration, parseDuration } from "./shared/duration.ts";
import { rejectStaleOptions } from "./shared/stale-options.ts";
import {
  isLiveCadence,
  RouteEnablementCoordinator,
  type EnablementState,
} from "./enablement.ts";
import { randomUUID } from "node:crypto";
import { BRAND, setBrand } from "./brand.ts";
import {
  DefaultRoute,
  type Route,
  type RouteDefinition,
  type RouteOrigin,
  type RouteVisibility,
} from "./route.ts";
import { snapshotCapability, type Capability } from "./capabilities.ts";
import { rcError, RC } from "./error.ts";
import { isRoutecraftError } from "./brand.ts";
import {
  defaultLogger,
  childBindings,
  flushLogger,
  boundFieldsOf,
  redactPathsOf,
  type Logger,
} from "./logger.ts";
import { bringsLogSink, LOG_SINK, tapLogger, type LogTap } from "./log-tap.ts";
import { type AdapterOverride, RC_ADAPTER_OVERRIDES } from "./testing-hooks.ts";
import { configuredPlugins, getConfigAppliers } from "./config-applier.ts";
import { DIRECT } from "./kernel/direct.ts";
import {
  CONTINUATIONS,
  CONTINUATIONS_REMEDY,
} from "./kernel/continuation/port.ts";
import { ContinuationSweeper } from "./kernel/continuation/sweep.ts";
import {
  alwaysDefers,
  applyResolvedSites,
  resolvedSitesOf,
  routeCanDefer,
  usesResume,
} from "./kernel/continuation/sites.ts";
import {
  type Continuations,
  continuationsFacade,
} from "./kernel/continuation/facade.ts";
import {
  applicationKeyFor,
  type ApplicationKey,
} from "./kernel/application.ts";
import { EventBus } from "./event-bus.ts";
import { ContextOrder } from "./order.ts";
import { CraftClient } from "./client.ts";
import {
  PluginHost,
  type HostEnvironment,
  type InstalledPlugin,
} from "./kernel/host.ts";
import { applicationPlugins } from "./kernel/defaults.ts";
import { installFacet } from "./kernel/facets.ts";
import {
  exchangeTagsOf,
  HeadersKeys,
  principalOf,
  sourceOf,
  TERMINAL_EXCHANGE_EVENTS,
  type Exchange,
} from "./exchange.ts";
import { principalRef } from "./kernel/continuation/principal-ref.ts";
import { existingLineageOf } from "./lineage.ts";
import type { TraceContextConfig } from "./trace-context.ts";
import type { RunnerInvocation } from "./adapters/argv/types.ts";
import type { Plugin, RouteView } from "./kernel/plugin.ts";
import { readonlyView } from "./kernel/readonly.ts";
import {
  HookTable,
  routeTags,
  type HooksConfig,
  type InstalledHook,
} from "./kernel/hooks.ts";
import type { AnyPort, Port } from "./kernel/port.ts";
import { kernelCopies } from "./kernel/copies.ts";

import type {
  EventDetailsMap,
  EventHandler,
  EventName,
  SubscribeOptions,
} from "./types.ts";

/**
 * Store key for the command-line invocation a runner hands the `argv()`
 * source: the route to run, its arguments with the runner's own flags
 * removed, a stdin reader, and where to report the outcome. See {@link RunnerInvocation}.
 *
 * Set by `craft run` (or any runner) before `context.start()`, so the source
 * reads it without coupling to a specific runner package. Absent under
 * `craft start`, which has no command line to hand over.
 */
export const RUNNER_INVOCATION: unique symbol = Symbol.for(
  "routecraft.runner.invocation",
);

/**
 * Base store registry that can be extended by adapters
 *
 * @example
 * ```typescript
 * // Extend the store registry with channel adapter types
 * declare module "@routecraft/routecraft" {
 *   interface StoreRegistry {
 *     "routecraft.adapter.channel.store": Map<string, import("./adapters/channel.ts").MessageChannel>;
 *     "routecraft.adapter.channel.config": Partial<ChannelAdapterOptions>;
 *   }
 * }
 * ```
 */
export interface StoreRegistry {
  [key: `${string}.${string}.${string}`]: unknown;
  [RUNNER_INVOCATION]: RunnerInvocation;
  [RC_ADAPTER_OVERRIDES]: AdapterOverride[];
}

/**
 * Options with merged configuration support.
 * This type is used for adapters that support both direct options and
 * options that can be merged with context configuration.
 */
export type MergedOptions<T> = {
  /** Direct options for configuration */
  options: Partial<T>;

  /**
   * Function to merge options with context configuration
   * @param context The CraftContext instance
   * @returns Merged options
   */
  mergedOptions(context: CraftContext): T;
};

/**
 * How long `start()` waits for routes to signal readiness before starting
 * plugins anyway. Generous, because it is a backstop against a source that
 * never signals rather than a deadline anything healthy approaches.
 */
const ROUTE_READINESS_TIMEOUT_MS = 30_000;

/**
 * What became of one route by the time the readiness gate settled.
 * `waiting` means the backstop fired before the route signalled, which is
 * a different operational problem from a route that failed outright.
 */
type RouteBootOutcome = "started" | "failed" | "waiting" | "disabled";

/**
 * Validate `shutdown.timeout` at construction.
 *
 * Refused rather than clamped, and refused while the context is being built
 * rather than when it stops: a `0` reads as "no bound" and behaves as "force
 * immediately", and an operator discovering that during an outage is the worst
 * possible moment to learn the polarity.
 *
 * @throws RC5058 when the value is not a positive, finite duration. The
 *   shutdown-specific code is kept rather than letting `parseDuration`'s
 *   generic RC5003 surface, because RC5058 carries the polarity warning an
 *   operator needs and the docs page is written against that code.
 */
let kernelCopiesWarned = false;

/**
 * Say once per copy when more than one copy of the kernel is loaded: ports
 * resolve across copies, the refusal bindings a door trusts do not.
 */
function warnAboutKernelCopies(log: CraftContext["logger"]): void {
  const copies = kernelCopies();
  if (copies < 2 || kernelCopiesWarned) return;
  kernelCopiesWarned = true;
  log.warn(
    { copies },
    "More than one copy of @routecraft/routecraft is loaded in this process (two installs, or a global CLI beside a project's own). Ports resolve across copies, but a refusal raised by one copy is answered by a door of the other as a plain failure. Load one install.",
  );
}

function resolveShutdownTimeout(timeout: Duration | undefined): number {
  if (timeout === undefined) return DEFAULT_SHUTDOWN_TIMEOUT_MS;
  try {
    return parseDuration(timeout, "shutdown.timeout");
  } catch {
    throw rcError("RC5058", undefined, {
      message: `shutdown.timeout must be a positive number of milliseconds or a duration string like "30s". Received ${JSON.stringify(timeout)}. Omit it to use the ${String(DEFAULT_SHUTDOWN_TIMEOUT_MS)}ms default.`,
    });
  }
}

/**
 * Refuse pre-0.7 `Ms`-suffixed names on the config's authored durations.
 *
 * Checked here rather than in `defineProject()`: a config object handed
 * straight to the context would otherwise skip the guard entirely, and a
 * `shutdown.timeoutMs` that means nothing is a 30-second default nobody
 * asked for.
 */
function rejectStaleConfig(config: CraftConfig): void {
  rejectStaleOptions(config.shutdown, "shutdown");
}

/**
 * `traceContext.outbound`, refused with `RC5003` when it is not a boolean
 * or sits beside a key the block does not have: a string `"false"` from an
 * environment variable, or `outbund` misspelt, would otherwise leave the
 * default on and send what the setting was written to stop.
 */
function resolveOutboundTraceContext(
  config: TraceContextConfig | undefined,
): boolean {
  if (config === undefined) return true;
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    throw rcError("RC5003", undefined, {
      message: `traceContext must be an object such as { outbound: false }; got ${JSON.stringify(config)}.`,
    });
  }
  const unknown = Object.keys(config).filter((key) => key !== "outbound");
  if (unknown.length > 0) {
    throw rcError("RC5003", undefined, {
      message: `traceContext has no option ${unknown.map((key) => JSON.stringify(key)).join(", ")}; its one option is outbound.`,
    });
  }
  const { outbound } = config;
  if (outbound !== undefined && typeof outbound !== "boolean") {
    throw rcError("RC5003", undefined, {
      message: `traceContext.outbound must be a boolean; got ${JSON.stringify(outbound)}.`,
    });
  }
  return outbound ?? true;
}

/** Shared empty set, so the no-predicate boot path allocates nothing. */
const EMPTY_ROUTE_IDS: ReadonlySet<string> = new Set<string>();

/** Rejection marker for the shutdown deadline, so it cannot be confused with a drain failure. */
const SHUTDOWN_DEADLINE = Symbol("routecraft.shutdown.deadline");

/**
 * Config keys handled directly by the CraftContext constructor, as opposed
 * to keys claimed by registered config appliers. Used to detect config keys
 * that nothing consumes. Must stay in sync with the fields of
 * {@link CraftConfig} declared in this file (ecosystem augmentations are
 * covered by the applier registry instead).
 */
const BASE_CONFIG_KEYS: ReadonlySet<string> = new Set([
  "name",
  "logger",
  "store",
  "on",
  "once",
  "plugins",
  "shutdown",
  "hooks",
  "traceContext",
]);

/**
 * Configuration options for creating a CraftContext.
 *
 * Declared as an `interface` so ecosystem packages can extend it via
 * declaration merging. Pair an augmentation with `registerConfigApplier`
 * to promote an ecosystem capability to a first-class config key.
 *
 * @example
 * ```typescript
 * declare module "@routecraft/routecraft" {
 *   interface CraftConfig {
 *     myCapability?: MyCapabilityOptions;
 *   }
 * }
 * ```
 */
export interface CraftConfig {
  /**
   * Service / application name for this context. Emitted on every log line as
   * `service.name` (the OpenTelemetry semantic convention), so log aggregators
   * that map OTel resource attributes (e.g. BetterStack `resources.service.name`)
   * can identify the originating app. When omitted, no `service.name` field is
   * added to logs.
   */
  name?: string;
  /**
   * The logger every line of this context is written to, in place of
   * `defaultLogger()`. The context's, each route's, each plugin's and each
   * exchange's logger are its children. A pino logger fits as it is, and so
   * does `createLogger(options)`.
   */
  logger?: Logger;
  /** Initial values for the context store */
  store?: Map<keyof StoreRegistry, StoreRegistry[keyof StoreRegistry]>;
  /**
   * Event handlers to register on context creation. A handler written as
   * `{ handler, snapshots: true }` receives each event's `_snapshot`.
   */
  on?: Partial<Record<EventName, ConfiguredHandler | ConfiguredHandler[]>>;
  /** One-time event handlers to register on context creation (fire once, then auto-unsubscribe) */
  once?: Partial<Record<EventName, ConfiguredHandler | ConfiguredHandler[]>>;
  /**
   * Plugins to install. Bound in dependency order after the plugins config
   * keys install, which bind in their registration order.
   */
  plugins?: readonly Plugin[];
  /** How long a graceful shutdown may drain before it is forced. */
  shutdown?: ShutdownConfig;
  /**
   * The application's say over plugin hooks: the exact order of one phase of
   * one slot, and hooks switched off by id (`pluginId/name`).
   *
   * @example
   * ```typescript
   * hooks: {
   *   order: { "beforeAuth/mutate": ["acme.legacy/tenant", "acme.tenancy/tenant"] },
   *   disable: ["acme.legacy/setTenantFromPath"],
   * }
   * ```
   */
  hooks?: HooksConfig;
  /**
   * The trace context the outbound clients send.
   *
   * @example
   * ```typescript
   * // No journey ids to vendors unless a call opts in.
   * traceContext: { outbound: false }
   * ```
   */
  traceContext?: TraceContextConfig;
}

/**
 * Bounds on {@link CraftContext.stop}.
 *
 * Shutdown behaviour is a property of the app, not of one invocation, which
 * is why this is config rather than a CLI flag: the same bound applies to a
 * signal, to `craft start --once`, and to an embedder calling `stop()`.
 */
export interface ShutdownConfig {
  /**
   * How long stage one may drain in-flight exchanges before stage two is
   * forced. Defaults to {@link DEFAULT_SHUTDOWN_TIMEOUT_MS}.
   *
   * Set it BELOW the platform's own kill timer (Kubernetes
   * `terminationGracePeriodSeconds` and friends) so the process's policy
   * decides the outcome rather than the platform's: past that timer the
   * platform sends SIGKILL and whatever stage two was meant to do is lost.
   */
  timeout?: Duration;
}

/**
 * How long a graceful shutdown drains before it is forced. Thirty seconds
 * because it sits under the common platform defaults (Kubernetes ships 30s
 * itself, and operators who raise it raise this with it) while being long
 * enough that ordinary in-flight work finishes inside it.
 */
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 30_000;

/**
 * What a completed {@link CraftContext.stop} reports.
 *
 * Returned because it is an answer the caller acts on: `shutdownHandler`
 * maps it to an exit code, and `craft start --once` reports a forced stop as
 * a failure. The same pair also rides on `context:stopped`, because counting
 * forced shutdowns is observability and an exit code is not something an
 * in-process subscriber can read.
 */
export interface ShutdownOutcome {
  /**
   * Stage one did not finish inside the deadline, so in-flight execution was
   * abandoned. The process should exit non-zero.
   */
  forced: boolean;
  /**
   * Route ids that still had work in flight when the deadline hit. Empty on
   * a clean stop, so the shape does not change between the two arms.
   */
  pending: string[];
}

/**
 * The main context for running and managing routes.
 *
 * CraftContext is the central runtime environment that:
 * - Manages the lifecycle of routes
 * - Provides a storage system for adapters
 * - Handles startup and shutdown of the application
 *
 * @example
 * ```typescript
 * // Create a context with routes and event handlers
 * const context = new CraftContext({
 *   on: {
 *     'context:starting': async () => {
 *       console.log('Starting application');
 *     },
 *     'context:stopping': async () => {
 *       console.log('Shutting down application');
 *     }
 *   }
 * });
 *
 * // Register routes
 * context.registerRoutes(myRoute1, myRoute2);
 *
 * // Start processing routes
 * await context.start();
 *
 * // Later, stop all routes
 * await context.stop();
 * ```
 */
export class CraftContext {
  /** Unique identifier for this context instance */
  public readonly contextId: string = randomUUID();

  /** Service / application name, surfaced on logs as `service.name`. */
  public readonly name?: string;

  /**
   * Whether outbound clients send trace context when nothing more specific
   * says: `traceContext.outbound` from the config. Read through
   * `sendsTraceContext`.
   *
   * @internal
   */
  public readonly outboundTraceContext: boolean = true;

  /** Routes registered with this context */
  private routes: Route[] = [];

  /** Abort controllers for each route */
  private controllers: Map<string, AbortController> = new Map();

  /**
   * Owns every route's `.enabled()` state, its refresh cadence, and the
   * transitions between them. Built eagerly (it is a few maps) so the
   * capability filter and ops can read it whether or not any route
   * declares a predicate.
   */
  private readonly enablement = new RouteEnablementCoordinator<Route>({
    logger: () => this.logger,
    abortIntake: (routeId, reason) => {
      // The route's INTAKE controller, the same one shutdown's stage one
      // fires. Sources stop producing; in-flight exchanges are untouched.
      this.controllers.get(routeId)?.abort(reason);
    },
    drainWithin: (route, graceMs) => this.drainRouteWithin(route, graceMs),
    startRoute: (route) => this.restartRoute(route),
    emitChanged: (route, state) => {
      this.emit("route:enablement:changed", {
        routeId: route.definition.id,
        route,
        enabled: state.enabled,
        ...(state.enabled ? {} : { reason: state.reason }),
      });
    },
  });

  /** Storage for adapter configuration and state */
  private store = new Map<
    keyof StoreRegistry,
    StoreRegistry[keyof StoreRegistry]
  >();

  /** This context's logger: the configured root, or the default one, bound to the context. */
  public readonly logger: Logger;
  /** The logger `logger` is a child of, kept to flush it when the context stops. */
  private readonly rootLogger: Logger;

  /** Copies this context's lines to the plugin that provides {@link LOG_SINK}, when one is installed. */
  private readonly logTap: LogTap | undefined;

  /** Numbers and orders this context's events and log lines. */
  private readonly order = new ContextOrder();

  /** Event bus backing on/once/emit (see event-bus.ts) */
  private readonly events: EventBus;

  /** Plugin descriptors in install order, handed to the host by initPlugins(). */
  private readonly pluginList: unknown[] = [];

  /** The kernel host, built by initPlugins() once every descriptor is known. */
  private host: PluginHost | undefined;

  /** Every plugin hook, placed when the application froze. */
  private hookTable: HookTable | undefined;
  private readonly facets = new Map<string, (exchange: Exchange) => unknown>();

  /** The application's hook order and disables, from config. */
  private readonly hooksConfig: HooksConfig;

  /** Guards initPlugins() so start() can call it idempotently */
  private pluginsInitialized = false;

  /** Latched once `start()` has fully completed, for {@link StopInfo.partial}. */
  private startCompleted = false;

  /** How long stage one of shutdown may drain; see {@link ShutdownConfig}. */
  private readonly shutdownTimeoutMs: number;

  /** Cached shutdown promise so concurrent stop() callers all await the same teardown */
  private shutdownPromise: Promise<ShutdownOutcome> | null = null;
  /** The one plugin teardown walk, once something has started it. */
  private teardownWalk: Promise<void> | null = null;

  /** Backing gate for {@link CraftContext.whenStarted}. */
  private startedGate: PromiseWithResolvers<void> | undefined;

  /** The in-flight start, so concurrent `start()` calls join one boot. */
  private startInFlight: Promise<void> | undefined;
  /** Set once the plugins are bound and routes compile; from then on a route id clash is `RC1002`. */
  private routesSealed = false;

  /**
   * The plugin lifecycle hook currently awaiting, so a `stop()` that lands
   * mid-boot can let it finish before teardown runs.
   *
   * Scoped to `bind()` and `start()` alone, never the context's own run:
   * for an indefinite route that resolves only once the context stops, so
   * waiting on it would deadlock the shutdown this ordering exists to serve.
   */
  private pluginHookInFlight: Promise<void> | undefined;
  /** How many `bind` or `start` hooks are on the stack or awaiting. */
  private lifecycleHooksRunning = 0;

  /** Latched by `stop()`. A stopped context refuses to start again. */
  private hasStopped = false;

  /**
   * Create a new CraftContext instance.
   *
   * @param config Optional configuration for the context
   */
  constructor(config?: CraftConfig) {
    setBrand(this, BRAND.CraftContext);
    if (config !== undefined) rejectStaleConfig(config);
    if (config?.name !== undefined) this.name = config.name;
    this.outboundTraceContext = resolveOutboundTraceContext(
      config?.traceContext,
    );
    this.shutdownTimeoutMs = resolveShutdownTimeout(config?.shutdown?.timeout);
    this.hooksConfig = config?.hooks ?? {};
    this.rootLogger = config?.logger ?? defaultLogger();
    if (config !== undefined) {
      this.pluginList.push(...configuredPlugins(config));
    }
    if (bringsLogSink(this.pluginList)) {
      this.logTap = tapLogger(this.rootLogger);
    }
    this.logger = (this.logTap?.logger ?? this.rootLogger).child(
      childBindings(this),
    );
    this.events = new EventBus(this.contextId, this.logger, this.order);
    warnAboutKernelCopies(this.logger);
    if (config) {
      // Initialize store from config
      if (config.store) {
        for (const [key, value] of config.store.entries()) {
          this.store.set(key, value);
        }
      }

      // Register event handlers from config
      for (const [event, given] of Object.entries(config.on ?? {})) {
        for (const { handler, options } of configuredHandlers(given)) {
          this.on(event as EventName, handler, options);
        }
      }
      for (const [event, given] of Object.entries(config.once ?? {})) {
        for (const { handler, options } of configuredHandlers(given)) {
          this.once(event as EventName, handler, options);
        }
      }
      // Every first-class config key goes through the applier registry, so
      // the context knows no adapter or plugin by name.
      const configRecord = config as unknown as Record<string, unknown>;
      const applierKeys = new Set(getConfigAppliers().keys());

      // A set config key that is neither a base key nor a registered applier
      // is a typo, or an applier whose registering module never loaded. A
      // warning, not a throw: appliers are an open registry, and a false
      // positive must not take down an otherwise valid context.
      for (const key of Object.keys(configRecord)) {
        if (configRecord[key] === undefined) continue;
        if (BASE_CONFIG_KEYS.has(key) || applierKeys.has(key)) continue;
        this.logger.warn(
          { configKey: key },
          `Unknown config key "${key}": no config applier is registered for it, so it has no effect. ` +
            `Check the spelling, and ensure the package that provides the key is imported before the context is created.`,
        );
      }
    }
  }

  /**
   * Install and bind every plugin. Called by the builder's `build()` (and
   * by `start()` as an idempotent fallback) before routes are registered.
   *
   * The host checks identity, resolves every port to one provider and
   * orders the plugins by what they require before anything binds, so a
   * fault naming the plugin responsible surfaces before any resource is
   * acquired. Then each plugin's `bind` runs in that order, and the
   * application freezes.
   *
   * Fails fast: on the first error, logs, emits `context:error`, and
   * rethrows. Whatever bound is released by the unwind.
   *
   * @throws The host's fault, or whatever a plugin's `bind` threw
   * @internal Public for the builder and tests; not part of the supported
   *   embedding surface. The context initialises plugins itself.
   */
  async initPlugins(): Promise<void> {
    if (this.pluginsInitialized) return;
    this.pluginsInitialized = true;
    try {
      this.host = new PluginHost(applicationPlugins(this.pluginList));
      this.reportReplacements(this.host);
      this.events.addSecretHeaders(
        this.host.listed.flatMap((entry) => entry.plugin.secretHeaders ?? []),
      );
    } catch (err) {
      this.logger.error({ err }, "Plugins could not be installed.");
      this.emit("context:error", { error: err });
      throw err;
    }
    const host = this.host;
    for (const entry of host.ordered) {
      // Once teardown has walked the bound set, a plugin bound after it
      // acquires resources nothing will ever release.
      if (this.hasStopped) return;
      const pluginId = entry.id;
      const pluginIndex = entry.index;
      try {
        this.emit("plugin:binding", { pluginId, pluginIndex });
        // A synchronous subscriber can stop the context inside the emit.
        if (this.hasStopped) return;
        const context = host.contextFor(entry, this.hostEnvironment());
        await this.runLifecycleHook(async () => {
          await entry.plugin.bind?.(context);
          // Only a bind that RETURNED is stopped: a build that failed at
          // plugin 3 must not ask plugin 4, or plugin 3 itself, to release
          // what it never finished acquiring.
          entry.bound = true;
          host.assertProvided(entry);
          if (host.providerOf(LOG_SINK) === pluginId) {
            this.logTap?.attach(
              host
                .lookup(LOG_SINK)
                ?.open(redactPathsOf(this.rootLogger), () => this.order.log())
                ?.child(boundFieldsOf(this.rootLogger)),
            );
          }
          this.emit("plugin:bound", { pluginId, pluginIndex });
        });
      } catch (err) {
        this.logger.error(
          { pluginId, pluginIndex, err },
          "Plugin threw during bind. Check stack and plugin implementation.",
        );
        this.emit("context:error", { error: err });
        throw err;
      }
    }
    host.freeze();
    try {
      this.hookTable = new HookTable(
        host.listed.map((entry) => entry.plugin),
        this.hooksConfig,
        this.logger,
        (routeId) => {
          const route = this.getRouteById(routeId);
          return route === undefined
            ? undefined
            : pluginsUsedBy(route.definition);
        },
      );
      for (const entry of host.ordered) {
        if (!entry.plugin.facet) continue;
        installFacet(entry.namespace);
        this.facets.set(entry.namespace, entry.plugin.facet);
      }
    } catch (err) {
      this.logger.error({ err }, "Plugin hooks could not be placed.");
      this.emit("context:error", { error: err });
      throw err;
    }
  }

  /**
   * Name every replaced port once at boot. A replacement may arrive through
   * a dependency's `installs` rather than the application's own config, and
   * replacing who mints or enforces identity is a trust decision an operator
   * has to be able to see, so those two log at warn.
   */
  private reportReplacements(host: PluginHost): void {
    for (const { port, by, displaced } of host.replacements) {
      const trust = port.key === AUTHORITY.key || port.key === ENFORCEMENT.key;
      this.logger[trust ? "warn" : "info"](
        { port: port.name, plugin: by, displaced },
        `Plugin "${by}" replaces the provider of "${port.name}".`,
      );
    }
  }

  /**
   * The key a plugin module holds this application's state under: what
   * `c.application` is to a plugin and `applicationOf(exchange)` to an
   * adapter, for a source reading its plugin's state in `subscribe`.
   */
  get application(): ApplicationKey {
    return applicationKeyFor(this);
  }

  private continuationSweeper: ContinuationSweeper | undefined;

  #continuations: Continuations | undefined;

  /**
   * Parked exchanges: the reads, and the acts (resume, sweep, mint a
   * token, rewrite step state). Route code reads through
   * `continuationsOf(exchange)`, which carries no act.
   */
  get continuations(): Continuations {
    this.#continuations ??= continuationsFacade(this, (options) =>
      this.sweepContinuations(options),
    );
    return this.#continuations;
  }

  private readonly backgroundTasks = new Set<Promise<void>>();

  /**
   * Hold shutdown open for work that outlives the exchange that started
   * it. Named for a route, the task is drained with that route; otherwise
   * the application waits for it when it stops. A rejection is logged.
   */
  trackTask(
    task: Promise<unknown>,
    options?: { readonly route?: string },
  ): void {
    const routeId = options?.route;
    const route =
      routeId === undefined ? undefined : this.getRouteById(routeId);
    if (route) {
      route.trackTask(task);
      return;
    }
    const handled = task.then(
      () => undefined,
      (err: unknown) => {
        this.logger.error({ err }, "Background task failed");
      },
    );
    this.backgroundTasks.add(handled);
    void handled.finally(() => this.backgroundTasks.delete(handled));
  }

  /**
   * One pass of the kernel's sweep, against the store `CONTINUATIONS`
   * provides. The sweeper is the application's, built on first use and
   * stopped when shutdown begins.
   */
  private async sweepContinuations(
    options: { readonly boot?: boolean } = {},
  ): Promise<number> {
    const runtime = this.lookup(CONTINUATIONS);
    if (!runtime) return 0;
    this.continuationSweeper ??= new ContinuationSweeper(this, runtime.store, {
      leaseMs: runtime.expiryLeaseMs,
      ...(runtime.retentionMs !== undefined
        ? { retentionMs: runtime.retentionMs }
        : {}),
    });
    return options.boot
      ? this.continuationSweeper.scanOnStart()
      : this.continuationSweeper.sweep();
  }

  /**
   * What `ex.<namespace>` reads on this application's exchanges, when an
   * installed plugin declares that facet.
   *
   * @internal
   */
  facetOf(namespace: string): ((exchange: Exchange) => unknown) | undefined {
    return this.facets.get(namespace);
  }

  /**
   * Whether a plugin with this id is installed.
   *
   * @internal
   */
  hasPlugin(id: string): boolean {
    return this.host?.ordered.some((entry) => entry.plugin.id === id) ?? false;
  }

  /**
   * The placed plugin hooks, for the executor.
   *
   * @internal
   */
  get hooks(): HookTable | undefined {
    return this.hookTable;
  }

  /**
   * What the kernel host needs from this context to build plugin contexts.
   * Built per call: it is read once per plugin.
   */
  private hostEnv?: HostEnvironment;

  /** What the host hands every plugin of this application, built once. */
  private hostEnvironment(): HostEnvironment {
    if (this.hostEnv) return this.hostEnv;
    const view = (route: Route): RouteView => {
      const reason = this.enablement.disabled().get(route.definition.id);
      return {
        id: route.definition.id,
        definition: readonlyView(
          route.definition,
          `Route "${route.definition.id}"`,
        ),
        enabled: reason === undefined,
        ...(reason !== undefined ? { disabledReason: reason } : {}),
      };
    };
    const client = new CraftClient(this);
    this.hostEnv = {
      logger: this.logger,
      registerPluginRoutes: (plugin, definitions) =>
        this.registerPluginRoutes(plugin, definitions),
      observe: <K extends EventName>(
        event: K | "*",
        handler: EventHandler<K>,
        options?: SubscribeOptions,
        reader?: string,
      ) =>
        this.events.on(
          event as EventName,
          handler as EventHandler<EventName>,
          options,
          reader,
        ),
      emit: <K extends EventName>(
        event: K,
        details: EventDetailsMap[K],
        exchange?: Exchange,
      ) => this.emit(event, details, exchange),
      routes: {
        list: () => this.routes.map(view),
        get: (id: string) => {
          const route = this.getRouteById(id);
          return route ? view(route) : undefined;
        },
        hooksOf: (id: string) => {
          const route = this.getRouteById(id);
          if (!route || !this.hooks) return [];
          return this.hooks.describeRoute(id, routeTags(route.definition));
        },
        canDefer: (id: string) => {
          const route = this.getRouteById(id);
          return route !== undefined && routeCanDefer(route.definition, this);
        },
      },
      application: applicationKeyFor(this),
      continuations: this.continuations,
      execution: {
        deliver: (
          endpoint: string,
          body: unknown,
          headers?: Parameters<CraftClient["sendDirect"]>[2],
        ) => client.sendDirect(endpoint, body, headers),
        trackTask: (
          task: Promise<unknown>,
          options?: { readonly route?: string },
        ) => this.trackTask(task, options),
        capabilities: () => this.capabilities(),
        capability: (endpoint: string) => this.capability(endpoint),
        whenStarted: () =>
          this.lifecycleHooksRunning === 0
            ? this.whenStarted()
            : Promise.reject(
                rcError("RC1118", undefined, {
                  message: `A plugin's lifecycle hook awaited c.execution.whenStarted(). The application is started only once every bind and start returned, so the wait would never end. Return from the hook, and await whenStarted() from the work it schedules.`,
                }),
              ),
        requestStop: () => {
          void this.stop().catch(() => undefined);
        },
      },
    };
    return this.hostEnv;
  }

  /**
   * The provider of a port, for adapters and the kernel at runtime.
   *
   * Adapters reach what a plugin offers through this, never through a store
   * key another package set.
   *
   * @param port - The port
   * @returns The selected provider's value
   * @throws RC1104 when no installed plugin provides it, or plugins have not
   *   bound yet
   */
  require<T>(port: Port<T>): T {
    if (!this.host) {
      throw rcError("RC1104", undefined, {
        message: `"${port.name}" was required before the context installed its plugins.`,
      });
    }
    return this.host.require(port);
  }

  /**
   * Like {@link CraftContext.require}, but `undefined` when nobody provides
   * the port.
   *
   * @param port - The port
   * @returns The provider's value, or `undefined`
   */
  lookup<T>(port: Port<T>): T | undefined {
    return this.host?.lookup(port);
  }

  /** The id of the plugin whose provision of a port is selected. */
  providerOf(port: AnyPort): string | undefined {
    return this.host?.providerOf(port);
  }

  /**
   * Resolves once the context is fully started: every route has emitted
   * `route:started` AND every plugin `start()` hook has resolved.
   *
   * `context.start()` cannot answer this, because it does not resolve until
   * the routes complete, and an http or cron route completes at shutdown.
   * Waiting on `route:started` alone answers only two thirds of the
   * lifecycle, which is why anything needing a started context (a test
   * harness, a readiness probe) waits here instead.
   *
   * A hook that performs bounded startup work is awaited by this, on
   * purpose: the deferral sweeper's downtime scan has RUN by the time
   * this resolves, so overdue expiries reach their routes before new
   * traffic does. Rejects with the error that refused the start, which is a
   * plugin `start()` hook or the context's own config. A single route that
   * fails to come up is NOT observable here: `start()` keeps the remaining
   * routes running by design, so a probe that must know a specific route is
   * serving watches `route:started` for it.
   *
   * A context starts once (`start()` after `stop()` refuses with RC1004),
   * so this settles exactly once and keeps reporting that outcome.
   */
  whenStarted(): Promise<void> {
    return this.ensureStartedGate().promise;
  }

  /**
   * The gate behind {@link CraftContext.whenStarted}, created on first
   * use by either side.
   *
   * Lazy because most contexts never ask, and shared because `start()` has
   * to settle the same promise a caller may already be holding.
   *
   * @internal
   */
  private ensureStartedGate(): PromiseWithResolvers<void> {
    if (!this.startedGate) {
      const deferred = Promise.withResolvers<void>();
      // Nobody is obliged to await this, and a refused start must not
      // surface as an unhandled rejection on top of the error start()
      // already throws.
      deferred.promise.catch(() => {});
      this.startedGate = deferred;
    }
    return this.startedGate;
  }

  /**
   * Resolve once every route has signalled readiness, or stopped trying.
   *
   * `Promise.allSettled` over the route starts cannot answer this: each
   * mapped function runs only as far as its first `await`, so it returns
   * when every route has ENTERED `start()`, not when its sources are
   * listening. A plugin whose `start()` hook talks to a route would race
   * the source's subscribe, and a readiness probe would report a context
   * ready before its HTTP port was bound.
   *
   * A route that fails or completes counts as settled rather than ready.
   * One failing route does not fail the context (`start()` keeps the others
   * running by design), so readiness cannot report it either: what this
   * waits for is that no route is still coming up, not that all of them did.
   *
   * The wait is bounded because readiness is not something every source
   * signals. Everything `.from()` normalizes signals it (the iterable path
   * from its loop, a bare callable on invocation), but a hand-written
   * `Source` adapter that never calls `ready()` and never emits would
   * otherwise hold the whole context down forever. The bound is a guard
   * against that, not a deadline anything healthy approaches.
   *
   * @internal
   */
  private awaitRoutesStarted(disabled: ReadonlySet<string>): {
    ready: Promise<void>;
    settle: (routeId: string, outcome: RouteBootOutcome) => void;
    outcomes: Map<string, RouteBootOutcome>;
  } {
    const pending = new Map<string, { resolve: () => void }>();
    const outcomes = new Map<string, RouteBootOutcome>(
      this.routes.map((route) => [
        route.definition.id,
        disabled.has(route.definition.id)
          ? ("disabled" as const)
          : ("waiting" as const),
      ]),
    );
    // A disabled route never emits `route:started`, so it is settled before
    // the gate is armed rather than left to time out.
    const waits = this.routes
      .filter((route) => !disabled.has(route.definition.id))
      .map(
        (route) =>
          new Promise<void>((resolve) => {
            pending.set(route.definition.id, { resolve });
          }),
      );
    const off = this.on("route:started", ({ details }) => {
      outcomes.set(details.routeId, "started");
      pending.get(details.routeId)?.resolve();
    });

    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        this.logger.warn(
          { timeoutMs: ROUTE_READINESS_TIMEOUT_MS },
          "Some routes did not signal readiness in time; starting plugins anyway. A Source adapter that never calls ready() and never emits reaches readiness only when it produces its first message.",
        );
        resolve();
      }, ROUTE_READINESS_TIMEOUT_MS);
      timer.unref?.();
    });

    return {
      ready: Promise.race([Promise.all(waits).then(() => {}), bound]).finally(
        () => {
          off();
          if (timer) clearTimeout(timer);
        },
      ),
      // A failure is the final word: a source that signalled readiness and
      // then rejected did not come up, whatever `route:started` said.
      settle: (routeId: string, outcome: RouteBootOutcome) => {
        if (outcomes.get(routeId) === "disabled") return;
        if (outcome === "failed" || outcomes.get(routeId) !== "started") {
          outcomes.set(routeId, outcome);
        }
        pending.get(routeId)?.resolve();
      },
      outcomes,
    };
  }

  /**
   * Log one line saying whether the boot came up, after the readiness gate
   * settles.
   *
   * `whenStarted()` deliberately cannot report a single route failing to
   * bind, because partial availability is the design: one route failing
   * does not fail the context. That leaves an operator watching a boot with
   * no single answer to "did everything come up", visible only to whoever
   * subscribed to `route:started` at the right moment. This is that answer,
   * and nothing more: no new events, no semantics change.
   */
  private logBootSummary(outcomes: Map<string, RouteBootOutcome>): void {
    const by = (outcome: RouteBootOutcome): string[] =>
      [...outcomes.entries()]
        .filter(([, value]) => value === outcome)
        .map(([routeId]) => routeId);

    const started = by("started");
    const failed = by("failed");
    const waiting = by("waiting");
    // Listed, never counted as a problem: a route held back by its own
    // predicate is a configuration state the operator chose, so it belongs
    // in the line without turning it into a warning.
    const disabled = by("disabled");
    const total = outcomes.size;
    const summary = {
      started: started.length,
      total,
      ...(failed.length > 0 ? { failed } : {}),
      ...(waiting.length > 0 ? { waiting } : {}),
      ...(disabled.length > 0 ? { disabled } : {}),
    };
    // Fixed message, counts in bindings: `.standards/error-and-logging-policy.md`
    // section 3, so the line stays countable in an aggregator.
    if (failed.length > 0 || waiting.length > 0) {
      this.logger.warn(summary, "Routes started");
    } else {
      this.logger.info(summary, "Routes started");
    }
  }

  /**
   * Run every plugin's optional `start()`, in registration order.
   *
   * Separate from {@link CraftContext.initPlugins} because the two phases
   * answer different questions. `bind()` wires the application and runs at
   * build time; `start()` begins work and needs the routes running. The
   * deferral sweeper is the first consumer: it re-enters a route's error
   * channel when a deferred exchange expires, which is not something that can
   * be done against a route that has not started.
   *
   * A throw propagates to `context.start()`, which shuts the context down
   * before rethrowing it unchanged. Unwinding a partially started context
   * is deliberately the existing shutdown path rather than a second
   * mechanism, so a plugin's stop logic has one home; a failed build
   * unwinds through the same walk via {@link CraftContext.unwindFailedBuild},
   * so which phase failed does not change where cleanup lives.
   */
  private async startPlugins(): Promise<void> {
    for (const entry of this.host?.ordered ?? []) {
      // A stop() that landed mid-await has already torn the plugins down.
      if (this.hasStopped) return;
      const start = entry.plugin.start;
      if (typeof start !== "function") continue;
      const pluginId = entry.id;
      const pluginIndex = entry.index;
      try {
        this.emit("plugin:starting", { pluginId, pluginIndex });
        // A synchronous subscriber can stop the context inside the emit.
        if (this.hasStopped) return;

        await this.runLifecycleHook(async () => {
          await start.call(entry.plugin, entry.context!);
          entry.started = true;
          this.emit("plugin:started", { pluginId, pluginIndex });
        });
      } catch (err) {
        this.logger.error(
          { pluginIndex, pluginId, err },
          "Plugin threw during start(). The context will not start.",
        );
        this.emit("context:error", { error: err });
        throw err;
      }
    }
    const readers = this.events.snapshotReaders();
    if (readers.length > 0) {
      this.logger.info({ readers }, "Subscribed to event snapshots");
    }
  }

  /**
   * Run one plugin lifecycle hook, publishing it as the in-flight hook for
   * as long as it runs.
   *
   * The published promise covers the hook and the bookkeeping that records
   * it, so a shutdown waiting on it sees a plugin either fully applied or
   * fully absent, never half-recorded.
   *
   * @param hook The hook call together with the state it updates on success
   */
  private async runLifecycleHook(hook: () => Promise<void>): Promise<void> {
    // Counted before the hook is entered: a hook that awaits whenStarted()
    // on its first line is already inside when the check runs.
    this.lifecycleHooksRunning += 1;
    try {
      const inFlight = hook();
      this.pluginHookInFlight = inFlight;
      try {
        await inFlight;
      } finally {
        if (this.pluginHookInFlight === inFlight) {
          this.pluginHookInFlight = undefined;
        }
      }
    } finally {
      this.lifecycleHooksRunning -= 1;
    }
  }

  /**
   * Wait for a plugin lifecycle hook still in flight before teardown runs.
   *
   * Waiting rather than interrupting, and unbounded, for the reason plugin
   * teardown is unbounded: a hook cut off partway keeps whatever it acquired
   * after its last await point, and no teardown can release what the plugin
   * had not yet handed over. Interrupting instead would oblige every plugin
   * author to write `start()` so it tolerates teardown-before-completion, a
   * contract paid for by every correct plugin to contain a defective one.
   * A hook that never settles is that defective plugin, not a shutdown
   * policy question.
   *
   * The hook's own rejection belongs to whoever invoked it, which is why
   * only its settling is observed here.
   */
  private async settlePluginHook(): Promise<void> {
    await this.pluginHookInFlight?.catch(() => undefined);
  }

  /**
   * Refuse to start when a route can reach a `.defer()` and nothing
   * configured where deferred exchanges go.
   *
   * Deliberately not auto-provisioned. The deferral runtime decides
   * whether this deployment survives a restart and whether resume tokens
   * outlive the process, and defaulting it silently would hand a route that
   * promises durability an in-memory store nobody chose. Failing at startup
   * costs one config line; failing on the first large payout costs the
   * payout.
   *
   * Routes that never touch deferral carry neither marker, so a context
   * without the feature pays nothing here.
   *
   * @throws RC5052 when a deferrable route has no deferral runtime
   */
  private assertDeferralConfigured(): void {
    if (this.lookup(CONTINUATIONS)) return;
    // Before the per-route markers, so a route only a hook can park is
    // reported as the hook's doing rather than as the route's own defer.
    const parked = this.routes.find((route) =>
      this.hasDeferringHook(route.definition),
    );
    if (parked) {
      this.refuseWithoutDeferralRuntime(
        `A hook declared with { mayDefer: true } (in the error or step slot) can park route "${parked.definition.id}", but this application has no deferral runtime. ${CONTINUATIONS_REMEDY}`,
      );
    }
    const deferring = this.routes.find((route) =>
      alwaysDefers(route.definition),
    );
    // A resume ingress needs the runtime just as much: it verifies tokens
    // against the signer and reads the store. Left out, a resume-only
    // deployment starts clean and refuses every answer at request time.
    const resuming = this.routes.find((route) => usesResume(route.definition));
    const offender = deferring ?? resuming;
    if (!offender) return;
    const reached = deferring
      ? "step that defers (.defer())"
      : "step that resumes (.resume())";
    this.refuseWithoutDeferralRuntime(
      `Route "${offender.definition.id}" can reach a ${reached}, but this application has no deferral runtime. ${CONTINUATIONS_REMEDY}`,
    );
  }

  /**
   * Report a missing deferral runtime and throw.
   *
   * Shared by the three things that need one, so they cannot drift into
   * logging or emitting differently for the same missing config line.
   *
   * @throws RC5052 always
   */
  private refuseWithoutDeferralRuntime(message: string): never {
    const err = rcError("RC5052", undefined, { message });
    // Emitted as well as thrown, matching the plugin-init failure path: a
    // caller that never awaits `start()` (every long-running source holds
    // it open until shutdown) would otherwise only see this as an
    // unobserved rejection.
    this.logger.fatal({ err }, err.meta.message);
    this.emit("context:error", { error: err });
    throw err;
  }

  /**
   * The `error` slot hooks that apply to one route: the `observe` ones,
   * which hear the failure, and the `mutate` ones, which may decide it, each
   * in effective order.
   *
   * @internal
   */
  errorHooks(route: Route): {
    observe: readonly InstalledHook[];
    decide: readonly InstalledHook[];
  } {
    return (
      this.hookTable?.errorHooks(
        route.definition.id,
        routeTags(route.definition),
      ) ?? { observe: [], decide: [] }
    );
  }

  /**
   * Whether an `error` or `step` slot hook that applies to this route
   * declared it may park an exchange, selected by the hook's `routes` and
   * `tags` exactly as dispatch selects it.
   *
   * Read by the startup runtime check and by `routeCanDefer`, because such a
   * hook can defer a route that declares no defer site of its own: a
   * transport that advertises deferability per route would otherwise
   * under-advertise it. Per route rather than per application, because a
   * hook aimed at one route would otherwise make every route deferrable,
   * and every caller reading that (an agent's tools among them) would treat
   * routes that can never park as ones that might.
   *
   * @param definition - The route asked about, by its id and its tags
   */
  hasDeferringHook(
    definition: Pick<RouteDefinition, "id" | "discovery">,
  ): boolean {
    return (
      this.hookTable?.mayDefer(definition.id, routeTags(definition)) ?? false
    );
  }

  /**
   * The header names that carry a credential in this application, lowercased:
   * the built-in ones and every plugin's `secretHeaders`. What copies an
   * exchange out of the run (an event snapshot, a parked record) leaves them
   * out.
   *
   * @internal
   */
  get secretHeaderNames(): ReadonlySet<string> {
    return this.events.secretHeaderNames;
  }

  /**
   * Subscribe to lifecycle and system events.
   *
   * Takes an exact event name, or `"*"` for every event. Patterns such as
   * `route:*` are refused with RC2001: event names are a fixed set and the
   * route id lives in the payload, so scope to one route with
   * `forRoute(routeId, handler)`. The `event()` source still accepts patterns.
   *
   * @param event - Exact event name (e.g. `route:started`) or `"*"`
   * @param handler - Callback receiving `{ ts, contextId, seq, details }`
   * @param options - `snapshots: true` to receive each event's `_snapshot`
   *   envelope: a frozen copy of the exchange, credential headers removed
   * @returns Unsubscribe function (call to remove the handler)
   *
   * @example
   * ```typescript
   * // Subscribe to specific event
   * const unsubscribe = ctx.on('route:started', ({ details }) => {
   *   console.log('Route started:', details.route.definition.id);
   * });
   *
   * // One route's failed exchanges
   * ctx.on('route:exchange:failed', forRoute('orders', ({ details }) => {
   *   console.log('Order failed:', details.error);
   * }));
   *
   * // Every event
   * ctx.on('*', ({ details }) => {
   *   console.log('Event:', details);
   * });
   *
   * // later: unsubscribe();
   * ```
   */
  on<K extends EventName>(
    event: K,
    handler: EventHandler<K>,
    options?: SubscribeOptions,
  ): () => void;
  on(
    event: "*",
    handler: EventHandler<EventName>,
    options?: SubscribeOptions,
  ): () => void;
  on(
    event: EventName | "*",
    handler: EventHandler<EventName>,
    options?: SubscribeOptions,
  ): () => void {
    return this.events.on(event as EventName, handler, options);
  }

  /**
   * Subscribe to an event for a single occurrence. The handler is automatically
   * removed after the first time the event is emitted.
   *
   * Accepts the same names as `on()`: an exact event name, or `"*"`.
   *
   * @param event - Exact event name or `"*"`
   * @param handler - Callback receiving `{ ts, contextId, seq, details }`
   * @param options - `snapshots: true` to receive the event's `_snapshot`
   * @returns Unsubscribe function (call to remove the handler before it fires)
   *
   * @example
   * ```typescript
   * // Wait for context to start
   * ctx.once('context:started', () => {
   *   console.log('Context started!');
   * });
   *
   * // Wait for the first route to start
   * ctx.once('route:started', ({ details }) => {
   *   console.log('First route started:', details.routeId);
   * });
   * ```
   */
  once<K extends EventName>(
    event: K,
    handler: EventHandler<K>,
    options?: SubscribeOptions,
  ): () => void;
  once(
    event: "*",
    handler: EventHandler<EventName>,
    options?: SubscribeOptions,
  ): () => void;
  once(
    event: EventName | "*",
    handler: EventHandler<EventName>,
    options?: SubscribeOptions,
  ): () => void {
    return this.events.once(event as EventName, handler, options);
  }

  /**
   * Emit an event to registered handlers.
   *
   * @param event - Event name
   * @param details - Event-specific payload (merged into `EventPayload.details`)
   * @param exchange - The exchange the event names. It reaches no handler:
   *   a subscription made with `{ snapshots: true }` receives a frozen copy
   *   under `details._snapshot.exchange`, credential headers removed
   * @internal Public for use by routes/adapters; prefer subscribing via on()
   */
  emit<K extends EventName>(
    event: K,
    details: EventDetailsMap[K],
    exchange?: Exchange,
  ): void {
    if (this.events.skip(event)) return;
    this.events.emit(
      event,
      withExchangeFacts(this, event, details, exchange),
      FACTS_ONLY_EVENTS.has(event) ? undefined : exchange,
    );
  }

  // onStartup/onShutdown removed in favor of event listeners

  /**
   * Register routes with this context.
   *
   * @param definitions Route definitions to register
   * @throws {RoutecraftError} RC1002 when an id is already taken; before start a plugin route yields to the application route instead
   *
   * @example
   * ```typescript
   * // Register a single route
   * context.registerRoutes(myRoute);
   *
   * // Register multiple routes
   * context.registerRoutes(route1, route2, route3);
   * ```
   */
  registerRoutes(...definitions: RouteDefinition[]): void {
    this.registerFrom({ kind: "app" }, definitions);
  }

  /**
   * Register routes a plugin contributes, stamped as the plugin's. A plugin
   * route defaults to `"hidden"`, and yields to an application route of the
   * same id with a warning instead of failing the boot.
   *
   * @internal
   */
  registerPluginRoutes(
    plugin: string,
    definitions: readonly RouteDefinition[],
  ): void {
    this.registerFrom({ kind: "plugin", plugin }, definitions);
  }

  /**
   * Register definitions under one origin. A plugin route and an
   * application route of the same id resolve until routes compile: the
   * application route stays, the plugin route yields with a warning. Once
   * routes compile every clash is `RC1002`, since a running route cannot
   * be swapped out from under its subscriptions. The batch is
   * checked whole before anything changes.
   *
   * Each accepted definition is copied with the kernel's stamp, so neither
   * `registeredBy` nor the default level can be set or changed later
   * through the object the caller handed in.
   */
  private registerFrom(
    origin: RouteOrigin,
    definitions: readonly RouteDefinition[],
  ): void {
    const allIDs = definitions.map((def) => def.id);
    const batchDuplicate = allIDs.find((id, idx) => allIDs.indexOf(id) !== idx);
    if (batchDuplicate !== undefined) {
      throw rcError("RC1002", undefined, {
        message: `${RC["RC1002"].message}: ${batchDuplicate}`,
      });
    }

    // Every refusal before any change, so a refused batch leaves the
    // context as it was.
    for (const definition of definitions) assertHasSources(definition);

    const canYield = !this.routesSealed;
    const accepted: RouteDefinition[] = [];
    const displaced: Route[] = [];
    const yielded: Array<{ routeId: string; plugin: string }> = [];
    for (const definition of definitions) {
      const held = this.routes.find((r) => r.definition.id === definition.id);
      if (held === undefined) {
        accepted.push(definition);
        continue;
      }
      const heldOrigin = held.definition.registeredBy;
      if (canYield && origin.kind === "app" && heldOrigin?.kind === "plugin") {
        yielded.push({ routeId: definition.id, plugin: heldOrigin.plugin });
        displaced.push(held);
        accepted.push(definition);
        continue;
      }
      if (canYield && origin.kind === "plugin" && heldOrigin?.kind === "app") {
        yielded.push({ routeId: definition.id, plugin: origin.plugin });
        continue;
      }
      throw rcError("RC1002", undefined, {
        message: `${RC["RC1002"].message}: ${definition.id}`,
      });
    }

    // Built before anything changes: site resolution (RC5051) or the route
    // constructor can still refuse, and a refusal must leave a held plugin
    // route in place.
    const prepared = accepted.map((definition) =>
      this.prepareRoute(stampOrigin(definition, origin)),
    );

    for (const entry of yielded) {
      this.logger.warn(
        entry,
        "Plugin route yields to the application route of the same id",
      );
    }
    if (displaced.length > 0) {
      this.routes = this.routes.filter((r) => !displaced.includes(r));
      for (const route of displaced) {
        this.controllers.delete(route.definition.id);
        this.enablement.forget(route.definition.id);
      }
    }
    for (const { route, controller } of prepared) {
      this.controllers.set(route.definition.id, controller);
      this.routes.push(route);
    }
    for (const { route } of prepared) {
      this.emit("route:registered", { routeId: route.definition.id, route });
    }
  }

  private prepareRoute(definition: RouteDefinition): {
    route: Route;
    controller: AbortController;
  } {
    // Where a park could land, for a definition that did not come from
    // `craft().build()`. A hand-written `RouteDefinition` is a supported
    // shape (this method takes definitions, not builders), and without
    // this a context handler could not park those routes at all: the
    // executor would find no site and refuse with RC5051, contradicting
    // the whole reason the sites are resolved for every route rather than
    // only for one that declares a `.defer()`.
    if (resolvedSitesOf(definition) === undefined) {
      applyResolvedSites(definition);
    }
    const controller = new AbortController();
    const route = new DefaultRoute(this, definition, controller);
    return { route, controller };
  }

  /**
   * Get all routes registered with this context.
   *
   * @returns A copy of the route list. Mutating the returned array does
   *   not affect the context; routes are managed via `registerRoutes()`.
   */
  getRoutes(): Route[] {
    return [...this.routes];
  }

  /**
   * List the discoverable capabilities registered in this context: every
   * direct endpoint together with its route's discovery metadata. Agents
   * and embedding code use this instead of reaching into the (internal)
   * direct registry; dispatch into a capability with
   * `CraftClient.sendDirect(capability.endpoint, body)`.
   *
   * @returns A fresh array of capability snapshots. Endpoints are the raw
   *   ids as passed to `.id(...)`; mutating the result does not affect
   *   the registry.
   */
  capabilities(): Capability[] {
    const registry = this.lookup(DIRECT);
    if (!registry) return [];
    // Filtered by enablement, which is what makes "the agent cannot use
    // this until I supply credentials" true by construction: the tool
    // surface is derived from this list, so a disabled capability is never
    // offered to the model rather than being offered and failing on call.
    // A route disabled at boot never subscribed and so never registered
    // here at all; this covers the route disabled AFTER it started, whose
    // registry entry outlives the transition.
    return [...registry.capabilities()]
      .filter((capability) => this.enablement.isEnabled(capability.endpoint))
      .map(snapshotCapability);
  }

  /**
   * The capability on one endpoint, without copying the others.
   *
   * @param endpoint The raw id as passed to `.id(...)`
   * @returns A snapshot, or `undefined` when no enabled route advertises the
   *   endpoint, by the same rule {@link CraftContext.capabilities} filters by
   */
  capability(endpoint: string): Capability | undefined {
    if (!this.enablement.isEnabled(endpoint)) return undefined;
    return this.lookup(DIRECT)?.capability(endpoint);
  }

  /**
   * Get a value from the context store.
   *
   * @template K Store key type
   * @param key The store key to retrieve
   * @returns The stored value or undefined if not found
   *
   * @example
   * ```typescript
   * // Get channel store
   * const channelStore = context.getStore('routecraft.adapter.channel.store');
   * ```
   */
  getStore<K extends keyof StoreRegistry>(
    key: K,
  ): StoreRegistry[K] | undefined {
    const value = this.store.get(key);
    return value as StoreRegistry[K] | undefined;
  }

  /**
   * Set a value in the context store.
   *
   * @template K Store key type
   * @param key The store key
   * @param value The value to store
   *
   * @example
   * ```typescript
   * // Set channel store
   * context.setStore('routecraft.adapter.channel.store', new Map());
   * ```
   */
  setStore<K extends keyof StoreRegistry>(
    key: K,
    value: StoreRegistry[K],
  ): void {
    this.store.set(key, value);
  }

  /**
   * Find a route by its ID.
   *
   * @param id The route ID to find
   * @returns The matching route or undefined if not found
   */
  getRouteById(id: string): Route | undefined {
    return this.routes.find((route) => route.definition.id === id);
  }

  /**
   * Start all routes registered with this context.
   *
   * Emits `context:starting` and `context:started`, then starts all routes in parallel.
   * If all routes complete (e.g. finite sources), the context automatically stops.
   * If any route fails to start, the error is logged, emitted as `error`, and rethrown.
   *
   * **Context Lifecycle Events:**
   * - `context:starting` - Context initialization begins
   * - `context:started` - Context initialized (routes may not be started yet)
   * - `context:stopping` - Context shutdown begins
   * - `context:stopped` - Context shutdown complete
   *
   * **Note:** `context:started` fires after context initialization but BEFORE
   * individual routes start. To track route readiness, subscribe to
   * `route:started` or `route:stopping` events instead.
   * To filter by specific route, inspect details.route.definition.id in the handler.
   *
   * @returns A promise that resolves when all routes have started (or when context stops)
   * @throws If any route fails to start
   *
   * @example
   * ```typescript
   * try {
   *   await context.start();
   *   console.log('All routes started successfully');
   * } catch (error) {
   *   console.error('Failed to start routes:', error);
   * }
   * ```
   */
  async start(): Promise<void> {
    // A context is single-use. Route controllers are built once and never
    // rebuilt, so a start after a stop would report ready over dead routes
    // and the deferral scan would retire records into them. The real
    // restart unit is the process; refuse loudly rather than half-run.
    if (this.hasStopped) {
      throw rcError("RC1004", undefined, {
        message:
          "This context has been stopped and cannot be started again. Build a fresh context from your config.",
      });
    }
    // Two concurrent starts collapse into one: a double boot would run every
    // plugin start() hook twice and orphan the first run's background tasks.
    if (this.startInFlight) return this.startInFlight;
    this.startInFlight = this.run();
    return this.startInFlight;
  }

  /**
   * Stop a context whose start failed. The unwind's own failure is logged
   * and never replaces the start error: the operator needs the cause of the
   * failed start, not what the cleanup hit on the way out.
   */
  private async stopAfterFailedStart(): Promise<void> {
    try {
      await this.stop();
    } catch (stopErr) {
      this.logger.error(
        { err: stopErr },
        "Shutdown after a failed start also failed; reporting the start error.",
      );
    }
  }

  /**
   * The boot, from the plugins' bind to the routes listening and the
   * plugins' start.
   *
   * Every await is a turn a concurrent `stop()` can land on, so the boot
   * re-checks `hasStopped` after each one and returns quietly when a stop
   * already tore the plugins down: starting routes then would announce boot
   * progress for an application that is gone, and a `start()` hook would
   * begin work nothing will ever stop. Waiting for that shutdown before
   * returning keeps `start()` from resolving while teardown runs.
   *
   * Enablement predicates are evaluated as one batch before any route
   * starts, so a disabled route never subscribes even briefly (a mail source
   * with no credentials would connect and fail); one slow predicate delays
   * the decision only. A context whose routes declare no predicate skips
   * the batch and reaches the start loop without an await.
   *
   * Plugins start once the routes are listening, and the enablement cadence
   * is armed once the boot has settled: a cadence firing into a context that
   * is still starting could transition a route the boot gate is waiting on.
   */
  private async run(): Promise<void> {
    const started = this.ensureStartedGate();
    try {
      // Idempotent: ContextBuilder.build() may already have run plugins.
      // Guarantees directly-constructed contexts get config-applier wiring
      // before routes run.
      if (!this.pluginsInitialized) {
        await this.initPlugins();
      }
      // A stop during bind left the plugins half-bound and the host
      // unfrozen; compiling now would report a missing provider for what
      // was a clean shutdown.
      if (!this.hasStopped) {
        this.assertDeferralConfigured();
        this.routesSealed = true;
        for (const route of this.routes) route.compile();
      }
    } catch (err) {
      // Every exit settles the deferred: a readiness probe waiting on a
      // context that refused its config must see the refusal.
      started.reject(err);
      // Plugins bound at build hold their resources until something stops
      // them, and the caller of a failed start has no reason to.
      await this.stopAfterFailedStart();
      throw err;
    }

    // stop() during bind already tore the plugins down; do not announce boot.
    if (this.hasStopped) {
      // The shutdown's own failure belongs to whoever called stop().
      await this.shutdownPromise?.catch(() => undefined);
      return;
    }

    this.logger.info(
      { routeCount: this.routes.length },
      "Starting Routecraft context",
    );
    this.emit("context:starting", {});

    let disabled: ReadonlySet<string> = EMPTY_ROUTE_IDS;
    const declaring = this.routes.filter(
      (route) => route.definition.enablement,
    );
    if (declaring.length > 0) {
      disabled = await this.enablement.evaluateForBoot(declaring);
      // Same re-check as above.
      if (this.hasStopped) {
        await this.shutdownPromise?.catch(() => undefined);
        return;
      }
      for (const [routeId, reason] of this.enablement.disabled()) {
        this.logger.info(
          { route: routeId, reason },
          "Route is disabled by its enabled() predicate; registered but not started",
        );
      }
    }

    this.logger.debug({}, "Starting all routes");
    this.emit("context:started", {});
    const routes = this.awaitRoutesStarted(disabled);
    const running = Promise.allSettled(
      this.routes.map(async (route) => {
        // Registered and known to the context, not started and not
        // intaking. The route object stays in `getRoutes()` so ops can
        // report it: a missing route and a deliberately-off one must not
        // look identical, since only one of them is an incident.
        if (disabled.has(route.definition.id)) {
          return { routeId: route.definition.id, success: true as const };
        }
        try {
          this.logger.debug({ route: route.definition.id }, "Starting route");
          this.emit("route:starting", {
            routeId: route.definition.id,
            route,
          });
          await route.start();
          // Only log if the route completed on its own (not via context.stop())
          if (!this.shutdownPromise) {
            this.logger.info({ route: route.definition.id }, "Route completed");
          }
          routes.settle(route.definition.id, "started");
          return { routeId: route.definition.id, success: true as const };
        } catch (error) {
          const msg = isRoutecraftError(error)
            ? error.meta.message
            : error instanceof Error
              ? error.message
              : "Route failed to start";
          this.logger.fatal({ route: route.definition.id, err: error }, msg);
          this.emit("context:error", { error, route });
          // Abort just this failing route
          const controller = this.controllers.get(route.definition.id);
          controller?.abort();
          routes.settle(route.definition.id, "failed");
          throw error;
        }
      }),
    );

    // After the routes are listening: a plugin's background task may drive
    // them, and `allSettled` above keeps the route promises handled even
    // when a plugin refuses to start.
    try {
      await routes.ready;
      this.logBootSummary(routes.outcomes);
      // Same re-check as above.
      if (!this.hasStopped) await this.startPlugins();
      // Awaited: a cadence that cannot be armed fails the boot.
      if (!this.hasStopped) await this.enablement.startRefreshing(this.routes);
    } catch (err) {
      started.reject(err);
      await this.stopAfterFailedStart();
      await running;
      throw err;
    }
    if (this.hasStopped) {
      started.reject(
        rcError("RC1004", undefined, {
          message: "The context was stopped before it finished starting.",
        }),
      );
    } else {
      this.startCompleted = true;
      started.resolve();
    }

    return running
      .then(async (results) => {
        // Skip if shutdown was already triggered (e.g. via signal handler).
        // The outcome is dropped here: `start()` resolves when the context is
        // done running, and whoever called `stop()` is holding the outcome.
        if (this.shutdownPromise) {
          await this.shutdownPromise;
          return;
        }

        // Check if all routes completed successfully
        const allFulfilled = results.every((r) => r.status === "fulfilled");
        // A disabled route never ran, so it is not finished work; the
        // auto-stop waits only for a cadence that will re-evaluate it, since
        // under the manual cadence nothing ever would.
        const awaitingCadence = [...this.enablement.disabled().keys()].some(
          (routeId) =>
            isLiveCadence(
              this.getRouteById(routeId)?.definition.enablement?.refresh,
            ),
        );
        if (
          allFulfilled &&
          !awaitingCadence &&
          !this.host?.ordered.some((entry) => entry.plugin.keepsAlive)
        ) {
          this.logger.debug({}, "All routes have completed. Stopping context.");
          await this.stop();
          return;
        } else {
          this.logger.info(
            {},
            "Some routes ended or failed; context remains active. Call context.stop() or let other indefinite routes continue.",
          );
          // Do not stop automatically; let other routes run.
          return;
        }
      })
      .catch((error) => {
        const msg = isRoutecraftError(error)
          ? error.meta.message
          : error instanceof Error
            ? error.message
            : "Context start failed";
        this.logger.fatal({ err: error }, msg);
        this.emit("context:error", { error });
        throw error;
      });
  }

  /**
   * Wait for all in-flight route handlers (and their background tasks) to complete.
   * Does not stop sources; use stop() for full shutdown.
   *
   * @returns A promise that resolves when all routes have drained
   */
  async drain(): Promise<void> {
    this.logger.debug(
      { routeCount: this.routes.length },
      "Draining context: waiting for all route handlers and tasks",
    );
    await this.drainAll();
    this.logger.debug({}, "Context drained");
  }

  /**
   * Every route's in-flight work, then the application's own tracked
   * tasks. Looped, because a task may track another while it settles.
   */
  private async drainAll(): Promise<void> {
    await Promise.all(this.routes.map((r) => r.drain()));
    while (this.backgroundTasks.size > 0) {
      await Promise.all(this.backgroundTasks);
    }
  }

  /**
   * Stop all routes and shut down the context.
   *
   * This will:
   * 1. Abort all route controllers (stops sources)
   * 2. Drain all routes (wait for in-flight handlers and their background tasks)
   *
   * @returns A promise that resolves when all shutdown operations complete
   *
   * @example
   * ```typescript
   * // Handle shutdown signals
   * process.on('SIGINT', async () => {
   *   console.log('Shutting down...');
   *   await context.stop();
   *   process.exit(0);
   * });
   * ```
   */
  async stop(): Promise<ShutdownOutcome> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.hasStopped = true;
    // Settles readiness for a context stopped before it ever became ready,
    // so a probe observes termination instead of waiting forever. A no-op
    // when the deferred already settled, which is every ordinary shutdown.
    this.ensureStartedGate().reject(
      rcError("RC1004", undefined, {
        message: "The context was stopped before it finished starting.",
      }),
    );
    // Published before the walk starts: a `context:stopping` observer that
    // calls stop() from inside the emit joins this shutdown instead of
    // starting a second one.
    const shutdown = Promise.withResolvers<ShutdownOutcome>();
    this.shutdownPromise = shutdown.promise;
    this.performShutdown().then(shutdown.resolve, shutdown.reject);
    return shutdown.promise;
  }

  /**
   * Stop every plugin that bound, in reverse dependency order, each followed
   * by the disposers it registered.
   *
   * One walk serves all three exits: an ordinary shutdown, a start that
   * failed partway, and a build that failed partway. They differ only in
   * what {@link StopInfo} reports, which is why they are not three
   * mechanisms.
   *
   * Only BOUND plugins are stopped. A build that failed at plugin 3 leaves
   * plugin 4 never having run, and stopping it would ask it to release
   * something it never acquired.
   *
   * Failure-tolerant throughout: a throwing stop or disposer is logged and
   * the rest still run, because the caller's original error is what the
   * operator needs and one plugin's cleanup must not strand another's.
   *
   * One walk per context: a second caller (a build that failed while a
   * plugin's `requestStop()` is already shutting down, a stop requested
   * from inside the walk) joins the walk in progress, so a plugin's `stop`
   * and its disposers run once however many exits reach them.
   */
  private teardownPlugins(): Promise<void> {
    return (this.teardownWalk ??= this.walkPluginTeardown(
      !this.startCompleted,
    ));
  }

  /** @param partial - The context never finished starting. */
  private async walkPluginTeardown(partial: boolean): Promise<void> {
    const ordered = this.host?.ordered ?? [];
    for (let i = ordered.length - 1; i >= 0; i--) {
      const entry: InstalledPlugin = ordered[i]!;
      // A bind that threw still released nothing it registered with
      // onDispose or observe; only its stop is skipped.
      if (!entry.context) continue;
      const pluginId = entry.id;
      const pluginIndex = entry.index;
      if (entry.bound && entry.plugin.stop) {
        this.emit("plugin:stopping", { pluginId, pluginIndex });
        try {
          await entry.plugin.stop(entry.context!, {
            partial,
            started: entry.started,
          });
          this.emit("plugin:stopped", { pluginId, pluginIndex });
        } catch (err) {
          this.logger.warn(
            { err, pluginId },
            "Plugin stop threw; continuing with the remaining plugins.",
          );
        }
      }
      // LIFO: release in the opposite order the plugin acquired.
      while (entry.disposers.length > 0) {
        const dispose = entry.disposers.pop()!;
        try {
          await dispose();
        } catch (err) {
          this.logger.warn(
            { err, pluginId },
            "A plugin disposer threw; continuing with the remaining disposers.",
          );
        }
      }
    }
  }

  /**
   * Release everything a failed `build()` acquired, then let the caller
   * rethrow the original error.
   *
   * `build()` never returns a context when it fails, so the caller has no
   * handle to run teardown against: whatever a `bind()` opened (a database
   * handle, a socket, an interval) is unreachable and stays open. Under a
   * supervisor that retries boot, one handle leaks per attempt, and with
   * SQLite the held handle also keeps the file locked, so a transient boot
   * failure becomes a permanent one whose error names lock contention rather
   * than the real cause.
   *
   * A bind that requested a stop before it threw already has a shutdown in
   * flight, whose walk this joins; its outcome belongs to that caller.
   *
   * @internal Called by `ContextBuilder.build()` on the failure path.
   */
  async unwindFailedBuild(): Promise<void> {
    this.hasStopped = true;
    if (this.shutdownPromise) {
      await this.shutdownPromise.catch(() => undefined);
      return;
    }
    await this.teardownPlugins();
  }

  private async performShutdown(): Promise<ShutdownOutcome> {
    this.logger.info(
      { routeCount: this.routes.length },
      "Stopping Routecraft context",
    );
    // First: a refresh firing mid-shutdown would start a route the walk
    // already passed.
    this.enablement.stop();
    this.emit("context:stopping", { reason: undefined });
    // Asked for by an event handler, the event above waits for that handler,
    // and closing the intakes first would unsubscribe the routes it is for.
    if (this.events.isDelivering) await Promise.resolve();

    // Stage one closes intake, never the execution signal: an exchange
    // already in the pipeline runs to its end or to the shutdown deadline.
    for (const route of this.routes) {
      this.logger.debug({ route: route.definition.id }, "Stopping route");
      const controller = this.controllers.get(route.definition.id);
      controller?.abort("context.stop()");
    }

    // Bounded: past the deadline the work is abandoned, not waited out.
    const drain = this.drainAll();
    let drainError: unknown;
    let forced = false;
    let pending: string[] = [];
    try {
      await this.raceShutdownDeadline(drain);
    } catch (err) {
      if (err === SHUTDOWN_DEADLINE) {
        forced = true;
        pending = this.forceStageTwo();
        // The drain promise is abandoned, not awaited: work that hears the
        // execution abort unwinds on its own, and work that does not is what
        // "forced" means. Its rejection is still claimed so an abandoned
        // route failure does not surface as an unhandled rejection.
        void drain.catch(() => undefined);
      } else {
        drainError = err;
        this.logger.warn(
          { err },
          "Route drain failed during stop(); continuing teardown.",
        );
      }
    }

    // A stop() racing boot lets the hook already awaiting finish first, so
    // a plugin is never torn down while its own bind() or start() is still
    // acquiring. Outside that race this settles immediately.
    await this.settlePluginHook();

    // Plugin teardown (plugins with teardown in reverse order, then
    // disposers). Unbounded on purpose: teardown releases
    // resources, and a plugin that wedges there is a different defect from
    // the one this deadline addresses.
    await this.teardownPlugins();

    this.logger.info({}, "Routecraft context stopped");
    this.emit("context:stopped", { forced, pending });
    // A process that exits on the heels of stop() would otherwise lose
    // whatever a buffering logger still holds.
    await flushLogger(this.rootLogger);

    if (drainError) {
      throw drainError;
    }
    return { forced, pending };
  }

  /**
   * Wait for ONE route to drain, bounded by the route's own grace or, when
   * it declared none, by the same `shutdown.timeout` the whole-context
   * shutdown uses.
   *
   * Enablement's disable transition is the caller: taking a route out of
   * service is a per-route shutdown, so it defaults to the same
   * operator-facing knob rather than a second timeout nobody knows to look
   * for. A route that declared `.enabled({ drainGrace })` overrides it,
   * because the author is the one who knows what this pipeline's in-flight
   * work costs.
   *
   * @param graceMs - Milliseconds to allow; `undefined` for the context
   *   default; `null` to wait indefinitely and never force.
   * @returns True when the route drained; false when the deadline elapsed
   *   first and the caller must force it.
   */
  private async drainRouteWithin(
    route: Route,
    graceMs?: number | null,
  ): Promise<boolean> {
    // A drain that threw is a route that is no longer working, which is
    // what the caller wanted; the failure belongs to the route's own error
    // path, not to the flag flip that asked it to stop.
    const drained = route.drain().then(
      () => true as const,
      (err: unknown) => {
        this.logger.warn(
          { route: route.definition.id, err },
          "Route drain threw while it was being disabled; treating it as drained",
        );
        return true as const;
      },
    );

    // An unbounded wait has no deadline arm at all, so nothing can report
    // `false` and the caller never forces.
    if (graceMs === null) return drained;

    const boundMs = graceMs ?? this.shutdownTimeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), boundMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([drained, deadline]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Re-arm a disabled route under a fresh controller and start it.
   *
   * The controller is minted HERE rather than inside the route so this map
   * and the route never disagree about which controller a shutdown aborts:
   * a route holding one controller while `controllers` held the previous,
   * latched one would make `stop()` a silent no-op for that route.
   */
  private async restartRoute(route: Route): Promise<void> {
    const controller = new AbortController();
    this.controllers.set(route.definition.id, controller);
    route.resetForRestart(controller);
    this.emit("route:starting", { routeId: route.definition.id, route });

    // Resolved on READINESS, not on `start()` settling, exactly as the boot
    // path does. A server ingress (direct, http, mcp) holds its subscribe
    // open until the route is aborted, so awaiting `start()` here would
    // never return and the re-enable would hang forever on precisely the
    // routes this feature is for. A finite source settles `start()` first
    // and resolves through the other arm.
    const ready = Promise.withResolvers<void>();
    const off = this.on("route:started", ({ details }) => {
      if (details.routeId === route.definition.id) ready.resolve();
    });
    const running = route.start().catch((err: unknown) => {
      controller.abort(err);
      route.abortExecution(err);
      ready.reject(err);
    });

    // The same bound the boot applies, for the same reason: a source that
    // never calls ready() and never emits would otherwise hold this open
    // forever, and a server ingress never settles `running` either, so
    // without it the caller of a re-enable can wait indefinitely while the
    // cadence keeps queueing further transitions behind it.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        this.logger.warn(
          {
            route: route.definition.id,
            timeoutMs: ROUTE_READINESS_TIMEOUT_MS,
          },
          "Re-enabled route did not signal readiness in time; continuing.",
        );
        resolve();
      }, ROUTE_READINESS_TIMEOUT_MS);
      timer.unref?.();
    });

    try {
      await Promise.race([ready.promise, running, bound]);
    } finally {
      off();
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Re-evaluate enablement predicates on demand and apply any transitions.
   *
   * The internal control surface behind the operator loop the deferred
   * `/ops` re-evaluate endpoint will expose: set the secret, ask for a
   * re-check, and a route whose predicate now passes starts without a
   * process restart. The endpoint is wiring on top of this, not a redesign
   * of it.
   *
   * @param routeId - Re-evaluate only this route. Omitted re-evaluates
   *   every route that declared a predicate.
   * @returns Each re-evaluated route's resulting state, by route id.
   */
  async reevaluateEnablement(
    routeId?: string,
  ): Promise<ReadonlyMap<string, EnablementState>> {
    if (routeId === undefined) {
      return this.enablement.refreshAll(this.routes);
    }
    const route = this.getRouteById(routeId);
    if (!route) return new Map();
    const state = await this.enablement.refresh(route);
    return new Map([[routeId, state]]);
  }

  /**
   * Whether a route is currently serving, as far as `.enabled()` is
   * concerned. True for a route that never declared a predicate.
   */
  isRouteEnabled(routeId: string): boolean {
    return this.enablement.isEnabled(routeId);
  }

  /**
   * Every route currently disabled by its predicate, mapped to the reason.
   *
   * Read by the ops surface, which reports a disabled route distinctly from
   * a failed one: a deliberate configuration state is not an open circuit
   * and must not degrade the aggregate.
   */
  disabledRoutes(): ReadonlyMap<string, string> {
    return this.enablement.disabled();
  }

  /**
   * Resolve when `drain` settles, or reject with {@link SHUTDOWN_DEADLINE}
   * once the configured bound elapses.
   */
  private raceShutdownDeadline(drain: Promise<unknown>): Promise<unknown> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(SHUTDOWN_DEADLINE),
        this.shutdownTimeoutMs,
      );
      timer.unref?.();
    });
    return Promise.race([drain, deadline]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  /**
   * Abandon in-flight execution on every route, and report what was still
   * running.
   *
   * The log line names route ids and their pending counts rather than a
   * total, because it is the only forensic record a forced shutdown leaves:
   * an operator reading it afterwards needs to know WHICH capability was
   * still working, not merely that something was.
   *
   * What this accepts losing: in-flight exchanges are abandoned mid-step and
   * emit no terminal event. What it does NOT do is settle or deny anything on
   * the way down, so a deferred exchange survives a forced shutdown exactly
   * as it survives a graceful one.
   *
   * It does NOT reach the deferral sweeper. The sweeper stops cooperatively
   * from `context:stopping`, which fires at the start of EVERY shutdown, and
   * plugin teardown then awaits its in-flight sweep unbounded, outside this
   * deadline. Records it had claimed heal via their lease either way.
   */
  private forceStageTwo(): string[] {
    const pending = this.routes
      .filter((route) => route.inFlightCount > 0)
      .map((route) => ({
        route: route.definition.id,
        inFlight: route.inFlightCount,
      }));
    this.logger.warn(
      { timeoutMs: this.shutdownTimeoutMs, pending },
      pending.length > 0
        ? "Graceful shutdown did not drain in time; abandoning in-flight work and forcing shutdown. Deferred exchanges are left untouched."
        : "Graceful shutdown did not complete in time; forcing shutdown.",
    );
    for (const route of this.routes) {
      route.abortExecution("shutdown.timeout elapsed");
    }
    return pending.map((entry) => entry.route);
  }
}

/**
 * Fill the journey fields on an exchange's lifecycle event
 * (`route:exchange:*`) that did not set them, so every emission site carries
 * them without spelling them: `causationId` from the in-flight exchange's
 * lineage entry, else from the exchange handed to `emit` beside the details (a
 * revived or expired deferral that is not in flight); on
 * `route:exchange:started` the `remoteParent` a door adopted; and on the
 * events in `PRINCIPAL_EVENTS` the `principal`, as a reference to who that
 * exchange ran as; and on those in `TAGGED_EVENTS` its `tags`. A field with no value is left off, so a chain root's events
 * carry no `causationId`.
 */
function withExchangeFacts<D>(
  context: CraftContext,
  event: string,
  details: D,
  exchange: Exchange | undefined,
): D {
  if (!event.startsWith("route:exchange:")) {
    return withCorrelation(details, exchange);
  }
  const scoped = details as {
    exchangeId?: unknown;
    causationId?: unknown;
    principal?: unknown;
  };
  if (typeof scoped.exchangeId !== "string") return details;
  const entry = existingLineageOf(context)?.get(scoped.exchangeId);
  const cause =
    "causationId" in scoped
      ? undefined
      : (entry?.causationId ??
        // A run's ending is handed its result, whose cause is not the run's.
        (exchange?.id === scoped.exchangeId
          ? exchange.headers[HeadersKeys.CAUSATION_ID]
          : undefined));
  const remoteParent =
    event === "route:exchange:started" && !("causationId" in scoped)
      ? entry?.remoteParent
      : undefined;
  const principal =
    exchange !== undefined &&
    PRINCIPAL_EVENTS.has(event) &&
    !("principal" in scoped)
      ? principalOf(exchange)
      : undefined;
  const tags =
    exchange !== undefined && TAGGED_EVENTS.has(event) && !("tags" in scoped)
      ? exchangeTagsOf(exchange)
      : [];
  const source =
    event === "route:exchange:started" &&
    exchange !== undefined &&
    !("source" in scoped)
      ? sourceOf(exchange)
      : undefined;
  const origin =
    event === "route:exchange:started" &&
    typeof (details as { routeId?: unknown }).routeId === "string"
      ? context.getRouteById((details as { routeId: string }).routeId)
          ?.definition
      : undefined;
  if (
    typeof cause !== "string" &&
    remoteParent === undefined &&
    principal === undefined &&
    source === undefined &&
    tags.length === 0 &&
    origin === undefined
  ) {
    return details;
  }
  return {
    ...details,
    ...(typeof cause === "string" ? { causationId: cause } : {}),
    ...(remoteParent !== undefined ? { remoteParent } : {}),
    ...(principal !== undefined ? { principal: principalRef(principal) } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(tags.length > 0 ? { tags } : {}),
    ...(origin?.visibility !== undefined
      ? { visibility: origin.visibility }
      : {}),
    ...(origin?.registeredBy !== undefined
      ? { registeredBy: origin.registeredBy }
      : {}),
  } as D;
}

/**
 * An event outside the exchange lifecycle that names an exchange (an error
 * event) says which journey that exchange belongs to, so an `event()` route
 * reacting to it continues the journey.
 */
function withCorrelation<D>(details: D, exchange: Exchange | undefined): D {
  const correlationId = exchange?.headers[HeadersKeys.CORRELATION_ID];
  if (typeof correlationId !== "string") return details;
  const scoped = details as { exchangeId?: unknown; correlationId?: unknown };
  if (typeof scoped.exchangeId !== "string" || "correlationId" in scoped) {
    return details;
  }
  return { ...details, correlationId };
}

/** The lifecycle events that say who the exchange ran as. */
const PRINCIPAL_EVENTS: ReadonlySet<string> = new Set([
  "route:exchange:started",
  ...TERMINAL_EXCHANGE_EVENTS,
]);

/** The lifecycle events that say which tags the exchange carried by then. */
const TAGGED_EVENTS: ReadonlySet<string> = new Set(TERMINAL_EXCHANGE_EVENTS);

/**
 * The events handed an exchange for its facts alone. `started` leaves the
 * body to the event that ends the exchange, and the body of `deferred` is
 * the acknowledgment, which carries the resume token.
 */
const FACTS_ONLY_EVENTS: ReadonlySet<string> = new Set([
  "route:exchange:started",
  "route:exchange:deferred",
]);

/** A handler in the `on` / `once` config keys, bare or with its options. */
export type ConfiguredHandler =
  | EventHandler<EventName>
  | ({ readonly handler: EventHandler<EventName> } & SubscribeOptions);

/** @internal */
export function configuredHandlers(
  given: ConfiguredHandler | ConfiguredHandler[] | undefined,
): { handler: EventHandler<EventName>; options?: SubscribeOptions }[] {
  if (given === undefined) return [];
  return (Array.isArray(given) ? given : [given]).map((entry) =>
    typeof entry === "function"
      ? { handler: entry }
      : {
          handler: entry.handler,
          options: { snapshots: entry.snapshots === true },
        },
  );
}

/** @throws RC1001 when a definition has no usable source */
function assertHasSources(definition: RouteDefinition): void {
  if (
    !Array.isArray(definition.sources) ||
    definition.sources.length === 0 ||
    definition.sources.some(
      (source) => !source || typeof source.subscribe !== "function",
    )
  ) {
    throw rcError("RC1001", undefined, {
      message: `${RC["RC1001"].message}: ${definition.id}`,
    });
  }
}

/**
 * The definition as the context holds it: a copy carrying who registered it
 * and the level it defaults to. Copied rather than written onto the caller's
 * object, so the caller cannot change either afterwards and one definition
 * registered in two contexts is stamped in each.
 */
function stampOrigin(
  definition: RouteDefinition,
  origin: RouteOrigin,
): RouteDefinition {
  const visibility: RouteVisibility =
    definition.visibility ?? (origin.kind === "app" ? "public" : "hidden");
  return { ...definition, registeredBy: origin, visibility };
}
