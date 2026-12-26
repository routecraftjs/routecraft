import { bindRefusal } from "../kernel/run-refusal.ts";

/**
 * What a door trusts about a throttle refusal: the route whose route-scope
 * gate refused the exchange and how long until a token frees, frozen at the
 * gate and bound to the error.
 *
 * @internal
 */
export interface RaisedRateLimit {
  readonly routeId: string;
  /** The exchange the gate refused. */
  readonly exchangeId: string;
  readonly retryAfterMs: number;
}

/**
 * The `RC5013` errors a route-scope throttle gate raised, each bound to its
 * detail. A step-scope gate binds nothing: it paces an upstream the route
 * calls, so its refusal is the route's failure, not the caller's. The
 * binding is private, so an `RC5013` an adapter raised for an upstream's
 * own rate limit, or one replayed under a new error, never maps to a 429.
 */
const RAISED = new WeakMap<Error, RaisedRateLimit>();

/**
 * Bind a route-scope throttle refusal to the error the gate threw.
 *
 * @internal
 */
export function bindRateLimit(error: Error, detail: RaisedRateLimit): void {
  RAISED.set(error, Object.freeze({ ...detail }));
  bindRefusal(error, {
    routeId: detail.routeId,
    exchangeId: detail.exchangeId,
    by: "gate",
  });
}

/**
 * The detail of an `RC5013` a route-scope throttle gate raised, or
 * `undefined` for any other error.
 *
 * @internal
 */
export function raisedRateLimitOf(error: unknown): RaisedRateLimit | undefined {
  return error instanceof Error ? RAISED.get(error) : undefined;
}
