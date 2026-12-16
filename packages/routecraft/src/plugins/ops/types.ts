/**
 * Public types for the ops plugin's health surface.
 *
 * The status vocabulary and the report shapes are the external contract an
 * uptime monitor and an orchestrator match against. A field may be added without
 * notice; removing or repurposing one is a stated break in the changelog, as
 * moving `routes` off the aggregate into `GET /health/routes` was.
 */

import type { TraceContextMode } from "../../trace-context.ts";
import type {
  HealthChange,
  HealthStatus as KernelHealthStatus,
} from "../../types.ts";
import type { Duration } from "../../shared/duration.ts";
import type { EnablementDeclaration } from "../../enablement.ts";
import type { HttpAuth } from "../../adapters/http/types";
import type { Deferred } from "../../kernel/continuation/deferred";
import type {
  DeferralOutcome,
  DeferralState,
  DeferralWaitingFor,
} from "../../kernel/continuation/types.ts";
import type { RouteHookView } from "../../kernel/hooks.ts";

/**
 * The four-member health vocabulary.
 *
 * - `up`: serving normally.
 * - `degraded`: serving with reduced capability. A circuit breaker is holding
 *   calls off, or the route was deliberately taken offline. Never pages.
 * - `down`: cannot serve at all. For a route this means its source gave up
 *   producing; nothing it exists to serve is being served.
 * - `inactive`: deliberately out of the picture. A finished one-shot route, a
 *   route stopped cleanly, or an indicator muted for maintenance. Excluded
 *   from aggregation entirely.
 *
 * New signals map into these rather than extending them; their richer state
 * belongs in the per-component `details` map.
 */
export type HealthStatus = KernelHealthStatus;

/**
 * How widely a failure is felt, which decides whether readiness may carry it.
 *
 * - `instance`: this process or replica specifically. Peers may be fine, so
 *   taking this instance out of the load balancer's pool can genuinely help.
 * - `deployment`: every replica alike. Derotating one sends traffic to a peer
 *   that fails identically, so readiness must ignore it and only the
 *   operational signal may carry it.
 */
export type FailureDomain = "instance" | "deployment";

/**
 * Which components a report covers.
 *
 * - `readiness`: instance-domain components only, because the only thing
 *   acting on this view does is move traffic between replicas, which helps
 *   only when the peers are in a better position.
 * - `all`: every component, whatever its domain. The operational view, read by
 *   humans and monitors, which never influences routing.
 */
export type HealthView = "readiness" | "all";

/**
 * Where the app is in its own serving life, independent of whether any
 * dependency is healthy. This is the substance of readiness: during a deploy
 * a new container must not receive traffic until its routes are subscribed,
 * and during shutdown it must stop receiving before the process exits.
 */
export type ContextState = "starting" | "started" | "stopping" | "stopped";

/**
 * Where a route is in its life, independent of whether that is healthy.
 *
 * Routecraft routes are not all long-running: a one-shot source runs, does its
 * work, and closes. Without this distinction such a route would either look
 * permanently `up` (a lie) or trip readiness when it finished (a false page).
 *
 * - `running`: started, still live.
 * - `completed`: stopped after doing work successfully. A finished one-shot.
 * - `stopped`: stopped cleanly without ever succeeding (shutdown, or a source
 *   that had nothing to do).
 * - `offline`: taken out of service by an operator. Reports `degraded`,
 *   never pages.
 * - `disabled`: held back by its own `.enabled()` predicate, with the reason
 *   in `details.reason`. Reports `inactive`, so it is listed and excluded
 *   from aggregation: a capability whose credentials were never supplied is
 *   a configuration state the operator chose, and paging on it would make
 *   every deliberately-dormant route an incident. Distinct from `offline`,
 *   which is a running deployment having capability taken away from it, and
 *   from `failed`, which is a route that should be running and is not.
 * - `standby`: running, with nothing to serve: what its source points at
 *   does not exist, such as an MCP proxy route whose remote tool the client
 *   no longer lists. Reports `inactive` with the reason in
 *   `details.reason`. The route fails closed, and a remote changing its
 *   catalogue is a person's rename to make, not an incident to page on.
 * - `failed`: not running when it should be. Its source gave up producing.
 */
export type RouteLifecycle =
  | "running"
  | "completed"
  | "stopped"
  | "offline"
  | "disabled"
  | "standby"
  | "failed";

/** A circuit breaker's position, mirroring routecraft's breaker events. */
export type CircuitState = "open" | "half-open";

export type { HealthChange };

/**
 * A value allowed in a component's `details` map.
 *
 * Structural facts only: enums, numbers, booleans. Never an error message.
 * Health answers whether a component can serve; what went wrong and why is
 * carried by logs and telemetry, which are not readable by everyone who can
 * reach this endpoint.
 */
export type HealthDetailValue = string | number | boolean;

/** Component-owned diagnostic context. Structural facts only. */
export type HealthDetails = Record<string, HealthDetailValue>;

/** What a component reports. */
export interface Health {
  status: HealthStatus;
  details?: HealthDetails;
}

/** A component as it appears in a report. */
export interface HealthComponent extends Health {
  /**
   * How widely this component's failure is felt. Only `instance` components
   * appear in the readiness view.
   */
  domain: FailureDomain;
  /** Milliseconds since this component last reported. Indicators only. */
  ageMs?: number;
}

/**
 * The body of `GET /health` and `GET /health/ready`: the overall status, the
 * app's own lifecycle and the indicators, in the Spring Actuator shape. On
 * `GET /health` every route still counts toward `status`, whatever its
 * visibility; `GET /health/ready` counts only instance-domain components.
 * Per-route state is its own view ({@link RouteHealthReport}), so the aggregate stays
 * short on an app with many routes.
 *
 * There is deliberately no separate `ready` flag. It would be exactly
 * `status !== "down"` on whichever view produced the report, and a derivable
 * field named `ready` on the operational aggregate invites the one mistake
 * this design exists to prevent: routing traffic on the deployment-wide
 * signal. Read `status`, and read it from `/health/ready` when the answer
 * decides where traffic goes.
 */
export interface HealthReport {
  /**
   * Which components this report covers. Carried on the body so a consumer
   * holding a report can tell the operational aggregate from the routing
   * signal, rather than having to remember which path produced it.
   */
  view: HealthView;
  status: HealthStatus;
  /** The app's own serving lifecycle. Always present, always instance-domain. */
  context: HealthComponent;
  indicators: Record<string, HealthComponent>;
}

/**
 * The body of `GET /health/routes`: every tracked route's component, keyed by
 * route id, hidden and plugin routes included because the aggregate counts
 * them. Always answered 200: it is a drill-down, and the status code that
 * pages is the aggregate's.
 */
export interface RouteHealthReport {
  routes: Record<string, HealthComponent>;
}

/** The liveness body. Deliberately carries no component state. */
export interface LivenessReport {
  status: "up";
  uptime: number;
}

/**
 * Exposure of the per-component `details` maps.
 *
 * - `always`: serve details to every caller.
 * - `when-authenticated`: serve details only to a caller the mount's
 *   effective validator admits (the ops mount's own `auth`, else the
 *   server's). Written explicitly with no validator in scope it fails the
 *   boot: the operator asked for a gate and there is nothing to gate with.
 *   As the unwritten default with no validator it collapses to `never`,
 *   with a startup warning naming the ways out: a missing diagnostic is
 *   visible and self-correcting, a leak is silent, and indicator details are
 *   arbitrary app-supplied objects.
 * - `never`: never serve details.
 *
 * The gate withholds per-component diagnostics and nothing else. It does not
 * hide topology: component names are the keys of the always-served status
 * maps, and the per-component paths answer 404 for an unknown id in every
 * mode. An app that must not disclose its route inventory puts the ops
 * listener somewhere the public cannot reach it.
 */
export type HealthDetailsExposure = "always" | "when-authenticated" | "never";

/** Health endpoint configuration. */
export interface OpsHealthOptions {
  /** Exposure of per-component `details`. Defaults to `when-authenticated`. */
  details?: HealthDetailsExposure;
}

/** Options for {@link opsPlugin}. */
export interface OpsPluginOptions {
  /**
   * Named server (`defineProject({ servers })`) to mount the health paths on.
   * Defaults to `"default"`.
   *
   * A dedicated ops port is a second named server the surface points at, which
   * is how an internal-only surface is expressed. Bind that server somewhere
   * the probes can reach: a Kubernetes `httpGet` probe comes from the kubelet
   * against the pod IP and a reverse-proxy check comes from the proxy, so
   * neither reaches `127.0.0.1`. Only a Docker `HEALTHCHECK`, which runs
   * inside the container, does. Keep the port private at the network layer
   * rather than by binding loopback.
   */
  server?: string;
  /**
   * Validator for the details gate: `health.details: "when-authenticated"`
   * admits callers through this, falling back to the server's validator when
   * unset. It is not a wall. The health surface answers every probe without
   * a credential whatever this says, because an orchestrator's probe carries
   * none and a health endpoint that answers it 401 is a health endpoint that
   * restarts the pod. `health.details: "always"` is the way to serve
   * details to every caller.
   *
   * The management tiers under `/ops` identify their caller through this
   * same validator, and each tier's own {@link OpsTier} value decides what
   * that identity must carry.
   *
   * `false` follows the server plugin's meaning unchanged: the mount
   * declares no wall, while the inherited validator stays reachable for
   * anything that pulls identity rather than demanding it. So the details
   * gate still admits an authenticated caller, and a scope-gated tier,
   * which does demand it, is refused at boot as a contradiction rather than
   * quietly enforced through a validator the mount opted out of.
   */
  auth?: HttpAuth | false;
  /** Health endpoint configuration. */
  health?: OpsHealthOptions;
  /**
   * The management API's exposure, one field per tier. Every tier is
   * disabled unless named here, so an app that configures nothing serves
   * health and answers 404 on every `/ops` path.
   *
   * See {@link OpsTier} for what each value means. A scope string needs a
   * wall to enforce it, so one written where this mount declares none
   * (no `auth` here and none on its server, or an explicit `auth: false`)
   * fails the boot rather than admitting everyone.
   */
  tiers?: OpsTiers;
  /** Indicators to register. See `defineIndicator`. */
  indicators?: readonly Indicator[];
  /**
   * Whether a dispatch request's W3C trace context (`traceparent`,
   * `tracestate`) joins the dispatched exchange to the caller's journey, as
   * a caller that propagates W3C trace context sends it. `"authenticated"` (the default)
   * adopts it only from a caller the dispatch tier's validator verified;
   * `"always"` from any caller; `"never"` starts a new chain for every
   * dispatch.
   */
  traceContext?: TraceContextMode;
}

/** The `ops` config key. */
export type OpsConfig = OpsPluginOptions;

/** How an indicator is declared. */
export interface IndicatorDefinition {
  /** Unique name. Becomes the key in the report and the path segment. */
  name: string;
  /**
   * No report within this window makes the indicator `down` (stale).
   *
   * Optional. With it, the indicator is expected on a cadence, which is right
   * for a probe route. Without it the indicator is only as fresh as its last
   * push, which is the correct reading for one fed from a business route that
   * may legitimately be idle for hours.
   */
  maxAge?: Duration;
  /**
   * How widely this dependency's failure is felt. Defaults to `deployment`,
   * which is right for anything reached over the network with shared
   * credentials: every replica would fail the same way, so it must page
   * without ever moving traffic.
   */
  domain?: FailureDomain;
  /**
   * Bind this indicator to a route's exchange outcomes: a completed exchange
   * reports up, a failed exchange reports down, and no exchange within
   * `maxAge` goes stale. The route needs no health code at all.
   *
   * For probe routes only, where the exchange is the health check by
   * construction. Binding a business route would make every expected refusal
   * (a caller without the scope, a validation error, a business rule saying
   * no) report the dependency down, which is the escalation this design
   * exists to prevent.
   *
   * The indicator follows the route's `.enabled()`: while the route is
   * disabled it reports `inactive` with the route's reason, is excluded
   * from the aggregate and never goes stale. Disabled is not down.
   */
  route?: string;
  /**
   * Whether this dependency is configured at all, with the meaning a
   * route's `.enabled()` gives its verdict: `true` enables, a string
   * disables and is the reason, `false` disables with a generic one. A
   * predicate is evaluated once, as the application starts; it has no
   * refresh cadence.
   *
   * For an indicator fed by hand. While disabled it reports `inactive`
   * with the reason, is excluded from the aggregate, never goes stale, and
   * ignores `up()` and `down()`, so the code that pushes needs no guard of
   * its own. An indicator bound to a route follows that route instead, and
   * needs this only to switch itself off regardless of the route.
   *
   * @example
   * ```ts
   * defineIndicator({
   *   name: "ledger",
   *   enabled: () => ledgerConfigured() || "LEDGER_URL is unset",
   * });
   * ```
   */
  enabled?: EnablementDeclaration;
}

/**
 * A registered indicator: both the declaration and the push handle.
 *
 * Inert until an ops plugin binds it to a context. Ledgers are keyed by
 * context rather than held in a closure slot, so one module-scope handle
 * serves any number of live contexts.
 */
export interface Indicator {
  readonly name: string;
  readonly definition: Readonly<IndicatorDefinition>;
  /**
   * Report this dependency healthy.
   *
   * Anything passed in `details` is published on the health endpoint, which
   * may admit unauthenticated callers. Pass structural facts, never an error
   * message: `err.message` from a connection or auth failure routinely carries
   * hosts, usernames, and provider text. Log the error where it happened.
   */
  up(details?: HealthDetails): void;
  /**
   * Report this dependency unhealthy.
   *
   * The same rule as {@link Indicator.up}: `details` reaches the endpoint, so
   * it carries structural facts and never an error message.
   */
  down(details?: HealthDetails): void;
  /** Mark the indicator inactive: it reports `inactive` and never pages until it reports again. */
  inactive(): void;
}

/**
 * One management tier's admission rule.
 *
 * - `false` (and unset): the tier is disabled and its paths answer 404.
 * - `true`: the tier is open and needs no credential of its own.
 * - a scope string: the caller's principal must carry that scope.
 *
 * The mount's `auth` (its own, or the named server's, per the server
 * plugin's inheritance) decides WHO the caller is; this value decides what
 * that identity must carry. The two are deliberately separate: the same
 * validator serves every tier, and only the requirement differs.
 *
 * Disabled answers 404 rather than 403 so an unconfigured instance
 * discloses nothing about what it could expose, and so the rule is the one
 * an ingress proxy would enforce in front of it.
 */
export type OpsTier = boolean | string;

/**
 * The management tiers, individually exposed. Unset is `false`, so an app
 * that configures nothing answers 404 on every management path.
 *
 * `operations` (taking a route offline, resetting a breaker) is named in
 * the design and deliberately not delivered yet; it slots in here without
 * reshaping anything.
 */
export interface OpsTiers {
  /** `GET /ops/routes` and `GET /ops/routes/{id}`. */
  introspection?: OpsTier;
  /** `POST /ops/routes/{id}/exchanges`. */
  dispatch?: OpsTier;
  /**
   * `GET /ops/events`, the context event bus tailed as Server-Sent Events.
   *
   * Its own tier rather than a corner of introspection: the route listing
   * describes an app's shape, while the tail carries what it is doing right
   * now, exchange failures and auth decisions included. An operator who
   * wants one is not thereby asking for the other.
   */
  events?: OpsTier;
}

/**
 * The scope name this project documents for the introspection tier.
 *
 * A convention, not a default: every tier defaults to `false`, and the value
 * an operator writes is any string their tokens carry.
 */
export const OPS_SCOPE_INTROSPECTION = "ops:introspection";
/** The scope name this project documents for the dispatch tier. */
export const OPS_SCOPE_DISPATCH = "ops:dispatch";
/** The scope name this project documents for the events tier. */
export const OPS_SCOPE_EVENTS = "ops:events";

/**
 * A read-only resource another package contributes to the management API,
 * served under the introspection tier at `GET /ops/{name}` and
 * `GET /ops/{name}/{segment...}`.
 *
 * The ops plugin lives in core and knows routes, exchanges and events.
 * What an ecosystem package keeps alongside them (an agent's sessions) is
 * listable through the same door and the same tier without core learning
 * what it is: the contributor answers the two reads, and the mount owns
 * admission, method handling and the wire.
 *
 * Read-only by contract. A resource that needs to act on something is the
 * operations tier's business and slots in there when it ships.
 *
 * A throw from either read is answered as a 500 carrying the error's code
 * and never its message; `RC5059` (a malformed limit or cursor) is the one
 * the caller owns and is answered as a 400 with the message.
 *
 * @template TItem - What the collection lists and the item view describes;
 *   plain JSON, since it goes on the wire as the mount serialises it
 */
export interface OpsResource<TItem = unknown> {
  /**
   * The path segment under `/ops`. `routes` and `events` are the mount's
   * own and refused.
   */
  readonly name: string;
  /**
   * The collection, filtered by the request's query parameters. The
   * contributor pages, with `parsePageQuery()`, `takePage()` and
   * `decodeCursor()` from core: a present `nextCursor` means there is
   * more, exactly as for the route collection, and a resource whose whole
   * collection fits one page returns it without one.
   */
  list(query: Readonly<Record<string, string>>): Promise<OpsPage<TItem>>;
  /**
   * One item, addressed by the decoded path segments after the resource
   * name. `undefined` answers 404.
   */
  describe(segments: readonly string[]): Promise<TItem | undefined>;
}

/**
 * A collection response. Never a bare array, from the first release: a
 * present `nextCursor` means there is more, and a correct client follows
 * it even against a collection that does not produce one today.
 */
export interface OpsPage<T> {
  items: T[];
  /** Opaque keyset cursor. Absent on the last page. */
  nextCursor?: string;
}

/**
 * One deferral as `GET /ops/deferrals` renders it.
 *
 * Distinct from the store's own `DeferralSummary`, and only in its
 * timestamps: a store answers in `Date`, and the wire has no such thing.
 * Left as `Date` on this type, `JSON.stringify` would still send strings
 * and every consumer of the client would be typed for a value it never
 * receives. Every closed vocabulary keeps its union, so a consumer can
 * switch exhaustively and a renamed state fails their build rather than
 * silently taking the other branch.
 *
 * What is absent is as deliberate as what is here. Never the resume
 * token, which is the credential; never the stored exchange, which is the
 * caller's data and can be anything; never the step state or the
 * resume-payload schema. A listing answers what is waiting, on what, and
 * for how long.
 */
export interface OpsDeferralSummary {
  /** Deferral id, distinct from the deferred exchange's own id. */
  id: string;
  /** The route the deferred exchange belongs to, and re-enters on resume. */
  routeId: string;
  state: DeferralState;
  /** What the work is waiting for, or was waiting for when it settled. */
  waitingFor: DeferralWaitingFor;
  /**
   * Whether a delivery claim is outstanding. A claimed deferral is still
   * waiting, and is not resumable while the claim holds: whoever took it
   * owns telling the route.
   */
  claimed: boolean;
  /** ISO 8601. */
  deferredAt: string;
  /** ISO 8601. Absent means no deadline. */
  expiresAt?: string;
  /** How it settled. Absent while it is waiting. */
  outcome?: {
    kind: DeferralOutcome["kind"];
    /** ISO 8601. When it stopped waiting, which is what retention measures from. */
    at: string;
    reason?: string;
    /** Who resumed it. Only ever set on a `resumed` outcome. */
    by?: { subject: string; issuer?: string; clientId?: string };
  };
}

/**
 * JSON Schema renderings of a route's declared schemas, when the schema
 * library exposes the non-standard `~standard.jsonSchema` extension. A
 * library without it yields nothing here; the live schema is what
 * validation runs against either way, so nothing depends on these.
 */
export interface OpsRouteSchemas {
  body?: unknown;
  headers?: unknown;
}

/**
 * A route as the management API presents it.
 *
 * `dispatchable` is observed rather than inferred: a `direct()` ingress
 * registers the route in the capability registry when it subscribes, and
 * that registration is the door `POST .../exchanges` goes through. A cron-,
 * mail- or http-sourced route has no such door and says so here rather than
 * failing at dispatch time.
 *
 * `enabled` is reported separately because `dispatchable` alone cannot carry
 * both meanings. A route held back by its `.enabled()` predicate never
 * subscribes, so it is not in the capability registry either, and without
 * this field it would be indistinguishable from a cron-sourced route that
 * simply has no dispatch door. One is a configuration state an operator can
 * change; the other is the shape of the route.
 */
export interface OpsRouteSummary {
  id: string;
  dispatchable: boolean;
  /**
   * False only while the route's `.enabled()` predicate is holding it back.
   * True for every route that declares no predicate, so an existing consumer
   * reading this field sees the state it already assumed.
   */
  enabled: boolean;
  /** Source kinds, in declaration order (`direct`, `cron`, `mail`, ...). */
  sources: string[];
  /** The route declares a route-entry `.authorize()`. */
  requiresPrincipal: boolean;
  title?: string;
  description?: string;
  tags?: string[];
}

/** One plugin hook as it applies to a route, in the ops route detail. */
export type OpsRouteHook = RouteHookView;

/**
 * One route in full. Adds the schema renderings and the plugin hooks to the
 * summary.
 */
export interface OpsRouteDetail extends OpsRouteSummary {
  input?: OpsRouteSchemas;
  output?: OpsRouteSchemas;
  /**
   * The plugin hooks that run on this route, in the order they run. Nothing
   * in a route's own code shows them, so this is where an operator finds
   * which hook refused a call. Empty when no plugin hook applies.
   */
  hooks: OpsRouteHook[];
}

/** Documented filters on `GET /ops/routes`. */
export interface OpsRouteFilter {
  /** Only routes that do (or do not) have a dispatch door. */
  dispatchable?: boolean;
  /** Exact route id match, not a prefix. */
  id?: string;
  /** Routes carrying a source of this kind. */
  source?: string;
}

/** A page request against the route collection. */
export interface OpsRouteQuery extends OpsRouteFilter {
  limit?: number;
  after?: string;
}

/**
 * One item from the event tail.
 *
 * `dropped` and `heartbeat` are the tail's own signals rather than bus
 * events: a slow reader must learn that it missed something instead of
 * silently seeing a gap, and an idle app must still put a byte on the wire
 * often enough that an intermediary does not reap the connection.
 */
export type OpsEventTailItem =
  | {
      kind: "event";
      /** The bus event's name, which rides the SSE `event` field. */
      name: string;
      /**
       * The frame's payload, already rendered to JSON.
       *
       * Rendered when the event is emitted rather than when the reader takes
       * it, for two reasons. A bus payload may carry `exchange.body`, which
       * the framework deliberately leaves mutable, so a reference held until
       * the reader catches up could report a value that never existed at the
       * moment it was emitted. And holding a few hundred payloads by
       * reference pins whatever they reach, which on a route moving large
       * bodies is all of it. Rendering unpins that; the tail's byte budget
       * is what bounds what remains.
       */
      data: string;
    }
  | { kind: "dropped"; count: number }
  | { kind: "heartbeat" };

/**
 * What a dispatch produced.
 *
 * A deferral is an outcome, not an error: a route that reaches a durable
 * `.defer()` replies with the acknowledgment every other surface returns,
 * and the operator at the terminal is often exactly who the deferral waits for.
 * A drop is separate from a failure because they need different answers: a
 * drop means a filter said no, a failure means something broke.
 */
export type OpsDispatchOutcome =
  | { outcome: "completed"; body: unknown }
  | { outcome: "deferred"; deferral: Deferred }
  | { outcome: "dropped"; message: string };
