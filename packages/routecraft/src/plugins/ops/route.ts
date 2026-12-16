import { craft, type PreFromBuilder, type RootState } from "../../builder.ts";
import { dispatchingHttpSource, http } from "../../adapters/http/index.ts";
import type { HttpMethod, HttpResponder } from "../../adapters/http/types.ts";
import { rcError } from "../../error.ts";
import type { PluginContext } from "../../kernel/plugin.ts";
import type { RouteDefinition } from "../../route.ts";
import { OPS, type OpsService } from "./store.ts";
import { OPS_TAG } from "./tag.ts";
import type { OpsTiers } from "./types.ts";

/** A capability scope: `ops:<area>:<verb>`, such as `ops:deferrals:read`. */
export type OpsScope = `ops:${string}:${string}`;

const OPS_SCOPE = /^ops:[a-z][a-z0-9-]*:[a-z][a-z0-9-]*$/;

/** What an ops route declares about itself. */
export interface OpsRouteOptions {
  /** The route id. */
  id: string;
  /** The tier whose setting decides who may call the route. */
  tier: keyof OpsTiers;
  /** The capability's own scope, granted beside the tier's scope. */
  scope: OpsScope;
  /** Path under `/ops`, such as `/deferrals`. */
  path: string;
  /** Default `GET`. A `GET` or `HEAD` route is tagged `read-only`. */
  method?: HttpMethod;
  /**
   * Route-scope operations, declared before the source as on any route:
   * `.throttle()`, `.cache()`, `.timeout()` and the rest of the chain.
   */
  prepare?: (route: OpsRoutePrepare) => OpsRoutePrepare;
}

/**
 * How the ops plugin's own dispatch route meets the door, kept apart from
 * {@link OpsRouteOptions} so no contributed route can claim it: `answersFor`
 * names the path parameter of the route it runs on the caller's behalf,
 * `rawBody` keeps the request bytes, `respond` builds the answer.
 */
interface OpsRouteDoor {
  answersFor: string;
  rawBody: boolean;
  respond: HttpResponder;
}

/** The route before its source, as {@link OpsRouteOptions.prepare} sees it. */
export type OpsRoutePrepare = PreFromBuilder<RootState>;

/**
 * The start of an ops route: `craft()` with the id, `hidden` visibility, the
 * ops and read-only tags and the tier's authorization applied, and the ops
 * mount as its source.
 */
function startOpsRoute(
  mount: string,
  tierScope: string | undefined,
  options: OpsRouteOptions,
  door?: OpsRouteDoor,
) {
  const method = options.method ?? "GET";
  const verb = method.toUpperCase();
  const tags =
    verb === "GET" || verb === "HEAD" ? [OPS_TAG, "read-only"] : [OPS_TAG];
  const base: OpsRoutePrepare = craft()
    .id(options.id)
    .visibility("hidden")
    .tag(tags);
  const prepared = options.prepare ? options.prepare(base) : base;
  const gated =
    tierScope === undefined
      ? prepared
      : prepared.authorize({ anyScope: [options.scope, tierScope] });
  const source = { mount, path: options.path, method };
  return gated.from(
    door === undefined
      ? http(source)
      : dispatchingHttpSource(
          { ...source, rawBody: door.rawBody, respond: door.respond },
          door.answersFor,
        ),
  );
}

/** What {@link opsRoute} hands the plugin to finish the route with. */
export type OpsRouteStart = ReturnType<typeof startOpsRoute>;

/**
 * Register an ops capability as a route on the ops mount, from a plugin's
 * `bind`.
 *
 * The tier keeps its meaning: unset or `false` registers nothing, so the
 * path answers the mount's 404; `true` puts no `.authorize()` on the route,
 * so it admits anonymous callers as the tier does; a scope string admits a
 * caller carrying either the capability's own `scope` or the tier's, which
 * is how an operator hands out one capability without the whole tier, and
 * the capability scope is then listed in the `/ops` discovery document. The
 * route is `hidden`, tagged `ops` (left out of the telemetry store by
 * default) and `read-only` for a `GET` or `HEAD`, and runs the whole route chain:
 * `.throttle()`, `.cache()` and the rest apply as on any route.
 *
 * Does nothing in an application with no ops plugin; the plugin declares
 * `optional: [OPS]` either way.
 *
 * @example
 * ```ts
 * opsRoute(c, { id: "ops.queues.list", tier: "introspection", scope: "ops:queues:read", path: "/queues" },
 *   (route) => route.transform(() => listQueues()))
 * ```
 *
 * @param c - The contributing plugin's context
 * @param options - Id, tier, scope, path and method
 * @param finish - Completes the route from its start
 * @returns Whether the route was registered
 * @throws RC5053 when `scope` is not `ops:<area>:<verb>`, or `path` does not
 *   start with a literal segment
 */
export function opsRoute(
  c: Pick<PluginContext, "lookup" | "routes">,
  options: OpsRouteOptions,
  finish: (route: OpsRouteStart) => { build(): RouteDefinition[] },
): boolean {
  validateOpsRoute(options);
  const ops = c.lookup(OPS);
  if (ops === undefined) return false;
  return register(ops, c.routes, options, finish);
}

/**
 * {@link opsRoute} over an ops service already in hand, for the ops plugin
 * itself: it provides {@link OPS} and so cannot look it up.
 *
 * @internal
 */
export function registerOpsRoute(
  ops: OpsService,
  routes: PluginContext["routes"],
  options: OpsRouteOptions,
  finish: (route: OpsRouteStart) => { build(): RouteDefinition[] },
  door?: OpsRouteDoor,
): boolean {
  validateOpsRoute(options);
  return register(ops, routes, options, finish, door);
}

/** Reject a scope or path an ops route may not take. */
function validateOpsRoute(options: OpsRouteOptions): void {
  if (!OPS_SCOPE.test(options.scope)) {
    throw rcError("RC5053", undefined, {
      message: `Ops route "${options.id}": scope "${options.scope}" must read ops:<area>:<verb>, lowercase, such as "ops:deferrals:read".`,
    });
  }
  if (options.path.split("/").some((part) => part.startsWith("*"))) {
    throw rcError("RC5053", undefined, {
      message: `Ops route "${options.id}": path "${options.path}" may not hold a rest segment, because it would also answer the shorter ops paths beside it.`,
    });
  }
  const segment = options.path.replace(/^\/+/, "").split("/")[0] ?? "";
  if (segment === "" || segment.startsWith(":")) {
    throw rcError("RC5053", undefined, {
      message: `Ops route "${options.id}": path "${options.path}" must start with a literal segment, because /ops itself is no capability and a parameter there would answer for every other ops path.`,
    });
  }
}

/** The ops routes each ops service has registered, by method. */
const claimed = new WeakMap<
  OpsService,
  Array<{ id: string; method: string; segments: string[] }>
>();

/**
 * Refuse an ops route whose path could answer a request another ops route
 * of the same method serves. The http router ranks a literal segment over
 * a parameter, so `GET /routes/stats` would quietly take the describe of a
 * route whose id is `stats`, under its own tier. An identical shape is
 * left to the http source, which refuses duplicates at boot.
 */
function claimPath(ops: OpsService, options: OpsRouteOptions): void {
  const method = (options.method ?? "GET").toUpperCase();
  const segments = options.path.split("/").filter((part) => part !== "");
  const shape = (parts: string[]) =>
    parts.map((part) => (part.startsWith(":") ? ":" : part)).join("/");
  const held = claimed.get(ops) ?? [];
  for (const other of held) {
    if (other.method !== method) continue;
    if (other.segments.length !== segments.length) continue;
    if (shape(other.segments) === shape(segments)) continue;
    const overlaps = segments.every(
      (part, i) =>
        part === other.segments[i] ||
        part.startsWith(":") ||
        other.segments[i]!.startsWith(":"),
    );
    if (overlaps) {
      throw rcError("RC5053", undefined, {
        message: `Ops route "${options.id}": ${method} /ops/${segments.join("/")} overlaps ops route "${other.id}" at /ops/${other.segments.join("/")}, so one would answer requests meant for the other.`,
      });
    }
  }
  held.push({ id: options.id, method, segments });
  claimed.set(ops, held);
}

function register(
  ops: OpsService,
  routes: PluginContext["routes"],
  options: OpsRouteOptions,
  finish: (route: OpsRouteStart) => { build(): RouteDefinition[] },
  door?: OpsRouteDoor,
): boolean {
  const tier = ops.tier(options.tier);
  if (tier === undefined || tier === false) return false;
  claimPath(ops, options);
  const start = startOpsRoute(
    ops.mount,
    tier === true ? undefined : tier,
    options,
    door,
  );
  routes.register(...finish(start).build());
  if (tier !== true) ops.advertiseScope(options.scope);
  return true;
}
