/**
 * The management API as ops routes: route listing, route describe, the
 * health report, dispatch and the event tail.
 *
 * Each is an ordinary route on the ops mount, so it runs the whole route
 * chain and admits a caller holding its own capability scope or its tier's.
 * A bad filter throws `RC5059`, which the http door answers as a 400 naming
 * the rule.
 */

import { rcCodeOf } from "../../brand.ts";
import { rcError } from "../../error.ts";
import { callerRefusalOf } from "../../pipeline/caller-refusal.ts";
import { HeadersKeys, principalOf, type Exchange } from "../../exchange.ts";
import type {
  HttpRespondContext,
  HttpResponseDescriptor,
} from "../../adapters/http/types.ts";
import {
  adoptedTraceOf,
  type AdoptedTraceHeaders,
} from "../../trace-context.ts";
import type { PluginContext } from "../../kernel/plugin.ts";
import type { ManagementApi, OpsDispatchRefusal } from "./management";
import type { EventTail } from "./event-tail.ts";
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

/**
 * The header the dispatch route leaves its result on for its responder. The
 * ops plugin declares it secret, so no snapshot of the dispatch route's
 * exchange carries a deferral's resume token or the target's refusal.
 *
 * @internal
 */
export const DISPATCH_RESULT_HEADER = "routecraft.ops.dispatch.result";

/**
 * A dispatch's result: the target's outcome, the dispatch's own refusal of
 * the id, the target's failure that is not the caller's, or the target's
 * refusal of the caller, carried for the door to answer.
 */
type DispatchResult =
  | OpsDispatchOutcome
  | OpsDispatchRefusal
  | { outcome: "failed"; code: string | undefined }
  | { outcome: "bad-request"; message: string }
  | { outcome: "caller-refused"; error: unknown };

/**
 * The status a dispatch answers with. A deferral is 202, as the `http()`
 * source answers one; a drop is a complete answer about the dispatch, so
 * 200 with the outcome named.
 */
function dispatchStatus(
  result: Exclude<DispatchResult, { outcome: "caller-refused" }>,
): number {
  if (result.outcome === "failed") return 500;
  if (result.outcome === "bad-request") return 400;
  if (result.outcome === "refused") {
    return result.reason === "unknown" ? 404 : 409;
  }
  return result.outcome === "deferred" ? 202 : 200;
}

function dispatchBody(
  result: Exclude<DispatchResult, { outcome: "caller-refused" }>,
): unknown {
  if (result.outcome === "failed") {
    return { error: "dispatch failed", code: result.code };
  }
  if (result.outcome === "bad-request") {
    return { error: "bad request", message: result.message };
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
 * Answers the dispatch from its finished exchange. The target's refusal of
 * the caller is thrown to the door, which answers it as the target's own
 * door would; the dispatch route's exchange itself completed.
 */
async function respondWithDispatch({
  finished,
}: HttpRespondContext): Promise<HttpResponseDescriptor> {
  const result = (await finished).headers[DISPATCH_RESULT_HEADER] as
    DispatchResult | undefined;
  // A plugin hook that ends the dispatch route's exchange early skips the step that sets it.
  if (result === undefined) {
    return { status: 500, body: { error: "dispatch failed" } };
  }
  if (result.outcome === "caller-refused") throw result.error;
  return { status: dispatchStatus(result), body: dispatchBody(result) };
}

/**
 * The request body read as JSON whatever its content type, as the CLI and a
 * plain `curl -d` both send it; empty is no body, and text that is not JSON
 * is `undefined`.
 */
function jsonBodyOf(
  raw: Uint8Array | undefined,
): { body: unknown } | undefined {
  const text = raw === undefined ? "" : new TextDecoder().decode(raw);
  if (text.length === 0) return { body: undefined };
  try {
    return { body: JSON.parse(text) };
  } catch {
    return undefined;
  }
}

/**
 * The journey the dispatched exchange joins: the caller's when the door
 * adopted it, else the dispatch route's own, caused by its exchange.
 */
function journeyOf(exchange: Exchange): AdoptedTraceHeaders {
  const adopted = adoptedTraceOf(exchange.headers);
  if (Object.keys(adopted).length > 0) return adopted;
  return {
    [HeadersKeys.CORRELATION_ID]: exchange.headers[
      HeadersKeys.CORRELATION_ID
    ] as string,
    [HeadersKeys.CAUSATION_ID]: exchange.id,
  };
}

async function dispatchResultOf(
  exchange: Exchange,
  api: ManagementApi,
  credentialConfigured: boolean,
): Promise<DispatchResult> {
  const id = exchange.headers["routecraft.http.params"]?.["id"] ?? "";
  const principal = principalOf(exchange);
  const parsed = jsonBodyOf(exchange.headers["routecraft.http.rawBody"]);
  if (parsed === undefined) {
    return {
      outcome: "bad-request",
      message: "request body is not valid JSON",
    };
  }
  try {
    return await api.dispatch(
      id,
      parsed.body,
      principal,
      journeyOf(exchange),
      exchange.headers[HeadersKeys.PEER_ADDRESS],
    );
  } catch (error: unknown) {
    const refusal = callerRefusalOf(error, {
      routeId: id,
      principal,
      credentialCouldHelp: credentialConfigured && principal === undefined,
    });
    return refusal === undefined
      ? { outcome: "failed", code: rcCodeOf(error) }
      : { outcome: "caller-refused", error };
  }
}

/**
 * Register `POST /ops/routes/{id}/exchanges` under the dispatch tier.
 *
 * The target runs its full route chain with the caller's principal, and the
 * http door answers the target's refusals of the caller as the target's own
 * door would. Any other failure of the target is answered with its RC code
 * and never its message. Either way the dispatch route's own exchange
 * completes: the target's failure is the target's, logged at its boundary.
 *
 * `credentialConfigured` says whether the ops mount has a validator, so a
 * missing principal is the caller's to fix; the door decides the same from
 * the mount's optional identity, and the two must agree.
 *
 * @internal
 */
export function registerDispatch(
  ops: OpsService,
  routes: PluginContext["routes"],
  api: ManagementApi,
  options: { credentialConfigured: boolean },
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
    },
    (route) =>
      route
        .header(DISPATCH_RESULT_HEADER, (exchange) =>
          dispatchResultOf(exchange, api, options.credentialConfigured),
        )
        .transform((_body, exchange) => ({
          outcome: (exchange.headers[DISPATCH_RESULT_HEADER] as DispatchResult)
            .outcome,
        })),
    { answersFor: "id", rawBody: true, respond: respondWithDispatch },
  );
}

/**
 * Register `GET /ops/events` under the events tier: the context event bus
 * tailed as Server-Sent Events.
 *
 * `Last-Event-ID` resumes a reconnecting `EventSource`; `?lastEventId=` is
 * the same for a client that reconnects by hand, and the header wins when
 * both are sent. `?route=` repeats, so it is read from the URL rather than
 * from the parsed query, which keeps one value per name. A filter narrows
 * what the caller sees; it is not authorization, which the tier decides.
 *
 * @param ops - The ops service the plugin provides as `OPS`
 * @param routes - The ops plugin's route registry
 * @param tail - The replay ring every tail reads
 * @internal
 */
export function registerEventTail(
  ops: OpsService,
  routes: PluginContext["routes"],
  tail: EventTail,
): void {
  registerOpsRoute(
    ops,
    routes,
    {
      id: "routecraft.ops.events.tail",
      tier: "events",
      scope: "ops:events:read",
      path: "/events",
    },
    (route) =>
      route.transform((_body, exchange) => {
        const { headers } = exchange;
        const url = new URL(headers["routecraft.http.url"] ?? "http://ops/");
        return tail.open({
          lastEventId:
            headers["routecraft.http.rawHeaders"]?.["last-event-id"] ??
            headers["routecraft.http.query"]?.["lastEventId"],
          routes: url.searchParams.getAll("route"),
        });
      }),
  );
}
