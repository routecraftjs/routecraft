import {
  IDENTITY,
  identified,
  type Identity,
} from "../kernel/continuation/identity.ts";
import type { Adapter, Step, StepContext, StepOutcome } from "../types.ts";
import {
  type Exchange,
  type ExchangeHeaders,
  OperationType,
  HeadersKeys,
  exchangeTagsOf,
  mergeTags,
  getStartedAt,
  splitGroupOf,
  DefaultExchange,
  emitExchangeCompleted,
} from "../exchange.ts";
import { misplacedOutcome } from "../kernel/misplaced-outcome.ts";
import { isOutcome } from "../kernel/outcome.ts";
import { operationEventScope } from "./event-scope.ts";
import { rcError, type RoutecraftError } from "../error.ts";
import { isRoutecraftError } from "../brand.ts";
import { SPLIT_PARENT_STORE } from "./split.ts";

/**
 * What an aggregator returns: the combined body plus optional headers for
 * the resulting exchange. When `headers` is omitted the engine keeps the
 * base exchange's headers. The engine always rewraps the result onto the
 * parent exchange's identity, so aggregators no longer fabricate a fake
 * `Exchange`; returning a full exchange still works structurally.
 *
 * @template R - Result body type
 */
export type AggregateResult<R = unknown> = {
  body: R;
  headers?: ExchangeHeaders;
};

/**
 * Function form of an aggregator: takes an array of exchanges and returns the combined result.
 * Use with `.aggregate(aggregator)`. Default aggregator collects bodies into an array.
 *
 * @template T - Body type of incoming exchanges
 * @template R - Result body type (default T)
 */
export type CallableAggregator<T = unknown, R = T> = (
  exchanges: Exchange<T>[],
) => Promise<AggregateResult<R>> | AggregateResult<R>;

/**
 * Helper type to extract the element type from an array type, or return the type itself.
 */
type ExtractArrayElement<T> = T extends Array<infer U> ? U : T;

/**
 * Helper type to determine the result type after flattening.
 * If T is an array type, extract its element type; otherwise use T itself.
 * The result is always an array of the flattened element type.
 */
type FlattenedAggregateResult<T> = T extends Array<infer U> ? U[] : T[];

/**
 * Default aggregator that collects exchange bodies into an array.
 * If any body is an array, all arrays are flattened ONE LEVEL and combined with scalar values.
 * Preserves the metadata from the first exchange.
 *
 * @template T The type of items in the exchanges
 * @param exchanges - Array of exchanges to aggregate
 * @returns Single exchange with array of bodies (flattened if any body was an array)
 *
 * @example
 * // All scalar values: [1, 2, 3]
 * // Mixed arrays and scalars: [1, 2, 3, 4, 5] (arrays flattened, scalars added)
 * // All arrays: [1, 2, 3, 4, 5] (all arrays flattened)
 * // Empty arrays are flattened away: [[], 1, []] → [1]
 * // Only one level deep: [[[1]], 2] → [[1], 2]
 */
export const defaultAggregate = <T>(
  exchanges: Exchange<T>[],
): AggregateResult<FlattenedAggregateResult<T>> => {
  if (exchanges.length === 0) {
    throw rcError("RC5002", undefined, {
      message: "Aggregator received empty array of exchanges",
      suggestion:
        "Ensure at least one exchange is available before aggregation",
    });
  }

  // Check if any body is an array
  const hasArrayBody = exchanges.some((x) => Array.isArray(x.body));

  // Spread-of-exchange (`{ ...exchanges[0], body }`) used to copy stored
  // fields like `principal` forward; with the unified state model only
  // `body` and `headers` are own-properties, so we hand the consuming
  // `AggregateStep` the explicit shape it needs (body + headers from the
  // first exchange). Identity, principal, and logger are derived from
  // headers via getters and reattach automatically when the engine wraps
  // the aggregate result back into a `DefaultExchange`.
  if (hasArrayBody) {
    // Flatten arrays and combine with scalar values
    const flattened: ExtractArrayElement<T>[] = [];
    for (const exchange of exchanges) {
      if (Array.isArray(exchange.body)) {
        flattened.push(...(exchange.body as ExtractArrayElement<T>[]));
      } else {
        flattened.push(exchange.body as ExtractArrayElement<T>);
      }
    }
    return {
      headers: exchanges[0].headers,
      body: flattened as FlattenedAggregateResult<T>,
    };
  }

  // No arrays found, return array of bodies (original behavior)
  return {
    headers: exchanges[0].headers,
    body: exchanges.map((x) => x.body) as FlattenedAggregateResult<T>,
  };
};
identified(defaultAggregate, {
  kind: "routecraft.aggregate.default",
  version: 1,
});

/** A split child that failed with nothing handling it. */
export interface FailedChild {
  exchangeId: string;
  error: RoutecraftError;
}

const FAILED_CHILDREN = "failedChildren";

/**
 * The failure an aggregate raises on the parent exchange when children of
 * its split failed unhandled: the join would otherwise answer with part of
 * the work as if it were all of it.
 *
 * Retryable only when every failed child is, so a wrapping `.retry()` does
 * not repeat a fan-out for a child that will fail the same way again.
 *
 * @internal
 */
export function joinFailure(failures: readonly FailedChild[]): RoutecraftError {
  const error = rcError("RC5001", failures[0]!.error, {
    message:
      failures.length +
      " of the children of a split failed, so the aggregate after it did not run",
    suggestion:
      "Read the cause for the first child's error. To accept a partial result, handle the failure on the child's path with .error(), or in the route's .error() handler, which can recognise this failure with failedChildrenOf(error).",
    retryable: failures.every((failure) => failure.error.retryable),
  });
  Object.defineProperty(error, FAILED_CHILDREN, {
    value: Object.freeze(failures.map((failure) => failure.exchangeId)),
    enumerable: true,
  });
  return error;
}

/**
 * The ids of the split children whose failure failed an aggregate, when
 * `error` is that failure; `undefined` for any other error. An `.error()`
 * handler uses it to tell a failed fan-out from a failure of its own steps.
 *
 * @example
 * ```ts
 * craft()
 *   .id("fan")
 *   .error((error) => {
 *     if (failedChildrenOf(error)) return { partial: true };
 *     throw error;
 *   })
 * ```
 */
export function failedChildrenOf(
  error: unknown,
): readonly string[] | undefined {
  if (!isRoutecraftError(error)) return undefined;
  const ids = (error as { [FAILED_CHILDREN]?: unknown })[FAILED_CHILDREN];
  return Array.isArray(ids) ? (ids as readonly string[]) : undefined;
}

/**
 * Aggregator adapter: combines multiple exchanges (e.g. after a split) into one.
 * Used with `.aggregate()`. Default: collect bodies into an array (with one-level flattening).
 *
 * @template T - Body type of incoming exchanges
 * @template R - Result body type
 */
export interface Aggregator<T = unknown, R = unknown> extends Adapter {
  aggregate: CallableAggregator<T, R>;
}

/**
 * Step that aggregates exchanges from the same split group into a single exchange.
 * Uses the split hierarchy header to collect siblings; then runs the aggregator and continues with the result.
 */
export class AggregateStep<T = unknown, R = unknown> implements Step<
  Aggregator<T, R>
> {
  operation: OperationType = OperationType.AGGREGATE;
  adapter: Aggregator<T, R>;
  skipStepEvents = true;

  constructor(adapter: Aggregator<T, R> | CallableAggregator<T, R>) {
    this.adapter =
      typeof adapter === "function" ? { aggregate: adapter } : adapter;
  }

  /** @internal */
  [IDENTITY](): Identity {
    return { kind: "routecraft.aggregate", options: { adapter: this.adapter } };
  }

  /** Runs the aggregator. An outcome it returns has no body to go on with. */
  private async combine(group: Exchange<T>[]): Promise<AggregateResult<R>> {
    const aggregated = await this.adapter.aggregate(group);
    if (isOutcome(aggregated)) {
      throw misplacedOutcome("The aggregate step", aggregated);
    }
    return aggregated;
  }

  async execute(exchange: Exchange<T>, ctx: StepContext): Promise<StepOutcome> {
    const { context, routeId, correlationId } = operationEventScope(exchange);
    const stepStartTime = Date.now();

    const splitHierarchy = exchange.headers[
      HeadersKeys.SPLIT_HIERARCHY
    ] as string[];
    const currentGroupId = splitGroupOf(exchange);

    // Look up the parent exchange early so step events use its ID
    const parentMap = context?.getStore(SPLIT_PARENT_STORE) as
      Map<string, Exchange> | undefined;
    const parentExchange = currentGroupId
      ? parentMap?.get(currentGroupId)
      : undefined;
    const stepExchangeId = parentExchange?.id ?? exchange.id;

    if (context) {
      context.emit("route:step:started", {
        routeId,
        exchangeId: stepExchangeId,
        correlationId,
        operation: this.operation,
      });
    }

    // If there's no split hierarchy, just aggregate the single exchange
    if (!splitHierarchy) {
      const aggregated = await this.combine([exchange]);
      const next = DefaultExchange.rewrap<R>(exchange, {
        body: aggregated.body,
        headers: aggregated.headers ?? exchange.headers,
      });

      if (context) {
        context.emit("route:step:completed", {
          routeId,
          exchangeId: next.id,
          correlationId: next.headers[HeadersKeys.CORRELATION_ID] as string,
          operation: this.operation,
          duration: Date.now() - stepStartTime,
          metadata: { inputCount: 1 },
        });
      }

      return { kind: "continue", exchange: next };
    }

    // Join point: atomically consume pending siblings from the same split
    // group via the executor capability. Only survivors are collected
    // (children dropped by an intermediate filter are simply absent), so
    // this never waits on children that will not arrive.
    const aggregationGroup: Exchange[] = [
      exchange,
      ...ctx.takePending(
        (candidate: Exchange) => splitGroupOf(candidate) === currentGroupId,
      ),
    ];

    // Emit route:exchange:completed for each child being aggregated
    if (context) {
      for (const child of aggregationGroup) {
        const childStart = getStartedAt(child) ?? Date.now();
        emitExchangeCompleted(context, routeId, child, Date.now() - childStart);
      }
    }

    let aggregated: AggregateResult<R>;
    try {
      aggregated = await this.combine(aggregationGroup as Exchange<T>[]);
    } finally {
      // Clean up the stored parent reference even on error
      if (currentGroupId) {
        parentMap?.delete(currentGroupId);
      }
    }

    // Restore the parent exchange identity by deriving from `parentExchange`
    // (or the current exchange when no parent was stashed). The new exchange
    // takes the aggregator's body / headers / principal but the parent's id
    // and internals (context, route binding) so post-aggregate telemetry
    // continues to reference the parent's lifecycle.
    const baseExchange = parentExchange ?? exchange;

    // Compute final headers: aggregator's headers minus the current split
    // group from the hierarchy (or strip the hierarchy entirely if this was
    // the outermost split).
    const remainingHierarchy = splitHierarchy.slice(0, -1);
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- destructure to omit
    const { [HeadersKeys.SPLIT_HIERARCHY]: _stripped, ...restHeaders } =
      aggregated.headers ?? exchange.headers;
    const childTags = aggregationGroup.reduce<readonly string[]>(
      (held, child) => mergeTags(held, exchangeTagsOf(child)),
      exchangeTagsOf(baseExchange),
    );
    const finalHeaders = {
      ...restHeaders,
      ...(remainingHierarchy.length > 0
        ? { [HeadersKeys.SPLIT_HIERARCHY]: remainingHierarchy }
        : {}),
      ...(childTags.length > 0
        ? { [HeadersKeys.TAGS]: Object.freeze([...childTags]) }
        : {}),
    };

    const next = DefaultExchange.rewrap<R>(baseExchange, {
      body: aggregated.body,
      headers: finalHeaders,
    });

    if (context) {
      context.emit("route:step:completed", {
        routeId,
        exchangeId: next.id,
        correlationId: next.headers[HeadersKeys.CORRELATION_ID] as string,
        operation: this.operation,
        duration: Date.now() - stepStartTime,
        metadata: { inputCount: aggregationGroup.length },
      });
    }

    return { kind: "continue", exchange: next };
  }
}
