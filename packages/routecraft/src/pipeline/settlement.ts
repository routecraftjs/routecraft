/**
 * How a run ended, for whoever answers its caller. Every door reads a run
 * through here, so none can mistake one ending for another, and a new ending
 * does not compile until every door has an answer for it.
 *
 * @module
 */
import { rcCodeOf } from "../brand.ts";
import { rcError } from "../error.ts";
import {
  endingOf,
  isDeferredRun,
  isDropped,
  routeIdOf,
  type Exchange,
  type ExchangeHeaders,
} from "../exchange.ts";
import { isDeferred, type Deferred } from "../kernel/continuation/deferred.ts";
import { raisedHookRefusalOf } from "../kernel/hooks.ts";
import type { RefusalKind } from "../kernel/outcome.ts";
import { answerOf, refusedRouteOf } from "../kernel/run-refusal.ts";
import {
  callerRefusalOf,
  wireIssues,
  type CallerRefusal,
  type CallerRefusalOrigin,
} from "./caller-refusal.ts";
import { raisedInputValidationOf } from "./validation.ts";

/**
 * How one run of a route ended.
 *
 * `headers` are what a door may read for its answer: the exchange's own for
 * a completed run, and only what the ending carried for the other four, so a
 * status set for a result that never came does not colour them. `body`, on
 * those four, is what the ending prescribed in place of the door's own
 * payload; it never changes which ending it is.
 */
export type RunSettlement =
  | {
      readonly ending: "completed";
      readonly exchange: Exchange;
      readonly body: unknown;
      readonly headers: ExchangeHeaders;
    }
  | {
      readonly ending: "dropped";
      readonly exchange: Exchange;
      /** Why, for operators. Not for the caller. */
      readonly reason: string;
      readonly body?: unknown;
      readonly headers: ExchangeHeaders;
    }
  | {
      readonly ending: "deferred";
      readonly exchange: Exchange;
      readonly acknowledgment: Deferred;
      readonly headers: ExchangeHeaders;
    }
  | {
      readonly ending: "refused";
      readonly error: unknown;
      readonly kind: RefusalKind;
      /** What the door may tell the caller about it. */
      readonly refusal: CallerRefusal;
      readonly body?: unknown;
      readonly headers: ExchangeHeaders;
    }
  | {
      readonly ending: "failed";
      /** For the operator. A door answers with `code` alone. */
      readonly error: unknown;
      readonly code: string | undefined;
      readonly body?: unknown;
      readonly headers: ExchangeHeaders;
    };

/**
 * Wait for a run and say how it ended. Never rejects. What
 * `CraftClient.sendDirect` rejects with reads the same way, so a door
 * that calls a route by name settles that rejection too.
 *
 * @param run - The run a door dispatched: its handler's promise
 * @param origin - The dispatched route, and the principal the door admitted
 */
export async function settlementOf(
  run: Promise<Exchange>,
  origin: CallerRefusalOrigin,
): Promise<RunSettlement> {
  try {
    return settledWith(await run);
  } catch (error) {
    return failedWith(error, origin);
  }
}

/**
 * How a run that produced an exchange ended.
 *
 * @internal
 */
export function settledWith(exchange: Exchange): RunSettlement {
  if (isDropped(exchange)) {
    const { reason = "dropped", answer } = endingOf(exchange) ?? {};
    return {
      ending: "dropped",
      exchange,
      reason,
      ...(answer?.body !== undefined ? { body: answer.body } : {}),
      headers: answer?.headers ?? {},
    };
  }
  const { body } = exchange;
  if (isDeferred(body)) {
    return {
      ending: "deferred",
      exchange,
      acknowledgment: body,
      // A run that completed with a called route's waiting value keeps its own headers.
      headers: isDeferredRun(exchange)
        ? (endingOf(exchange)?.answer?.headers ?? {})
        : exchange.headers,
    };
  }
  return { ending: "completed", exchange, body, headers: exchange.headers };
}

function failedWith(
  error: unknown,
  origin: CallerRefusalOrigin,
): RunSettlement {
  const drop = dropOf(error, origin.routeId);
  if (drop !== undefined) return drop;
  const { body, headers = {} } = answerOf(error, origin.routeId) ?? {};
  const prescribed = { ...(body !== undefined ? { body } : {}), headers };
  const refusal = callerRefusalOf(error, origin);
  return refusal !== undefined
    ? {
        ending: "refused",
        error,
        kind: refusalKindOf(refusal),
        refusal,
        ...prescribed,
      }
    : { ending: "failed", error, code: rcCodeOf(error), ...prescribed };
}

/**
 * The refusal kind behind what a door tells its caller.
 *
 * @internal
 */
export function refusalKindOf(refusal: CallerRefusal): RefusalKind {
  switch (refusal.kind) {
    case "input":
      return "invalid";
    case "unauthenticated":
    case "expired":
      return "unauthenticated";
    case "insufficient_permissions":
    case "insufficient_scope":
      return "forbidden";
    case "rate_limited":
      return "rate_limited";
    case "refused":
      return refusal.as;
  }
}

/**
 * The result of a run a caller asked for by name: `direct()`'s client and
 * `forward()`. A dropped run has none, and handing back its body would echo
 * the caller's own request as if it were the answer.
 *
 * @param called - How the caller named the route, opening the message
 * @throws RC5031 when the run was dropped, carrying what the drop prescribed
 * @internal
 */
export function resultOfCall(exchange: Exchange, called: string): unknown {
  if (!isDropped(exchange)) return exchange.body;
  const error = rcError("RC5031", undefined, {
    message: `${called} dropped the exchange instead of completing it; there is no result.`,
  });
  DROPS.set(error, exchange);
  throw error;
}

/** The dropped exchange behind the error its caller was given. */
const DROPS = new WeakMap<object, Exchange>();

/**
 * How the run of `routeId` ended, when it was dropped and `error` is what its
 * caller was given for that. A route that failed because a route it called
 * was dropped has failed itself.
 *
 * @internal
 */
export function dropOf(
  error: unknown,
  routeId: string,
): Extract<RunSettlement, { ending: "dropped" }> | undefined {
  const exchange = error instanceof Error ? DROPS.get(error) : undefined;
  if (exchange === undefined || routeIdOf(exchange) !== routeId) {
    return undefined;
  }
  const settled = settledWith(exchange);
  return settled.ending === "dropped" ? settled : undefined;
}

/** Which route refused, how, and what it said. */
export interface RouteRefusal {
  readonly routeId: string;
  readonly kind: RefusalKind;
  readonly reason: string;
}

/**
 * Read a refusal of a route you called: with `direct()`, `forward()` or the
 * client. `undefined` for any other error, a failed call included.
 *
 * @example
 * ```ts
 * .error((error) => {
 *   const refused = refusedBy(error);
 *   if (refused?.kind === "not_found") return { customer: null };
 *   throw error;
 * })
 * .enrich(direct("customer-get"))
 * ```
 */
export function refusedBy(error: unknown): RouteRefusal | undefined {
  const byRule = raisedHookRefusalOf(error);
  if (byRule !== undefined) {
    const { routeId, kind, reason } = byRule;
    return { routeId, kind, reason };
  }
  const routeId = refusedRouteOf(error);
  if (routeId === undefined) return undefined;
  const invalid = raisedInputValidationOf(error);
  if (invalid !== undefined) {
    const [issue] = wireIssues(invalid.issues).issues;
    const at = issue?.path !== undefined ? `${issue.path}: ` : "";
    return {
      routeId,
      kind: "invalid",
      reason: `${at}${issue?.message ?? "invalid"}`,
    };
  }
  switch (rcCodeOf(error)) {
    case "RC5013":
      return { routeId, kind: "rate_limited", reason: "Too many requests." };
    case "RC5012":
    case "RC5020":
      return {
        routeId,
        kind: "unauthenticated",
        reason: "A valid sign-in is needed.",
      };
    default:
      return { routeId, kind: "forbidden", reason: "Not permitted." };
  }
}
