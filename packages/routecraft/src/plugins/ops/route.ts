import { craft } from "../../builder.ts";
import { http } from "../../adapters/http/index.ts";
import type { HttpMethod } from "../../adapters/http/types.ts";
import { rcError } from "../../error.ts";
import type { PluginContext } from "../../kernel/plugin.ts";
import type { RouteDefinition } from "../../route.ts";
import { OPS, OpsContributions } from "./store.ts";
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
}

/**
 * The start of an ops route: `craft()` with the id, `hidden` visibility, the
 * ops and read-only tags and the tier's authorization applied, and the ops
 * mount as its source.
 */
function startOpsRoute(
  mount: string,
  tierScope: string | undefined,
  options: OpsRouteOptions,
) {
  const method = options.method ?? "GET";
  const tags =
    method === "GET" || method === "HEAD" ? [OPS_TAG, "read-only"] : [OPS_TAG];
  const base = craft().id(options.id).visibility("hidden").tag(tags);
  const gated =
    tierScope === undefined
      ? base
      : base.authorize({ anyScope: [options.scope, tierScope] });
  return gated.from(http({ mount, path: options.path, method }));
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
 * default) and `read-only` for a `GET`, and runs the whole route chain:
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
 * @throws RC5053 when `scope` is not `ops:<area>:<verb>`
 */
export function opsRoute(
  c: Pick<PluginContext, "lookup" | "routes">,
  options: OpsRouteOptions,
  finish: (route: OpsRouteStart) => { build(): RouteDefinition[] },
): boolean {
  if (!OPS_SCOPE.test(options.scope)) {
    throw rcError("RC5053", undefined, {
      message: `Ops route "${options.id}": scope "${options.scope}" must read ops:<area>:<verb>, lowercase, such as "ops:deferrals:read".`,
    });
  }
  const ops = c.lookup(OPS);
  if (ops === undefined) return false;
  const tier = ops.tier(options.tier);
  if (tier === undefined || tier === false) return false;
  const start = startOpsRoute(
    ops.mount,
    tier === true ? undefined : tier,
    options,
  );
  c.routes.register(...finish(start).build());
  if (tier !== true && ops instanceof OpsContributions) {
    ops.advertise(options.scope);
  }
  return true;
}
