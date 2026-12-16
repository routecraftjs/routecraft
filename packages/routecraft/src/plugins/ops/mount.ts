/**
 * What the ops mount still answers by hand: the event tail, and the tier's
 * answer for a path no ops route claims. Every other management path is an
 * ops route (`management-routes.ts`).
 */

import { NOT_FOUND } from "./not-found.ts";
import { missingCredentialReason } from "../http/auth";
import {
  insufficientScopeResponse,
  jsonResponse,
  methodNotAllowed,
  missingCredentialResponse,
} from "../http/response";
import { principalExpirySignal } from "../../auth/expiry.ts";
import { anySignal } from "../../shared/abort.ts";
import { sseResponse, type SseEvent } from "../http/sse";
import type { HttpMountContext } from "../server/types";
import type { ManagementApi } from "./management";
import { admitToTier, type TierVerdict } from "./tier";
import type { OpsEventTailItem, OpsTiers } from "./types";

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
}

/** `GET /ops/events`. */
const EVENTS = "/ops/events";

const notFound = (): Response => jsonResponse(NOT_FOUND, { status: 404 });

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

    if (pathname === EVENTS) {
      const verdict = await admitToTier(tiers.events, context);
      if (verdict.kind !== "admit") return refuse(verdict, onRefused, req.url);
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
      const closes = anySignal(req.signal, expiry?.signal, verdict.revoked);
      return sseResponse(tailEvents(api, closes), closes, () => {
        expiry?.cancel();
        release();
      });
    }

    // A caller the tier refuses gets the same answer for an unknown path as
    // for a GET on a real one, rather than a 404 that maps the surface.
    const verdict = await admitToTier(tiers.introspection, context);
    if (verdict.kind !== "admit") return refuse(verdict, onRefused, req.url);
    return notFound();
  };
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
