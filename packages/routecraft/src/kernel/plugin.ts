import type { Capability } from "../capabilities.ts";
import type { Exchange, ExchangeHeaders } from "../exchange.ts";
import type { Logger } from "../logger.ts";
import type { RouteDefinition } from "../route.ts";
import type {
  EventDetailsMap,
  EventHandler,
  EventName,
  SubscribeOptions,
} from "../types.ts";
import type { ApplicationKey } from "./application.ts";
import type { Continuations } from "./continuation/facade.ts";
import type { AnyPort, Port } from "./port.ts";
import type { Hooks, PointDeclaration, RouteHookView } from "./hooks.ts";
import type {
  RouteOptionFactory,
  StepFactory,
  StepOptionFactory,
  WrapperFactory,
} from "./steps.ts";
import type { PluginTooling } from "./tooling.ts";

/**
 * How far the application got, handed to every {@link Plugin.stop}.
 *
 * A stop runs on three shapes of application: one that started and is
 * stopping, one whose bind failed partway, and one whose start failed partway.
 * A plugin that only releases what `bind` acquired can ignore this; one that
 * stops what `start` began reads `started`.
 */
export interface StopInfo {
  /**
   * The application never fully started: a bind failed, a start failed, or an
   * embedder stopped a context it never started. Later plugins may never have
   * bound.
   */
  readonly partial: boolean;
  /** THIS plugin's own `start` returned. Always false without a `start`. */
  readonly started: boolean;
}

type Elements<A> = A extends ReadonlyArray<infer E> ? E : never;

/**
 * A route definition as a plugin reads it: the live definition, with its
 * step lists read-only. At runtime every write through it is refused
 * (`RC1110`), the fields included.
 */
export type RouteDefinitionView = Readonly<Omit<RouteDefinition, "steps">> & {
  readonly steps: ReadonlyArray<Elements<RouteDefinition["steps"]>>;
};

/**
 * A read-only view of a registered route, for plugins that list or report
 * routes (ops, MCP, ACP). The live route object is not handed out: it carries
 * the context, and a plugin is not given the context. The definition is
 * read-only down the graph, at the type and at runtime (a write is
 * `RC1110`): the application compiled what it holds, so a step added
 * through the view would run without having been checked.
 */
export interface RouteView {
  readonly id: string;
  readonly definition: RouteDefinitionView;
  /** False while the route's `.enabled()` predicate holds it back. */
  readonly enabled: boolean;
  /** Why it is disabled, when it is. */
  readonly disabledReason?: string;
}

/** The routes surface of a {@link PluginContext}. */
export interface PluginRoutes {
  /**
   * Add routes this plugin contributes. In `bind` only: a route registered
   * after the application froze would miss compilation (`RC1110`).
   */
  register(...definitions: RouteDefinition[]): void;
  /** Every registered route. */
  list(): readonly RouteView[];
  /** One route by id. */
  get(id: string): RouteView | undefined;
  /**
   * Whether an exchange on this route can park: the route has a `.defer()`,
   * a defer-capable step, or an error-slot hook declared with `mayDefer`
   * whose `routes` and `tags` select it. What a door reads to advertise a `Deferred` answer, and
   * what a caller that holds a request open reads to know the first answer
   * may be an acknowledgment. False for an unknown route.
   *
   * Complete from `start` on. During `bind` the hooks are not placed yet, so
   * a route whose only way to park is an error-slot hook reads false, the
   * same way `hooksOf` reads empty.
   */
  canDefer(id: string): boolean;
  /**
   * The hooks that apply to a route, in the order they run. Empty for an
   * unknown route and before the routes compile.
   */
  hooksOf(id: string): readonly RouteHookView[];
}

/**
 * The verbs every plugin is handed to drive the application, ours and yours
 * alike. Execution is a socket: the same reach for every plugin.
 */
export interface Execution {
  /**
   * Hand a body to the route listening on a `direct()` endpoint and resolve
   * with its reply.
   *
   * @throws RC5004 when no route listens on the endpoint
   */
  deliver(
    endpoint: string,
    body: unknown,
    headers?: ExchangeHeaders,
  ): Promise<unknown>;
  /**
   * Background work the application waits for when it drains. Name the
   * route it belongs to and that route drains it before it stops; a
   * rejection is logged, never thrown.
   */
  trackTask(
    task: Promise<unknown>,
    options?: { readonly route?: string },
  ): void;
  /** Discoverable capabilities of the enabled routes. */
  capabilities(): Capability[];
  /**
   * The capability on one endpoint, or `undefined` when no enabled route
   * advertises it. Prefer it over searching {@link Execution.capabilities},
   * which copies every entry.
   */
  capability(endpoint: string): Capability | undefined;
  /**
   * Resolves once every route signalled readiness and every start returned.
   * Never awaited from `bind` or `start`: the application is started only
   * once every hook returned, so the wait would never end (`RC1118`).
   */
  whenStarted(): Promise<void>;
  /**
   * Ask the application to stop. Never awaited from a lifecycle hook: the
   * stop waits for the hook, so awaiting it from one never settles.
   */
  requestStop(): void;
}

/**
 * What `bind`, `start` and `stop` receive. Never the `CraftContext`: a plugin
 * reaches the application through ports, events, its routes and execution,
 * which is exactly the reach a third-party plugin has.
 */
export interface PluginContext {
  readonly id: string;
  readonly namespace: string;
  readonly logger: Logger;
  /**
   * The provider of a port this plugin declared in `requires` or `optional`.
   *
   * @throws RC1108 when the port is not declared
   * @throws RC1104 when it is declared optional and nobody provides it
   */
  require<T>(port: Port<T>): T;
  /** Like {@link require}, but `undefined` when an optional port is absent. */
  lookup<T>(port: Port<T>): T | undefined;
  /**
   * Provide a port this plugin declared in `provides`. In `bind` only.
   *
   * @throws RC1109 when the port is not declared
   * @throws RC1110 after the application froze
   */
  provide<T>(port: Port<T>, value: T): void;
  /**
   * Subscribe to an event, or `"*"` for all. Returns the unsubscribe, for a
   * subscription that ends before the plugin does; every subscription is
   * released with the plugin's disposers at stop, so none needs tracking.
   */
  observe<K extends EventName>(
    event: K | "*",
    handler: EventHandler<K>,
    options?: SubscribeOptions,
  ): () => void;
  /**
   * Emit an event. An `exchange` given beside the details reaches no
   * handler; subscriptions made with `{ snapshots: true }` receive a frozen
   * copy of it under `details._snapshot.exchange`.
   */
  emit<K extends EventName>(
    event: K,
    details: EventDetailsMap[K],
    exchange?: Exchange,
  ): void;
  /**
   * Release something at stop. Run in reverse registration order, after this
   * plugin's own `stop`, every one even when another throws.
   */
  onDispose(dispose: () => void | Promise<void>): void;
  readonly routes: PluginRoutes;
  readonly execution: Execution;
  /**
   * The application this plugin is installed in, as a key for the plugin's
   * own state. An adapter reads the same key with `applicationOf(exchange)`.
   */
  readonly application: ApplicationKey;
  /** Parked exchanges: the reads and the acts. */
  readonly continuations: Continuations;
  /**
   * True once the last `bind` returned. A provider that collects
   * contributions through its port refuses them from then on (`RC1110`),
   * because whatever read the contributions during bind has already used them.
   */
  readonly frozen: boolean;
}

/**
 * A plugin: a plain descriptor the kernel installs, orders, binds, starts and
 * stops. Ours and yours have the same shape and the same reach.
 */
export interface Plugin {
  /** Dotted identity, unique per application: `routecraft.deferral`, `acme.approvals`. */
  readonly id: string;
  /**
   * The prefix this plugin's strings live under: its facet, its route
   * options, its events. Defaults to the last segment of {@link Plugin.id};
   * unique per application.
   */
  readonly namespace?: string;
  /** Ports this plugin cannot run without. A missing provider is `RC1104`. */
  readonly requires?: readonly AnyPort[];
  /** Ports this plugin uses when present. */
  readonly optional?: readonly AnyPort[];
  /** Ports this plugin provides in `bind`. */
  readonly provides?: readonly AnyPort[];
  /**
   * Plugins this one brings along. Each is installed with it, ahead of it
   * in list order, unless the application lists a plugin with the same id
   * itself; however many plugins bring one descriptor, it is installed once.
   * Two bundles bringing different single (non-repeatable) descriptors under
   * one id the application does not list is `RC1101`: share one descriptor,
   * or let the application list the id and choose. Repeatable descriptors
   * under one id each install, numbered.
   *
   * What lets a feature split into one runtime and the contributions that
   * feed it: every contribution brings the runtime, and the application
   * lists only the contributions.
   */
  readonly installs?: readonly Plugin[];
  /**
   * Header names that carry a secret this plugin puts on exchanges. They are
   * left out of every event snapshot and of the record a deferral writes,
   * beside `Authorization`, `Cookie`, `Set-Cookie`, `Proxy-Authorization`
   * and `X-Api-Key`. Matched case-insensitively.
   */
  readonly secretHeaders?: readonly string[];
  /**
   * Several installs of this plugin may coexist in one application, each
   * contributing through a port another plugin provides. The host names
   * them `id#1`, `id#2`, ... in list order, in events and faults alike.
   *
   * A repeatable plugin cannot provide or replace a port, declare hooks or
   * points, add route methods (steps, wrappers, route or step options) or
   * declare a facet: two installs would collide on
   * every one of them. It binds ahead of every other plugin that uses the
   * ports it uses, so a reader sees every contribution.
   */
  readonly repeatable?: boolean;
  /**
   * Ports whose other provider this plugin displaces. It must also list them
   * in `provides`. The displaced plugin still binds; its provision of the
   * port is not the one selected.
   */
  readonly replaces?: readonly AnyPort[];
  /**
   * The plugin owns a lifetime past the routes (a listener, a subscription):
   * when every route has completed the application keeps running until
   * stopped.
   */
  readonly keepsAlive?: boolean;
  /**
   * Handlers and wrappers in the chain's slots, each with a phase; or hooks
   * at a point another plugin declares. Placed when the application freezes.
   * A hook names a slot and a phase, never another plugin.
   */
  readonly hooks?: Hooks;
  /**
   * Moments this plugin declares and invokes from its own steps
   * (`ctx.invoke(name, exchange)`), where other plugins add hooks.
   */
  readonly points?: readonly PointDeclaration[];
  /**
   * Route methods this plugin adds, by name. Each entry takes the method's
   * arguments and returns the step, built with `step<In, Out>()` so the
   * method is typed by the body it accepts and leaves. A route that uses one
   * refuses to start unless this plugin is installed (`RC1111`).
   */
  readonly steps?: Readonly<Record<string, StepFactory>>;
  /**
   * Methods that wrap the next step after `.from()`, like `.retry()`. Each
   * entry returns the fold `wrapper(run, identity)` builds.
   */
  readonly wrappers?: Readonly<Record<string, WrapperFactory>>;
  /**
   * Methods before `.from()` that store a value on the route, under
   * `RouteDefinition.pluginOptions[id][name]`, one value per call.
   */
  readonly routeOptions?: Readonly<Record<string, RouteOptionFactory>>;
  /**
   * Methods after `.from()` that attach a value to the next step, read by
   * this plugin's `step` hooks as `info.step.options[id][name]`.
   */
  readonly stepOptions?: Readonly<Record<string, StepOptionFactory>>;
  /**
   * `ex.<namespace>`: what this plugin makes readable on every exchange.
   * Computed from the exchange on each read and never stored, so it can
   * never disagree with the body and headers it derives from.
   */
  readonly facet?: (exchange: Exchange) => unknown;
  /**
   * Commands and logins for the tools around the application, such as the
   * `craft` command line. Read off the descriptor without binding, so it
   * works from the plugin's options alone.
   */
  readonly tooling?: PluginTooling;
  /** Require, provide, observe, register routes. Runs in dependency order. */
  bind?(context: PluginContext): void | Promise<void>;
  /**
   * Begin work that needs running routes. Awaited; bounded work only, see
   * the plugin lifecycle standard. A throw fails the start and unwinds.
   */
  start?(context: PluginContext): void | Promise<void>;
  /** Release what `bind` and `start` acquired. Reverse order. */
  stop?(context: PluginContext, info: StopInfo): void | Promise<void>;
}

/**
 * Declare a plugin. An identity function that keeps the descriptor's literal
 * types, so a project built from it is typed by exactly what it declares.
 *
 * @param plugin - The descriptor
 * @returns The same descriptor
 *
 * @example
 * ```ts
 * export const audit = definePlugin({
 *   id: "acme.audit",
 *   bind(c) {
 *     c.observe("route:exchange:failed", ({ details }) => record(details));
 *   },
 * });
 * ```
 */
export function definePlugin<const P extends Plugin>(plugin: P): P {
  return plugin;
}

/**
 * The namespace a plugin's strings live under.
 *
 * @internal
 */
export function namespaceOf(plugin: Pick<Plugin, "id" | "namespace">): string {
  return plugin.namespace ?? plugin.id.slice(plugin.id.lastIndexOf(".") + 1);
}
