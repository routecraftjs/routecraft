/**
 * The management API's handlers, with no transport in sight.
 *
 * Every function here takes decoded arguments and returns decoded results.
 * The ops routes (`management-routes.ts`) are the doors that turn a request
 * into these calls and their results into a response. That separation is
 * what lets the console's control API (#494) grow over the same handlers
 * later without protocol rework, and it is why a resource-shaped door did
 * not become a licence to move logic into it.
 */

import type { AdoptedTraceHeaders } from "../../trace-context.ts";
import { HeadersKeys } from "../../exchange";
import type { ExchangeHeaders } from "../../exchange";
import { dropOf } from "../../pipeline/settlement.ts";
import type { Principal } from "../../principal";
import type { Capability } from "../../capabilities";
import type { RouteDefinitionView } from "../../kernel/plugin.ts";
import { getAdapterLabel } from "../../types";
import type { Adapter } from "../../types";
import { isDeferred } from "../../kernel/continuation/deferred";
import {
  renderDirectedJsonSchema,
  ROUTE_SCHEMA_TARGET,
} from "../../shared/standard-schema";
import { decodeCursor, takePage } from "./pagination";
import { compareCodeUnits } from "../../shared/compare";
import type {
  Execution,
  PluginRoutes,
  RouteView,
} from "../../kernel/plugin.ts";
import type {
  OpsDispatchOutcome,
  OpsPage,
  OpsRouteDetail,
  OpsRouteFilter,
  OpsRouteQuery,
  OpsRouteSchemas,
  OpsRouteSummary,
} from "./types";

/**
 * A dispatch refused because of the id the caller named, before any route
 * ran: no route answers to it, or the route has no door a dispatch can use.
 *
 * Returned rather than thrown so a door can never mistake a route's own
 * failure for one. The codes that name these conditions, `RC5004` and
 * `RC5060`, also come out of pipelines (a nested `direct()` to an endpoint
 * nothing answers is the common case), and such a failure is the
 * instance's: it answers 500, and the name of the missing endpoint is not
 * the caller's to read. Everything `dispatch` throws is the route's.
 *
 * @internal
 */
export type OpsDispatchRefusal =
  | { outcome: "refused"; reason: "unknown" }
  | { outcome: "refused"; reason: "not-dispatchable"; message: string };

/** What the management handlers need from a running context. */
export interface ManagementApi {
  listRoutes(query: OpsRouteQuery): OpsPage<OpsRouteSummary>;
  describeRoute(id: string): OpsRouteDetail | undefined;
  dispatch(
    id: string,
    body: unknown,
    principal: Principal | undefined,
    trace?: AdoptedTraceHeaders,
    peerAddress?: string,
  ): Promise<OpsDispatchOutcome | OpsDispatchRefusal>;
}

/** What the management handlers read and drive: routes and execution. */
export interface ManagementHost {
  readonly routes: Pick<PluginRoutes, "list" | "get" | "hooksOf">;
  readonly execution: Pick<Execution, "capabilities" | "deliver">;
}

/**
 * Build the management handlers over a running application.
 *
 * Routes and capabilities are read per call rather than captured, because
 * both change as routes start and stop and a snapshot taken at mount time
 * would describe the instance as it was at boot.
 */
export function createManagementApi(host: ManagementHost): ManagementApi {
  /**
   * The dispatchable set, keyed by raw route id.
   *
   * `direct()` writes the capability registry when it subscribes, and that
   * registration IS the door a dispatch goes through, so dispatchability
   * is observed here rather than inferred from a route's source shape. It
   * also carries the title, description, schemas and tags a route declared,
   * which is what makes this listing useful to a human.
   */
  const capabilityIndex = (): Map<string, Capability> =>
    new Map(
      host.execution.capabilities().map((entry) => [entry.endpoint, entry]),
    );

  /** Only public routes are listed; a hidden one is still described and dispatched by id. */
  const summaries = (): OpsRouteSummary[] => {
    const capabilities = capabilityIndex();
    return host.routes
      .list()
      .filter((route) => (route.definition.visibility ?? "public") === "public")
      .map((route) => summarise(route, capabilities))
      .sort((left, right) => compareCodeUnits(left.id, right.id));
  };

  return {
    listRoutes(query: OpsRouteQuery): OpsPage<OpsRouteSummary> {
      const filter: OpsRouteFilter = {
        ...(query.dispatchable !== undefined
          ? { dispatchable: query.dispatchable }
          : {}),
        ...(query.id !== undefined ? { id: query.id } : {}),
        ...(query.source !== undefined ? { source: query.source } : {}),
      };
      const matched = summaries().filter((route) => matches(route, filter));
      const after =
        query.after === undefined
          ? undefined
          : decodeCursor(query.after, filter);
      const page = takePage(matched, filter, query.limit, after);
      return page.nextCursor === undefined
        ? { items: page.items }
        : { items: page.items, nextCursor: page.nextCursor };
    },

    describeRoute(id: string): OpsRouteDetail | undefined {
      const route = host.routes.get(id);
      return route
        ? detail(route, capabilityIndex(), host.routes.hooksOf)
        : undefined;
    },

    async dispatch(
      id: string,
      body: unknown,
      principal: Principal | undefined,
      trace: AdoptedTraceHeaders = {},
      peerAddress?: string,
    ): Promise<OpsDispatchOutcome | OpsDispatchRefusal> {
      const capabilities = capabilityIndex();
      const route = host.routes.get(id);
      if (!route) {
        return { outcome: "refused", reason: "unknown" };
      }
      if (!capabilities.has(id)) {
        return {
          outcome: "refused",
          reason: "not-dispatchable",
          message: notDispatchable(route),
        };
      }

      // The principal is passed through exactly as the mount's validator
      // minted it, on the header the framework itself uses. There is no
      // synthetic operator identity and no bypass: the full pre-from chain
      // runs, so a downstream .authorize() cannot tell an operator dispatch
      // from any other authenticated caller, which is the entire point.
      // The adopted trace context, when the mount adopted one, joins the
      // exchange to the caller's journey; see `adoptTraceContext`.
      const headers: ExchangeHeaders = {
        ...trace,
        ...(principal === undefined
          ? {}
          : { [HeadersKeys.AUTH_PRINCIPAL]: principal }),
        ...(peerAddress === undefined
          ? {}
          : { [HeadersKeys.PEER_ADDRESS]: peerAddress }),
      } as ExchangeHeaders;

      try {
        const result = await host.execution.deliver(id, body, headers);
        if (isDeferred(result)) {
          return { outcome: "deferred", deferral: result };
        }
        return { outcome: "completed", body: result };
      } catch (error: unknown) {
        // A drop is a terminal outcome, not a fault: a filter said no and
        // there is no response body. Reporting it as a failure would tell
        // an operator to go looking for a broken step.
        const drop = dropOf(error, id);
        if (drop !== undefined) {
          return {
            outcome: "dropped",
            message: (error as Error).message,
            ...(drop.body !== undefined ? { body: drop.body } : {}),
          };
        }
        throw error;
      }
    },
  };
}

/**
 * Why a route that exists cannot take a dispatch, phrased as the remedy.
 *
 * Three refusals behind one absent capability. A route declared
 * `.visibility("internal")` may well have a direct source, so telling its
 * caller to add one would be wrong advice. A route with a direct source and no capability is stopped or
 * disabled, since the capability lives exactly as long as the subscription.
 * Only the rest genuinely lack the door.
 */
function notDispatchable(route: RouteView): string {
  const { id } = route;
  if (route.definition.visibility === "internal") {
    return `Route "${id}" is declared internal (.visibility("internal")) and not dispatchable. It is only composable from another route; dispatch to a boundary route that fronts it instead.`;
  }
  const kinds = sourceKinds(route.definition);
  if (kinds.includes("direct")) {
    return route.enabled
      ? `Route "${id}" has a direct() door but is not running, so nothing answers it. Start the route on that instance before dispatching to it.`
      : `Route "${id}" has a direct() door and is disabled by its .enabled() predicate, so nothing answers it. Enable it before dispatching to it.`;
  }
  return `Route "${id}" has no dispatch door: its sources are ${
    kinds.join(", ") || "(none)"
  }, and only a direct() ingress makes a route id dispatchable. Add .from(direct()) to the route, or dispatch to one that has it.`;
}

/** Source kinds a route declares, in declaration order. */
function sourceKinds(definition: RouteDefinitionView): string[] {
  return definition.sources.map(
    (source) => getAdapterLabel(source as Adapter) ?? "inline",
  );
}

function summarise(
  route: RouteView,
  capabilities: Map<string, Capability>,
): OpsRouteSummary {
  const { definition } = route;
  const capability = capabilities.get(definition.id);
  const discovery = definition.discovery;
  const title = capability?.title ?? discovery?.title;
  const description = capability?.description ?? discovery?.description;
  const tags = capability?.tags ?? discovery?.tags;
  return {
    id: definition.id,
    dispatchable: capabilities.has(definition.id),
    enabled: route.enabled,
    sources: sourceKinds(definition),
    requiresPrincipal: definition.requiresPrincipal === true,
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(tags !== undefined && tags.length > 0 ? { tags: [...tags] } : {}),
  };
}

function detail(
  route: RouteView,
  capabilities: Map<string, Capability>,
  hooksOf: PluginRoutes["hooksOf"],
): OpsRouteDetail {
  const { definition } = route;
  const capability = capabilities.get(definition.id);
  const discovery = definition.discovery;
  const input = renderSchemas(capability?.input ?? discovery?.input, "input");
  const output = renderSchemas(
    capability?.output ?? discovery?.output,
    "output",
  );
  return {
    ...summarise(route, capabilities),
    ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output } : {}),
    hooks: [...hooksOf(definition.id)],
  };
}

/** Render a route's declared schemas to JSON Schema, where they render. */
function renderSchemas(
  schemas: { body?: unknown; headers?: unknown } | undefined,
  direction: "input" | "output",
): OpsRouteSchemas | undefined {
  if (!schemas) return undefined;
  const body = renderDirectedJsonSchema(
    schemas.body,
    direction,
    ROUTE_SCHEMA_TARGET,
  );
  const headers = renderDirectedJsonSchema(
    schemas.headers,
    direction,
    ROUTE_SCHEMA_TARGET,
  );
  if (body === undefined && headers === undefined) return undefined;
  return {
    ...(body !== undefined ? { body } : {}),
    ...(headers !== undefined ? { headers } : {}),
  };
}

function matches(route: OpsRouteSummary, filter: OpsRouteFilter): boolean {
  if (
    filter.dispatchable !== undefined &&
    route.dispatchable !== filter.dispatchable
  ) {
    return false;
  }
  // Exact, not a prefix: a prefix match makes the result set of a cursor
  // hard for a caller to reason about, and an id is a name rather than a
  // search term.
  if (filter.id !== undefined && route.id !== filter.id) return false;
  if (filter.source !== undefined && !route.sources.includes(filter.source)) {
    return false;
  }
  return true;
}
