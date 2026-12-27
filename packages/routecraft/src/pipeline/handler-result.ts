import { engineOwnedHeaderSuggestion } from "../engine-headers.ts";
import { rcError } from "../error.ts";
import {
  DefaultExchange,
  emitExchangeDropped,
  markDropped,
  routeIdOf,
  setEnding,
  type Exchange,
} from "../exchange.ts";
import { refusalError, STEP_REFUSAL_SLOT } from "../kernel/hooks.ts";
import {
  isOutcome,
  prescribedBy,
  type Outcome,
  type OutcomeDrop,
  type Refusal,
  type RefusalAnswer,
} from "../kernel/outcome.ts";
import { ownRefusalOf } from "../kernel/run-refusal.ts";
import type { CraftContext } from "../context.ts";
import type { Route } from "../route.ts";
import type { ErrorHandlerScope } from "../types.ts";

/**
 * Whether a handler's result leaves the error to the next one: it returned
 * nothing, or it returned a value for a failed `.input()`, `.authorize()` or
 * route-level `.throttle()`. Those gates guard the steps that make a value
 * true, so a catch-all handler written for step failures must not turn a
 * rejected caller into a success. An ending is still an answer to a gate.
 *
 * @internal
 */
export function passesOn(
  result: unknown,
  error: unknown,
  exchange: Exchange,
): boolean {
  if (result === undefined) return true;
  if (isOutcome(result) && result.outcome !== "value") return false;
  if (ownRefusalOf(error, exchange.id) !== "gate") return false;
  exchange.logger.warn(
    { err: error },
    "An error handler returned a value for a caller the route refused. A value cannot replace .input(), .authorize() or .throttle(), so the refusal stands. Return outcome.refuse, drop, defer or fail to answer it.",
  );
  return true;
}

/**
 * The exchange a returned value goes on with: the plain value as its body, or
 * the body and headers of an `outcome.value()`.
 *
 * @throws RC5003 when the headers name one the engine owns
 * @internal
 */
export function goOnWith(exchange: Exchange, result: unknown): Exchange {
  if (!isOutcome(result) || result.outcome !== "value") {
    return DefaultExchange.rewrap(exchange, { body: result });
  }
  const { body, headers } = result;
  for (const key of Object.keys(headers ?? {})) {
    const suggestion = engineOwnedHeaderSuggestion(key);
    if (suggestion !== undefined) {
      throw rcError("RC5003", undefined, {
        message: `outcome.value() cannot set "${key}": this header is framework-owned and maintained by the engine.`,
        suggestion,
      });
    }
  }
  return DefaultExchange.rewrap(exchange, {
    body,
    ...(headers !== undefined
      ? { headers: { ...exchange.headers, ...headers } }
      : {}),
  });
}

/**
 * The refusal an error handler answered a failure with, bound to this run.
 * The failure it heard is kept as the cause, for the operator.
 *
 * @param by - `error` for an `.error()` handler, the hook's id for an error hook
 * @internal
 */
export function handlerRefusal(
  exchange: Exchange,
  refusal: Refusal | RefusalAnswer,
  heard: unknown,
  by: string,
  failedOperation: string,
): Error {
  return refusalError(
    {
      origin: by === "error" ? "step" : "hook",
      hook: by,
      slot: by === "error" ? STEP_REFUSAL_SLOT : "error",
      routeId: routeIdOf(exchange),
      kind: refusal.kind,
      reason: refusal.reason,
    },
    `The failure of "${failedOperation}" was answered with a refusal (${refusal.kind}): ${refusal.reason}`,
    exchange.id,
    { answer: refusal, cause: heard },
  );
}

/** What a handler answered, for the events that report it. */
export interface HandlerAnswer {
  readonly context: CraftContext;
  readonly routeId: string;
  readonly exchange: Exchange;
  /** The error the handler was asked about. */
  readonly originalError: unknown;
  /** Label of the operation that failed. */
  readonly failedOperation: string;
  readonly correlationId: string;
  readonly scope: ErrorHandlerScope;
  readonly stepLabel?: string;
}

/** What every `route:error-handler:*` event says about the failure. */
export function handlerEvent(asked: HandlerAnswer) {
  return {
    routeId: asked.routeId,
    exchangeId: asked.exchange.id,
    correlationId: asked.correlationId,
    originalError: asked.originalError,
    failedOperation: asked.failedOperation,
    scope: asked.scope,
    ...(asked.stepLabel !== undefined ? { stepLabel: asked.stepLabel } : {}),
  };
}

/**
 * Report that a handler answered the failure, whatever it answered.
 *
 * @internal
 */
export function reportAnswered(
  answer: HandlerAnswer,
  outcome: Outcome["outcome"],
  exchangeId = answer.exchange.id,
): void {
  const { context, scope } = answer;
  context.emit("route:error-handler:recovered", {
    ...handlerEvent(answer),
    exchangeId,
    recoveryStrategy:
      scope === "slot" ? "error-slot-hook" : `${scope}-error-handler`,
    outcome,
  });
}

/**
 * Drop the exchange because a handler answered `outcome.drop()`: one
 * implementation, so a drop means the same at every scope.
 *
 * Marked before the events, so a subscriber already reads
 * `isDropped(exchange)` as true.
 *
 * @param route - The owning route at route and slot scope, where
 *   `route:error:caught` reports it; a step recovering is not the route
 *   catching a failure
 * @param run - The run the drop ends; the exchange the handler was asked
 *   about unless given
 * @internal
 */
export function dropForHandler(
  answer: HandlerAnswer,
  drop: OutcomeDrop,
  route?: Route,
  run: Exchange = answer.exchange,
): void {
  const { context, routeId, exchange, originalError, correlationId } = answer;
  const prescribed = prescribedBy(drop);
  markDropped(exchange);
  // The door reads the answer off the run's result, which `run` need not be.
  setEnding(exchange, {
    reason: drop.reason,
    ...(prescribed !== undefined ? { answer: prescribed } : {}),
  });
  if (route) {
    context.emit(
      "route:error:caught",
      { routeId, error: originalError, route, exchangeId: exchange.id },
      exchange,
    );
  }
  reportAnswered(answer, "drop");
  emitExchangeDropped(context, {
    routeId,
    correlationId,
    reason: drop.reason,
    exchange: run,
    ended: exchange,
    answer: prescribed,
  });
}
