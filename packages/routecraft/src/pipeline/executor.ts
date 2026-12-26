import type { CraftContext } from "../context.ts";
import { anySignal } from "../shared/abort.ts";
import { lineageOf } from "../lineage.ts";
import { journeyOfHeaders } from "../journey-headers.ts";
import {
  type Exchange,
  HeadersKeys,
  DefaultExchange,
  EXCHANGE_INTERNALS,
  clearRevival,
  isDropped,
  isDeferredRun,
  OperationType,
  peekRevival,
  setRevival,
  getStartedAt,
  splitGroupOf,
  splitHierarchyOf,
  setStartedAt,
  emitExchangeStarted,
  emitExchangeCompleted,
  emitExchangeRefused,
  exchangeTagsOf,
} from "../exchange.ts";
import { deferExchange } from "../kernel/continuation/park.ts";
import {
  deferHandleFor,
  deferWasRaised,
  resumeFnFor,
} from "../kernel/continuation/handles.ts";
import { isDeferSignal, refused } from "../kernel/continuation/signal.ts";
import {
  misplacedOutcome,
  withoutStrayOutcome,
} from "../kernel/misplaced-outcome.ts";
import { isOutcome } from "../kernel/outcome.ts";
import {
  failureOf,
  isOwnDecision,
  ownRefusalOf,
} from "../kernel/run-refusal.ts";
import {
  declaresResume,
  deferDeclarationOf,
  redeemDeferTicket,
  resolvedSitesOf,
} from "../kernel/continuation/sites.ts";
import { SPLIT_PARENT_STORE } from "../operations/split.ts";
import { joinFailure, type FailedChild } from "../operations/aggregate.ts";
import { processError, rcError, type RoutecraftError } from "../error.ts";
import {
  type Adapter,
  type Step,
  type StepContext,
  type StepOutcome,
  getAdapterLabel,
} from "../types.ts";
import { buildInputValidationStep, buildParseStep } from "./synthetic-steps.ts";
import { applyOutputStage } from "./validation.ts";
import {
  CHAIN_SURVIVAL,
  type ExecutedDefinition,
  type DetachedKind,
  detachedDefinition,
} from "./chain-policy.ts";
import type { CompiledPositions } from "./positions.ts";
import type { Position } from "../kernel/positions.ts";
import type { ForwardFn, Route } from "../route.ts";
import {
  routeTags,
  runExchangeHooks,
  runsOn,
  type ExchangeHook,
  type InstalledHook,
  type RunKind,
  type WrapperHook,
} from "../kernel/hooks.ts";
import {
  announceFailure,
  decideError,
  failingStepOf,
  logDecision,
  noteFailingStep,
  observeError,
  parkFromErrorPath,
  type ErrorDecision,
} from "./error-decision.ts";
import { reportAnswered } from "./handler-result.ts";
import { hasCompleted, type RunResult } from "./run-result.ts";
import { stepHooksAround } from "./step-hooks.ts";

/**
 * Dependencies the pipeline executor needs from the owning route. Passed
 * explicitly so the step loop is a free function (moved verbatim from
 * DefaultRoute.runSteps; only `this.*` references became `deps.*`).
 */
export interface ExecutorDeps {
  routeId: string;
  context: CraftContext;
  /** The owning route, surfaced on error event payloads. */
  route: Route;
  /**
   * The chain positions this run executes under, plus its steps.
   *
   * Deliberately the same type the detached policy produces. Listing the
   * fields again here would be a second place to forget one, and the whole
   * point of deriving the policy from `RouteDefinition` is that there is
   * only one.
   */
  definition: ExecutedDefinition;
  /** Build a forward callable whose target inherits `caller`'s headers. */
  buildForward: (caller: Exchange) => ForwardFn;
  /**
   * When set and no `errorHandler` is defined, an unhandled failure of
   * the parent exchange THROWS out of `runPipeline` instead of firing
   * the default error path (`route:error` + `context:error` +
   * `route:exchange:failed`). Used by the route-scope resilience
   * segment steps, whose nested executor invocations must surface a
   * failed attempt to the wrapping retry / timeout logic rather than
   * emitting terminal failure events per attempt. Failed split
   * children keep the default per-child accounting.
   *
   * @internal
   */
  rethrowUnhandled?: boolean;
  /**
   * When set, the step loop stops scheduling further steps once the
   * signal aborts: the in-flight step settles, its outcome is
   * discarded, and the queue drains without running the remaining
   * steps. Used by the route-scope timeout segment so an expired
   * attempt cannot keep producing downstream side effects (e.g. a
   * `.to()` firing after the caller already received RC5011).
   *
   * @internal
   */
  abortSignal?: AbortSignal;
  /**
   * When set, route-scope `.concurrency()` queues this run for a slot
   * rather than refusing it. Resolved from `CHAIN_SURVIVAL.concurrency`,
   * which is where a kind declares whether it can absorb a refusal.
   *
   * The bound still holds: the semaphore is the route's own, shared with
   * the ingress leg, so this waits for the same slot rather than escaping
   * the limit.
   *
   * @internal
   */
  admissionMustWait?: boolean;
  /**
   * The plugin hooks this run places in the chain's slots. Set by the route
   * for the run that admits an exchange; a nested segment never carries the
   * admission slots, and a detached run carries only `perAttempt`.
   *
   * @internal
   */
  slots?: RouteSlots;
  /**
   * The kind of run this is, which decides the hooks that apply to it.
   * Absent on a normal run. Carried apart from {@link ExecutorDeps.slots}
   * because a run with no hooks of its own still reports its kind to the
   * `error` slot and to points.
   *
   * @internal
   */
  runKind?: RunKind;
  /**
   * The route's positions as its application's providers filled them. Which
   * of them this run executes is read from {@link ExecutorDeps.definition}:
   * a position absent there is skipped even when compiled here. A nested
   * segment carries none.
   *
   * @internal
   */
  positions?: CompiledPositions;
}

/**
 * The plugin hooks that apply to one route, ready for the executor: one
 * synthetic step per exchange slot that has any, and the `perAttempt`
 * wrappers.
 *
 * @internal
 */
export interface RouteSlots {
  readonly beforeAuth?: Step<Adapter>;
  readonly afterAuth?: Step<Adapter>;
  readonly admitted?: Step<Adapter>;
  readonly perAttempt: readonly InstalledHook[];
  readonly tags: readonly string[];
}

/**
 * The slots a detached run carries. A run that re-enters below admission
 * carries the `perAttempt` wrappers alone. An admission resume completes the
 * admission its first run never reached, so it also carries `afterAuth` and
 * `admitted` around the `authorize` it re-runs; `beforeAuth` already ran on
 * the first run. Absent when nothing hooks the route.
 *
 * @param deps - The route's own deps, which hold its compiled slot steps
 * @internal
 */
export function detachedSlots(
  deps: ExecutorDeps,
  kind?: DetachedKind,
): RouteSlots | undefined {
  const tags = routeTags(deps.route.definition);
  const perAttempt =
    deps.context.hooks?.forRoute("perAttempt", deps.routeId, tags) ?? [];
  const afterAuth = kind === "admission" ? deps.slots?.afterAuth : undefined;
  const admitted = kind === "admission" ? deps.slots?.admitted : undefined;
  if (perAttempt.length === 0 && !afterAuth && !admitted) return undefined;
  return {
    ...(afterAuth ? { afterAuth } : {}),
    ...(admitted ? { admitted } : {}),
    perAttempt,
    tags,
  };
}

/**
 * Run the step loop for an exchange.
 *
 * The chain is built in the order `.standards/pre-from-filter-chain.md`
 * fixes. A source-attached `parse` and `.input()` validation become a
 * synthetic step at the head of the chain (one step when both are present),
 * so an `RC5016` or `RC5065` flows through `.error()` like any other step
 * error. Surrounding positions (circuitBreaker, retry, timeout, concurrency)
 * wrap the tail from the inside out through nested executors; the error
 * position is this run's catch boundary, not a step.
 *
 * Admission is tracked as a fact (the last pre-admission step settled), not
 * inferred from a failed site lookup: a route-scope resilience segment
 * throws from a synthetic carrier with no site while being well past
 * admission, and treating that as an admission park would re-run every
 * completed step. Only a source parser is unreproducible on resume (it is a
 * per-message closure), so a park above a pending one is refused; a
 * standalone `.input()` step is rebuilt from `definition.discovery.input`.
 *
 * On a step error with no route handler, the context error chain runs
 * before the `rethrowUnhandled` escape: a context handler that parks the
 * exchange has resolved it, and surfacing that to a wrapping retry would
 * re-run work now waiting on a human. Once an outer abort has fired, a
 * cooperating step's failure is a consequence of the deadline already
 * reported (RC5011), so no `route:step:error` is emitted for it.
 *
 * A defer raised after the run was cancelled is refused with RC5054, so no
 * resume link outlives a run its caller already saw fail; an abort that
 * lands during the store write is resolved inside `deferExchange` before
 * the deferred event. The error position records the step that actually
 * failed, keyed by the error object, so an error-path park borrows the
 * inner step rather than the resilience segment the outer loop holds.
 *
 * @param exchange The initial exchange to process
 * @param startTime The timestamp when exchange processing started (for duration calculation)
 * @returns The last processed exchange
 * @private
 */
export async function runPipeline(
  deps: ExecutorDeps,
  exchange: Exchange,
  startTime: number,
): Promise<RunResult> {
  const internals = EXCHANGE_INTERNALS.get(exchange);
  const sourceParse = internals?.parse;
  const sourceValidate = internals?.applyValidation;
  const sourceFailureMode = internals?.parseFailureMode ?? "fail";
  if (internals && (sourceParse || sourceValidate)) {
    // An exchange forwarded back through the queue must not parse twice.
    delete internals.parse;
    delete internals.parseFailureMode;
    delete internals.applyValidation;
  }

  const positions = deps.positions;
  const def = deps.definition;
  let tail: Step<Adapter>[] = [
    ...(def.cache && positions?.cacheCheck ? [positions.cacheCheck] : []),
    ...def.steps,
    ...(def.cache && positions?.cacheStore ? [positions.cacheStore] : []),
  ];
  // Innermost so a slot is held per attempt and freed between retry
  // backoffs; stacked calls nest with the first declared outermost.
  if (def.concurrency && positions) {
    for (let i = positions.concurrency.length - 1; i >= 0; i--) {
      tail = [
        buildPositionStep(deps, tail, positions.concurrency[i]!, "concurrency"),
      ];
    }
  }
  if (def.timeout && positions?.timeout) {
    tail = [buildPositionStep(deps, tail, positions.timeout, "timeout")];
  }
  // The `perAttempt` slot sits inside retry and outside timeout: a wrapper
  // there surrounds every attempt, and a deadline applies inside it.
  const wrappers = (deps.slots?.perAttempt ?? []).filter((entry) =>
    runsOn(entry.hook as WrapperHook, deps.runKind ?? "normal"),
  );
  if (wrappers.length > 0) {
    tail = [buildPerAttemptSegmentStep(deps, tail, wrappers)];
  }
  if (def.retry && positions?.retry) {
    tail = [buildPositionStep(deps, tail, positions.retry, "retry")];
  }
  // Outside retry, so one exhausted run of attempts is one breaker failure.
  if (def.circuitBreaker && positions?.circuitBreaker) {
    tail = [
      buildPositionStep(deps, tail, positions.circuitBreaker, "circuitBreaker"),
    ];
  }
  // A gate rather than a wrapper: it admits once, so a retried attempt never
  // takes a second token.
  if (def.throttle && positions) {
    tail = [...positions.throttle, ...tail];
  }

  // Held by reference so the loop can tell when it has run.
  const admissionStep: Step<Adapter> | undefined = sourceParse
    ? buildParseStep(sourceParse, sourceFailureMode, sourceValidate)
    : sourceValidate
      ? buildInputValidationStep(sourceValidate)
      : undefined;
  let pendingSourceParse = sourceParse !== undefined;
  const slots = deps.slots;
  const preAdmission: Step<Adapter>[] = [
    ...(slots?.beforeAuth ? [slots.beforeAuth] : []),
    ...(def.authorize && positions ? positions.authorize : []),
    ...(slots?.afterAuth ? [slots.afterAuth] : []),
    ...(admissionStep ? [admissionStep] : []),
  ];
  const lastPreAdmission = preAdmission.at(-1);
  let admitted = lastPreAdmission === undefined;

  const initialSteps: Step<Adapter>[] = [
    ...preAdmission,
    ...(slots?.admitted ? [slots.admitted] : []),
    ...tail,
  ];

  const queue: QueueEntry[] = [{ exchange: exchange, steps: initialSteps }];

  let lastProcessedExchange: Exchange = exchange;
  let failed = false;
  let dropped = false;
  let stepError: unknown;
  let refusedWith: RoutecraftError | undefined;
  let decided: RunResult["decided"];
  // The parent exchange's lifecycle events are emitted by handler().
  const parentExchangeId = exchange.id;
  const seenChildExchanges = new Set<string>();
  const childStartTimes = new Map<string, number>();
  const failedChildExchanges = new Set<string>();
  const groupFailures = new Map<string, FailedChild[]>();
  /**
   * Record a split child that failed with nothing handling it. When a join
   * follows, the child is parked at it, so the join still happens (and
   * fails) when every sibling failed or was filtered out.
   */
  const noteChildFailure = (
    child: Exchange,
    error: RoutecraftError,
    failedAt: Step<Adapter>,
    remaining: Step<Adapter>[],
  ): void => {
    failedChildExchanges.add(child.id);
    const group = splitGroupOf(child);
    if (group === undefined) return;
    // A split that failed opened no group, so its own aggregate is not this child's join.
    const depth = failedAt.operation === OperationType.SPLIT ? 1 : 0;
    const join = joinIndex(remaining, depth);
    if (join < 0) return;
    const failures = groupFailures.get(group) ?? [];
    failures.push({ exchangeId: child.id, error });
    groupFailures.set(group, failures);
    queue.push({ exchange: child, steps: remaining.slice(join), failed: true });
  };

  // Read at each use: the first split on a context is what creates the store.
  const splitParents = () =>
    deps.context.getStore(SPLIT_PARENT_STORE) as
      Map<string, Exchange> | undefined;
  // The store is shared by every invocation on the context, so cleanup
  // touches only the groups this one opened.
  const ownGroups = new Set<string>();

  // Snapshotted by `captureDownstream` so debounce can release a held
  // exchange through its continuation later.
  let currentRemaining: Step<Adapter>[] = [];

  // takePending only collects survivors, so a filter-dropped split child
  // never leaves aggregate waiting.
  const resolvedSites = resolvedSitesOf(deps.route.definition);
  const routeView = {
    id: deps.routeId,
    tags: routeTags(deps.route.definition),
    signal: deps.route.signal,
  };
  const stepContext: Omit<StepContext, "forward"> = {
    route: routeView,
    // Handed to steps so cancellation-aware IO stops on expiry, not just
    // the scheduling loop.
    ...(deps.abortSignal ? { signal: deps.abortSignal } : {}),
    // A claimed continuation stays claimed inside the tail: a step-scope
    // bulkhead queues it the way the route-scope one does.
    ...(deps.admissionMustWait ? { mustWait: true as const } : {}),
    takePending(predicate: (candidate: Exchange) => boolean): Exchange[] {
      const taken: Exchange[] = [];
      for (let i = 0; i < queue.length;) {
        // A child that already ended (recovered by a handler) is not pending.
        if (queue[i].steps.length > 0 && predicate(queue[i].exchange)) {
          taken.push(queue[i].exchange);
          queue.splice(i, 1);
        } else {
          i++;
        }
      }
      return taken;
    },
    async runPaths(runs): Promise<void> {
      // No rethrowUnhandled: a failing path fires its own error events and
      // cannot take the route down.
      await Promise.allSettled(
        runs.map((run) =>
          runPipeline(
            nestedDeps(deps, run.steps, {
              abortSignal: anySignal(run.signal, deps.abortSignal),
            }),
            run.exchange,
            Date.now(),
          ),
        ),
      );
    },
    async runPath(run): Promise<{
      failed: boolean;
      dropped: boolean;
      error?: unknown;
      aborted?: boolean;
    }> {
      const abortSignal = anySignal(run.signal, deps.abortSignal);
      const result = await runPipeline(
        nestedDeps(deps, run.steps, { abortSignal }),
        run.exchange,
        Date.now(),
      );
      return {
        failed: result.failed,
        dropped: result.dropped,
        // Without this, failover mistakes an abandoned attempt for a handled one.
        aborted: abortSignal?.aborted === true,
        ...(result.error !== undefined ? { error: result.error } : {}),
      };
    },
    captureDownstream(): (
      exchange: Exchange,
    ) => Promise<{ failed: boolean; dropped: boolean }> {
      return makeDownstreamRunner(deps, currentRemaining);
    },
    async invoke(point: string, target: Exchange): Promise<Exchange> {
      const table = deps.context.hooks;
      if (!table?.hasPoint(point)) {
        throw rcError("RC1112", undefined, {
          message: `A step on route "${deps.routeId}" invoked the point "${point}", which no installed plugin declares.`,
        });
      }
      const tags = routeTags(deps.route.definition);
      return runExchangeHooks(
        table,
        table.forRoute(point, deps.routeId, tags),
        target,
        {
          routeId: deps.routeId,
          tags,
          slot: point,
          kind: deps.runKind ?? "normal",
        },
      );
    },
  };

  const finish = (): RunResult => ({
    exchange: lastProcessedExchange,
    failed,
    dropped,
    deferred: isDeferredRun(exchange),
    ...(refusedWith !== undefined ? { refused: true } : {}),
    ...(decided !== undefined ? { decided } : {}),
    error: refusedWith ?? stepError,
  });

  /**
   * Apply how one exchange ended to this run's bookkeeping, and announce it.
   * A split child settles alone: a recovered child completes with its own
   * terminal event and never becomes the run's result, and its siblings and
   * the join after them still run.
   */
  const settle = (
    target: Exchange,
    decision: ErrorDecision,
    step: Step<Adapter>,
    remaining: Step<Adapter>[],
    /** The failure a handler was asked about. */
    heard?: RoutecraftError,
  ): void => {
    const isChild = target.id !== parentExchangeId;
    const duration = Date.now() - startTime;
    switch (decision.kind) {
      case "dropped":
        if (!isChild) dropped = true;
        return;
      case "recovered":
        if (isChild) queue.push({ exchange: decision.exchange, steps: [] });
        else lastProcessedExchange = decision.exchange;
        return;
      case "deferred":
        if (!isChild) lastProcessedExchange = decision.exchange;
        return;
      case "refused":
        emitExchangeRefused(
          deps.context,
          deps.routeId,
          target,
          duration,
          decision.error,
        );
        if (!isChild) {
          refusedWith = decision.error;
          lastProcessedExchange = target;
        }
        break;
      case "failed":
      case "unhandled":
        announceFailure(deps, target, decision.error, duration, heard);
        if (!isChild) {
          failed = true;
          stepError = decision.error;
          lastProcessedExchange = target;
          if (decision.kind === "failed") decided = { answer: decision.answer };
        }
        break;
    }
    if (isChild) noteChildFailure(target, decision.error, step, remaining);
  };

  // Every exit, early returns and rethrows included, releases the split groups this run opened.
  try {
    while (queue.length > 0) {
      // An abandoned run's result is already discarded; further steps would only add side effects.
      if (deps.abortSignal?.aborted) break;

      const popped = queue.shift()!;
      const { steps } = popped;
      let exchange = popped.exchange;
      if (steps.length === 0) {
        // Emit route:exchange:completed for child exchanges when their steps are done
        if (
          exchange.id !== parentExchangeId &&
          seenChildExchanges.has(exchange.id) &&
          !failedChildExchanges.has(exchange.id)
        ) {
          const childStart = childStartTimes.get(exchange.id) ?? startTime;
          emitExchangeCompleted(
            deps.context,
            deps.routeId,
            exchange,
            Date.now() - childStart,
          );
        }
        lastProcessedExchange = exchange;
        continue;
      }

      // Emit route:exchange:started for child exchanges on first encounter
      if (
        exchange.id !== parentExchangeId &&
        !seenChildExchanges.has(exchange.id)
      ) {
        seenChildExchanges.add(exchange.id);
        const childNow = Date.now();
        childStartTimes.set(exchange.id, childNow);
        // On internals so aggregate can read child duration; they survive rewrap.
        setStartedAt(exchange, childNow);
        emitExchangeStarted(deps.context, deps.routeId, exchange);
      }

      const [step, ...remainingSteps] = steps;
      currentRemaining = remainingSteps;

      let childFailure: RoutecraftError | undefined;
      const joined =
        step.operation === OperationType.AGGREGATE
          ? splitGroupOf(exchange)
          : undefined;
      const failures =
        joined !== undefined ? groupFailures.get(joined) : undefined;
      // Held here because the aggregate gives its hold up as it runs.
      const joinParent =
        joined !== undefined ? splitParents()?.get(joined) : undefined;
      if (joined !== undefined && failures !== undefined) {
        // Siblings still on their way to the join finish their own steps first.
        const stillRunning = queue.some(
          (entry) =>
            splitHierarchyOf(entry.exchange).includes(joined) &&
            !(
              splitGroupOf(entry.exchange) === joined &&
              entry.steps[0]?.operation === OperationType.AGGREGATE
            ),
        );
        if (stillRunning) {
          queue.push(popped);
          continue;
        }
        const arrived = popped.failed ? [] : [exchange];
        for (let i = 0; i < queue.length;) {
          if (splitGroupOf(queue[i].exchange) === joined) {
            if (!queue[i].failed) arrived.push(queue[i].exchange);
            queue.splice(i, 1);
          } else {
            i++;
          }
        }
        const parents = splitParents();
        // The failure is the parent's: its error path and its caller see it.
        exchange = parents?.get(joined) ?? exchange;
        parents?.delete(joined);
        // The aggregate announces its own start; it never runs here.
        deps.context.emit("route:step:started", {
          routeId: deps.routeId,
          exchangeId: exchange.id,
          correlationId: exchange.headers[HeadersKeys.CORRELATION_ID] as string,
          operation: step.operation,
        });
        for (const child of arrived) {
          emitExchangeCompleted(
            deps.context,
            deps.routeId,
            child,
            Date.now() - (getStartedAt(child) ?? startTime),
          );
        }
        groupFailures.delete(joined);
        childFailure = joinFailure(failures);
      }

      // Prefer the DSL label (e.g., "log") over the raw OperationType (e.g., "tap")
      const stepLabel = step.label ?? step.operation;

      // Headers are frozen; rewrap keeps the id and internals.
      exchange = DefaultExchange.rewrap(exchange, {
        headers: { ...exchange.headers, [HeadersKeys.OPERATION]: stepLabel },
      });

      const adapterLabel = getAdapterLabel(step.adapter);
      exchange.logger.debug(
        {
          operation: stepLabel,
          ...(adapterLabel ? { adapter: adapterLabel } : {}),
        },
        "Processing step",
      );

      const stepStartTime = Date.now();
      const correlationId = exchange.headers[
        HeadersKeys.CORRELATION_ID
      ] as string;

      // Emit route:step:started event unless the step manages its own events
      if (!step.skipStepEvents) {
        deps.context.emit("route:step:started", {
          routeId: deps.routeId,
          exchangeId: exchange.id,
          correlationId,
          operation: stepLabel,
          ...(adapterLabel ? { adapter: adapterLabel } : {}),
        });
      }

      const reportStepCompleted = (outcome: StepOutcome): void => {
        if (step.skipStepEvents) return;
        deps.context.emit("route:step:completed", {
          routeId: deps.routeId,
          exchangeId: exchange.id,
          correlationId,
          operation: stepLabel,
          ...(adapterLabel ? { adapter: adapterLabel } : {}),
          duration: Date.now() - stepStartTime,
          ...("metadata" in outcome && outcome.metadata
            ? { metadata: outcome.metadata }
            : {}),
        });
      };

      try {
        if (childFailure) throw childFailure;
        const stepExchange = exchange;
        // Resolved by the walk for a built route; a hand-assembled one is asked directly.
        const declared = resolvedSites
          ? resolvedSites.declared.get(step)
          : undefined;
        const defers =
          declared !== undefined ||
          (resolvedSites === undefined &&
            deferDeclarationOf(step) !== undefined);
        const deferHandle = defers
          ? deferHandleFor(deps.context, deps.routeId, stepExchange, declared)
          : undefined;
        const stepHooks = stepHooksAround(deps, step);
        let entering = stepExchange;
        let parked: Exchange | undefined;
        let refusal: Error | undefined;
        if (stepHooks) {
          try {
            const decided = await stepHooks.before(stepExchange);
            if (decided.kind === "parked") parked = decided.exchange;
            else entering = decided.exchange;
          } catch (err) {
            if (!isOwnDecision(err, stepExchange.id)) throw err;
            refusal = err;
          }
          // The run may have been abandoned while a hook waited; its step must not start.
          if (deps.abortSignal?.aborted) break;
        }
        const perStep: StepContext = {
          ...stepContext,
          forward: deps.buildForward(entering),
          ...(deferHandle ? { defer: deferHandle } : {}),
          ...(declaresResume(step)
            ? { resume: resumeFnFor(deps.context, deps.route, entering) }
            : {}),
        };
        // Same conversion as executeStep, inline so a step costs no extra tick.
        let outcome: StepOutcome;
        if (refusal !== undefined) {
          outcome = refused(entering, refusal);
        } else if (parked !== undefined) {
          outcome = { kind: "complete", exchange: parked };
        } else {
          try {
            outcome = withoutStrayOutcome(
              step,
              await step.execute(entering, perStep),
            );
          } catch (err) {
            if (isOwnDecision(err, entering.id)) {
              outcome = refused(entering, err);
            } else {
              if (isOutcome(err)) {
                throw misplacedOutcome(`The ${stepLabel} step`, err);
              }
              if (!isDeferSignal(err)) throw err;
              outcome = {
                kind: "defer",
                exchange: entering,
                request: err.ticket,
              };
            }
          }
          if (stepHooks) {
            if (
              outcome?.kind === "fanOut" &&
              step.operation === OperationType.SPLIT
            ) {
              // Owned before the after hooks run, so a refused child still releases its group.
              for (const child of outcome.exchanges) {
                const opened = splitGroupOf(child);
                if (opened !== undefined) ownGroups.add(opened);
              }
            }
            const settled = outcome;
            try {
              outcome = await stepHooks.after(outcome);
            } catch (err) {
              // An aggregate hands back the parent: its refusal is the parent's failure.
              if (
                settled !== undefined &&
                "exchange" in settled &&
                settled.exchange !== undefined &&
                settled.exchange.id !== exchange.id
              ) {
                exchange = settled.exchange;
              }
              if (!isOwnDecision(err, exchange.id)) throw err;
              outcome = refused(exchange, err);
            }
          }
        }
        if (deferHandle && outcome?.kind !== "defer") {
          if (deferWasRaised(deferHandle)) {
            throw rcError("RC5032", undefined, {
              message: `Step "${stepLabel}" called ctx.defer() and then returned, so the exchange would have run on past the point it asked to stop at. Await or return the call, and let its rejection through any catch (isDeferSignal).`,
            });
          }
        }
        if (step === admissionStep) pendingSourceParse = false;
        if (step === lastPreAdmission) admitted = true;
        // Cleared only on a settled step, so a thrown attempt keeps the state for its retry.
        clearRevival(exchange);

        switch (outcome?.kind) {
          case "continue":
            queue.push({ exchange: outcome.exchange, steps: remainingSteps });
            break;
          case "complete":
            queue.push({ exchange: outcome.exchange, steps: [] });
            break;
          case "branch":
            queue.push({
              exchange: outcome.exchange,
              steps: [...outcome.steps, ...remainingSteps],
            });
            break;
          case "fanOut":
            for (const child of outcome.exchanges) {
              if (step.operation === OperationType.SPLIT) {
                const opened = splitGroupOf(child);
                if (opened !== undefined) ownGroups.add(opened);
              }
              queue.push({ exchange: child, steps: remainingSteps });
            }
            break;
          case "drop":
            break;
          case "refuse":
          case "fail": {
            if (
              outcome.kind === "refuse" &&
              !isOwnDecision(outcome.error, outcome.exchange.id)
            ) {
              throw rcError("RC5032", outcome.error, {
                message: `Step "${stepLabel}" returned a "refuse" outcome the framework did not raise for this exchange. A step refuses by returning outcome.refuse() from .validate(), or from a step() declared refuses: true.`,
              });
            }
            reportStepCompleted(outcome);
            const { exchange: ended } = outcome;
            const error = processError(outcome.error);
            const decision: ErrorDecision =
              outcome.kind === "refuse"
                ? { kind: "refused", exchange: ended, error }
                : {
                    kind: "failed",
                    exchange: ended,
                    error,
                    ...(outcome.answer ? { answer: outcome.answer } : {}),
                  };
            if (deps.rethrowUnhandled && ended.id === parentExchangeId) {
              // A nested segment hands the ending up; the outermost run announces it once.
              if (decision.kind === "refused") refusedWith = error;
              else {
                failed = true;
                stepError = error;
                decided = { answer: decision.answer };
              }
              lastProcessedExchange = ended;
              queue.length = 0;
              continue;
            }
            await observeError(deps, ended, error);
            settle(ended, decision, step, remainingSteps);
            continue;
          }
          case "park": {
            const originalError = processError(outcome.error);
            const parkedAt = await parkFromErrorPath(deps, {
              exchange: outcome.exchange,
              directive: outcome.directive,
              originalError,
              pendingSourceParse,
              admitted,
              failingStep: step,
              handler: "step",
              ...(outcome.input ? { schema: outcome.input } : {}),
            });
            reportAnswered(
              {
                context: deps.context,
                routeId: deps.routeId,
                exchange: outcome.exchange,
                originalError,
                failedOperation: stepLabel,
                correlationId,
                scope: "step",
                stepLabel,
              },
              "defer",
            );
            queue.push({ exchange: parkedAt, steps: [] });
            break;
          }
          case "defer": {
            if (
              outcome.exchange?.id !== stepExchange.id ||
              !redeemDeferTicket(outcome.request, stepExchange.id)
            ) {
              throw rcError("RC5032", undefined, {
                message: `Step "${stepLabel}" returned a "defer" outcome the kernel did not issue for this exchange. A step defers by declaring DEFERS and calling ctx.defer(), which carries where the exchange resumes; a deferral raised for one exchange cannot park another, or the same one twice.`,
              });
            }
            // A cancelled run must not leave a live resume link its caller saw fail.
            if (deps.abortSignal?.aborted) {
              throw rcError("RC5054", deps.abortSignal.reason, {
                message: `Step "${stepLabel}" raised a deferral after its run was cancelled; nothing was deferred.`,
              });
            }
            // Intake as well as the run's own signal, so stop can interrupt a notify hook that never settles.
            const notifySignal =
              outcome.request.notify !== undefined
                ? anySignal(deps.route.intakeSignal, deps.abortSignal)
                : undefined;
            const deferred = await deferExchange(
              deps.context,
              outcome.exchange,
              notifySignal
                ? { ...outcome.request, notifySignal }
                : outcome.request,
              deps.routeId,
              deps.abortSignal,
            );
            queue.push({ exchange: deferred, steps: [] });
            break;
          }
          default:
            // A kind this engine does not schedule (a plugin built against a
            // later release, a misspelling) must not read as success with the
            // tail silently skipped.
            throw rcError("RC5032", undefined, {
              message: `Step "${stepLabel}" returned an outcome of kind "${String(
                (outcome as { kind?: unknown } | null | undefined)?.kind,
              )}", which this engine cannot schedule. Return continue, complete, drop, branch, fanOut or defer.`,
            });
        }

        reportStepCompleted(outcome);
      } catch (error) {
        const err = processError(error);
        // The children ended as they were joined: a join that throws is the parent's failure.
        if (joinParent !== undefined && exchange.id !== joinParent.id) {
          exchange = joinParent;
        }
        if (!deps.abortSignal?.aborted) {
          deps.context.emit(
            "route:step:error",
            {
              routeId: deps.routeId,
              error: err,
              route: deps.route,
              exchangeId: exchange.id,
              operation: stepLabel,
            },
            exchange,
          );
        }

        noteFailingStep(exchange, err, step);

        const decision = await decideError(deps, {
          exchange,
          error: err,
          stepLabel,
          pendingSourceParse,
          admitted,
          step: failingStepOf(exchange, err) ?? step,
        });
        if (decision.kind === "unhandled") {
          // Inside a nested segment the wrapping step decides, not the default error path.
          if (deps.rethrowUnhandled && exchange.id === parentExchangeId) {
            throw err;
          }
          if (decision.error === err) {
            logDecision(exchange, err, {
              operation: stepLabel,
              ...(adapterLabel ? { adapter: adapterLabel } : {}),
            });
          }
        }
        settle(exchange, decision, step, remainingSteps, err);
        // A decided failure ends the run: the pipeline does not resume after a handler.
        if (
          exchange.id === parentExchangeId &&
          (decision.kind !== "unhandled" || deps.definition.errorHandler)
        ) {
          return finish();
        }

        // No return: remaining split children still need processing.
      }
    }
  } finally {
    const parentMap = splitParents();
    if (parentMap && parentMap.size > 0) {
      for (const groupId of ownGroups) {
        const parentEx = parentMap.get(groupId);
        if (parentEx) {
          // Only clean up groups that are NOT part of a nested hierarchy
          if (!splitHierarchyOf(parentEx).includes(groupId)) {
            parentMap.delete(groupId);
          }
        }
      }
    }
  }

  // The drop flag lives on shared internals, so it is visible through rewraps.
  if (isDropped(exchange)) {
    dropped = true;
  }

  return finish();
}

interface QueueEntry {
  exchange: Exchange;
  steps: Step<Adapter>[];
  /** A failed split child, parked at the join that follows it. */
  failed?: true;
}

/**
 * Where the join of the innermost open split sits in `steps`, or -1.
 * `depth` counts splits already opened ahead of `steps`.
 */
function joinIndex(steps: readonly Step<Adapter>[], depth = 0): number {
  for (let i = 0; i < steps.length; i++) {
    const operation = steps[i].operation;
    if (operation === OperationType.SPLIT) depth++;
    else if (operation === OperationType.AGGREGATE && depth-- === 0) return i;
  }
  return -1;
}

/**
 * Synthetic adapter carriers for the positions that surround the chain
 * tail. Distinct adapter ids so telemetry correlating by `adapter` can tell
 * retry re-runs (`routecraft.retry`) from deadline guards
 * (`routecraft.timeout`) without parsing the step label. No carrier has
 * behaviour; the provider's position does the work.
 */
type PositionName = "circuitBreaker" | "retry" | "timeout" | "concurrency";

const POSITION_CARRIERS: Record<
  PositionName,
  { readonly operation: OperationType; readonly adapter: Adapter }
> = {
  circuitBreaker: {
    operation: OperationType.CIRCUIT_BREAKER,
    adapter: { adapterId: "routecraft.circuitBreaker" },
  },
  retry: {
    operation: OperationType.PROCESS,
    adapter: { adapterId: "routecraft.retry" },
  },
  timeout: {
    operation: OperationType.PROCESS,
    adapter: { adapterId: "routecraft.timeout" },
  },
  concurrency: {
    operation: OperationType.CONCURRENCY,
    adapter: { adapterId: "routecraft.concurrency" },
  },
};

/**
 * Convert a nested segment run's result into the {@link StepOutcome} the
 * outer pipeline schedules: a deliberately dropped run resolves as a
 * drop, every other run continues with the produced exchange. Shared by
 * the timeout / retry / circuit-breaker segment builders so the mapping
 * lives in one place.
 *
 * A run that deferred inside the segment has already been answered, so it
 * maps to `complete` rather than a second `defer`: the outer run schedules
 * nothing further and the exchange is deferred once.
 */
function segmentResultToOutcome(result: RunResult): StepOutcome {
  if (result.decided) {
    const { answer } = result.decided;
    return {
      kind: "fail",
      exchange: result.exchange,
      error: result.error as Error,
      ...(answer !== undefined ? { answer } : {}),
    };
  }
  if (result.refused) return refused(result.exchange, result.error as Error);
  if (result.dropped) return { kind: "drop" } as const;
  if (isDeferredRun(result.exchange)) {
    return { kind: "complete", exchange: result.exchange } as const;
  }
  return { kind: "continue", exchange: result.exchange } as const;
}

/**
 * One position that surrounds the chain tail, as a step of the run.
 *
 * The provider decides how often, and whether, the tail runs; the executor
 * owns what one run of it is. `attempt` runs the tail through a nested
 * executor that rethrows instead of failing the exchange, so the position
 * sees each failure and the outer run sees only the outcome it returns.
 *
 * The abandon signal is read per execution from the step context, never at
 * build time: an outer timeout mints one per attempt.
 *
 * A resumed continuation re-enters its deferring step with the same deferred
 * state on every attempt, even after a settled step inside an earlier
 * attempt cleared it, so a later retryable failure does not restart the
 * deferring step from scratch.
 */
function buildPositionStep(
  deps: ExecutorDeps,
  segment: Step<Adapter>[],
  position: Position,
  name: PositionName,
): Step<Adapter> {
  const carrier = POSITION_CARRIERS[name];
  return {
    operation: carrier.operation,
    label: name,
    adapter: carrier.adapter,
    skipStepEvents: true,
    execute(exchange, ctx) {
      const abandon = ctx?.signal ?? deps.abortSignal;
      const revival = peekRevival(exchange);
      return position.run({
        routeId: deps.routeId,
        scope: "route",
        stepLabel: "route",
        route: deps.route,
        exchange,
        signal: anySignal(deps.route.intakeSignal, abandon),
        ...(abandon ? { abandon } : {}),
        mustWait: deps.admissionMustWait === true,
        forward: deps.buildForward(exchange),
        emit: (event, details) => deps.context.emit(event, details),
        async attempt(signal) {
          if (revival !== undefined) setRevival(exchange, revival);
          return segmentResultToOutcome(
            await runPipeline(
              nestedDeps(deps, segment, {
                rethrowUnhandled: true,
                abortSignal: signal,
              }),
              exchange,
              Date.now(),
            ),
          );
        },
      });
    },
  };
}

/**
 * Executor deps for a nested `runPipeline` invocation: same route identity
 * and capabilities, but the step array carries only the wrapped segment and
 * no `errorHandler` / `retry` / `timeout` (the outer invocation owns filter
 * #1 and the segment wrappers themselves; omitting them here is also what
 * stops the nested run from re-wrapping recursively).
 *
 * Two callers, distinguished by `opts`:
 * - Resilience segments (timeout / retry / circuit breaker) pass
 *   `rethrowUnhandled: true` so a failed attempt throws out of the nested
 *   run and the segment step can react, and the timeout segment additionally
 *   passes its `abortSignal` so an expired attempt stops scheduling.
 * - Multicast paths omit `rethrowUnhandled` so a path that throws resolves
 *   through the default error path for its own clone (firing that exchange's
 *   `route:error` / `context:error` / `route:exchange:failed`) rather than
 *   propagating, so one failing path neither rejects `runPaths` nor disturbs
 *   the others, while still forwarding any outer `abortSignal` so a
 *   route-scope timeout can stop in-flight paths.
 *
 * The empty definition is deliberately outside `CHAIN_SURVIVAL`: a nested
 * segment is not a re-entry, so it has nothing to declare per position. The
 * invocation above it already applied the chain.
 */
function nestedDeps(
  deps: ExecutorDeps,
  segment: Step<Adapter>[],
  opts: {
    rethrowUnhandled?: boolean;
    abortSignal?: AbortSignal | undefined;
  } = {},
): ExecutorDeps {
  return {
    routeId: deps.routeId,
    context: deps.context,
    route: deps.route,
    buildForward: deps.buildForward,
    ...(opts.rethrowUnhandled ? { rethrowUnhandled: true } : {}),
    ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
    ...(deps.runKind ? { runKind: deps.runKind } : {}),
    ...(deps.admissionMustWait ? { admissionMustWait: true } : {}),
    definition: { steps: segment },
  };
}

/**
 * Build the detached-release runner handed out by `captureDownstream`.
 *
 * Module-level on purpose, for two verified reasons:
 *
 * - The returned closure must capture ONLY route-stable state (`deps` and
 *   the downstream step array). Building it inside `runPipeline` would chain
 *   it to that invocation's activation context (pinning the capturing
 *   arrival's queue for as long as the runner is retained) and, worse, to
 *   `deps.abortSignal`: when the capturing arrival ran inside a route-scope
 *   timeout / concurrency attempt, that per-attempt signal can abort later
 *   and would permanently poison every future release into scheduling zero
 *   steps. A released exchange is a fresh detached flow, so it inherits NO
 *   abort signal.
 * - For a holding operation (debounce) the released exchange IS the route's
 *   primary flow, not a side effect, so unlike fan-out paths the detached
 *   run honors the route-scope `.error()` handler and enforces the route's
 *   `.output()` schemas before completion. Both are read from
 *   `deps.route.definition` (the full definition) because the capturing
 *   invocation may be a nested segment whose own `deps.definition` has them
 *   stripped.
 *
 * The released exchange gets its own `route:exchange:started` / `:completed`
 * lifecycle pair, and the whole release flow (pipeline, output validation,
 * completion emit) is `trackTask`ed so `drain()` waits for it whether or not
 * the caller awaits the runner.
 */
function makeDownstreamRunner(
  deps: ExecutorDeps,
  downstream: Step<Adapter>[],
): (exchange: Exchange) => Promise<{ failed: boolean; dropped: boolean }> {
  return (releaseExchange) => {
    const release = runDetachedPipeline(
      deps,
      downstream,
      releaseExchange,
      "debounce",
    );
    deps.route.trackTask(release);
    return release;
  };
}

/**
 * Run `steps` against `exchange` as a detached, first-class run of the
 * route: its own `route:exchange:started` / `:completed` pair, the route-scope
 * `.error()` handler honoured, and the route's `.output()` schemas enforced
 * before completion.
 *
 * Two callers, sharing the run's shape but not its chain. `debounce`
 * releases a held exchange into the steps that follow it, and a resume
 * revives a deferred exchange into its continuation. Neither is a side-effect
 * clone: in both cases the exchange IS the route's primary flow, resuming
 * partway down a pipeline whose earlier steps must not re-run.
 *
 * `kind` is what separates them, because the chain above the entry point
 * means different things for each: a released exchange is work the route
 * held back and never admitted, while a resumed one entered the route once
 * and was admitted then. Which positions apply is declared per position in
 * `chain-policy.ts` rather than decided here.
 *
 * The run inherits NO abort signal. A signal from the capturing attempt (a
 * route-scope timeout) can fire long after, and a detached run is a fresh
 * flow rather than a continuation of that attempt.
 *
 * @param kind - Which detached run this is, selecting the chain policy
 *
 * @internal
 */
export function runDetachedPipeline(
  deps: ExecutorDeps,
  downstream: ReadonlyArray<Step<Adapter>>,
  releaseExchange: Exchange,
  kind: DetachedKind,
): Promise<DetachedResult> {
  // Entered before `:started` and left after the terminal event, like a
  // route's handler: a continuation or a debounce release runs on its own.
  const leave = lineageOf(deps.context).enter(
    releaseExchange.id,
    deps.routeId,
    journeyOfHeaders(releaseExchange.headers, false),
  );
  return (async (): Promise<DetachedResult> => {
    const start = Date.now();
    emitExchangeStarted(deps.context, deps.routeId, releaseExchange);
    const routeDefinition = deps.route.definition;
    const slots = detachedSlots(deps, kind);
    const runKind: RunKind = kind === "admission" ? "resume" : kind;
    const nested: ExecutorDeps = {
      routeId: deps.routeId,
      context: deps.context,
      route: deps.route,
      buildForward: deps.buildForward,
      definition: detachedDefinition(routeDefinition, downstream, kind),
      ...(deps.positions ? { positions: deps.positions } : {}),
      ...(CHAIN_SURVIVAL.concurrency[kind].mustNotRefuse
        ? { admissionMustWait: true }
        : {}),
      ...(slots ? { slots } : {}),
      // An admission park resumes like any other continuation.
      runKind,
    };
    let result = await runPipeline(nested, releaseExchange, start);
    result = await applyExitSlot(nested, result, runKind, "beforeOutput");

    result = await applyOutputStage(
      nested,
      routeDefinition.discovery?.output,
      result,
      start,
    );
    result = await applyExitSlot(nested, result, runKind, "afterOutput");

    // A deferred run already had its terminal event, `route:exchange:deferred`.
    if (hasCompleted(result)) {
      emitExchangeCompleted(
        deps.context,
        deps.routeId,
        releaseExchange,
        Date.now() - start,
        result.exchange,
      );
    }
    return {
      failed: result.failed,
      ...(result.refused ? { refused: true } : {}),
      dropped: result.dropped,
      deferred: result.deferred,
      exchange: result.exchange,
      ...(result.error !== undefined
        ? {
            error: result.refused
              ? result.error
              : failureOf(
                  result.error,
                  { routeId: deps.routeId, exchangeId: releaseExchange.id },
                  result.decided,
                ),
          }
        : {}),
    };
  })().finally(leave);
}

/**
 * What a detached run reports back. `error` is present exactly when
 * `failed` or `refused` is true and the error reached the run's boundary, which is
 * what a resume needs to cache as the deferral's continuation result.
 *
 * @internal
 */
export interface DetachedResult {
  failed: boolean;
  dropped: boolean;
  /**
   * The run deferred at a `.defer()`. Distinct from every other outcome:
   * the exchange is neither finished nor failed, and its terminal body is
   * the `Deferred` acknowledgment rather than the route's output. A caller
   * that treats it as a completion publishes both a false receipt and the
   * next deferral's resume token.
   */
  deferred: boolean;
  /** The route refused the work itself; `error` carries kind and reason. */
  refused?: boolean;
  exchange: Exchange;
  error?: unknown;
}

const PER_ATTEMPT_ADAPTER: Adapter = { adapterId: "routecraft.hooks" };

/**
 * The `exit` slot: plugin hooks over an exchange that completed, in two
 * passes around the output stage. `observe` and `mutate` run before it, so
 * what they add is what the caller receives and what the route's `.output()`
 * schema checks. `validate` runs after it, over the reply the caller would
 * receive, so neither a transforming schema nor an `.error()` recovery of an
 * output failure can hand back a reply the check never saw.
 *
 * Only a completed run reaches it: a run that dropped, parked or failed has
 * nothing to hand the caller. A hook that throws fails the exchange with its
 * error; the work is done, so there is nothing for an `.error()` handler to
 * recover.
 *
 * @internal
 */
export async function applyExitSlot(
  deps: ExecutorDeps,
  result: RunResult,
  kind: RunKind,
  pass: "beforeOutput" | "afterOutput",
): Promise<RunResult> {
  if (!hasCompleted(result)) return result;
  const table = deps.context.hooks;
  if (!table) return result;
  const tags = routeTags(deps.route.definition);
  const hooks = table
    .forRoute("exit", deps.routeId, tags)
    .filter(
      (entry) =>
        ((entry.hook as ExchangeHook).phase === "validate") ===
        (pass === "afterOutput"),
    );
  if (hooks.length === 0) return result;
  try {
    const exchange = await runExchangeHooks(table, hooks, result.exchange, {
      routeId: deps.routeId,
      tags,
      slot: "exit",
      kind,
    });
    return { ...result, exchange };
  } catch (thrown) {
    const err = processError(thrown);
    const exchange = result.exchange;
    const duration = Date.now() - (getStartedAt(exchange) ?? Date.now());
    if (ownRefusalOf(err, exchange.id) === "decision") {
      await observeError(deps, exchange, err);
      emitExchangeRefused(deps.context, deps.routeId, exchange, duration, err);
      return { ...result, refused: true, error: err };
    }
    // The one place this failure is logged: the hook threw after the work
    // completed, so no handler ring sees it.
    exchange.logger.error({ err, slot: "exit" }, err.meta.message);
    announceFailure(deps, exchange, err, duration);
    return { ...result, failed: true, error: err };
  }
}

/**
 * The `perAttempt` slot: every wrapper a plugin placed there surrounds one
 * attempt of the chain tail, the first listed outermost. A wrapper may time,
 * trace or guard the attempt and may throw; the exchange the attempt
 * produced is what continues.
 */
function buildPerAttemptSegmentStep(
  deps: ExecutorDeps,
  segment: Step<Adapter>[],
  wrappers: readonly InstalledHook[],
): Step<Adapter> {
  return {
    operation: OperationType.HOOKS,
    label: "perAttempt",
    adapter: PER_ATTEMPT_ADAPTER,
    skipStepEvents: true,
    async execute(exchange, ctx) {
      let result: Awaited<ReturnType<typeof runPipeline>> | undefined;
      const info = {
        routeId: deps.routeId,
        tags: deps.slots?.tags ?? [],
        exchangeTags: exchangeTagsOf(exchange),
        slot: "perAttempt",
        kind: deps.runKind ?? ("normal" as const),
      };
      let attempt: Promise<void> | undefined;
      let proceed = (): Promise<void> => {
        if (attempt) {
          throw rcError("RC1115", undefined, {
            message: `A perAttempt wrapper on route "${deps.routeId}" called proceed() twice. A wrapper surrounds one attempt; retrying is the retry position's job.`,
          });
        }
        attempt = runPipeline(
          nestedDeps(deps, segment, {
            rethrowUnhandled: true,
            abortSignal: ctx?.signal ?? deps.abortSignal,
          }),
          exchange,
          Date.now(),
        ).then((outcome) => {
          result = outcome;
        });
        return attempt;
      };
      for (let i = wrappers.length - 1; i >= 0; i--) {
        const wrapper = wrappers[i]!.hook as WrapperHook;
        const inner = proceed;
        proceed = () => wrapper.wrap(inner, exchange, info);
      }
      // Settle the attempt even if the wrapper did not await it, so retry never overlaps.
      try {
        await proceed();
      } catch (err) {
        await attempt?.catch(() => undefined);
        throw err;
      }
      await attempt;
      if (!result) {
        throw rcError("RC1115", undefined, {
          message: `A perAttempt wrapper on route "${deps.routeId}" returned without calling proceed(). A wrapper surrounds the attempt; to stop it, throw.`,
        });
      }
      return segmentResultToOutcome(result);
    },
  };
}
