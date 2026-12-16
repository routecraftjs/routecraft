/**
 * The management API's reads as ops routes: route listing, route describe
 * and the health report.
 *
 * Each is an ordinary route on the ops mount, so it runs the whole route
 * chain and admits a caller holding its own capability scope or the
 * introspection tier's. A bad filter throws `RC5059`, which the http door
 * answers as a 400 naming the rule.
 */

import { rcError } from "../../error.ts";
import { principalOf } from "../../exchange.ts";
import type { PluginContext } from "../../kernel/plugin.ts";
import type { ManagementApi } from "./management";
import { opsItem } from "./not-found.ts";
import { projectReport } from "./report.ts";
import { registerOpsRoute } from "./route.ts";
import type { HealthLedger } from "./state.ts";
import type { OpsService } from "./store.ts";
import type { HealthDetailsExposure, OpsRouteQuery } from "./types";

/** `?dispatchable=`, refusing a value that is neither true nor false. */
function dispatchableOf(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw rcError("RC5059", undefined, {
    message: 'The "dispatchable" filter must be "true" or "false".',
  });
}

/** `?limit=` as a number; the pagination module owns its range. */
function limitOf(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (Number.isFinite(value)) return value;
  throw rcError("RC5059", undefined, {
    message: "The page limit must be a positive integer.",
  });
}

function routeQueryOf(query: Readonly<Record<string, string>>): OpsRouteQuery {
  const dispatchable = dispatchableOf(query["dispatchable"]);
  const limit = limitOf(query["limit"]);
  const { id, source, after } = query;
  return {
    ...(dispatchable !== undefined ? { dispatchable } : {}),
    ...(id !== undefined ? { id } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(after !== undefined ? { after } : {}),
  };
}

/**
 * Register `GET /ops/routes`, `GET /ops/routes/{id}` and `GET /ops/health`
 * under the introspection tier.
 *
 * @param ops - The ops service the plugin provides as `OPS`
 * @param routes - The ops plugin's route registry
 * @param api - The management handlers over the running application
 * @param health - The health ledger the probe mount also reads
 * @param details - `health.details`, which gates component details here as on the probe
 * @internal
 */
export function registerManagementReads(
  ops: OpsService,
  routes: PluginContext["routes"],
  api: ManagementApi,
  health: HealthLedger,
  details: HealthDetailsExposure,
): void {
  registerOpsRoute(
    ops,
    routes,
    {
      id: "routecraft.ops.routes.list",
      tier: "introspection",
      scope: "ops:routes:read",
      path: "/routes",
    },
    (route) =>
      route.transform((_body, exchange) =>
        api.listRoutes(
          routeQueryOf(exchange.headers["routecraft.http.query"] ?? {}),
        ),
      ),
  );
  registerOpsRoute(
    ops,
    routes,
    {
      id: "routecraft.ops.routes.describe",
      tier: "introspection",
      scope: "ops:routes:read",
      path: "/routes/:id",
    },
    opsItem("id", (id) => api.describeRoute(id)),
  );
  // Always 200: a read of the report, not a probe. The status that pages is
  // the probe's, on `/health`. The body varies with the credential, so no
  // cache may keep it.
  registerOpsRoute(
    ops,
    routes,
    {
      id: "routecraft.ops.health.read",
      tier: "introspection",
      scope: "ops:health:read",
      path: "/health",
    },
    (route) =>
      route
        .header("routecraft.http.response.headers", () => ({
          "cache-control": "no-store",
        }))
        .transform((_body, exchange) =>
          projectReport(
            health.report("all"),
            details === "always" ||
              (details === "when-authenticated" &&
                principalOf(exchange) !== undefined),
          ),
        ),
  );
}
