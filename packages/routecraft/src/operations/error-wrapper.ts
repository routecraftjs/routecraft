import type { StandardSchemaV1 } from "@standard-schema/spec";
import {
  type Exchange,
  getExchangeContext,
  getExchangeRoute,
  HeadersKeys,
} from "../exchange.ts";
import { processError, rcError } from "../error.ts";
import { isRoutecraftError } from "../brand.ts";
import type { Identity } from "../kernel/continuation/identity.ts";
import { isOutcome, prescribedBy } from "../kernel/outcome.ts";
import {
  askHandler,
  dropForHandler,
  goOnWith,
  handlerRefusal,
  passesOn,
  reportAnswered,
  type HandlerAnswer,
} from "../pipeline/handler-result.ts";
import type { ErrorHandler } from "../route.ts";
import type { Adapter, Step, StepContext, StepOutcome } from "../types.ts";
import { WrapperStep } from "./wrapper.ts";

/**
 * Step-scope `.error()` handler: the route-level handler's contract
 * (`(error, exchange, forward) => ...`) bound to one step. When the wrapped
 * step fails, what the handler returns decides:
 *
 * - a value (or `outcome.value()`) replaces `exchange.body` and the next step
 *   runs;
 * - `outcome.drop`, `refuse` or `fail` ends the run there, and no outer
 *   handler is asked;
 * - `outcome.defer` parks the exchange at this step, which runs again on
 *   resume;
 * - nothing, or a throw, passes the error on to the route-level handler, or
 *   to the default error path when there is none.
 *
 * ```ts
 * .error((err, ex, forward) => forward('errors.dlq', ex.body))
 * .to(http({ url: 'https://flaky.api/x' }))
 * ```
 *
 * A refusal the wrapped step returned is not a failure, so the handler never
 * hears one.
 *
 * Emits scope-aware lifecycle events:
 * - `route:error-handler:invoked`  ({ scope: "step", stepLabel })
 * - `route:error-handler:recovered` when the handler answered
 * - `route:error-handler:failed`    when the error passes on (rethrown)
 */
export class ErrorWrapperStep<
  T extends Adapter = Adapter,
> extends WrapperStep<T> {
  /**
   * What a resume payload must satisfy when the handler parks the exchange,
   * read back live at the resume door.
   *
   * @internal
   */
  readonly input: StandardSchemaV1 | undefined;

  constructor(
    inner: Step<T>,
    private readonly handler: ErrorHandler,
    options: { readonly input?: StandardSchemaV1 } = {},
  ) {
    super(inner);
    this.input = options.input;
  }

  protected override readonly wrapperKind = "routecraft.error";

  protected override identityOptions(): Omit<Identity, "kind"> {
    return {
      options: {
        handler: this.handler,
        ...(this.input !== undefined ? { input: this.input } : {}),
      },
    };
  }

  protected override async runInner(
    exchange: Exchange,
    ctx: StepContext,
  ): Promise<StepOutcome> {
    try {
      return await this.runStep(exchange, ctx);
    } catch (thrown) {
      // Processed as the route-level handler's error is, so one that
      // branches on `error.rc` works in both.
      return await this.answer(exchange, processError(thrown));
    }
  }

  /** Ask the handler about `error`, and turn its answer into the step's outcome. */
  private async answer(
    exchange: Exchange,
    error: ReturnType<typeof processError>,
  ): Promise<StepOutcome> {
    const stepLabel = this.label ?? String(this.operation);
    const route = getExchangeRoute(exchange);
    const context = getExchangeContext(exchange);
    if (!route || !context) {
      throw rcError("RC5001", error, {
        message:
          "Step-scope .error() handler ran without a route binding; cannot build forward()",
      });
    }
    const asked: HandlerAnswer = {
      context,
      routeId: route.definition.id,
      exchange,
      originalError: error,
      failedOperation: stepLabel,
      correlationId: exchange.headers[HeadersKeys.CORRELATION_ID] as string,
      scope: "step",
      stepLabel,
    };
    const event = {
      routeId: asked.routeId,
      exchangeId: exchange.id,
      correlationId: asked.correlationId,
      originalError: error,
      failedOperation: stepLabel,
      scope: "step" as const,
      stepLabel,
    };
    context.emit("route:error-handler:invoked", event);

    try {
      const result = await askHandler(() =>
        this.handler(error, exchange, route.getForward(exchange)),
      );
      if (passesOn(result, error, exchange)) throw error;
      if (!isOutcome(result) || result.outcome === "value") {
        const next = goOnWith(exchange, result);
        reportAnswered(asked, "value");
        return { kind: "continue", exchange: next };
      }
      switch (result.outcome) {
        case "drop":
          dropForHandler(asked, result);
          return { kind: "drop" };
        case "refuse":
          reportAnswered(asked, "refuse");
          return {
            kind: "refuse",
            exchange,
            error: handlerRefusal(exchange, result, error, "error", stepLabel),
          };
        case "fail": {
          reportAnswered(asked, "fail");
          const answer = prescribedBy(result);
          return {
            kind: "fail",
            exchange,
            error,
            ...(answer !== undefined ? { answer } : {}),
          };
        }
        case "defer":
          // Reported by the executor, once the park is real.
          return {
            kind: "park",
            exchange,
            directive: result,
            error,
            ...(this.input !== undefined ? { input: this.input } : {}),
          };
      }
    } catch (handlerError) {
      context.emit("route:error-handler:failed", {
        ...event,
        recoveryStrategy: "step-error-handler",
      });
      throw isRoutecraftError(handlerError)
        ? handlerError
        : rcError("RC5001", handlerError, {
            message: `Step-scope .error() handler for "${stepLabel}" threw`,
          });
    }
  }
}
