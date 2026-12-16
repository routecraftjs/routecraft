/**
 * Health state for one context.
 *
 * Pure and framework-free on purpose: it deals in route-id strings and its own
 * types, never in context or adapter modules. The plugin translates framework
 * events into calls here; this file holds the judgement and is unit-tested in
 * isolation with an injected clock.
 *
 * What health answers is deliberately narrow: can this component serve at all?
 * A route is `down` only when it is not running (its source gave up) and
 * `degraded` only when a circuit breaker is holding calls off or it was taken
 * offline on purpose. The outcome of an individual exchange never decides it.
 * A refused caller, a validation error, or a business rule saying no are all a
 * running route behaving correctly, and paging on them turns every scope gap
 * and every malformed request into an incident. Those outcomes are still
 * counted, and the count still surfaces in `details` so a human reading the
 * report can see a route that is serving badly; they just do not change its
 * status. Escalating repeated failure into a health signal is the circuit
 * breaker's job, because only the breaker knows which errors it counts
 * (routecraft excludes non-retryable ones, so authorization failures cannot
 * trip it) and only the breaker actually stops the route serving.
 */

import type {
  CircuitState,
  HealthChange,
  ContextState,
  FailureDomain,
  Health,
  HealthComponent,
  HealthDetails,
  HealthReport,
  HealthStatus,
  HealthView,
  RouteLifecycle,
} from "./types";

export interface HealthStateOptions {
  /** Injectable clock, for tests. Defaults to `Date.now`. */
  now?: () => number;
  /**
   * Called when a component's status changes, so the plugin can emit an event
   * without the ledger knowing what an event is.
   *
   * Transitions are detected per component as it mutates rather than by
   * re-deriving the whole report, so a hot route emitting one event per
   * exchange costs a single status comparison rather than a walk of every
   * component.
   *
   * Staleness is the exception: it is a function of elapsed time rather than
   * of any call, so an indicator going stale surfaces on the next report and
   * not as a transition.
   */
  onChange?: (change: HealthChange) => void;
}

interface RouteRecord {
  lifecycle: RouteLifecycle;
  /**
   * Breakers currently holding calls off, by label (`"route"` for a
   * route-scope breaker). Empty is the healthy case. Tracked per label because
   * a route may wrap several steps in their own.
   */
  breakers: Map<string, CircuitState>;
  /**
   * Consecutive failed exchanges. Diagnostic only: it explains a route that is
   * serving badly, and never decides that the route is unhealthy.
   */
  consecutiveFailures: number;
  /** Whether this route has ever completed an exchange successfully. */
  everSucceeded: boolean;
  /** Last status reported to `onChange`, so a transition is detected in O(1). */
  lastStatus: HealthStatus;
  /**
   * Why the route's `.enabled()` predicate held it back. Set only while
   * `lifecycle` is `disabled`; it is the whole point of reporting disabled
   * rather than merely absent, so an operator reads "mail-inbound: disabled
   * (MAIL_USER, MAIL_APP_PASSWORD unset)" and knows nothing is broken.
   */
  disabledReason?: string;
  /**
   * Why a running route has nothing to serve. Set only while `lifecycle` is
   * `standby`.
   */
  standbyReason?: string;
  /**
   * The route is stopping. A source withdrawing what it registered says
   * "nothing to serve" on its way out, which is not the target coming
   * back, so a standby that clears now is forgotten without reporting the
   * route running for the moment before it stops.
   */
  stopping?: boolean;
}

/** Whether anything holds an indicator off. */
function isIndicatorDisabled(record: IndicatorRecord): boolean {
  return (
    record.disabled.own !== undefined || record.disabled.route !== undefined
  );
}

interface IndicatorRecord {
  maxAgeMs?: number;
  domain: FailureDomain;
  /** Set once the context reports started, which is when staleness starts counting. */
  startedAt?: number;
  lastReportAt?: number;
  lastHealth?: Health;
  inactive: boolean;
  /**
   * Why the indicator is off, by who switched it off: its own `enabled`
   * declaration, or the route it is bound to. Kept apart from `inactive`,
   * which is a maintenance mute any report clears: a disabled indicator
   * ignores reports until whatever disabled it lets go.
   */
  disabled: { own?: string; route?: string };
  /** Last status reported to `onChange`, so a transition is detected in O(1). */
  lastStatus: HealthStatus;
}

/**
 * A route's status, without building its details map.
 *
 * Split from {@link routeComponent} because transition detection runs on every
 * exchange: allocating a details object per exchange to read one field off it
 * is GC churn on the framework's hottest path.
 */
function routeStatus(record: RouteRecord): HealthStatus {
  const { lifecycle, breakers } = record;
  if (lifecycle === "failed") return "down";
  // Excluded from aggregation entirely, ahead of every other reading: a
  // route the operator deliberately switched off must not move the overall
  // status at all. Degrading on it would make a dormant capability page,
  // which is precisely the alarm this feature exists to avoid.
  if (lifecycle === "disabled") return "inactive";
  // Running and failing closed, with nothing to serve until a person
  // renames or retires it: listed with the reason, never paged on.
  if (lifecycle === "standby") return "inactive";
  if (lifecycle === "offline") return "degraded";
  if (lifecycle === "running") return breakers.size > 0 ? "degraded" : "up";
  return "inactive";
}

/**
 * Map a route's lifecycle and breakers onto the status vocabulary.
 *
 * Only `failed` is `down`: the route is not running, so nothing it is meant to
 * serve is being served. An open breaker is `degraded` instead, because the
 * route is live and the breaker is expected to close again on its own. So is a
 * route deliberately taken offline, which makes reduced capability visible in
 * the aggregate without paging. A route that ran once and closed, or was
 * stopped cleanly, reports `inactive`: still listed (so "did it run?" is
 * answerable) but excluded from aggregation.
 *
 * Recent exchange failures ride along in `details` whatever the status, since
 * "up, but its last four calls failed" is the report a human actually needs,
 * and is precisely the thing that must not page.
 */
function routeComponent(record: RouteRecord): HealthComponent {
  const { lifecycle, breakers } = record;
  const details: HealthDetails = { lifecycle };

  if (record.disabledReason !== undefined) {
    details["reason"] = record.disabledReason;
  }
  if (lifecycle === "standby" && record.standbyReason !== undefined) {
    details["reason"] = record.standbyReason;
  }
  if (breakers.size > 0) {
    details["circuit"] = [...breakers.values()].includes("open")
      ? "open"
      : "half-open";
    details["breakers"] = [...breakers.keys()].sort().join(",");
  }
  if (record.consecutiveFailures > 0) {
    details["failures"] = record.consecutiveFailures;
  }

  // Routes are always deployment-domain: derotating one instance cannot
  // redirect work that every replica would fail at identically, and no route
  // can declare otherwise in this version.
  const domain: FailureDomain = "deployment";

  return { status: routeStatus(record), domain, details };
}

/** Whether a component belongs in a given view. */
function includedIn(view: HealthView, component: HealthComponent): boolean {
  return view === "all" || component.domain === "instance";
}

/**
 * The read surface other components get.
 *
 * Published on the `OPS` port instead of {@link HealthState} itself.
 * Withholding the constructor prevents nothing: `OPS.health` hands back the
 * live instance, so a wider type would let any consumer call
 * `sourceDied` or `reportIndicator` and drive the ledger into a state the
 * framework never observed, which is the invariant the whole design rests on.
 * The `/ops` action surface will get a deliberate mutating interface when it
 * ships, rather than inheriting every method by default.
 */
export interface HealthLedger {
  /** Where the app is in its serving lifecycle. */
  readonly lifecycle: ContextState;
  report(view?: HealthView): HealthReport;
  /** Every tracked route's component, keyed by route id. */
  routeComponents(): Record<string, HealthComponent>;
  routeComponentOf(routeId: string): HealthComponent | undefined;
  indicatorComponentOf(name: string): HealthComponent | undefined;
}

/**
 * Aggregates route and indicator health, and projects it into views.
 *
 * Both push (indicators report up or down when they run) and event-derived
 * (routes are tracked from the framework's lifecycle and exchange events).
 * There is no scheduled check: in routecraft the idiomatic periodic worker is
 * a route, so dependency probes are routes that push into an indicator here.
 *
 * One ledger backs every view. What differs between them is only which
 * components they cover, decided by failure domain, so readiness can carry a
 * routing signal while operational health carries an alerting one without the
 * two states ever drifting apart.
 */
export class HealthState implements HealthLedger {
  private readonly routes = new Map<string, RouteRecord>();
  private readonly indicators = new Map<string, IndicatorRecord>();
  /**
   * Routes on standby, by id, with the reason. Held apart from the route
   * records because a source may report standby while its route is still
   * starting, before `routeStarted` builds a fresh record: the reason is
   * applied to whichever record the route ends up with.
   */
  private readonly standby = new Map<string, string>();
  private readonly now: () => number;
  private readonly onChange: (change: HealthChange) => void;
  private contextState: ContextState = "starting";
  private lastContextStatus: HealthStatus = "down";

  constructor(options: HealthStateOptions = {}) {
    this.now = options.now ?? Date.now;
    this.onChange = options.onChange ?? (() => {});
  }

  /** Emit a transition for one route, if its status moved. */
  private settleRoute(name: string, record: RouteRecord): void {
    const next = routeStatus(record);
    if (next === record.lastStatus) return;
    const from = record.lastStatus;
    record.lastStatus = next;
    this.onChange({ component: "route", name, from, to: next });
  }

  /** Emit a transition for one indicator, if its status moved. */
  private settleIndicator(name: string, record: IndicatorRecord): void {
    const next = this.indicatorComponent(record).status;
    if (next === record.lastStatus) return;
    const from = record.lastStatus;
    record.lastStatus = next;
    this.onChange({ component: "indicator", name, from, to: next });
  }

  /** Emit a transition for the context component, if its status moved. */
  private settleContext(): void {
    const next = this.contextComponent().status;
    if (next === this.lastContextStatus) return;
    const from = this.lastContextStatus;
    this.lastContextStatus = next;
    this.onChange({ component: "context", name: "context", from, to: next });
  }

  /**
   * The context finished starting: every route has subscribed, so this
   * instance can serve. Until this fires, readiness refuses traffic.
   */
  contextStarted(): void {
    this.contextState = "started";
    const at = this.now();
    for (const record of this.indicators.values()) {
      record.startedAt ??= at;
    }
    this.settleContext();
  }

  /**
   * Shutdown began. Readiness refuses traffic immediately, before any route is
   * torn down, so a load balancer stops sending work while in-flight exchanges
   * drain rather than during the teardown.
   */
  contextStopping(): void {
    this.contextState = "stopping";
    this.settleContext();
  }

  /** Shutdown finished. */
  contextStopped(): void {
    this.contextState = "stopped";
    this.settleContext();
  }

  /** Where the app is in its serving lifecycle. */
  get lifecycle(): ContextState {
    return this.contextState;
  }

  /** A route started (or restarted): it is running with a clean slate. */
  routeStarted(routeId: string): void {
    // Carry the previous status across the reset. Without it a route that died
    // and restarted compares up against a freshly initialised up and emits no
    // transition, leaving an alert opened by the down event never closed.
    const previous = this.routes.get(routeId)?.lastStatus ?? "up";
    const record: RouteRecord = {
      lifecycle: "running",
      breakers: new Map(),
      consecutiveFailures: 0,
      everSucceeded: false,
      lastStatus: previous,
    };
    const standby = this.standby.get(routeId);
    if (standby !== undefined) {
      record.lifecycle = "standby";
      record.standbyReason = standby;
    }
    this.routes.set(routeId, record);
    this.settleRoute(routeId, record);
  }

  /**
   * A route's `.enabled()` predicate held it back, or released it.
   *
   * Kept apart from {@link HealthState.setRouteOffline} rather than folded
   * into it: `offline` degrades and `disabled` does not, because one is a
   * running deployment losing capability and the other is capability that
   * was never configured. Collapsing them would either page on a dormant
   * route or stop paging on a derotated one.
   *
   * @param reason - Why it is off. Reported next to the route.
   */
  setRouteDisabled(routeId: string, reason: string): void {
    const record = this.ensureRoute(routeId);
    record.lifecycle = "disabled";
    record.disabledReason = reason;
    delete record.standbyReason;
    this.standby.delete(routeId);
    record.breakers.clear();
    record.consecutiveFailures = 0;
    this.settleRoute(routeId, record);
  }

  /**
   * A route's predicate now passes. The route itself reports `running` once
   * it starts; this only clears the disabled disposition so that
   * `routeStarted` is not overruled by a stale reason.
   */
  clearRouteDisabled(routeId: string): void {
    const record = this.routes.get(routeId);
    if (!record || record.lifecycle !== "disabled") return;
    record.lifecycle = "stopped";
    delete record.disabledReason;
    this.settleRoute(routeId, record);
  }

  /**
   * A running route has nothing to serve, or has something again. Only a
   * running route moves into `standby`, and only a route in `standby`
   * leaves it: a failed, disabled, offline or stopped route already says
   * something truer about itself.
   *
   * @param reason - Why it has nothing to serve, or `undefined` when it has
   *   something again.
   */
  setRouteStandby(routeId: string, reason: string | undefined): void {
    if (reason === undefined) this.standby.delete(routeId);
    else this.standby.set(routeId, reason);
    const record = this.routes.get(routeId);
    if (!record) return;
    if (reason !== undefined) {
      if (record.lifecycle !== "running" && record.lifecycle !== "standby") {
        return;
      }
      record.lifecycle = "standby";
      record.standbyReason = reason;
    } else {
      delete record.standbyReason;
      // Stopping: `routeStopped` settles the route, from standby straight
      // to stopped, with no false recovery in between.
      if (record.lifecycle !== "standby" || record.stopping === true) return;
      record.lifecycle = "running";
    }
    this.settleRoute(routeId, record);
  }

  /**
   * A route began stopping. Its standby, if any, ends with it: whatever
   * the source withdraws on the way out is not news about its target.
   */
  routeStopping(routeId: string): void {
    this.standby.delete(routeId);
    const record = this.routes.get(routeId);
    if (record) record.stopping = true;
  }

  /**
   * A route stopped. A one-shot that ran and succeeded is `completed`, one
   * that did nothing is `stopped`, and both are fine: a route closing is not a
   * failure. A route already judged `failed` or `offline` keeps that
   * disposition.
   */
  routeStopped(routeId: string): void {
    const record = this.routes.get(routeId);
    if (!record) return;
    if (
      record.lifecycle === "failed" ||
      record.lifecycle === "offline" ||
      // A route stopping BECAUSE it was disabled would otherwise report as a
      // clean finish, losing the reason and the distinction the whole
      // feature rests on.
      record.lifecycle === "disabled"
    ) {
      return;
    }
    delete record.standbyReason;
    record.lifecycle = record.everSucceeded ? "completed" : "stopped";
    this.settleRoute(routeId, record);
  }

  /**
   * Mark a route deliberately out of service. Reports `degraded`, so the
   * aggregate shows reduced capability without paging, restarting, or
   * derotating anything.
   */
  setRouteOffline(routeId: string, offline: boolean): void {
    const record = this.routes.get(routeId);
    if (!record) return;
    // A dead source stays dead. Bringing a route back online says the
    // operator wants it serving, not that its source recovered; only
    // `routeStarted` can clear `failed`, which is the same rule
    // `routeStopped` and `exchangeCompleted` already follow. A disabled
    // route is the same case from the other direction: the predicate
    // decides, and an operator toggling offline must not talk it into
    // serving without its credentials.
    if (record.lifecycle === "failed" || record.lifecycle === "disabled") {
      return;
    }
    record.lifecycle = offline ? "offline" : "running";
    if (!offline) record.consecutiveFailures = 0;
    this.settleRoute(routeId, record);
  }

  /**
   * A source gave up producing, so the route is no longer running. This is the
   * genuine liveness signal: nothing this route serves is being served, and no
   * exchange outcome can say the same.
   */
  sourceDied(routeId: string): void {
    const record = this.ensureRoute(routeId);
    record.lifecycle = "failed";
    delete record.standbyReason;
    this.settleRoute(routeId, record);
  }

  /**
   * Record that a route exists, without claiming anything about its health.
   *
   * Route readiness is bounded by a timeout, so a source that never signals
   * (and legitimately may not: one that reaches readiness only on its first
   * message) leaves no lifecycle event behind. Without this the route would be
   * absent from the report altogether, and a route stuck starting would be
   * invisible rather than merely unproven. Seeded as `inactive` so it is
   * listed and excluded from aggregation: there is no evidence it is serving,
   * and none that it has failed. Any later event replaces this.
   */
  declareRoute(routeId: string): void {
    if (this.routes.has(routeId)) return;
    this.routes.set(routeId, {
      lifecycle: "stopped",
      breakers: new Map(),
      consecutiveFailures: 0,
      everSucceeded: false,
      lastStatus: "inactive",
    });
  }

  /**
   * An exchange completed: the route is serving, so its failure run resets.
   *
   * A dead source is not revived by one. `route:source:failed` is emitted
   * before the route's controller aborts, so exchanges already in flight
   * settle afterwards; treating those as evidence of life would clear the
   * failure, and the subsequent stop would then read as a clean finish and
   * drop the route out of aggregation. Only `routeStarted` clears `failed`,
   * matching how `routeStopped` already preserves it.
   */
  exchangeCompleted(routeId: string): void {
    const record = this.ensureRoute(routeId);
    if (
      record.lifecycle !== "offline" &&
      record.lifecycle !== "failed" &&
      // An exchange draining out of a route that was just disabled settles
      // after the flip. Treating it as evidence of life would clear the
      // reason and report the route running while it drains to a stop.
      record.lifecycle !== "disabled" &&
      // Its target is gone until a listing says otherwise; an exchange
      // that completes anyway is not that listing.
      record.lifecycle !== "standby"
    ) {
      record.lifecycle = "running";
    }
    record.everSucceeded = true;
    record.consecutiveFailures = 0;
    this.settleRoute(routeId, record);
  }

  /**
   * An exchange failed. Counted, never escalated: the route is still running
   * and still serving, and this one caller got an error. Whether that error
   * was a dead upstream or a caller asking for something they may not have is
   * not a distinction health can draw, so it draws none and reports the
   * failure as context on a route that stays `up`.
   */
  exchangeFailed(routeId: string): void {
    this.ensureRoute(routeId).consecutiveFailures += 1;
  }

  /**
   * A circuit breaker tripped or is probing recovery: calls are being held
   * off, so the route is degraded until it closes again.
   *
   * @param routeId - The route the breaker belongs to.
   * @param label - The breaker's label, `"route"` for a route-scope breaker.
   *   Tracked per label because several breakers may be open at once.
   */
  circuitOpened(routeId: string, label: string, state: CircuitState): void {
    const record = this.ensureRoute(routeId);
    record.breakers.set(label, state);
    this.settleRoute(routeId, record);
  }

  /** A breaker recovered: it stops holding the route degraded. */
  circuitClosed(routeId: string, label: string): void {
    const record = this.routes.get(routeId);
    if (!record) return;
    record.breakers.delete(label);
    this.settleRoute(routeId, record);
  }

  /**
   * Register an indicator. Registering also makes it appear in reports
   * immediately (as healthy, then stale if it never reports), so a probe route
   * that never runs is itself a signal.
   */
  registerIndicator(
    name: string,
    options: { maxAgeMs?: number; domain?: FailureDomain } = {},
  ): void {
    this.indicators.set(name, {
      ...(options.maxAgeMs !== undefined ? { maxAgeMs: options.maxAgeMs } : {}),
      domain: options.domain ?? "deployment",
      ...(this.contextState === "started" ? { startedAt: this.now() } : {}),
      inactive: false,
      disabled: {},
      lastStatus: "up",
    });
  }

  /**
   * Switch an indicator off, or back on, on behalf of one owner of the
   * decision: `own` for the indicator's `enabled` declaration, `route` for
   * the route it is bound to. While either holds it off it reports
   * `inactive` with the reason, is excluded from the aggregate, ignores
   * pushes and never goes stale.
   *
   * Coming back on forgets the last report and restarts the staleness
   * window from now: a verdict from before it was switched off says
   * nothing about the dependency today, and measuring `maxAge` from it
   * would report a freshly enabled indicator stale on its first read.
   *
   * @param reason - Why it is off, or `undefined` to switch it back on.
   */
  setIndicatorDisabled(
    name: string,
    by: "own" | "route",
    reason: string | undefined,
  ): void {
    const record = this.indicators.get(name);
    if (!record) return;
    const wasDisabled = isIndicatorDisabled(record);
    if (reason === undefined) delete record.disabled[by];
    else record.disabled[by] = reason;
    if (wasDisabled && !isIndicatorDisabled(record)) {
      delete record.lastReportAt;
      delete record.lastHealth;
      if (this.contextState === "started") record.startedAt = this.now();
    }
    this.settleIndicator(name, record);
  }

  /** Record an indicator report. Any report clears a prior `inactive` marker. */
  reportIndicator(
    name: string,
    health: Health,
    reportedAt: number = this.now(),
  ): void {
    const record = this.indicators.get(name);
    if (!record) return;
    // Off is off: a push from code that runs whether or not the dependency
    // was configured must not bring a disabled indicator back to life.
    if (isIndicatorDisabled(record)) return;
    // A report replayed from before this ledger existed keeps its own time,
    // so a maxAge window measures from the report and not from the binding.
    record.lastReportAt = reportedAt;
    // Copied, not referenced: this object came from the caller and is handed
    // back in every subsequent report, so sharing it would let either side
    // rewrite a verdict after the fact. Values are structural scalars, so a
    // shallow copy is a whole one.
    record.lastHealth =
      health.details === undefined
        ? { status: health.status }
        : { status: health.status, details: { ...health.details } };
    record.inactive = false;
    this.settleIndicator(name, record);
  }

  /** Mute an indicator (maintenance): it reports `inactive` and never pages. */
  setIndicatorInactive(name: string, inactive: boolean): void {
    const record = this.indicators.get(name);
    if (!record) return;
    record.inactive = inactive;
    this.settleIndicator(name, record);
  }

  /**
   * Produce a report over one view.
   *
   * @param view - `all` for the operational report (everything, read by humans
   *   and monitors), `readiness` for the routing signal (instance-domain
   *   components only). Defaults to `all`.
   *
   * The readiness view is often just the context component, and that is the
   * designed outcome rather than an oversight: nothing else qualifies until a
   * component declares that its failures really are local to one replica. The
   * context component alone still makes the view meaningful, because it is
   * what refuses traffic during boot and drain.
   */
  report(view: HealthView = "all"): HealthReport {
    // Null-prototype maps: component names are caller-chosen, and assigning
    // `__proto__` on a plain object silently discards the entry. A dropped
    // component is not merely missing from the body, it is missing from the
    // aggregate, so a down dependency would read as healthy.
    const routes: Record<string, HealthComponent> = Object.create(
      null,
    ) as Record<string, HealthComponent>;
    for (const [id, record] of this.routes) {
      const component = routeComponent(record);
      if (includedIn(view, component)) routes[id] = component;
    }

    const indicators: Record<string, HealthComponent> = Object.create(
      null,
    ) as Record<string, HealthComponent>;
    for (const [name, record] of this.indicators) {
      const component = this.indicatorComponent(record);
      if (includedIn(view, component)) indicators[name] = component;
    }

    const context = this.contextComponent();
    const components = [
      context,
      ...Object.values(routes),
      ...Object.values(indicators),
    ].filter((component) => component.status !== "inactive");

    const anyDown = components.some((c) => c.status === "down");
    const anyDegraded = components.some((c) => c.status === "degraded");
    const status: HealthStatus = anyDown
      ? "down"
      : anyDegraded
        ? "degraded"
        : "up";

    return { view, status, context, indicators };
  }

  /** Every tracked route's component, keyed by route id. */
  routeComponents(): Record<string, HealthComponent> {
    const routes: Record<string, HealthComponent> = Object.create(
      null,
    ) as Record<string, HealthComponent>;
    for (const [id, record] of this.routes) routes[id] = routeComponent(record);
    return routes;
  }

  /** One route's component, or `undefined` if no such route is tracked. */
  routeComponentOf(routeId: string): HealthComponent | undefined {
    const record = this.routes.get(routeId);
    return record ? routeComponent(record) : undefined;
  }

  /** One indicator's component, or `undefined` if no such indicator exists. */
  indicatorComponentOf(name: string): HealthComponent | undefined {
    const record = this.indicators.get(name);
    return record ? this.indicatorComponent(record) : undefined;
  }

  /** Where a route is in its life, or `undefined` if it is not tracked. */
  routeLifecycle(routeId: string): RouteLifecycle | undefined {
    return this.routes.get(routeId)?.lifecycle;
  }

  /**
   * The app's serving lifecycle as a component.
   *
   * Always `instance` domain: whether this process has finished booting or has
   * begun draining says nothing about its peers, and it is exactly the case
   * where moving traffic elsewhere is the right response.
   */
  private contextComponent(): HealthComponent {
    return {
      status: this.contextState === "started" ? "up" : "down",
      domain: "instance",
      details: { state: this.contextState },
    };
  }

  /**
   * The record for a route, created if the event arrived before
   * `route:started` (or without one at all, as a context-level source failure
   * does). A route first seen this way is assumed running, since something
   * produced an event for it.
   */
  private ensureRoute(routeId: string): RouteRecord {
    const existing = this.routes.get(routeId);
    if (existing) return existing;
    const record: RouteRecord = {
      lifecycle: "running",
      breakers: new Map(),
      consecutiveFailures: 0,
      everSucceeded: false,
      lastStatus: "up",
    };
    this.routes.set(routeId, record);
    return record;
  }

  /**
   * Project an indicator record, applying staleness.
   *
   * An indicator with no `maxAge` never goes stale: it is only as fresh as
   * its last push, which is the right reading for one fed by a business route
   * that may be idle for hours. Staleness is measured from the last report,
   * or from `context:started` when it has never reported, so a slow first
   * probe does not read as a dead dependency during boot.
   */
  private indicatorComponent(record: IndicatorRecord): HealthComponent {
    const { domain } = record;
    // Its own declaration first: an indicator its author switched off says
    // why in the author's words, whatever its route is doing.
    const off = record.disabled.own ?? record.disabled.route;
    if (off !== undefined) {
      return { status: "inactive", domain, details: { reason: off } };
    }
    if (record.inactive) return { status: "inactive", domain };

    const now = this.now();
    const { maxAgeMs } = record;

    if (record.lastReportAt === undefined) {
      if (maxAgeMs === undefined) return { status: "up", domain };
      const since = record.startedAt ?? now;
      const age = now - since;
      return age > maxAgeMs
        ? {
            status: "down",
            domain,
            ageMs: age,
            details: { reason: "no-report" },
          }
        : { status: "up", domain, ageMs: age, details: { booting: true } };
    }

    const age = now - record.lastReportAt;
    const last = record.lastHealth ?? { status: "up" as const };
    // Copied on the way out as well as in: the record outlives the response,
    // so handing back the stored map would let a reader rewrite the verdict
    // every later report is built from.
    const carried =
      last.details !== undefined ? { details: { ...last.details } } : {};
    if (last.status === "down") {
      return { status: "down", domain, ageMs: age, ...carried };
    }
    if (maxAgeMs !== undefined && age > maxAgeMs) {
      return {
        status: "down",
        domain,
        ageMs: age,
        details: { reason: "stale" },
      };
    }
    return { status: last.status, domain, ageMs: age, ...carried };
  }
}
