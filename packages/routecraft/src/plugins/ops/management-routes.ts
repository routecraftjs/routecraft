/**
 * The management API's reads as ops routes: route listing, route describe
 * and the health report.
 *
 * Each is an ordinary route on the ops mount, so it runs the whole route
 * chain and admits a caller holding its own capability scope or the
 * introspection tier's. The wire answers what the management handler
 * answered before, pinned by `test/ops-routes-parity.bun.test.ts`.
 */

import type { PluginContext } from "../../kernel/plugin.ts";
import type { ManagementApi } from "./management";
import { NOT_FOUND } from "./not-found.ts";
import { registerOpsRoute, type OpsRouteStart } from "./route.ts";
import type { OpsService } from "./store.ts";
import type { HealthLedger } from "./state.ts";
import type { OpsRouteQuery } from "./types";

/** A read's answer before it goes on the wire. */
interface Answer {
  readonly status: number;
  readonly body: unknown;
}

const badRequest = (message: string): Answer => ({
  status: 400,
  body: { error: "bad request", message },
});

/**
 * Finish a read route from a function that decides status and body
 * together, so a refusal can never leave with the status of a success.
 */
function answering(
  read: (
    query: Readonly<Record<string, string>>,
    params: Readonly<Record<string, string>>,
  ) => Answer,
): (route: OpsRouteStart) => { build(): ReturnType<OpsRouteStart["build"]> } {
  return (route) =>
    route
      .transform((_body, exchange) =>
        read(
          exchange.headers["routecraft.http.query"] ?? {},
          exchange.headers["routecraft.http.params"] ?? {},
        ),
      )
      .header(
        "routecraft.http.response.status",
        (exchange) => (exchange.body as Answer).status,
      )
      .transform((answer) => (answer as Answer).body);
}

/** Parse `?dispatchable=`, refusing a value that is neither true nor false. */
function readBoolean(raw: string | undefined): boolean | undefined | "invalid" {
  if (raw === undefined) return undefined;
  if (raw === "true") return true;
  if (raw === "false") return false;
  return "invalid";
}

/** Parse `?limit=`, leaving range validation to the pagination module. */
function readLimit(raw: string | undefined): number | undefined | "invalid" {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : "invalid";
}

function listRoutes(
  api: ManagementApi,
  query: Readonly<Record<string, string>>,
): Answer {
  const dispatchable = readBoolean(query["dispatchable"]);
  if (dispatchable === "invalid") {
    return badRequest('The "dispatchable" filter must be "true" or "false".');
  }
  const limit = readLimit(query["limit"]);
  if (limit === "invalid") {
    return badRequest("The page limit must be a positive integer.");
  }
  const { id, source, after } = query;
  const filter: OpsRouteQuery = {
    ...(dispatchable !== undefined ? { dispatchable } : {}),
    ...(id !== undefined ? { id } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(after !== undefined ? { after } : {}),
  };
  // A malformed limit or cursor throws RC5059, which the http door answers
  // as a 400 with its message on a plugin route.
  return { status: 200, body: api.listRoutes(filter) };
}

/**
 * Register `GET /ops/routes`, `GET /ops/routes/{id}` and `GET /ops/health`
 * under the introspection tier.
 *
 * @param ops - The ops service the plugin provides as `OPS`
 * @param routes - The ops plugin's route registry
 * @param api - The management handlers over the running application
 * @param health - The health ledger the probe mount also reads
 * @internal
 */
export function registerManagementReads(
  ops: OpsService,
  routes: PluginContext["routes"],
  api: ManagementApi,
  health: HealthLedger,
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
    answering((query) => listRoutes(api, query)),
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
    answering((_query, params) => {
      const route =
        params["id"] === undefined
          ? undefined
          : api.describeRoute(params["id"]);
      return route === undefined
        ? { status: 404, body: NOT_FOUND }
        : { status: 200, body: route };
    }),
  );
  // Always 200: a read of the report, not a probe. The status that pages is
  // the probe's, on `/health`.
  registerOpsRoute(
    ops,
    routes,
    {
      id: "routecraft.ops.health.read",
      tier: "introspection",
      scope: "ops:health:read",
      path: "/health",
    },
    answering(() => ({ status: 200, body: health.report("all") })),
  );
}
