/**
 * Ops plugin: the operational surface, with health as its first capability.
 *
 * It folds framework lifecycle events into a per-context {@link HealthState}
 * and serves the result over HTTP. The judgement lives in `state.ts` and the
 * response contract in `report.ts`; this file is the wiring.
 *
 * The surface is a mount on a named server rather than a listener of its own,
 * so an internal-only ops port is a second entry in `defineProject({ servers })`
 * that this mount points at, and the socket's lifecycle belongs to the server
 * plugin.
 */

import {
  TRACE_CONTEXT_MODES,
  isTraceContextMode,
} from "../../trace-context.ts";
import type { Plugin, PluginContext } from "../../kernel/plugin.ts";
import { parseDuration } from "../../shared/duration.ts";
import { evaluateEnablementOnce } from "../../enablement.ts";
import { rcError } from "../../error";
import { DIRECT } from "../../adapters/direct/registry.ts";
import { requireWebIngress, WEB_INGRESS } from "../server/registry";
import { httpPlugin } from "../http/plugin.ts";
import { HTTP } from "../http/registry.ts";
import type { PathClaim } from "../server/types";
import {
  bindIndicator,
  isIndicator,
  unbindIndicator,
  unboundIndicators,
} from "./indicator";
import { createManagementApi } from "./management";
import { createEventTail } from "./event-tail.ts";
import {
  DISPATCH_RESULT_HEADER,
  registerDispatch,
  registerEventTail,
  registerManagementReads,
} from "./management-routes.ts";
import { createHealthHandler } from "./report";
import { HealthState } from "./state";
import { OPS, OpsContributions, type ContributedIndicator } from "./store";
import type { Health, Indicator, OpsPluginOptions, OpsTiers } from "./types";

/**
 * What ops's own mount answers. Health stays a mount of its own because it
 * must answer before any route runs and whether or not routes are healthy.
 * Claimed whole so the server's bind-time validation catches a collision
 * rather than letting dispatch order decide who owns `/health`. `/ready` is
 * claimed exactly and answers the readiness view, so the http plugin's
 * built-in stands down on this server and an application route there fails
 * the boot instead of shadowing the routing signal.
 */
const CLAIMS: readonly PathClaim[] = [
  { kind: "prefix", path: "/health" },
  { kind: "exact", path: "/ready", methods: ["GET", "HEAD"] },
];

/**
 * The http plugin ops brings along for its `/ops` mount, shared so every
 * ops install brings the same descriptor and the host installs it once. An
 * application that configures `http` itself lists its own, which wins.
 */
const OPS_HTTP = httpPlugin({
  mounts: {},
  builtins: { openapi: { enabled: false } },
});

/**
 * The name of the http mount ops contributes at `/ops` on `server`, which
 * routes on it name in `http({ mount })`. One per server, so two ops
 * surfaces on two servers each get their own.
 *
 * @internal
 */
export function opsMountName(server: string): string {
  return server === "default" ? "ops" : `ops@${server}`;
}

/** Per-application state. One plugin instance may serve several applications. */
interface Runtime {
  state: HealthState;
  /** What other plugins contributed through {@link OPS}. */
  contributions: OpsContributions;
  /** The mount's effective validator exists (its own auth, or the server's). */
  authConfigured: boolean;
  /** Every indicator name registered on the ledger, from options and contributions. */
  indicatorNames: Set<string>;
  /** Contributed indicators bound at start, with this ledger's sink, released at teardown. */
  contributed: Array<{
    entry: ContributedIndicator;
    sink: (health: Health, reportedAt: number) => void;
  }>;
  unmount?: () => void;
}

/**
 * The operational surface for a routecraft app.
 *
 * Materialised by the config applier, so apps normally configure it with
 * `defineProject({ ops: {} })` rather than pushing it onto `config.plugins`.
 * The function is exported for advanced wiring.
 *
 * What it reports needs no application code: route lifecycle, circuit-breaker
 * position and the context's own serving state are all derived from events the
 * framework already emits. Indicators are the one thing an app adds by hand,
 * for dependencies the framework cannot see.
 *
 * Lifecycle:
 * - `bind(c)`: build the ledger, provide {@link OPS}, bind indicators,
 *   subscribe to lifecycle events, and register the mount. Nothing is
 *   listening yet, so a misconfiguration fails the build rather than a live
 *   surface.
 * - `start(c)`: check that every route-bound indicator names a real route,
 *   and bind the indicators other plugins contributed. The server binds its
 *   listener in its own `start()`, after routes are up, so a probe arriving
 *   before that gets connection refused, which every orchestrator reads as
 *   not-ready.
 * - `stop(c)`: unmount, unsubscribe, and release the indicator bindings.
 *
 * The health surface never walls, whatever `auth` says: the ingress never
 * authenticates on its own, and this surface calls `authenticate()` only to
 * decide whether to serve `details`. A probe carrying no credential still
 * gets every status, which is the only way an orchestrator can use it, while
 * an operator holding a token the effective validator (the mount's own
 * `auth`, else the server's) admits also gets the diagnostics.
 */
export function opsPlugin(options: OpsPluginOptions = {}): Plugin {
  validate(options);

  const serverName = options.server ?? "default";
  const detailsExposure = options.health?.details ?? "when-authenticated";
  const detailsExplicit = options.health?.details !== undefined;
  const mountAuthOption = options.auth;
  const tiers: OpsTiers = options.tiers ?? {};
  const indicators: readonly Indicator[] = options.indicators ?? [];

  const runtimes = new WeakMap<PluginContext, Runtime>();

  return {
    id: "routecraft.ops",
    requires: [WEB_INGRESS, DIRECT, HTTP],
    provides: [OPS],
    installs: [OPS_HTTP],
    secretHeaders: [DISPATCH_RESULT_HEADER],

    async bind(c: PluginContext) {
      // Everything below is resolved and validated before anything with a
      // side effect happens. The boot unwind is not guaranteed to reach this
      // plugin's teardown, so a binding or subscription installed before a
      // later throw would outlive the dead context.
      const ingress = requireWebIngress(c.require(WEB_INGRESS), serverName);
      const mountAuth = ingress.resolveMountAuth(mountAuthOption);

      // Explicit intent with nothing to gate on is refused; only the
      // unwritten default may collapse (to `never`, in the handler).
      if (
        detailsExplicit &&
        detailsExposure === "when-authenticated" &&
        !mountAuth.configured
      ) {
        throw rcError("RC5053", undefined, {
          message: `ops.health.details is "when-authenticated" but no validator is in scope: the ops mount declares no auth and servers.${serverName} has none. Set ops.auth (or servers.${serverName}.auth) to gate details, "always" to serve them to every caller, or "never" to withhold them.`,
        });
      }

      // Gated on `walled`, not `configured`: a tier scope check refuses the
      // request, so it is a wall, and `auth: false` says this mount declares
      // none while keeping the inherited validator reachable for pulls.
      for (const [name, value] of Object.entries(tiers)) {
        if (typeof value !== "string" || mountAuth.walled) continue;
        throw rcError("RC5053", undefined, {
          message: `ops.tiers.${name} requires the scope "${value}" but no validator is in scope: the ops mount ${mountAuthOption === false ? "opted out of auth with `auth: false`" : "declares no auth"} and servers.${serverName} has none. Set ops.auth (or servers.${serverName}.auth) so a credential can be verified, or set the tier to true to expose it without one.`,
        });
      }

      // Refused here rather than at mountHttp: by the time the mount is
      // registered this bind has already provided its ledger and rebound
      // every indicator to it, so a second instance would leave the
      // already-mounted handler reporting from a ledger nothing writes to.
      if (ingress.hasMount("ops")) {
        throw rcError("RC5053", undefined, {
          message: `servers.${serverName} already carries an ops mount. One ops surface per server: configure it once through defineProject({ ops }), or point the second at another named server.`,
        });
      }

      const state = new HealthState({
        onChange: (change) => {
          c.emit("plugin:ops:health:changed", change);
        },
      });
      const names = new Set<string>();
      const contributions = new OpsContributions(
        state,
        opsMountName(serverName),
        tiers,
        options.mcp ?? false,
      );
      const runtime: Runtime = {
        state,
        contributions,
        authConfigured: mountAuth.configured,
        indicatorNames: names,
        contributed: [],
      };
      runtimes.set(c, runtime);
      c.provide(OPS, contributions);

      for (const indicator of indicators) {
        if (!isIndicator(indicator)) {
          throw rcError("RC5053", undefined, {
            message: `ops.indicators contains a value defineIndicator() did not produce. Declare indicators with defineIndicator({ name }); an object of the same shape has no ledger to report into.`,
          });
        }
        if (names.has(indicator.name)) {
          throw rcError("RC5053", undefined, {
            message: `Duplicate indicator name "${indicator.name}" in ops.indicators. Indicator names are the keys of the health report, so they must be unique.`,
          });
        }
        names.add(indicator.name);
      }

      for (const indicator of indicators) {
        const { maxAge, domain } = indicator.definition;
        const maxAgeMs =
          maxAge === undefined ? undefined : parseDuration(maxAge, "maxAge");
        state.registerIndicator(indicator.name, {
          ...(maxAgeMs !== undefined ? { maxAgeMs } : {}),
          ...(domain !== undefined ? { domain } : {}),
        });
        bindIndicator(indicator, c, state);
      }

      // Evaluated in bind, before any route runs, so a push from a step
      // that runs whether or not the dependency is configured lands on a
      // record already disabled and is ignored.
      for (const indicator of indicators) {
        const declared = indicator.definition.enabled;
        if (declared === undefined) continue;
        const verdict = await evaluateEnablementOnce(
          declared,
          `indicator "${indicator.name}" enabled`,
          (err) => {
            c.logger.warn(
              { err, indicator: indicator.name },
              "Indicator enabled predicate threw; the indicator stays disabled",
            );
          },
        );
        if (!verdict.enabled) {
          state.setIndicatorDisabled(indicator.name, "own", verdict.reason);
        }
      }

      // Indicators bound to a route, keyed by route id, so one subscription
      // serves however many indicators name the same probe.
      const boundIndicators = new Map<string, string[]>();
      for (const indicator of indicators) {
        const boundRoute = indicator.definition.route;
        if (boundRoute === undefined) continue;
        const names = boundIndicators.get(boundRoute) ?? [];
        names.push(indicator.name);
        boundIndicators.set(boundRoute, names);
      }
      const hasBoundIndicators = boundIndicators.size > 0;

      // Released with the plugin: the kernel disposes every observe at stop.
      // `context:started` is deliberately not subscribed. It fires before
      // routes are started, so readiness taken from it would answer 200 to
      // an orchestrator while a source is still coming up. The context is
      // marked started in this plugin's own start() hook instead, which the
      // framework runs after route readiness settles.
      c.observe("context:stopping", () => state.contextStopping());
      c.observe("route:started", ({ details }) => {
        state.routeStarted(details.routeId);
      });
      c.observe("route:stopping", ({ details }) => {
        state.routeStopping(details.routeId);
      });
      c.observe("route:stopped", ({ details }) => {
        state.routeStopped(details.routeId);
      });
      // Disabled is reported distinctly from failed, WITH its reason, and
      // never degrades the aggregate: an operator reading /ops sees
      // "mail-inbound: disabled (MAIL_USER, MAIL_APP_PASSWORD unset)" and
      // knows immediately that nothing is broken.
      c.observe("route:enablement:changed", ({ details }) => {
        const reason = details.enabled
          ? undefined
          : (details.reason ?? "disabled by its enabled() predicate");
        if (reason === undefined) {
          state.clearRouteDisabled(details.routeId);
        } else {
          state.setRouteDisabled(details.routeId, reason);
        }
        // Disabled is not down: an indicator bound to a route nobody
        // configured would otherwise go stale and page.
        for (const name of boundIndicators.get(details.routeId) ?? []) {
          state.setIndicatorDisabled(name, "route", reason);
        }
      });
      // A running route whose target vanished (an MCP proxy route whose
      // remote tool is gone) fails closed; it is listed with why, not paged.
      c.observe("route:standby:changed", ({ details }) => {
        state.setRouteStandby(
          details.routeId,
          details.standby ? details.reason : undefined,
        );
      });
      // The only route-liveness signal. `context:error` is deliberately not
      // subscribed: it fires for every unhandled exchange error and for any
      // throwing event handler, so reading it as a dead source would make
      // one refused caller report the route down.
      c.observe("route:source:failed", ({ details }) => {
        state.sourceDied(details.routeId);
      });
      c.observe("route:exchange:completed", ({ details }) => {
        state.exchangeCompleted(details.routeId);
        if (hasBoundIndicators) {
          for (const name of boundIndicators.get(details.routeId) ?? []) {
            state.reportIndicator(name, { status: "up" });
          }
        }
      });
      // `route:exchange:dropped` is deliberately not subscribed. A drop is
      // the third terminal state and suppresses `completed`, but it is not
      // evidence either way: the exchange may have been filtered out before
      // the dependency was ever reached. Reporting a verdict from it would
      // be inventing one, so a bound indicator on a route that only drops
      // goes stale, which is the truthful answer.
      c.observe("route:exchange:failed", ({ details }) => {
        state.exchangeFailed(details.routeId);
        if (hasBoundIndicators) {
          for (const name of boundIndicators.get(details.routeId) ?? []) {
            state.reportIndicator(name, { status: "down" });
          }
        }
      });
      // A breaker is the one thing that turns repeated failure into a health
      // signal, because it is the one thing that actually stops the route
      // serving. Both scopes count: a step-scope breaker still means part of
      // this route is refusing work.
      c.observe("route:circuitBreaker:opened", ({ details }) => {
        state.circuitOpened(details.routeId, details.stepLabel, "open");
      });
      c.observe("route:circuitBreaker:halfOpen", ({ details }) => {
        state.circuitOpened(details.routeId, details.stepLabel, "half-open");
      });
      c.observe("route:circuitBreaker:closed", ({ details }) => {
        state.circuitClosed(details.routeId, details.stepLabel);
      });

      const health = createHealthHandler({
        state,
        details: detailsExposure,
        uptime: () => process.uptime(),
      });
      const api = createManagementApi({
        routes: c.routes,
        execution: c.execution,
      });

      // The scopes the RFC 9728 document may advertise: exactly the tier
      // gates an operator configured, deduplicated in configuration order.
      // Boolean tiers contribute nothing; there is no scope to name.
      const tierScopes = [
        ...new Set(
          Object.values(tiers).filter(
            (value): value is string => typeof value === "string",
          ),
        ),
      ];
      // `/ops` is an http mount and every management path on it is a route,
      // so each runs the whole route chain. The mount only identifies
      // callers, because a tier decides per route who may pass.
      for (const scope of tierScopes) contributions.advertiseScope(scope);
      registerManagementReads(
        contributions,
        c.routes,
        api,
        state,
        detailsExposure,
      );
      registerDispatch(contributions, c.routes, api, {
        credentialConfigured: mountAuth.configured,
      });
      if (tiers.events !== undefined && tiers.events !== false) {
        const tail = createEventTail({
          observe: c.observe,
          routes: c.routes,
          quietSources: [`http:${contributions.mount}`],
        });
        c.onDispose(() => tail.close());
        registerEventTail(contributions, c.routes, tail);
      }
      c.require(HTTP).contribute({
        name: opsMountName(serverName),
        path: "/ops",
        server: serverName,
        identify: "optional",
        ...(mountAuthOption !== undefined ? { auth: mountAuthOption } : {}),
        scopesSupported: contributions.scopes,
        ...(options.traceContext !== undefined
          ? { traceContext: options.traceContext }
          : {}),
      });
      // Health never walls: a probe without a credential gets every status.
      runtime.unmount = ingress.mountHttp({
        id: "ops",
        enforcesWall: false,
        ...(mountAuthOption !== undefined ? { auth: mountAuthOption } : {}),
        ...(tierScopes.length > 0
          ? { resourceMetadata: { scopesSupported: tierScopes } }
          : {}),
        claims: () => CLAIMS,
        handler: health,
      });
    },

    start(c: PluginContext) {
      const runtime = runtimes.get(c);
      if (!runtime) return;

      if (Array.isArray(options.mcp)) {
        const { offeredTools, openTools } = runtime.contributions;
        const unknown = options.mcp.filter((name) => !offeredTools.has(name));
        if (unknown.length > 0) {
          throw rcError("RC5053", undefined, {
            message: `ops.mcp names ${unknown.map((n) => `"${n}"`).join(", ")}, which no ops route offers. Offered: ${[...offeredTools].sort().join(", ") || "(none)"}.`,
          });
        }
        const open = options.mcp.filter((name) => openTools.has(name));
        if (open.length > 0) {
          throw rcError("RC5053", undefined, {
            message: `ops.mcp names ${open.map((n) => `"${n}"`).join(", ")}, whose tier is open (true). An open tier is not served as a tool, because the MCP server's listener is not the ops mount's; give the tier a scope.`,
          });
        }
      }

      // An indicator naming a route that does not exist is a typo that would
      // otherwise present as a dependency stuck reporting nothing. Routes are
      // registered by the time start() runs, so this is the first point the
      // check can be made.
      const routes = c.routes.list();
      const known = new Set(routes.map((route) => route.id));
      for (const indicator of indicators) {
        const boundRoute = indicator.definition.route;
        if (boundRoute !== undefined && !known.has(boundRoute)) {
          throw rcError("RC5053", undefined, {
            message: `Indicator "${indicator.name}" is bound to route "${boundRoute}", which no route declares. Known routes: ${[...known].sort().join(", ") || "(none)"}.`,
          });
        }
      }

      // Every declared route is listed, whether or not it signalled. Route
      // readiness is bounded by a timeout, so a source that never signals
      // would otherwise be missing from the report rather than shown as
      // unproven. Routes that did signal already have their real state.
      for (const route of routes) {
        runtime.state.declareRoute(route.id);
      }

      // Routes disabled during the boot: their `route:enablement:changed`
      // fired while the context was starting, which is before this plugin's
      // start() hook runs, so the subscription above missed it. Replayed
      // from the context's own record rather than by re-evaluating the
      // predicates, which would run a user's credential check a second time
      // for a state the context already holds.
      for (const route of routes) {
        if (route.enabled) continue;
        const reason =
          route.disabledReason ?? "disabled by its enabled() predicate";
        runtime.state.setRouteDisabled(route.id, reason);
        for (const indicator of indicators) {
          if (indicator.definition.route !== route.id) continue;
          runtime.state.setIndicatorDisabled(indicator.name, "route", reason);
        }
      }

      // Reaching this with the gate mode and no validator means the
      // unwritten default collapsed; the explicit case was refused at apply.
      if (detailsExposure === "when-authenticated" && !runtime.authConfigured) {
        c.logger.warn(
          { server: serverName, plugin: "ops" },
          `ops.health serves statuses only: no validator is in scope, so the default "when-authenticated" gate withholds per-component details from every caller. Set ops.auth (or servers.${serverName}.auth) to gate them, or health.details: "always" to serve them to everyone.`,
        );
      }

      // Indicators other plugins contributed from their bind, which ran after
      // this plugin's. Names share one report with ops.indicators, so a clash
      // is refused rather than letting whichever registered last own the key.
      for (const entry of runtime.contributions.indicators.values()) {
        if (runtime.indicatorNames.has(entry.name)) {
          throw rcError("RC5053", undefined, {
            message: `Indicator "${entry.name}" is both listed in ops.indicators and contributed by a plugin. Indicator names are the keys of the health report, so they must be unique.`,
          });
        }
        runtime.indicatorNames.add(entry.name);
        const maxAgeMs =
          entry.maxAge === undefined
            ? undefined
            : parseDuration(entry.maxAge, "maxAge");
        runtime.state.registerIndicator(entry.name, {
          ...(maxAgeMs !== undefined ? { maxAgeMs } : {}),
          ...(entry.domain !== undefined ? { domain: entry.domain } : {}),
        });
        const { state } = runtime;
        const sink = (health: Health, reportedAt: number): void => {
          state.reportIndicator(entry.name, health, reportedAt);
        };
        entry.sinks.add(sink);
        // A contributor whose start() already ran reported into nothing; its
        // last verdict is what the ledger should open with, at the time it
        // was made, so a maxAge window is measured from the report and not
        // from this binding.
        if (entry.last !== undefined) sink(entry.last.health, entry.last.at);
        runtime.contributed.push({ entry, sink });
      }

      const unbound = unboundIndicators();
      if (unbound.length > 0) {
        c.logger.warn(
          { indicators: unbound, plugin: "ops" },
          `Indicators declared but not registered: ${unbound.join(", ")}. A push through an unregistered handle is inert, so these dependencies would never appear in the health report. Add them to ops.indicators.`,
        );
      }

      // Routes have started by the time a plugin's start() hook runs, so this
      // is the first moment the context can honestly claim to be serving.
      runtime.state.contextStarted();
    },

    stop(c: PluginContext) {
      const runtime = runtimes.get(c);
      if (!runtime) return;

      // teardown must tolerate its own start() never having run: the unwind
      // after a failed boot tears down every applied plugin. Unwinding in
      // `finally` keeps the subscriptions and bindings from leaking if the
      // unmount throws.
      try {
        runtime.unmount?.();
      } finally {
        // The terminal state is set here rather than from `context:stopped`,
        // which the framework emits after every teardown has run and so after
        // these subscriptions are gone. Without it a store reader would see a
        // context draining forever.
        runtime.state.contextStopped();
        for (const indicator of indicators) unbindIndicator(indicator, c);
        for (const { entry, sink } of runtime.contributed) {
          entry.sinks.delete(sink);
        }
        runtimes.delete(c);
      }
    },
  };
}

function validate(options: OpsPluginOptions): void {
  const trace = options.traceContext;
  if (trace !== undefined && !isTraceContextMode(trace)) {
    throw rcError("RC5003", undefined, {
      message: `ops.traceContext must be one of ${TRACE_CONTEXT_MODES.map((m) => JSON.stringify(m)).join(", ")}; received ${JSON.stringify(trace)}.`,
    });
  }
  const mcp = options.mcp;
  if (
    mcp !== undefined &&
    typeof mcp !== "boolean" &&
    !(Array.isArray(mcp) && mcp.every((name) => typeof name === "string"))
  ) {
    throw rcError("RC5053", undefined, {
      message: `ops.mcp must be true, false, or a list of tool names; received ${JSON.stringify(mcp)}.`,
    });
  }
  for (const [name, value] of Object.entries(options.tiers ?? {})) {
    if (typeof value === "boolean" || value === undefined) continue;
    if (typeof value !== "string") {
      throw rcError("RC5053", undefined, {
        message: `ops.tiers.${name} must be false, true, or a scope string; received ${JSON.stringify(value)}.`,
      });
    }
    if (value.trim() === "") {
      throw rcError("RC5053", undefined, {
        message: `ops.tiers.${name} is an empty scope string, which no principal can carry and so refuses every caller. Use false to disable the tier, true to expose it without a credential, or a real scope name.`,
      });
    }
  }
  const exposure = options.health?.details;
  if (
    exposure !== undefined &&
    exposure !== "always" &&
    exposure !== "when-authenticated" &&
    exposure !== "never"
  ) {
    throw rcError("RC5053", undefined, {
      message: `opsPlugin: invalid health.details ${JSON.stringify(exposure)}. Use "always", "when-authenticated", or "never".`,
    });
  }
}
