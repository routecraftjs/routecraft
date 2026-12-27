import type { Exchange } from "../exchange.ts";
import type { Adapter, Step, StepContext, StepOutcome } from "../types.ts";
import { WrapperStep } from "./wrapper.ts";
import type { Identity } from "../kernel/continuation/identity.ts";
import { wrapperEventScope } from "./event-scope.ts";
import { cancellableSleep, SleepAbortedError } from "./cancellable-sleep.ts";
import { type Duration, parseDuration } from "../shared/duration.ts";
import { startTimer } from "../shared/timer.ts";

/**
 * Step-scope `.delay()` wrapper. Waits a fixed time, then runs the
 * wrapped step. Pass-through: the exchange is unchanged by the wait.
 *
 * The wait is tied to the route's INTAKE signal: when shutdown begins
 * mid-wait, the remaining wait is skipped and the wrapped step still
 * runs, so no exchange is silently dropped by a shutdown. The
 * `route:delay:stopped` event carries `cancelled: true` in that case.
 * Intake rather than execution because releasing early does not change
 * what the exchange does, only when: sitting out the timer would make a
 * graceful drain wait for a delay that buys nothing once no new work is
 * arriving.
 *
 * Step scope only: there is no route-scope form. A route-scope delay
 * would be equivalent to a delay before the first step, so the
 * builder does not stage one (see `.standards/resilience-wrappers.md`
 * and the pre-from filter chain, which reserves no slot for delay).
 *
 * Emits scope-aware lifecycle events:
 * - `route:delay:started` when the wait begins.
 * - `route:delay:stopped` when the wait ends (elapsed, cancelled flag).
 */
export class DelayWrapperStep<
  T extends Adapter = Adapter,
> extends WrapperStep<T> {
  readonly #delayMs: number;
  readonly #given: Duration;

  constructor(inner: Step<T>, duration: Duration) {
    super(inner);
    this.#delayMs = parseDuration(duration, "delay(duration)", 0);
    this.#given = duration;
  }

  protected override readonly wrapperKind = "routecraft.delay";

  protected override identityOptions(): Omit<Identity, "kind"> {
    return { options: { duration: this.#given } };
  }

  protected override async runInner(
    exchange: Exchange,
    ctx: StepContext,
  ): Promise<StepOutcome> {
    const { route, context, routeId, stepLabel, correlationId } =
      wrapperEventScope(exchange, this);
    const shouldEmit = route && context && routeId;

    if (shouldEmit) {
      context.emit("route:delay:started", {
        routeId,
        exchangeId: exchange.id,
        correlationId,
        stepLabel,
        scope: "step",
        delayMs: this.#delayMs,
      });
    }

    const elapsed = startTimer();
    let cancelled = false;
    try {
      await cancellableSleep(this.#delayMs, route?.intakeSignal);
    } catch (err) {
      if (!(err instanceof SleepAbortedError)) throw err;
      // Route shutdown: skip the remaining wait but still run the
      // wrapped step. Cancellation cuts the wait short; it never drops
      // the exchange.
      cancelled = true;
    }

    if (shouldEmit) {
      context.emit("route:delay:stopped", {
        routeId,
        exchangeId: exchange.id,
        correlationId,
        stepLabel,
        scope: "step",
        delayMs: this.#delayMs,
        elapsed: elapsed(),
        cancelled,
      });
    }

    return await this.runStep(exchange, ctx);
  }
}
