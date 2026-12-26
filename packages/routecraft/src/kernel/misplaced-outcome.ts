import { rcError, type RoutecraftError } from "../error.ts";
import type { StepOutcome } from "../types.ts";
import { isOutcome, type Outcome } from "./outcome.ts";

const PLACES: Record<Outcome["outcome"], string> = {
  value: "Return the plain body here, and set headers with .header().",
  drop: "Drop an exchange from .filter(), or from an .error() handler.",
  defer:
    "Park an exchange with .defer() or ctx.defer(), or from an .error() handler.",
  refuse:
    "Refuse a caller from .validate(), or throw here and answer with outcome.refuse() in .error().",
  fail: "Throw here, and answer with outcome.fail() in .error().",
};

/**
 * The error for an outcome where none belongs. Left alone it would travel on
 * as the body, and a refusal nobody acts on reads as a success.
 *
 * @param where - The step or place, as the author wrote it
 * @internal
 */
export function misplacedOutcome(
  where: string,
  value: Outcome,
): RoutecraftError {
  return rcError("RC5032", undefined, {
    message: `${where} answered with outcome.${value.outcome}(), which has no meaning there. ${PLACES[value.outcome]}`,
    suggestion:
      "Every operation keeps one job: an .error() handler may answer with any outcome, .filter() with outcome.drop, .validate() with outcome.refuse, and every other step with none.",
  });
}

/**
 * The error for a check that built an answer. A check says why it refuses;
 * what the caller receives is an `.error()` handler's to write.
 *
 * @internal
 */
export function answeringCheck(where: string): RoutecraftError {
  return rcError("RC5032", undefined, {
    message: `${where} refused with a body or headers. A check gives a reason and a kind; an .error() handler writes an answer of its own.`,
    suggestion:
      "Return outcome.refuse(reason, { kind }) from the check. To answer with your own body, throw from the step and return outcome.refuse(reason, { kind, body, headers }) from .error().",
  });
}

/**
 * Pass a step's outcome on, unless the body it produced is an outcome.
 *
 * @throws RC5032 naming the step
 * @internal
 */
export function withoutStrayOutcome(
  step: { readonly label?: string; readonly operation: string },
  given: StepOutcome,
): StepOutcome {
  const body = given?.kind === "continue" ? given.exchange?.body : undefined;
  if (isOutcome(body)) {
    throw misplacedOutcome(`The ${step.label ?? step.operation} step`, body);
  }
  return given;
}
