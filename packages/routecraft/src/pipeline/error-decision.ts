/**
 * What a run does when a step fails: ask the route's own handler, then the
 * error hooks, and turn the first answer into how the run ends. The step loop
 * and the output stage decide through here, so a failure means the same in
 * both.
 *
 * @module
 */
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { insufficientAuthorityOf } from "../authorization-refusal.ts";
import { processError, rcError, type RoutecraftError } from "../error.ts";
import {
  EXCHANGE_INTERNALS,
  HeadersKeys,
  emitExchangeFailed,
  exchangeTagsOf,
  type Exchange,
} from "../exchange.ts";
import { DeferralHeaders } from "../kernel/continuation/exchange-state.ts";
import {
  admittedBy,
  routeTags,
  runsOn,
  type ErrorHook,
  type RunKind,
} from "../kernel/hooks.ts";
import {
  isOutcome,
  prescribedBy,
  type EndingAnswer,
  type OutcomeDefer,
} from "../kernel/outcome.ts";
import { ownRefusalOf } from "../kernel/run-refusal.ts";
import { failedChildrenOf } from "../operations/aggregate.ts";
import type { Adapter, Step } from "../types.ts";
import type { ExecutorDeps } from "./executor.ts";
import {
  askHandler,
  dropForHandler,
  goOnWith,
  handlerRefusal,
  passesOn,
  reportAnswered,
  type HandlerAnswer,
} from "./handler-result.ts";
import { parkAtSite } from "./park-at-site.ts";

/** How a failure ends the run of one exchange. */
export type ErrorDecision =
  | { kind: "recovered"; exchange: Exchange }
  | { kind: "dropped" }
  /** Parked durably. The run ends with the `Deferred` acknowledgment. */
  | { kind: "deferred"; exchange: Exchange }
  /** The route refused its caller: a gate nobody answered, or a returned refusal. */
  | { kind: "refused"; exchange: Exchange; error: RoutecraftError }
  /** A handler ended the run with `outcome.fail`: no later handler is asked. */
  | {
      kind: "failed";
      exchange: Exchange;
      error: RoutecraftError;
      answer?: EndingAnswer;
    }
  /** Nobody answered. `error` is what the last handler threw, when one did. */
  | { kind: "unhandled"; error: RoutecraftError };

/** A failure waiting for a decision. */
export interface PendingFailure {
  readonly exchange: Exchange;
  readonly error: RoutecraftError;
  /** Label of the operation that failed. */
  readonly stepLabel: string;
  readonly pendingSourceParse: boolean;
  readonly admitted: boolean;
  /** The step that failed, as the step loop holds it. Absent for the output stage. */
  readonly step?: Step<Adapter>;
  /** Check a body a handler goes on with. A throw is the handler's failure. */
  readonly accept?: (exchange: Exchange) => Promise<Exchange>;
}

/**
 * Decide a failure: the route's `.error()` handler first, then the `error`
 * slot. The first answer decides. `outcome.*` ends the run as it says, any
 * other value goes on as the body, and nothing or a throw passes the error to
 * the next handler.
 *
 * A run with `rethrowUnhandled` asks nobody. Its nested definition carries no
 * handler, so asking the slot there would let a hook settle the failure
 * before the declared retry policy ran; both get their turn at the outermost
 * run, once the attempts are exhausted.
 *
 * Applying an answer (a park refused, a store write failing, a value the
 * output schema rejects) is the handler's failure, so the exchange always
 * reaches a terminal event.
 *
 * @internal
 */
export async function decideError(
  deps: ExecutorDeps,
  failure: PendingFailure,
): Promise<ErrorDecision> {
  if (deps.rethrowUnhandled) return { kind: "unhandled", error: failure.error };
  let error = failure.error;
  const routeHandler = deps.definition.errorHandler;
  if (routeHandler) {
    const answered = await askRouteHandler(deps, failure, routeHandler);
    if (answered.kind !== "unhandled") {
      if (answered.kind === "refused" || answered.kind === "failed") {
        await observeError(deps, answered.exchange, answered.error);
      }
      return answered;
    }
    error = answered.error;
  }
  await observeError(deps, failure.exchange, error);
  const decided = await askErrorHooks(deps, failure, error);
  if (decided) return decided;
  return ownRefusalOf(error, failure.exchange.id) !== undefined
    ? { kind: "refused", exchange: failure.exchange, error }
    : { kind: "unhandled", error };
}

async function askRouteHandler(
  deps: ExecutorDeps,
  failure: PendingFailure,
  handler: NonNullable<ExecutorDeps["definition"]["errorHandler"]>,
): Promise<ErrorDecision> {
  const { exchange, error, stepLabel } = failure;
  const asked = askedBy(deps, failure, error, "route");
  deps.context.emit("route:error-handler:invoked", {
    ...eventOf(asked),
    scope: "route",
  });
  try {
    const result = await askHandler(() =>
      handler(error, exchange, deps.buildForward(exchange)),
    );
    if (passesOn(result, error, exchange)) throw error;
    return await applyAnswer(deps, failure, asked, result, {
      handler: "route",
      schema: deps.route.definition.errorPathSchema,
    });
  } catch (thrown) {
    const handlerError = processError(thrown);
    logDecision(exchange, handlerError, {
      operation: stepLabel,
      context: "error handler",
    });
    deps.context.emit("route:error-handler:failed", {
      ...eventOf(asked),
      recoveryStrategy: "route-error-handler",
      scope: "route",
    });
    return { kind: "unhandled", error: handlerError };
  }
}

/** What the hooks of the `error` slot are told, or `undefined` when none apply. */
function errorSlot(deps: ExecutorDeps, exchange: Exchange) {
  if (deps.rethrowUnhandled) return undefined;
  const { observe, decide } = deps.context.errorHooks(deps.route);
  if (observe.length === 0 && decide.length === 0) return undefined;
  // Every revival stamps `resumedAt` and no first run carries it.
  const execution =
    exchange.headers[DeferralHeaders.RESUMED_AT] !== undefined ? 2 : 1;
  const kind: RunKind = deps.runKind ?? (execution === 2 ? "resume" : "normal");
  const applies = (entry: { readonly hook: unknown }): boolean =>
    runsOn(entry.hook as ErrorHook, kind, "error") &&
    admittedBy(entry.hook as ErrorHook, exchange);
  return {
    observe: observe.filter(applies),
    decide: decide.filter(applies),
    info: {
      routeId: deps.routeId,
      tags: routeTags(deps.route.definition),
      exchangeTags: exchangeTagsOf(exchange),
      slot: "error",
      kind,
      execution,
      forward: deps.buildForward(exchange),
    } as const,
  };
}

/**
 * Tell the observe hooks of the `error` slot about a failure or a refusal.
 * They never decide; one that throws is reported and the rest still hear it.
 *
 * @internal
 */
export async function observeError(
  deps: ExecutorDeps,
  exchange: Exchange,
  error: RoutecraftError,
): Promise<void> {
  const slot = errorSlot(deps, exchange);
  for (const entry of slot?.observe ?? []) {
    try {
      const heard = await (entry.hook as ErrorHook).run(
        error,
        exchange,
        slot!.info,
      );
      if (heard !== undefined) {
        throw rcError("RC1115", undefined, {
          message: `Observe hook ${entry.id} in "error" returned a value. An observe hook hears the failure; decide it from a mutate hook.`,
        });
      }
    } catch (thrown) {
      exchange.logger.error(
        { err: processError(thrown), hook: entry.id },
        "An error-slot observe hook threw; the failure continues to the rest of the slot.",
      );
    }
  }
}

/**
 * Ask the deciding hooks of the `error` slot, in registration order. The
 * first to answer decides; one that returns nothing passes to the next, and
 * one that throws the very error it was given declines for every later hook.
 *
 * A hook that throws anything else is reported and the slot CONTINUES, and its throw never
 * replaces the error that reaches the failure path: a slot whose first member
 * could take the whole application's error reporting down with it would be
 * worse than no slot. A hook's `forward` is bound to the failing exchange,
 * like a route `.error()` handler's.
 */
async function askErrorHooks(
  deps: ExecutorDeps,
  failure: PendingFailure,
  error: RoutecraftError,
): Promise<ErrorDecision | undefined> {
  const { exchange, stepLabel } = failure;
  const slot = errorSlot(deps, exchange);
  for (const entry of slot?.decide ?? []) {
    const hook = entry.hook as ErrorHook;
    const asked = askedBy(deps, failure, error, "slot");
    deps.context.emit("route:error-handler:invoked", {
      ...eventOf(asked),
      scope: "slot",
    });
    try {
      const result = await askHandler(() =>
        hook.run(error, exchange, slot!.info),
      );
      if (passesOn(result, error, exchange)) continue;
      if (isOutcome(result) && result.outcome === "defer" && !hook.mayDefer) {
        throw rcError("RC1115", undefined, {
          message: `Error hook ${entry.id} answered outcome.defer() without declaring { mayDefer: true }. The declaration is what lets the application refuse to start without a deferral runtime; add it to the hook.`,
        });
      }
      return await applyAnswer(deps, failure, asked, result, {
        handler: entry.id,
        schema: hook.input,
      });
    } catch (thrown) {
      if (thrown === error) return undefined;
      const hookError = processError(thrown);
      exchange.logger.error(
        {
          operation: stepLabel,
          err: hookError,
          context: "error-slot hook",
          hook: entry.id,
        },
        hookError.meta.message,
      );
      deps.context.emit("route:error-handler:failed", {
        ...eventOf(asked),
        recoveryStrategy: "error-slot-hook",
        scope: "slot",
        hook: entry.id,
      });
    }
  }
  return undefined;
}

function askedBy(
  deps: ExecutorDeps,
  failure: PendingFailure,
  error: RoutecraftError,
  scope: "route" | "slot",
): HandlerAnswer {
  const { exchange } = failure;
  return {
    context: deps.context,
    routeId: deps.routeId,
    exchange,
    originalError: error,
    failedOperation: failure.stepLabel,
    correlationId: exchange.headers[HeadersKeys.CORRELATION_ID] as string,
    scope,
  };
}

function eventOf(asked: HandlerAnswer) {
  return {
    routeId: asked.routeId,
    exchangeId: asked.exchange.id,
    correlationId: asked.correlationId,
    originalError: asked.originalError,
    failedOperation: asked.failedOperation,
  };
}

/**
 * Turn an answer into how the run ends, with the events that go with it.
 * Shared by the route's handler and the error hooks, so the same answer
 * cannot mean two things.
 */
async function applyAnswer(
  deps: ExecutorDeps,
  failure: PendingFailure,
  asked: HandlerAnswer,
  result: unknown,
  parker: { handler: string; schema: StandardSchemaV1 | undefined },
): Promise<ErrorDecision> {
  const { exchange } = failure;
  const error = asked.originalError as RoutecraftError;
  if (!isOutcome(result) || result.outcome === "value") {
    const given = goOnWith(exchange, result);
    const next = failure.accept ? await failure.accept(given) : given;
    deps.context.emit(
      "route:error:caught",
      {
        routeId: deps.routeId,
        error,
        route: deps.route,
        exchangeId: next.id,
      },
      next,
    );
    reportAnswered(asked, "value");
    return { kind: "recovered", exchange: next };
  }
  switch (result.outcome) {
    case "drop":
      dropForHandler(asked, result, deps.route);
      return { kind: "dropped" };
    case "refuse":
      reportAnswered(asked, "refuse");
      return {
        kind: "refused",
        exchange,
        error: processError(
          handlerRefusal(
            exchange,
            result,
            error,
            asked.scope === "route" ? "error" : parker.handler,
            asked.failedOperation,
          ),
        ),
      };
    case "fail": {
      reportAnswered(asked, "fail");
      const answer = prescribedBy(result);
      return {
        kind: "failed",
        exchange,
        error,
        ...(answer !== undefined ? { answer } : {}),
      };
    }
    case "defer": {
      if (failure.step === undefined) {
        throw rcError("RC5051", error, {
          message: `Route "${deps.routeId}" cannot park on a failure of its .output() schema: every step has already run, so there is no step to resume at. Answer it with another outcome.`,
        });
      }
      const deferred = await parkFromErrorPath(deps, {
        exchange,
        directive: result,
        // By the error the step threw: the failing-step map never saw one a handler threw.
        originalError: failure.error,
        refusal: error,
        pendingSourceParse: failure.pendingSourceParse,
        admitted: failure.admitted,
        failingStep: failingStepOf(exchange, failure.error) ?? failure.step,
        handler: parker.handler,
        ...(parker.schema ? { schema: parker.schema } : {}),
      });
      reportAnswered(asked, "defer", deferred.id);
      return { kind: "deferred", exchange: deferred };
    }
  }
}

/** A refusal is the caller's doing, so it is not logged as an error. */
export function logDecision(
  exchange: Exchange,
  error: RoutecraftError,
  bindings: Record<string, unknown>,
): void {
  const level =
    ownRefusalOf(error, exchange.id) === undefined ? "error" : "info";
  exchange.logger[level]({ ...bindings, err: error }, error.meta.message);
}

/**
 * The step that failed, keyed by the error object it threw.
 *
 * Keyed by the ERROR rather than held on the exchange for one reason: a
 * failure inside a route-scope resilience segment is caught by the nested
 * run, rethrown so the wrapping segment can react, and caught again by the
 * outer run, which is holding the SEGMENT step rather than the step that
 * actually failed. The error object travels intact through that (a
 * `RoutecraftError` passes through `processError` unchanged), so it is the
 * one thing that still names the real position by the time a handler
 * decides.
 *
 * Weak, so nothing has to be cleared, and first-writer-wins, so the
 * innermost catch is the one that counts.
 *
 * Scoped to the EXCHANGE rather than the module, because the key is an object
 * the application owns: a route that throws a preallocated error instance
 * from more than one place would otherwise bind it to the first step that
 * ever failed with it, for the lifetime of the process and across every
 * context in it. The nested segment run this exists for shares its
 * exchange with the outer run, so exchange scope is all the reach it needs.
 *
 * @internal
 */
function failingStepMap(
  exchange: Exchange,
): WeakMap<object, Step<Adapter>> | undefined {
  const internals = EXCHANGE_INTERNALS.get(exchange);
  if (!internals) return undefined;
  internals.failingSteps ??= new WeakMap<object, Step<Adapter>>();
  return internals.failingSteps;
}

/** @internal */
export function noteFailingStep(
  exchange: Exchange,
  error: unknown,
  step: Step<Adapter>,
): void {
  if (typeof error !== "object" || error === null) return;
  const map = failingStepMap(exchange);
  if (!map || map.has(error)) return;
  map.set(error, step);
}

/** @internal */
export function failingStepOf(
  exchange: Exchange,
  error: unknown,
): Step<Adapter> | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  return failingStepMap(exchange)?.get(error);
}

/**
 * The scopes the park this exchange was revived from was raised for, when it
 * was revived from one at all.
 *
 * Read from a framework header rather than from the store because the
 * executor has the exchange and not the record; a revival writes the header
 * from the record's own field, absent value included.
 *
 * @internal
 */
function parkedRefusedScopes(
  exchange: Exchange,
): readonly string[] | undefined {
  const carried = exchange.headers[DeferralHeaders.REFUSED_SCOPES];
  return Array.isArray(carried) && carried.every((s) => typeof s === "string")
    ? (carried as readonly string[])
    : undefined;
}

/**
 * Park an exchange a handler answered `outcome.defer()` for.
 *
 * The handler names no position, and must not: it runs outside the step tree
 * and a position it chose could revive a continuation the approval was never
 * taken against. The executor resolves one instead, from the step that
 * actually failed.
 *
 * Four refusals, all BEFORE the store write, so a park the framework will
 * not make never reaches the record and its `notify` never runs:
 *
 * - the failing position cannot be revived (`RC5051`), which is exactly the
 *   set a `ctx.defer()` is refused from;
 * - the failure was raised after admission at a position the walk does not
 *   address (`RC5051`), which is a framework-owned carrier around the
 *   pipeline: a route-scope `.timeout()` raising its deadline, a bulkhead
 *   refusing, a breaker fast-failing. Those sit above steps that have
 *   already run, so parking one would resume from the top of the route and
 *   charge every completed step's side effects twice. An ordinary step
 *   failure inside such a segment is unaffected, because the nested run
 *   notes the real step before it rethrows;
 * - the failure came from above a source-attached parse that a resume cannot
 *   reproduce (`RC5051`). The pending parser is never run at park time:
 *   `outcome.defer()` is generic, so a handler may answer it on an `RC5012`
 *   or an `RC5023` as readily as on the `RC5038` a step-up reacts to, and
 *   parsing here would feed a caller's bytes to a parser below the authorize
 *   position, inverting the ordering the pre-from chain fixes;
 * - the run is already cancelled (`RC5054`), the same as the `defer`
 *   outcome case. Cancellation is read from the route's execution signal as
 *   well as the run's own, because a route-scope handler runs in the outer
 *   run, which carries no signal when the deadline belongs to a nested
 *   `.timeout()`. The same composite is handed to `deferExchange`, so a stop
 *   landing during the write denies the record rather than leaving a live
 *   link.
 *
 * Plus the loop-closing rule: a resumed exchange is not parked again for
 * scopes a lend was already asked for, so a lend that did not satisfy the
 * gate cannot ask a human forever.
 *
 * The failing step is the one the loop held; the error-keyed lookup is the
 * fallback for a failure inside a route-scope resilience segment, where the
 * outer loop holds the synthetic carrier. The error alone is not enough: a
 * route handler that throws its own error hands the context chain one with
 * no entry.
 *
 * The notify hook is bounded by the route's intake signal (widened by an
 * enclosing `.timeout()`), the same pair the resume `authorize` hook races,
 * so an unsettled hook cannot hold drain open. It only stops waiting on a
 * park that already committed; it never refuses one.
 *
 * @internal
 */
export async function parkFromErrorPath(
  deps: ExecutorDeps,
  args: {
    exchange: Exchange;
    directive: OutcomeDefer;
    originalError: RoutecraftError;
    /** The error the handler heard, when an earlier handler replaced it. */
    refusal?: RoutecraftError;
    pendingSourceParse: boolean;
    admitted: boolean;
    failingStep?: Step<Adapter>;
    handler: string;
    schema?: StandardSchemaV1;
  },
): Promise<Exchange> {
  const definition = deps.route.definition;
  const failing =
    args.failingStep ?? failingStepOf(args.exchange, args.originalError);
  const resolved = failing
    ? definition.errorPathSites?.get(failing)
    : undefined;

  if (resolved?.kind === "refused") {
    throw rcError("RC5051", args.originalError, { message: resolved.refusal });
  }

  // Storing position 0 here would re-run every completed step on resume.
  if (args.admitted && resolved === undefined) {
    throw rcError("RC5051", args.originalError, {
      message: `Route "${deps.routeId}" failed at a position the defer-site walk does not address, after the exchange had already been admitted. This is a framework-owned position around the pipeline (a route-scope .timeout(), .retry(), .circuitBreaker() or .concurrency() raising its own failure rather than a step's), and parking there would have to resume from the top of the route and re-run every step that already completed. Park from a failure raised by a step instead.`,
    });
  }

  const admission = resolved === undefined;
  if (admission && args.pendingSourceParse) {
    throw rcError("RC5051", args.originalError, {
      message: `Route "${deps.routeId}" failed before its source's parse ran, and an error-path park here cannot be revived: the parser arrives per message on the queue envelope and is neither stored with the record nor re-derivable from the route, so the continuation would resume against an unparsed body. Park from a position below the parse, or let the failure stand. A route fed by an identity-bearing transport (http, direct, mcp) attaches no source parser and is unaffected.`,
    });
  }
  const site = admission ? definition.admissionSite : resolved.site;
  if (!site) {
    throw rcError("RC5051", args.originalError, {
      message: `Route "${deps.routeId}" has no resolved defer sites, so an error-path park has no position to revive from. This route was not produced by craft().build().`,
    });
  }

  const refused = insufficientAuthorityOf(
    args.refusal ?? args.originalError,
  )?.scopes;
  const alreadyAsked = parkedRefusedScopes(args.exchange);
  if (
    refused &&
    alreadyAsked &&
    refused.every((scope) => alreadyAsked.includes(scope))
  ) {
    throw rcError("RC5051", args.originalError, {
      message: `Route "${deps.routeId}" refused the same scope(s) again after a resume that was supposed to supply them (${refused.join(", ")}), so it is not parked a second time. A lend that does not satisfy the gate must not be able to ask a human for the same thing forever; check that the scopes being lent are the ones the gate reads (a lend on the actor's ring is only read by a gate declaring effective: true).`,
    });
  }

  return await parkAtSite(deps, args.exchange, {
    site,
    request: args.directive.request,
    ...(args.schema !== undefined ? { schema: args.schema } : {}),
    errorPath: {
      origin: admission ? "admission" : "step",
      handler: args.handler,
      ...(refused ? { refusedScopes: refused } : {}),
    },
    caller: "outcome.defer",
  });
}

/**
 * The exchange's terminal failure, announced once: `route:error`,
 * `context:error` and `route:exchange:failed`, in that order. Every failure
 * path announces through here, so the three cannot drift apart.
 */
export function announceFailure(
  deps: ExecutorDeps,
  exchange: Exchange,
  error: RoutecraftError,
  duration: number,
  /** The failure a handler was asked about, when `error` is what the handler threw. */
  handled?: RoutecraftError,
): void {
  deps.context.emit(
    "route:error",
    {
      routeId: deps.routeId,
      error,
      route: deps.route,
      exchangeId: exchange.id,
    },
    exchange,
  );
  deps.context.emit(
    "context:error",
    { error, route: deps.route, exchangeId: exchange.id },
    exchange,
  );
  emitExchangeFailed(
    deps.context,
    deps.routeId,
    exchange,
    duration,
    error,
    failedChildrenOf(error) ?? failedChildrenOf(handled),
  );
}
