/**
 * Which run a refusal and an authored answer belong to.
 *
 * Doors, the executor and the route's boundary all ask one question of an
 * error: did THIS run refuse its caller, or did the refusal come up from
 * another run? The answer is bound to the error object in a module-private
 * `WeakMap`, so nothing a step can hold, copy or replace moves a refusal onto
 * another caller. The exchange is part of the binding because a route that
 * calls itself has two runs with one route id.
 *
 * @module
 */
import { RoutecraftError } from "../error.ts";
import { isRoutecraftError } from "../brand.ts";
import type { Exchange } from "../exchange.ts";
import type { EndingAnswer } from "./outcome.ts";

/** One run of one route. */
export interface RunId {
  readonly routeId: string;
  readonly exchangeId: string;
}

/**
 * What stopped the run.
 *
 * - `gate`: `.input()`, `.authorize()` or the route-level `.throttle()`. An
 *   error handler hears it, and a value cannot replace it.
 * - `payload`: the input a resume route was sent for a parked run. Heard,
 *   and a value may answer it.
 * - `decision`: a refusal somebody returned. Final: no handler decides it.
 */
export type RefusedBy = "gate" | "payload" | "decision";

interface BoundRefusal {
  readonly routeId: string | undefined;
  readonly exchangeId: string | undefined;
  readonly by: RefusedBy;
}

const REFUSALS = new WeakMap<Error, BoundRefusal>();
const DROPS = new WeakMap<Error, RunId & { readonly exchange: Exchange }>();
const ANSWERS = new WeakMap<Error, RunId & { readonly answer: EndingAnswer }>();

/** Bind a refusal to the run it stopped. Called where the refusal is raised. */
export function bindRefusal(error: Error, bound: BoundRefusal): void {
  REFUSALS.set(error, Object.freeze({ ...bound }));
}

/** What stopped `exchangeId`'s own run, or `undefined` when `error` is not its refusal. */
export function ownRefusalOf(
  error: unknown,
  exchangeId: string,
): RefusedBy | undefined {
  const bound = error instanceof Error ? REFUSALS.get(error) : undefined;
  return bound?.exchangeId === exchangeId ? bound.by : undefined;
}

/** Whether `error` is a refusal somebody returned on this very exchange. */
export function isOwnDecision(
  error: unknown,
  exchangeId: string,
): error is Error {
  return ownRefusalOf(error, exchangeId) === "decision";
}

/** Bind the answer an ending prescribed to the error its run rejects with. */
export function bindAnswer(
  error: Error,
  run: RunId,
  answer: EndingAnswer,
): void {
  ANSWERS.set(error, Object.freeze({ ...run, answer }));
}

/** Bind the run that was dropped to the error its caller is given for it. */
export function bindDrop(error: Error, run: RunId, exchange: Exchange): void {
  DROPS.set(error, { ...run, exchange });
}

/** The dropped run of `routeId` behind `error`, when `error` is what its caller was given. */
export function droppedRunOf(
  error: unknown,
  routeId: string,
): Exchange | undefined {
  const bound = error instanceof Error ? DROPS.get(error) : undefined;
  return bound?.routeId === routeId ? bound.exchange : undefined;
}

/** The answer the dispatched route prescribed; another route's is not this caller's. */
export function answerOf(
  error: unknown,
  routeId: string,
): EndingAnswer | undefined {
  const bound = error instanceof Error ? ANSWERS.get(error) : undefined;
  return bound?.routeId === routeId ? bound.answer : undefined;
}

/**
 * The error a run that ended as a failure rejects with.
 *
 * A copy whenever the original would say more than that: a handler that
 * answered a gate with `outcome.fail` made it the instance's failure, an
 * answer must not stick to an error object two runs may share, and a refusal,
 * a drop or an answer bound by another run of the same route (a route that called
 * itself) is not this caller's. The copy keeps the code, message, cause and
 * stack and carries no binding but the one given.
 */
export function failureOf(
  error: unknown,
  run: RunId,
  decided: { readonly answer?: EndingAnswer | undefined } | undefined,
): unknown {
  if (!(error instanceof Error) || !isRoutecraftError(error)) return error;
  const foreign = [
    REFUSALS.get(error),
    DROPS.get(error),
    ANSWERS.get(error),
  ].some(
    (bound) =>
      bound?.routeId === run.routeId && bound.exchangeId !== run.exchangeId,
  );
  if (decided === undefined && !foreign) return error;
  const copy = new RoutecraftError(error.rc, error.meta, error.cause);
  if (error.stack !== undefined) copy.stack = error.stack;
  if (decided?.answer !== undefined) bindAnswer(copy, run, decided.answer);
  return copy;
}

/** The route whose own gate, payload check or rule refused, for any caller of it. */
export function refusedRouteOf(error: unknown): string | undefined {
  return error instanceof Error ? REFUSALS.get(error)?.routeId : undefined;
}
