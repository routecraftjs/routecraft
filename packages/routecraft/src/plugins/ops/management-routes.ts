/**
 * The management API as ops routes: route listing, route describe, the
 * health report and dispatch.
 *
 * Each is an ordinary route on the ops mount, so it runs the whole route
 * chain and admits a caller holding its own capability scope or its tier's.
 * A bad filter throws `RC5059`, which the http door answers as a 400 naming
 * the rule.
 */

import { isRoutecraftError, rcCodeOf } from "../../brand.ts";
import { rcError } from "../../error.ts";
import { JOINED_HEADER, TRACE_PARENT_HEADER } from "../../journey-headers.ts";
import { callerRefusalOf } from "../../pipeline/caller-refusal.ts";
import { HeadersKeys, principalOf, type Exchange } from "../../exchange.ts";
import type { PluginContext } from "../../kernel/plugin.ts";
import type { ManagementApi, OpsDispatchRefusal } from "./management";
import { NOT_FOUND, opsItem } from "./not-found.ts";
import { projectReport } from "./report.ts";
import { registerOpsRoute } from "./route.ts";
import type { HealthLedger } from "./state.ts";
import type { OpsService } from "./store.ts";
import type {
  HealthDetailsExposure,
  OpsDispatchOutcome,
  OpsRouteQuery,
} from "./types";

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

/** A dispatch's result, or the target's failure that is not the caller's. */
type DispatchResult =
  | OpsDispatchOutcome
  | OpsDispatchRefusal
  | { outcome: "failed"; code: string | undefined };

/**
 * The status a dispatch answers with. A deferral is 202, as the `http()`
 * source answers one; a drop is a complete answer about the dispatch, so
 * 200 with the outcome named.
 */
function dispatchStatus(result: DispatchResult): number {
  if (result.outcome === "failed") return 500;
  if (result.outcome === "refused") {
    return result.reason === "unknown" ? 404 : 409;
  }
  return result.outcome === "deferred" ? 202 : 200;
}

function dispatchBody(result: DispatchResult): unknown {
  if (result.outcome === "failed") {
    return { error: "dispatch failed", code: result.code };
  }
  if (result.outcome !== "refused") return result;
  if (result.reason === "unknown") return NOT_FOUND;
  return {
    error: "not dispatchable",
    code: "RC5060",
    message: result.message,
  };
}

/**
 * The request body read as JSON whatever its content type, as the CLI and a
 * plain `curl -d` both send it; empty is no body.
 */
function jsonBodyOf(raw: Uint8Array | undefined): unknown {
  const text = raw === undefined ? "" : new TextDecoder().decode(raw);
  if (text.length === 0) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw rcError("RC5059", undefined, {
      message: "The request body must be JSON.",
    });
  }
}

/**
 * The trace context the mount adopted for this request, passed on so the
 * dispatched exchange joins the caller's journey as it would through its own
 * door. Nothing when the mount adopted none: the dispatch starts a journey.
 */
function adoptedTraceOf(exchange: Exchange): Record<string, string> {
  const headers = exchange.headers as Readonly<Record<string, unknown>>;
  if (headers[JOINED_HEADER] === undefined) return {};
  const adopted: Record<string, string> = {};
  for (const key of [
    HeadersKeys.CORRELATION_ID,
    HeadersKeys.CAUSATION_ID,
    TRACE_PARENT_HEADER,
    JOINED_HEADER,
  ]) {
    const value = headers[key];
    if (typeof value === "string") adopted[key] = value;
  }
  return adopted;
}

/**
 * Register `POST /ops/routes/{id}/exchanges` under the dispatch tier.
 *
 * The target runs its full route chain with the caller's principal, and the
 * http door answers the target's caller refusals as it would the target's
 * own door. Any other failure of the target is this route's failure, which
 * the door answers with the RC code and no message.
 *
 * @param ops - The ops service the plugin provides as `OPS`
 * @param routes - The ops plugin's route registry
 * @param api - The management handlers over the running application
 * @param credentialConfigured - Whether the ops mount has a validator, so a missing principal is the caller's to fix
 * @internal
 */
export function registerDispatch(
  ops: OpsService,
  routes: PluginContext["routes"],
  api: ManagementApi,
  credentialConfigured: boolean,
): void {
  registerOpsRoute(
    ops,
    routes,
    {
      id: "routecraft.ops.routes.dispatch",
      tier: "dispatch",
      scope: "ops:routes:dispatch",
      path: "/routes/:id/exchanges",
      method: "POST",
      answersFor: "id",
      rawBody: true,
    },
    (route) =>
      route
        .transform(async (_body, exchange) => {
          const id = exchange.headers["routecraft.http.params"]?.["id"] ?? "";
          const principal = principalOf(exchange);
          try {
            return await api.dispatch(
              id,
              jsonBodyOf(exchange.headers["routecraft.http.rawBody"]),
              principal,
              adoptedTraceOf(exchange),
              exchange.headers["routecraft.peer.address"] as string | undefined,
            );
          } catch (error: unknown) {
            // A refusal of the caller goes on to the door, which answers it
            // as the target's own door would; anything else is the target's
            // failure, answered with its code and never its message.
            if (
              !isRoutecraftError(error) ||
              callerRefusalOf(error, {
                routeId: id,
                principal,
                credentialCouldHelp:
                  credentialConfigured && principal === undefined,
              }) !== undefined
            ) {
              throw error;
            }
            return { outcome: "failed", code: rcCodeOf(error) } as const;
          }
        })
        .header("routecraft.http.response.status", (exchange) =>
          dispatchStatus(exchange.body),
        )
        .transform(dispatchBody),
  );
}
