/**
 * The language a route ends in: what an error handler, a check or a filter
 * may return to go on or to end the run. Light on purpose, so a module that
 * only builds one (such as `opsItem` on `/internal`) pulls in neither the
 * exchange nor its logger.
 *
 * @module
 */
import { BRAND, isBranded } from "../brand.ts";
import type { ExchangeHeaders } from "../exchange.ts";
import type { Deferred } from "./continuation/deferred.ts";
import type { DeferRequest } from "./continuation/handles.ts";

/**
 * Registered (`Symbol.for`) rather than module-local, so an outcome built
 * with another copy of the package is still read as one.
 */
const OUTCOME = BRAND.Outcome;

/**
 * What a refusal means to the caller, in a vocabulary no transport owns.
 * Each door renders it in its own protocol: the http doors as a status
 * (`invalid` 400, `unauthenticated` 401, `forbidden` 403, `not_found` 404,
 * `conflict` 409, `gone` 410, `rate_limited` 429, `unavailable` 503), the MCP
 * server as a tool error naming it.
 */
export const REFUSAL_KINDS = [
  "invalid",
  "unauthenticated",
  "forbidden",
  "not_found",
  "conflict",
  "gone",
  "rate_limited",
  "unavailable",
] as const;

/** How a door answers a refusal; one of {@link REFUSAL_KINDS}. */
export type RefusalKind = (typeof REFUSAL_KINDS)[number];

/**
 * What an ending tells the caller in place of the door's own rendering. It
 * replaces the payload, never the class of the answer: a refusal with a body
 * is still a tool error over MCP and still throws from `direct()`.
 */
export interface EndingAnswer {
  /** The payload the caller receives. */
  readonly body?: unknown;
  /**
   * Headers the answering door reads, such as the ones `httpResponse()`
   * builds. Only these count: headers a step set earlier belong to the
   * answer of a completed run.
   */
  readonly headers?: ExchangeHeaders;
}

/** Go on with `body`, as a plain return does, and set `headers`. */
export interface OutcomeValue {
  readonly [OUTCOME]: true;
  readonly outcome: "value";
  readonly body: unknown;
  readonly headers?: ExchangeHeaders;
}

/** End the run: the route decided not to do the work. */
export interface OutcomeDrop extends EndingAnswer {
  readonly [OUTCOME]: true;
  readonly outcome: "drop";
  /** For operators: it is on the event and never reaches the caller. */
  readonly reason: string;
}

/** End the run waiting: the exchange is parked and can be resumed. */
export interface OutcomeDefer {
  readonly [OUTCOME]: true;
  readonly outcome: "defer";
  readonly request: OutcomeDeferRequest;
}

/**
 * Refuse the exchange, for the caller to act on: what a `.validate()` step, a
 * validate hook and a plugin step declared `refuses: true` may return. A
 * check says why; it builds no answer, so it takes no {@link RefusalAnswer}.
 */
export interface Refusal {
  readonly [OUTCOME]: true;
  readonly outcome: "refuse";
  /** For the caller, so nothing the instance owns belongs in it. */
  readonly reason: string;
  readonly kind: RefusalKind;
  readonly body?: never;
  readonly headers?: never;
}

/** A refusal that also prescribes the caller's answer; for error handlers. */
export interface RefusalAnswer extends EndingAnswer {
  readonly [OUTCOME]: true;
  readonly outcome: "refuse";
  readonly reason: string;
  readonly kind: RefusalKind;
}

/** End the run as the instance's failure. */
export interface OutcomeFail extends EndingAnswer {
  readonly [OUTCOME]: true;
  readonly outcome: "fail";
}

/** Everything an error handler may return beside a plain value. */
export type Outcome =
  | OutcomeValue
  | OutcomeDrop
  | OutcomeDefer
  | Refusal
  | RefusalAnswer
  | OutcomeFail;

/**
 * What `outcome.defer()` takes: what a step hands `ctx.defer()`, except the
 * input schema.
 *
 * The site is deliberately absent. A handler runs outside the step tree and
 * has no position of its own, so the executor resolves the site from
 * whatever failed; a handler that could name one could park a continuation
 * the route never reaches.
 *
 * The schema is absent for the opposite reason: a resume payload is
 * validated against a schema read back live at resume, and handler code
 * cannot be asked for one. It is declared where the handler is: on
 * `.error(handler, { input })`, or on the error hook's `input`.
 */
export interface OutcomeDeferRequest extends Omit<
  DeferRequest,
  "input" | "notify"
> {
  /**
   * Tell someone the exchange parked, once the park is real.
   *
   * Awaited by the executor AFTER the record is written and BEFORE
   * `route:exchange:deferred` fires, and handed the same acknowledgment the
   * caller receives, token included.
   *
   * After the record is the safety property: the site is resolved when the
   * executor receives the directive, which is after the handler has run, so
   * a handler that notified first could hand a human a correctly signed
   * token for a park RC5051 then refuses, and nothing retires a dead link in
   * an inbox.
   *
   * Before the event is the exactly-one-terminal-event invariant: this hook
   * failing denies the record and fails the run with RC5067, so a park
   * announced first would be contradicted by the failure that follows it.
   *
   * The OPPOSITE of `deferAside`'s `announce`, which commits BEFORE its
   * store write because an aside deferral carries no expiry, so a crash
   * between the two must leave a reference to release rather than a record
   * nothing points at. Two orderings, two names, on purpose: one announces
   * an id to an in-process caller, the other hands a token to a person.
   *
   * Bounded by the deferring route's own abort signal, widened by an
   * enclosing `.timeout()`, because it is awaited inside the executor with a
   * network call in it: an unsettled hook holds the step, which holds
   * `drain()`, and its latency is caller-visible. A throw and an abort are
   * treated alike: the record is denied claim-first, so no live link
   * survives a notification that did not go out, and the exchange reaches
   * the ordinary failure path with the notify failure as cause.
   *
   * Do the sending by forwarding to a route the application owns rather than
   * calling a mailer here. `forward` carries the parked exchange's principal
   * BY REFERENCE, so that route runs under the same authority the parked
   * work did.
   */
  readonly notify?: (ack: Deferred) => void | Promise<void>;
}

/** The parts of an answer that were given, so an absent one stays absent. */
function givenParts(options: EndingAnswer): EndingAnswer {
  return {
    ...(options.body !== undefined ? { body: options.body } : {}),
    ...(options.headers !== undefined ? { headers: options.headers } : {}),
  };
}

function refuse(
  reason: string,
  options?: { readonly kind?: RefusalKind },
): Refusal;
function refuse(
  reason: string,
  options: { readonly kind?: RefusalKind } & EndingAnswer,
): RefusalAnswer;
function refuse(
  reason: string,
  options: { readonly kind?: RefusalKind } & EndingAnswer = {},
): Refusal | RefusalAnswer {
  return Object.freeze({
    [OUTCOME]: true as const,
    outcome: "refuse" as const,
    reason,
    kind: options.kind ?? "forbidden",
    ...givenParts(options),
  });
}

/**
 * How a run goes on or ends, in one language for every place that decides
 * it and every door that answers it.
 *
 * A handler hears errors, never decisions. Return a value to go on, return
 * an ending (`drop`, `defer`, `refuse`, `fail`) to end the run, and return
 * nothing, or throw, to pass the error on. It means the same at the top of a
 * route and on a step; at the top there is no next step, so a value is the
 * route's result. Throwing an outcome is the same as returning it.
 *
 * @example
 * ```ts
 * craft()
 *   .id("read-file")
 *   .error((error) => {
 *     if (isGone(error)) return outcome.refuse("This file is gone.", { kind: "gone" });
 *     if (isDuplicate(error)) return outcome.drop("Already handled.");
 *     throw error;
 *   })
 *   .from(http({ path: "/files/read", method: "POST" }))
 *   .to(files())
 * ```
 */
export const outcome = {
  /**
   * Go on with `body`: the same as returning it, plus headers for the
   * exchange. It cannot replace a failed `.input()`, `.authorize()` or
   * route-level `.throttle()`: the refusal stands, because the steps those
   * gates guard never ran.
   */
  value(
    body: unknown,
    options: { readonly headers?: ExchangeHeaders } = {},
  ): OutcomeValue {
    return Object.freeze({
      [OUTCOME]: true as const,
      outcome: "value" as const,
      body,
      ...(options.headers !== undefined ? { headers: options.headers } : {}),
    });
  },

  /**
   * End the run without doing the work, on purpose: a duplicate, a poison
   * message. `reason` is for operators, on `route:exchange:dropped`.
   */
  drop(reason: string, answer: EndingAnswer = {}): OutcomeDrop {
    return Object.freeze({
      [OUTCOME]: true as const,
      outcome: "drop" as const,
      reason,
      ...givenParts(answer),
    });
  },

  /**
   * Park the exchange durably and answer with the {@link Deferred}
   * acknowledgment, so something outside the route can decide that a failure
   * is worth waiting for. It parks at the step that failed, which runs again
   * on resume, or above the pipeline when a gate failed.
   *
   * @example
   * ```ts
   * definePlugin({
   *   id: "acme.step-up",
   *   hooks: {
   *     error: {
   *       id: "parkForStepUp",
   *       phase: "mutate",
   *       mayDefer: true,
   *       input: decision,
   *       run(error, exchange, { forward }) {
   *         if (!insufficientAuthorityOf(error)) return undefined;
   *         return outcome.defer({
   *           ttl: "4h",
   *           notify: (ack) => forward(sendStepUpMail, { token: ack.token }),
   *         });
   *       },
   *     },
   *   },
   * });
   * ```
   */
  defer(request: OutcomeDeferRequest = {}): OutcomeDefer {
    return Object.freeze({
      [OUTCOME]: true as const,
      outcome: "defer" as const,
      request,
    });
  },

  /**
   * End the run as the caller's to fix. `reason` reaches the caller, so
   * write it for them; `kind` decides how each door answers (`forbidden`
   * unless given). A refusal is final: no error handler hears it.
   */
  refuse,

  /**
   * End the run as the instance's failure, with an answer you choose. The
   * original error stays with the operator, on the events and in the log.
   */
  fail(answer: EndingAnswer = {}): OutcomeFail {
    return Object.freeze({
      [OUTCOME]: true as const,
      outcome: "fail" as const,
      ...givenParts(answer),
    });
  },
} as const;

const OUTCOMES: ReadonlySet<unknown> = new Set<Outcome["outcome"]>([
  "value",
  "drop",
  "defer",
  "refuse",
  "fail",
]);

/**
 * Whether `value` was built with {@link outcome}, judged by its brand and
 * never by its shape: a handler may legitimately recover with
 * `{ outcome: "drop" }` as a body.
 */
export function isOutcome(value: unknown): value is Outcome {
  return (
    isBranded(value, OUTCOME) &&
    OUTCOMES.has((value as { outcome?: unknown }).outcome) &&
    // A deferral with no request would park an exchange with nothing to park it on.
    ((value as { outcome?: unknown }).outcome !== "defer" ||
      typeof (value as { request?: unknown }).request === "object")
  );
}

/**
 * Whether `value` is a refusal, with or without an answer.
 *
 * @internal
 */
export function isRefusal(value: unknown): value is Refusal | RefusalAnswer {
  return isOutcome(value) && value.outcome === "refuse";
}

/**
 * The answer an ending prescribes, or `undefined` when it leaves the
 * rendering to the door.
 *
 * @internal
 */
export function prescribedBy(ending: EndingAnswer): EndingAnswer | undefined {
  const answer = givenParts(ending);
  return answer.body === undefined && answer.headers === undefined
    ? undefined
    : answer;
}

/**
 * What an author's function gave: a thrown outcome is the same as a returned
 * one, so a helper it calls can decide without the function relaying it.
 *
 * @internal
 */
export async function givenBy(call: () => unknown): Promise<unknown> {
  try {
    return await call();
  } catch (thrown) {
    if (isOutcome(thrown)) return thrown;
    throw thrown;
  }
}
