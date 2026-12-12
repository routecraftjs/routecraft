/**
 * The management API's HTTP door.
 *
 * The only file in this surface that knows HTTP exists: it turns a request
 * into a call on {@link ManagementApi} and that call's result into a
 * response. Resource-shaped, because dispatching creates an exchange and
 * the exchange is a sub-resource of the route it runs on, which also gives
 * the operations tier somewhere obvious to land later without inventing a
 * second grammar.
 *
 * The shape of the door is not a licence to move logic through it: every
 * decision about what a route IS lives in `management.ts`, and every
 * decision about who may act lives in `tier.ts`.
 */

import { parsePageQuery } from "./pagination.ts";
import { isRoutecraftError, rcCodeOf } from "../../brand";
import { missingCredentialReason } from "../http/auth";
import {
  insufficientScopeResponse,
  jsonResponse,
  methodNotAllowed,
  missingCredentialResponse,
} from "../http/response";
import { callerRefusalResponse } from "../http/caller-refusal.ts";
import { principalExpirySignal } from "../../auth/expiry.ts";
import {
  adoptTraceContext,
  type AdoptedTraceHeaders,
  type TraceContextMode,
} from "../../trace-context.ts";
import { anySignal } from "../../shared/abort.ts";
import { sseResponse, type SseEvent } from "../http/sse";
import type { HttpMountContext } from "../server/types";
import type { ManagementApi } from "./management";
import { admitToTier, type TierVerdict } from "./tier";
import type { OpsEventTailItem, OpsRouteQuery, OpsTiers } from "./types";

export interface ManagementHandlerOptions {
  api: ManagementApi;
  /** Resolved tier values. Unset tiers are disabled. */
  tiers: OpsTiers;
  /**
   * Report a refusal this mount made itself.
   *
   * The ingress emits `auth:success` and `auth:rejected` around the validator,
   * which covers a credential that failed verification. It cannot cover the
   * two refusals decided here: a credential-free caller on a scope-gated tier
   * (the validator answers `absent`, which is neither), and a caller the
   * validator admitted whose principal lacks the scope. Without this, an
   * operator counting rejections to spot probing of the management surface
   * sees nothing for either, and sees `auth:success` for someone who was then
   * refused. The http plugin wires the same parity hook for its own `absent`
   * case.
   */
  onRefused?: (refusal: { reason: string; scheme: string }) => void;
  /**
   * Whether a dispatch request's trace context is adopted; see
   * {@link OpsPluginOptions.traceContext}. Defaults to `"authenticated"`.
   */
  traceContext?: TraceContextMode;
}

/** `GET /ops/routes` and `GET /ops/routes/{id}`. */
const ROUTES_COLLECTION = "/ops/routes";
const ROUTE_DETAIL = /^\/ops\/routes\/([^/]+)$/;
const ROUTE_EXCHANGES = /^\/ops\/routes\/([^/]+)\/exchanges$/;
/** `GET /ops/events`. */
const EVENTS = "/ops/events";
/** `GET /ops/{resource}` and `GET /ops/{resource}/{segment...}` for contributed resources. */
const RESOURCE = /^\/ops\/([^/]+)((?:\/[^/]+)*)$/;

/**
 * Percent-decode a path segment, or `undefined` when the escape is
 * malformed. `decodeURIComponent` throws on input like `%` or `%zz`, which
 * any caller can send; funnelling those into the same 404 as an unknown
 * route keeps a malformed id from reading as a server fault.
 */
function decodeSegment(value: string): string | undefined {
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
}

const notFound = (): Response =>
  jsonResponse({ error: "not found" }, { status: 404 });

/** A HEAD's answer: the status and the type of the body a GET would carry. */
const emptyOk = (): Response =>
  new Response(null, {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

/**
 * The listener is already carrying its full complement of streams.
 *
 * 503 rather than 429: nothing about this caller is wrong, and the condition
 * clears as other streams end, which is what `Retry-After` says. The delay is
 * a hint rather than a promise, since no one can know when a slot frees.
 */
const listenerFull = (): Response =>
  jsonResponse(
    { error: "service unavailable", reason: "streaming_capacity" },
    { status: 503, headers: { "retry-after": "5" } },
  );

/**
 * Turn a refusal into its wire form.
 *
 * A disabled tier answers 404 rather than 403 so an instance discloses
 * nothing about what it could expose, and so the rule is the one an ingress
 * proxy would enforce in front of it. A missing scope is 403 with the
 * RFC 6750 `insufficient_scope` shape, which is what tells a client the
 * identity was fine and the credential was not.
 */
function refuse(
  verdict: Exclude<TierVerdict, { kind: "admit" }>,
  onRefused: ManagementHandlerOptions["onRefused"],
  requestUrl: string,
): Response {
  // A disabled tier is not an auth decision: it answers 404 to everyone, so
  // reporting it as a rejection would count configuration as probing.
  if (verdict.kind === "disabled") return notFound();
  // The ingress already emitted for a verified-and-rejected credential.
  if (verdict.kind === "rejected") return verdict.response;
  if (verdict.kind === "unauthenticated") {
    onRefused?.({
      reason: missingCredentialReason(verdict.scheme),
      scheme: verdict.scheme,
    });
    return missingCredentialResponse(verdict.scheme, requestUrl);
  }
  onRefused?.({ reason: "insufficient_scope", scheme: verdict.scheme });
  return insufficientScopeResponse(verdict.scheme, requestUrl, {
    scope: verdict.missing,
  });
}

/** Parse `?dispatchable=`, refusing a value that is neither true nor false. */
function readBoolean(raw: string | null): boolean | undefined | "invalid" {
  if (raw === null) return undefined;
  if (raw === "true") return true;
  if (raw === "false") return false;
  return "invalid";
}

/** Parse `?limit=`, leaving range validation to the pagination module. */
function readLimit(raw: string | null): number | undefined | "invalid" {
  if (raw === null) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) return "invalid";
  return value;
}

/**
 * Build the `/ops` request handler.
 *
 * Returns `undefined` for any path it does not own, so the ops mount can
 * offer the request to its health surface instead of the two competing over
 * one routing table.
 */
export function createManagementHandler(
  options: ManagementHandlerOptions,
): (req: Request, context: HttpMountContext) => Promise<Response | undefined> {
  const { api, tiers, onRefused } = options;

  return async function handle(
    req: Request,
    context: HttpMountContext,
  ): Promise<Response | undefined> {
    const url = new URL(req.url);
    const { pathname } = url;
    if (!pathname.startsWith("/ops/")) {
      return undefined;
    }

    const detailMatch = ROUTE_DETAIL.exec(pathname);
    const exchangesMatch = ROUTE_EXCHANGES.exec(pathname);

    if (pathname === ROUTES_COLLECTION || detailMatch) {
      const verdict = await admitToTier(tiers.introspection, context);
      if (verdict.kind !== "admit")
        return refuse(verdict, onRefused, context.publicUrl);
      if (req.method !== "GET" && req.method !== "HEAD") {
        return methodNotAllowed("GET, HEAD");
      }
      return pathname === ROUTES_COLLECTION
        ? listRoutes(api, url)
        : describeRoute(api, detailMatch![1]!);
    }

    if (pathname === EVENTS) {
      const verdict = await admitToTier(tiers.events, context);
      if (verdict.kind !== "admit")
        return refuse(verdict, onRefused, context.publicUrl);
      if (req.method !== "GET") {
        return methodNotAllowed("GET");
      }
      // A tail may say nothing for hours, which is exactly what the
      // listener's idle reaper exists to cut. The rest of this mount is
      // ordinary request/response, so the slot is claimed for this request
      // rather than declared for the whole surface.
      const release = context.claimStreamingSlot();
      if (release === undefined) return listenerFull();
      // Admission is checked once, and this tail may outlive the credential
      // that passed it by hours. The rule is the http source's, and it bites
      // hardest here: this is the surface that streams failure events with
      // their messages and stack traces, so it is the last one that should
      // keep serving on lapsed authority. Closing is the whole remedy, since
      // a 401 cannot follow the 200 already on the wire and an EventSource
      // reconnects into ordinary admission.
      // No event and no wire message: the close IS the signal, and inventing
      // an auth:rejected reason for it would put a value outside the bounded
      // vocabulary onto a surface an operator counts refusals from.
      const expiry = principalExpirySignal(verdict.principal, {
        clockToleranceSec: verdict.clockToleranceSec,
      });
      const closes = anySignal(req.signal, expiry?.signal);
      return sseResponse(tailEvents(api, closes), closes, () => {
        expiry?.cancel();
        release();
      });
    }

    if (exchangesMatch) {
      const verdict = await admitToTier(tiers.dispatch, context);
      if (verdict.kind !== "admit")
        return refuse(verdict, onRefused, context.publicUrl);
      if (req.method !== "POST") {
        return methodNotAllowed("POST");
      }
      return dispatchExchange(
        api,
        exchangesMatch[1]!,
        req,
        verdict.principal,
        context,
        onRefused,
        adoptTraceContext(
          {
            traceparent: req.headers.get("traceparent"),
            tracestate: req.headers.get("tracestate"),
          },
          {
            mode: options.traceContext,
            authenticated: verdict.principal !== undefined,
          },
        ),
      );
    }

    const resourceMatch = RESOURCE.exec(pathname);
    if (resourceMatch) {
      const name = decodeSegment(resourceMatch[1]!);
      const resource = name === undefined ? undefined : api.resource(name);
      // An unknown resource and a disabled tier answer alike, on purpose:
      // the tier check comes first so an unconfigured instance discloses
      // neither which resources exist nor that the surface does.
      const verdict = await admitToTier(tiers.introspection, context);
      if (verdict.kind !== "admit")
        return refuse(verdict, onRefused, context.publicUrl);
      if (resource === undefined) return notFound();
      if (req.method !== "GET" && req.method !== "HEAD") {
        return methodNotAllowed("GET, HEAD");
      }
      const rest = resourceMatch[2]!.split("/").filter((s) => s.length > 0);
      const segments: string[] = [];
      for (const raw of rest) {
        const segment = decodeSegment(raw);
        if (segment === undefined) return notFound();
        segments.push(segment);
      }
      try {
        if (segments.length === 0) {
          const query = Object.fromEntries(url.searchParams.entries());
          // A HEAD carries no body, and a contributed listing costs the
          // contributor a read per item; the route listing it mirrors
          // is a scan, so this is where the cost would be new. The page
          // limit is still checked, so a malformed one is 400 on HEAD as
          // on GET; a cursor is the contributor's to decode against its
          // own scope, and HEAD does not ask it to.
          if (req.method === "HEAD") {
            parsePageQuery(query);
            return emptyOk();
          }
          return jsonResponse(await resource.list(query), { status: 200 });
        }
        const item = await resource.describe(segments);
        return item === undefined
          ? notFound()
          : jsonResponse(item, { status: 200 });
      } catch (error: unknown) {
        // A malformed limit or cursor is the caller's; anything else is
        // the contributor's and reaches the wire as a code, never a
        // message, as the dispatch surface does.
        const code = rcCodeOf(error);
        if (code === "RC5059") return badRequest((error as Error).message);
        return jsonResponse(
          { error: "resource failed", resource: name, code },
          { status: 500 },
        );
      }
    }

    return notFound();
  };
}

function listRoutes(api: ManagementApi, url: URL): Response {
  const dispatchable = readBoolean(url.searchParams.get("dispatchable"));
  if (dispatchable === "invalid") {
    return badRequest('The "dispatchable" filter must be "true" or "false".');
  }
  const limit = readLimit(url.searchParams.get("limit"));
  if (limit === "invalid") {
    return badRequest("The page limit must be a positive integer.");
  }
  const id = url.searchParams.get("id");
  const source = url.searchParams.get("source");
  const after = url.searchParams.get("after");

  const query: OpsRouteQuery = {
    ...(dispatchable !== undefined ? { dispatchable } : {}),
    ...(id !== null ? { id } : {}),
    ...(source !== null ? { source } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(after !== null ? { after } : {}),
  };

  try {
    return jsonResponse(api.listRoutes(query), { status: 200 });
  } catch (error: unknown) {
    // A malformed limit or cursor is the caller's, and its message names
    // the way out; anything else is ours and must not be echoed.
    if (rcCodeOf(error) === "RC5059") {
      return badRequest((error as Error).message);
    }
    throw error;
  }
}

function describeRoute(api: ManagementApi, rawId: string): Response {
  const id = decodeSegment(rawId);
  if (id === undefined) return notFound();
  const route = api.describeRoute(id);
  return route === undefined
    ? notFound()
    : jsonResponse(route, { status: 200 });
}

/**
 * What this door answers a route that needed an identity the request went
 * without, when a credential could have supplied one: an open tier admits a
 * credential-free caller, and one whose credential failed, as anonymous.
 * `undefined` when the mount has no validator or the caller was admitted
 * with a principal, since no credential would then change the outcome.
 *
 * `authenticate` is memoized per request and admission has already called
 * it wherever a validator is in scope, so this reads the verdict rather
 * than verifying a second time. A failed credential gets the canonical
 * rejection the ingress already reported; a missing one gets the same 401
 * and `auth:rejected` a scope-gated tier gives it.
 */
async function unauthenticatedAnswer(
  context: HttpMountContext,
  requestUrl: string,
  onRefused: ManagementHandlerOptions["onRefused"],
): Promise<(() => Response) | undefined> {
  if (!context.auth.configured) return undefined;
  const result = await context.authenticate();
  if (result === undefined || result.kind === "admit") return undefined;
  if (result.kind === "reject") return () => result.response.clone();
  return () => {
    onRefused?.({
      reason: missingCredentialReason(result.scheme),
      scheme: result.scheme,
    });
    return missingCredentialResponse(result.scheme, requestUrl);
  };
}

async function dispatchExchange(
  api: ManagementApi,
  rawId: string,
  req: Request,
  principal: Parameters<ManagementApi["dispatch"]>[2],
  context: HttpMountContext,
  onRefused: ManagementHandlerOptions["onRefused"],
  trace: AdoptedTraceHeaders,
): Promise<Response> {
  const id = decodeSegment(rawId);
  if (id === undefined) return notFound();

  let body: unknown;
  try {
    const text = await req.text();
    body = text.length === 0 ? undefined : JSON.parse(text);
  } catch {
    return badRequest("The request body must be JSON.");
  }

  let outcome: Awaited<ReturnType<ManagementApi["dispatch"]>>;
  try {
    outcome = await api.dispatch(id, body, principal, trace);
  } catch (error: unknown) {
    if (!isRoutecraftError(error)) throw error;
    const code = rcCodeOf(error);
    const refused = callerRefusalResponse(error, {
      routeId: id,
      requestUrl: context.publicUrl,
      principal,
      unauthenticated: await unauthenticatedAnswer(
        context,
        context.publicUrl,
        onRefused,
      ),
    });
    if (refused !== undefined) return refused;
    // The code crosses the wire and the message does not. A route failure is
    // whatever its steps threw, and `rcError` messages routinely interpolate
    // the cause: adapter failures carry hostnames, file paths and upstream
    // response text. On an open dispatch tier that is reconnaissance for
    // anyone who can reach the port, and it would contradict the health
    // surface's rule that no response body carries an error message. That
    // rule governs dispatch and health; the event tail is a separately
    // scope-gated observation surface and does carry messages, on purpose,
    // because a failure event without one is not diagnostic. The code
    // is enough to tell one kind of failure from another; the message is in
    // the logs, where the error policy already routes it.
    //
    // `RC5002` stays here on purpose. It is not only the caller's input: the
    // same code covers `.output()` validation, a mid-pipeline `.validate()`
    // and an empty aggregation, which are the instance's faults and would be
    // misattributed by a 400. An `RC5004` or `RC5060` reaches this line only
    // from the route's pipeline: the dispatch's own refusals arrive as values.
    return jsonResponse({ error: "dispatch failed", code }, { status: 500 });
  }

  if (outcome.outcome === "refused") {
    if (outcome.reason === "unknown") return notFound();
    return jsonResponse(
      {
        error: "not dispatchable",
        code: "RC5060",
        message: outcome.message,
      },
      { status: 409 },
    );
  }
  if (outcome.outcome === "deferred") {
    // 202 for a deferral, the same answer the http() source gives: the work
    // was accepted and is not finished, and the acknowledgment carries
    // what is needed to finish it.
    return jsonResponse(outcome, { status: 202 });
  }
  // A drop is a terminal outcome the request delivered successfully, so
  // it is 200 with the outcome named rather than an error status: the
  // caller asked for a dispatch and got a complete answer about one.
  return jsonResponse(outcome, { status: 200 });
}

function badRequest(message: string): Response {
  return jsonResponse({ error: "bad request", message }, { status: 400 });
}

/**
 * Map the tail's items onto the wire.
 *
 * The bus event name rides the SSE `event` field so a client can subscribe
 * to one kind, and repeats inside `data` because a reader consuming the
 * body with `fetch` rather than `EventSource` sees the payload and not the
 * fields. The tail's own signals are not bus events and do not borrow a
 * bus name: a drop is named for what it is, and a heartbeat is the spec's
 * comment, which every client already ignores.
 */
async function* tailEvents(
  api: ManagementApi,
  signal: AbortSignal,
): AsyncIterable<SseEvent | string> {
  for await (const item of api.tailEvents(signal)) {
    yield frameOf(item);
  }
}

function frameOf(item: OpsEventTailItem): SseEvent | string {
  if (item.kind === "heartbeat") return ": keep-alive\n\n";
  if (item.kind === "dropped") {
    return { event: "ops:events:dropped", data: { count: item.count } };
  }
  // Already rendered at emission, so it passes through untouched: sending it
  // back through the serialiser would escape it a second time and hand the
  // reader a JSON string where it expects an object.
  return { event: item.name, data: item.data };
}
