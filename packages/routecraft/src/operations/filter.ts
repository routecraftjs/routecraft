import { IDENTITY, type Identity } from "../kernel/continuation/identity.ts";
import {
  type Adapter,
  type Step,
  getAdapterLabel,
  type StepOutcome,
} from "../types.ts";
import {
  type Exchange,
  OperationType,
  emitExchangeDropped,
} from "../exchange.ts";
import {
  isOutcome,
  prescribedBy,
  type OutcomeDrop,
} from "../kernel/outcome.ts";
import { misplacedOutcome } from "../kernel/misplaced-outcome.ts";
import { operationEventScope } from "./event-scope.ts";
import { rcCodeOf } from "../brand.ts";
import { rcError } from "../error.ts";

/**
 * Predicate over the full exchange. Return `true` to keep the exchange,
 * `false` to drop it, or `outcome.drop(reason)` to drop it with a reason for
 * operators, and with an answer for the caller when it needs its own.
 *
 * @template T - Body type of the exchange
 *
 * @example
 * ```ts
 * .filter((ex) => {
 *   if (!ex.body.name) return outcome.drop("name is required");
 *   if (ex.body.age < 18) return outcome.drop("age must be 18 or older");
 *   return true;
 * })
 * ```
 */
export type CallableFilter<
  T = unknown,
  Ex extends Exchange<T> = Exchange<T>,
> = (exchange: Ex) => Promise<boolean | OutcomeDrop> | boolean | OutcomeDrop;

/**
 * Filter adapter: keeps or drops the exchange based on a predicate. Used with `.filter()`.
 *
 * @template T - Body type
 */
export interface Filter<T = unknown> extends Adapter {
  filter: CallableFilter<T>;
}

/**
 * Step that runs a predicate on the exchange. If the predicate returns false, the exchange is dropped (no further steps).
 * If it throws, the error is wrapped as RC5001.
 */
export class FilterStep<T = unknown> implements Step<Filter<T>> {
  operation: OperationType = OperationType.FILTER;
  label?: string;
  adapter: Filter<T>;
  skipStepEvents = true;

  constructor(adapter: Filter<T> | CallableFilter<T>) {
    this.adapter =
      typeof adapter === "function" ? { filter: adapter } : adapter;
  }

  /** @internal */
  [IDENTITY](): Identity {
    return { kind: "routecraft.filter", options: { adapter: this.adapter } };
  }

  async execute(exchange: Exchange<T>): Promise<StepOutcome> {
    const { context, routeId, correlationId } = operationEventScope(exchange);
    const adapterLabel = getAdapterLabel(this.adapter);
    const stepStart = Date.now();
    const stepLabel = this.label ?? this.operation;

    // Emit route:step:started
    if (context) {
      context.emit("route:step:started", {
        routeId,
        exchangeId: exchange.id,
        correlationId,
        operation: stepLabel,
        ...(adapterLabel ? { adapter: adapterLabel } : {}),
      });
    }

    try {
      const drop = dropOf(
        await askPredicate(() => this.adapter.filter(exchange)),
        stepLabel,
      );
      const dropReason = drop === true ? "filtered" : drop?.reason;

      if (dropReason !== undefined) {
        exchange.logger.debug(
          {
            operation: stepLabel,
            reason: dropReason,
            ...(adapterLabel ? { adapter: adapterLabel } : {}),
          },
          "Filter rejected exchange",
        );

        // Emit route:step:completed first, then route:exchange:dropped
        context?.emit("route:step:completed", {
          routeId,
          exchangeId: exchange.id,
          correlationId,
          operation: stepLabel,
          ...(adapterLabel ? { adapter: adapterLabel } : {}),
          duration: Date.now() - stepStart,
        });

        emitExchangeDropped(context, {
          routeId,
          correlationId,
          reason: dropReason,
          exchange,
          answer: drop === true ? undefined : prescribedBy(drop ?? {}),
        });
        return { kind: "drop" };
      }
    } catch (error: unknown) {
      if (context) {
        context.emit("route:step:failed", {
          routeId,
          exchangeId: exchange.id,
          correlationId,
          operation: stepLabel,
          ...(adapterLabel ? { adapter: adapterLabel } : {}),
          duration: Date.now() - stepStart,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (rcCodeOf(error) === "RC5032") throw error;
      throw rcError("RC5001", error, {
        message: "Filter predicate threw",
      });
    }

    // Emit route:step:completed for passed exchanges
    if (context) {
      context.emit("route:step:completed", {
        routeId,
        exchangeId: exchange.id,
        correlationId,
        operation: stepLabel,
        ...(adapterLabel ? { adapter: adapterLabel } : {}),
        duration: Date.now() - stepStart,
      });
    }

    return { kind: "continue", exchange };
  }
}

/** A thrown `outcome.drop()` is the same as a returned one. */
async function askPredicate(
  call: () => ReturnType<CallableFilter>,
): Promise<unknown> {
  try {
    return await call();
  } catch (thrown) {
    if (isOutcome(thrown)) return thrown;
    throw thrown;
  }
}

/**
 * Whether the predicate dropped the exchange: `true` for a plain falsy
 * result, the drop when it gave one, `undefined` to keep the exchange.
 *
 * @throws RC5032 for any other outcome, and for the `{ reason }` object an
 *   earlier release read as a drop, which would keep the exchange as truthy
 */
function dropOf(
  result: unknown,
  stepLabel: string,
): true | OutcomeDrop | undefined {
  if (isOutcome(result)) {
    if (result.outcome === "drop") return result;
    throw misplacedOutcome(`The ${stepLabel} step`, result);
  }
  if (
    typeof result === "object" &&
    result !== null &&
    typeof (result as { reason?: unknown }).reason === "string"
  ) {
    throw rcError("RC5032", undefined, {
      message: `The ${stepLabel} step returned { reason }, which does not drop an exchange. Return outcome.drop(reason).`,
    });
  }
  return result ? undefined : true;
}
