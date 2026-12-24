/**
 * Turning ledger state into HTTP responses.
 *
 * The routing table is deliberately tiny and fully enumerated: seven paths,
 * everything else 404. Keeping it here rather than in the plugin leaves the
 * plugin as wiring and makes the response contract unit-testable without
 * binding a port.
 */

import { NOT_FOUND } from "./not-found.ts";
import { jsonResponse } from "../http/response";
import type { HttpMountContext } from "../server/types";
import type { HealthLedger } from "./state";
import type {
  HealthComponent,
  HealthDetailsExposure,
  HealthReport,
  LivenessReport,
  RouteHealthReport,
} from "./types";

export interface HealthHandlerOptions {
  state: HealthLedger;
  /** Exposure of per-component `details`. */
  details: HealthDetailsExposure;
  /** Process uptime in seconds, injectable for tests. */
  uptime: () => number;
}

/**
 * Whether `details` maps are served on this request.
 *
 * `when-authenticated` resolves the caller's credential through the mount's
 * effective validator, read off the mount context's resolved facts so this
 * gate and `authenticate()` can never disagree about what "has a validator"
 * means. With no validator in scope it fails closed: writing the mode
 * explicitly with nothing to gate on is refused at boot by the plugin, so
 * the unauthenticated-serving path here is only ever the unwritten default,
 * and a default must not leak app-supplied diagnostics to an anonymous
 * caller. Verification runs only in that one mode, so a probe against an
 * open surface never pays for it.
 */
async function servesDetails(
  exposure: HealthDetailsExposure,
  context: HttpMountContext,
): Promise<boolean> {
  if (exposure === "never") return false;
  if (exposure === "always") return true;
  if (!context.auth.configured) return false;
  const result = await context.authenticate({ probe: true });
  return result?.kind === "admit";
}

/** Strip `details` from a component when the exposure gate is closed. */
function project(
  component: HealthComponent,
  withDetails: boolean,
): HealthComponent {
  if (withDetails) return component;
  return component.details === undefined
    ? component
    : {
        status: component.status,
        domain: component.domain,
        ...(component.ageMs !== undefined ? { ageMs: component.ageMs } : {}),
      };
}

/** Strip `details` from every component of a map. */
function projectMap(
  components: Record<string, HealthComponent>,
  withDetails: boolean,
): Record<string, HealthComponent> {
  if (withDetails) return components;
  return Object.fromEntries(
    Object.entries(components).map(([key, value]) => [
      key,
      project(value, false),
    ]),
  );
}

/** Strip `details` from every component of a report. @internal */
export function projectReport(
  report: HealthReport,
  withDetails: boolean,
): HealthReport {
  if (withDetails) return report;
  return {
    view: report.view,
    status: report.status,
    context: project(report.context, false),
    indicators: projectMap(report.indicators, false),
  };
}

/**
 * Percent-decode a path segment, or `undefined` when the escape is malformed.
 *
 * `decodeURIComponent` throws `URIError` on input like `%` or `%zz`, which any
 * caller can send. Returning `undefined` funnels those into the same 404 as an
 * unknown component.
 */
function decodeSegment(value: string): string | undefined {
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
}

/** Resolve a per-component path to its component, or `undefined` if unknown. */
function resolveComponent(
  state: HealthLedger,
  pathname: string,
): HealthComponent | undefined {
  const routeId = /^\/health\/routes\/([^/]+)$/.exec(pathname)?.[1];
  if (routeId !== undefined) {
    const decoded = decodeSegment(routeId);
    return decoded === undefined ? undefined : state.routeComponentOf(decoded);
  }

  const indicator = /^\/health\/indicators\/([^/]+)$/.exec(pathname)?.[1];
  if (indicator !== undefined) {
    const decoded = decodeSegment(indicator);
    return decoded === undefined
      ? undefined
      : state.indicatorComponentOf(decoded);
  }

  return undefined;
}

/**
 * Build the ops request handler.
 *
 * Three signals, separated by what acting on each one does. The layout follows
 * MicroProfile Health (`/health`, `/health/live`, `/health/ready`, as
 * implemented by Quarkus, Helidon and Open Liberty) with Actuator's
 * per-component drill-down beneath the aggregate:
 *
 * - `GET /health`: operational health. The body lists the context and the
 *   indicators, and `status` also counts every route, whatever its domain.
 *   What an uptime monitor pages on. Never influences routing.
 * - `GET /health/live`: liveness. 200 while the process is up, and nothing
 *   else ever. Docker's HEALTHCHECK probes this, so no component may reach it:
 *   a third party going down would otherwise restart every replica in a loop.
 * - `GET /health/ready`: readiness. Whether this instance can serve right now,
 *   which is mostly its own lifecycle plus any instance-domain component.
 *   Consumed by reverse proxies and orchestrators.
 * - `GET /ready`: the readiness body again, at the path the http plugin's
 *   built-in would answer, so a proxy configured for either finds it.
 * - `GET /health/routes`: every route's component, the drill-down the
 *   aggregate leaves out. Always 200.
 * - `GET /health/routes/<id>` and `GET /health/indicators/<name>`: one
 *   component with its own status code, for drill-down and targeted monitors.
 *   The `routes/` and `indicators/` prefixes keep component names from
 *   colliding with `live` and `ready` in the same path namespace.
 */
export function createHealthHandler(
  options: HealthHandlerOptions,
): (req: Request, context: HttpMountContext) => Promise<Response> {
  const { state, details, uptime } = options;

  return async function handle(
    req: Request,
    context: HttpMountContext,
  ): Promise<Response> {
    const { pathname } = new URL(req.url);

    const known =
      pathname === "/health" ||
      pathname === "/health/live" ||
      pathname === "/health/ready" ||
      pathname === "/ready" ||
      pathname === "/health/routes" ||
      pathname.startsWith("/health/routes/") ||
      pathname.startsWith("/health/indicators/");

    if (!known) {
      return jsonResponse(NOT_FOUND, { status: 404 });
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      return new Response(null, {
        status: 405,
        headers: { Allow: "GET, HEAD" },
      });
    }

    if (pathname === "/health/live") {
      const body: LivenessReport = { status: "up", uptime: uptime() };
      return jsonResponse(body, { status: 200 });
    }

    if (pathname === "/health/routes") {
      const body: RouteHealthReport = {
        routes: projectMap(
          state.routeComponents(),
          await servesDetails(details, context),
        ),
      };
      return jsonResponse(body, { status: 200 });
    }

    if (
      pathname === "/health" ||
      pathname === "/health/ready" ||
      pathname === "/ready"
    ) {
      const withDetails = await servesDetails(details, context);
      const report = state.report(pathname === "/health" ? "all" : "readiness");
      return jsonResponse(projectReport(report, withDetails), {
        status: report.status === "down" ? 503 : 200,
      });
    }

    // Resolved before the gate: an unknown component answers 404 either way,
    // so verifying a credential first would be work whose outcome cannot
    // change the response.
    const component = resolveComponent(state, pathname);
    if (!component) return jsonResponse(NOT_FOUND, { status: 404 });
    const withDetails = await servesDetails(details, context);
    return jsonResponse(project(component, withDetails), {
      status: component.status === "down" ? 503 : 200,
    });
  };
}
