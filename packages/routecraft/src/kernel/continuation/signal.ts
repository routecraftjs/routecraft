import { BRAND, isBranded, setBrand } from "../../brand.ts";
import type { Exchange } from "../../exchange.ts";
import type { Adapter, Step, StepContext, StepOutcome } from "../../types.ts";
import { raisedHookRefusalOf } from "../hooks.ts";
import { misplacedOutcome, withoutStrayOutcome } from "../misplaced-outcome.ts";
import { isOutcome } from "../outcome.ts";
import { isOwnDecision } from "../run-refusal.ts";
import type { DeferTicket } from "./sites.ts";

/**
 * What `ctx.defer()` rejects with: control flow, carrying the ticket the
 * handle minted. The kernel turns it into the `defer` outcome where the
 * step was run, so nothing above the step sees a failure.
 *
 * Branded rather than `instanceof`-checked, so it survives two copies of
 * this package in one process.
 *
 * @internal
 */
export class DeferSignal extends Error {
  override readonly name = "DeferSignal";
  readonly ticket: DeferTicket;

  constructor(ticket: DeferTicket) {
    super(
      "ctx.defer() was called and its rejection was not returned to the step's caller. " +
        "Await it, or return its promise, from the step or adapter that was handed the context.",
    );
    this.ticket = ticket;
    setBrand(this, BRAND.DeferSignal);
  }
}

/**
 * Whether a thrown value is what `ctx.defer()` rejects with. Code between
 * a deferring adapter and its step uses it to let a deferral pass through
 * its own error accounting instead of reporting it as a failure.
 */
export function isDeferSignal(value: unknown): value is DeferSignal {
  return isBranded(value, BRAND.DeferSignal);
}

/**
 * Run a step, turning a deferral it raised through `ctx.defer()` and a
 * refusal of this exchange into the outcomes they are.
 *
 * Every step-scope wrapper runs its step through here; the executor reads a
 * throw with the same {@link outcomeOfThrow}. That keeps a wrapper honest:
 * a `.retry()` that saw the rejection would run
 * the step again and charge the work twice, and an `.error()` handler that
 * saw a refusal could turn it into a success, so by the time a wrapper sees
 * anything the decision is an outcome it passes through.
 *
 * @throws RC5032 when the step answered with an outcome that has no meaning
 *   there
 * @internal
 */
export async function executeStep(
  step: Step<Adapter>,
  exchange: Exchange,
  ctx: StepContext,
): Promise<StepOutcome> {
  try {
    return withoutStrayOutcome(step, await step.execute(exchange, ctx));
  } catch (err) {
    return outcomeOfThrow(step, exchange, err);
  }
}

/**
 * The outcome a step's throw stands for: a deferral it raised, or a refusal
 * of this exchange. A real failure is thrown on.
 *
 * @throws RC5032 when the step threw an outcome that has no meaning there
 * @internal
 */
export function outcomeOfThrow(
  step: Step<Adapter>,
  exchange: Exchange,
  err: unknown,
): StepOutcome {
  if (isDeferSignal(err)) {
    return { kind: "defer", exchange, request: err.ticket };
  }
  if (isOwnDecision(err, exchange.id)) return refused(exchange, err);
  if (isOutcome(err)) {
    throw misplacedOutcome(`The ${step.label ?? step.operation} step`, err);
  }
  throw err;
}

/**
 * The outcome of a step that refused the caller, with the kind and reason on
 * its metadata, so `route:step:completed` says which check refused and why.
 *
 * @internal
 */
export function refused(exchange: Exchange, error: Error): StepOutcome {
  const detail = raisedHookRefusalOf(error);
  return {
    kind: "refuse",
    exchange,
    error,
    ...(detail !== undefined
      ? {
          metadata: {
            outcome: "refused",
            kind: detail.kind,
            reason: detail.reason,
          },
        }
      : {}),
  };
}
