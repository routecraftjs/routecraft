import {
  type Exchange,
  getExchangeContext,
  getExchangeRoute,
  HeadersKeys,
  type OperationType,
} from "../exchange.ts";
import type { CraftContext } from "../context.ts";
import type { Route } from "../route.ts";

/** What a step-scope wrapper is, for the scope and the run it builds. */
export interface WrappingStep {
  readonly label?: string;
  readonly operation: OperationType;
}

/** What an exchange's events are emitted with, read off the exchange. */
export interface OperationEventScope {
  readonly route: Route | undefined;
  readonly context: CraftContext | undefined;
  readonly routeId: string;
  readonly correlationId: string;
}

/**
 * The bindings every operation needs to emit events about an exchange.
 *
 * Returned for DESTRUCTURING rather than as a ready-made `shouldEmit`
 * flag on purpose: the caller keeps its own
 * `const shouldEmit = route && context && routeId`, which lets
 * TypeScript's aliased-condition narrowing prove `context` is defined
 * inside the emit guard. A boolean returned from here would not narrow
 * the separately-returned `context`, forcing every call site to
 * re-assert it.
 *
 * @param exchange Live exchange whose internals carry the route / context.
 * @returns The scope bindings. `route` / `context` are `undefined` when the
 *   exchange has no attached route (e.g. a step run in isolation), so the
 *   caller's `shouldEmit` is falsy and no events fire. `routeId` falls back
 *   to the `routecraft.route` header (always populated by the
 *   `DefaultExchange` constructor) so flow-control operations that emit
 *   with only a context binding still carry a stable id.
 * @internal
 */
export function operationEventScope(exchange: Exchange): OperationEventScope {
  const route = getExchangeRoute(exchange);
  return {
    route,
    context: getExchangeContext(exchange),
    routeId:
      route?.definition.id ??
      (exchange.headers[HeadersKeys.ROUTE_ID] as string),
    correlationId: exchange.headers[HeadersKeys.CORRELATION_ID] as string,
  };
}

/**
 * {@link operationEventScope} plus the display label a step-scope wrapper
 * (`.delay()`, `.timeout()`, `.retry()`, `.throttle()`, `.cache()`)
 * reports its events under.
 *
 * @param exchange Live exchange whose internals carry the route / context.
 * @param step The wrapper step; `label` and `operation` form the label.
 * @internal
 */
export function wrapperEventScope(
  exchange: Exchange,
  step: WrappingStep,
): OperationEventScope & { readonly stepLabel: string } {
  return {
    ...operationEventScope(exchange),
    stepLabel: step.label ?? String(step.operation),
  };
}
