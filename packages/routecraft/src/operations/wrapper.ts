import type { Adapter, Step, StepContext, StepOutcome } from "../types.ts";
import type { StepWrapper } from "../kernel/steps.ts";
import { getAdapterLabel } from "../types.ts";
import {
  type Exchange,
  getExchangeContext,
  getExchangeRoute,
  HeadersKeys,
  OperationType,
} from "../exchange.ts";
import { rcError } from "../error.ts";
import type { AnyPort } from "../kernel/port.ts";
import {
  NESTED_STEPS,
  DEFERS,
  RESUMES,
  WRAPPER_IDENTITY,
} from "../dsl-symbol.ts";
import type { Identity } from "../kernel/continuation/identity.ts";
import {
  type DeferDeclaration,
  type NestedSteps,
  declaresResume,
  deferDeclarationOf,
  nestedStepsOf,
} from "../kernel/continuation/sites.ts";
import { executeStep } from "../kernel/continuation/signal.ts";
import { startTimer } from "../shared/timer.ts";

/**
 * Operation kinds that resilience wrappers cannot safely wrap. Validated
 * at construction time by {@link WrapperStep} so misuse fails when the
 * route is built, not at first dispatch.
 *
 * - `aggregate`: a join point that consumes pending sibling exchanges
 *   via the executor's `takePending` capability. That shared pending
 *   state cannot be isolated per wrapper execution, so retry/recovery
 *   semantics around it are undefined. Wrap the steps UPSTREAM of
 *   `.aggregate()` instead.
 * - `split`: emits children via a `fanOut` outcome. A recovering
 *   wrapper would have to convert a fan-out failure into a single
 *   recovered exchange, silently changing the pipeline's cardinality.
 *   Wrap the steps DOWNSTREAM of `.split()` instead.
 * - `debounce`: holds exchanges OUTSIDE the pipeline queue across
 *   arrivals (N in, 1 released later via a detached run), the same
 *   shared-state / cardinality profile as aggregate. Its execute never
 *   fails per-exchange, so a wrapper could never trigger, while a
 *   step-scope `.error()` would falsely suggest it covers failures of
 *   the RELEASED exchange (those run detached, bypassing wrappers).
 *   Wrap the steps DOWNSTREAM of `.debounce()` instead.
 *
 * A step that always defers (a `"next-step"` `DEFERS` declaration, the
 * shipped `.defer()` included) is refused too, by its declaration rather
 * than by its operation. It never fails per-exchange, so a recovering
 * wrapper could never trigger, while the ones that CAN act would each act
 * wrongly: `.retry()` would re-defer an exchange that did not fail,
 * `.timeout()` would bound a wait that is measured in days and lives in
 * the store rather than in this process, and `.cache()` would replay a
 * single-use resume token to a second exchange. Put `.error()` at route
 * scope instead, where it also catches the revival failures a resume
 * re-enters through.
 *
 * @internal
 */
const NON_WRAPPABLE_OPERATIONS: ReadonlySet<OperationType> = new Set([
  OperationType.AGGREGATE,
  OperationType.SPLIT,
  OperationType.DEBOUNCE,
]);

/**
 * The position a step-scope wrapper fills at run time: the port it resolves
 * the provider from, and the builder method that placed it, for the
 * diagnostic when nobody provides the port.
 */
export interface RequiredPosition {
  readonly port: AnyPort;
  readonly method: string;
  /** The provider member the position is built from, when not `method`. */
  readonly member?: string;
}

/**
 * What a step digests of the options it was given: a copy of a plain
 * object, so a caller that edits it afterwards cannot move the identity away
 * from the behaviour already resolved, and without `label`, which only
 * names events. Anything else is kept as it is, so the walk still sees, and
 * reports, a class instance.
 *
 * @internal
 */
export function givenOptions(options: unknown): unknown {
  if (options === null || typeof options !== "object") return options;
  const proto: unknown = Object.getPrototypeOf(options);
  if (proto !== Object.prototype && proto !== null) return options;
  const behaviour = { ...(options as Record<string, unknown>) };
  delete behaviour["label"];
  return behaviour;
}

/**
 * Abstract base for "dual-mode wrapper" operations: a single concept
 * (`.error()`, `.retry()`, `.timeout()`, `.cache()`, ...) that
 * applies at either route scope (when staged before `.from()`) or step
 * scope (when chained after `.from()`). The route-scope path is wired
 * by the builder via existing fields on `RouteDefinition`. The
 * step-scope path is wired by wrapping the *immediately next* step in a
 * concrete `WrapperStep` subclass.
 *
 * Subclasses implement {@link WrapperStep.runInner}: run the inner step
 * and return its {@link StepOutcome} (usually unchanged), substitute a
 * recovery outcome on failure, or rethrow (signals an unrecoverable
 * error for the pipeline executor to handle).
 *
 * The template `execute()` handles the boilerplate: emitting the
 * inner step's `route:step:started` / `route:step:completed` events with the inner
 * label (so the wrapper is observationally invisible) around the
 * subclass's `runInner`, and passing the inner's outcome through to the
 * executor, which owns all scheduling.
 *
 * Every step-scope wrapper (retry, cache, timeout, circuit breaker and the
 * rest) extends it.
 */
export abstract class WrapperStep<
  T extends Adapter = Adapter,
> implements Step<T> {
  /**
   * Operation kind delegated from the inner step so observers see the
   * wrapped operation's identity, not a generic "wrapper".
   */
  readonly operation: Step<T>["operation"];
  /** Adapter delegated from the inner step. */
  readonly adapter: T;
  /** Display label delegated from the inner step. */
  readonly label?: string;
  /**
   * The wrapper emits its own `route:step:started` / `route:step:completed` events
   * with the inner step's label, so the executor must not emit a generic
   * pair around the wrapper.
   */
  readonly skipStepEvents = true;

  /**
   * Forward the inner step's sub-pipelines so a wrapper is transparent to
   * framework-level walks of the route's step tree.
   *
   * Without this a wrapped nesting step hides everything inside it: a
   * `.error(h).multicast((b) => b.defer(...))` route resolved zero
   * defer sites, which silently disabled the build-time refusals AND the
   * startup check, and then failed at runtime, after the approver had
   * already been notified, with a diagnostic telling the user to build the
   * route through `craft()` (which they had).
   *
   * @internal
   */
  [NESTED_STEPS](): ReadonlyArray<NestedSteps> {
    return nestedStepsOf(this.inner);
  }

  /**
   * Forward what the inner step declares about deferring and resuming, for
   * the same reason nested steps are forwarded: the walk and the executor
   * see the wrapper, and the handle they build for it reaches the inner
   * step through the context the wrapper passes on.
   *
   * @internal
   */
  [DEFERS](): DeferDeclaration | undefined {
    return deferDeclarationOf(this.inner);
  }

  /** @internal */
  [RESUMES](): boolean {
    return declaresResume(this.inner);
  }

  /**
   * Run the inner step. A subclass calls this rather than
   * `this.inner.execute`: a deferral the step raises through
   * `ctx.defer()` comes back as its `defer` outcome, where a direct call
   * would see a rejection and treat a deferral as a failure.
   */
  protected runStep(
    exchange: Exchange,
    ctx: StepContext,
  ): Promise<StepOutcome> {
    return executeStep(this.inner, exchange, ctx);
  }

  constructor(protected readonly inner: Step<T>) {
    if (inner.operation === OperationType.CHOICE) {
      throw rcError("RC5003", undefined, {
        message:
          "A wrapper (.error(), .retry(), .timeout(), .cache() and the like) covers the one step after it, and .choice() is a fork in the route rather than a step: the steps of the chosen branch run after it, outside the wrapper. " +
          "Put the wrapper on the step inside the branch, such as when(isLarge, (b) => b.error(handler).to(ledger)), or put .error() before .from(), where it covers every branch.",
      });
    }
    if (
      NON_WRAPPABLE_OPERATIONS.has(inner.operation) ||
      deferDeclarationOf(inner)?.revival === "next-step"
    ) {
      throw rcError("RC5003", undefined, {
        message:
          `Wrapper operations (.error() / .retry() / .timeout() / .throttle() / .circuitBreaker() / .concurrency() / .cache() / .delay()) cannot wrap "${inner.operation}" steps, or a step that always defers. ` +
          `Aggregate consumes pending siblings (shared join state), split fans out children, debounce holds exchanges ` +
          `outside the queue for a later detached release, and defer defers the exchange durably outside this process; ` +
          `all have semantics that conflict with per-execution wrapper recovery. Wrap the steps downstream of ` +
          `split/debounce/defer or upstream of aggregate instead, or put .error() at route scope.`,
      });
    }
    this.operation = inner.operation;
    this.adapter = inner.adapter;
    if (inner.label !== undefined) this.label = inner.label;
  }

  /**
   * The step this wrapper folds around, for build-time walks that must see
   * through a stack of wrappers (e.g. assigning a step-scope cache its site).
   *
   * @internal
   */
  get wrapped(): Step<T> {
    return this.inner;
  }

  /**
   * This wrapper's identity and the step it folds around, for the walk
   * that digests a pipeline.
   *
   * @internal
   */
  [WRAPPER_IDENTITY](): Identity & { readonly inner: Step<Adapter> } {
    return {
      ...this.identityOptions(),
      kind: this.wrapperKind,
      inner: this.inner as Step<Adapter>,
    };
  }

  /**
   * The port this wrapper resolves a provider from when an exchange reaches
   * it, or `undefined` for a wrapper that runs on its own (`.error()`,
   * `.delay()`).
   *
   * The route checks it at start, so an application whose plugins provide
   * no `RESILIENCE` refuses to start with a step-scope `.retry()`, and one
   * with no `CACHE_STORE` with a step-scope `.cache()` that names no
   * `provider`, the way it already does with the route-scope twin, instead
   * of reporting ready and failing the first exchange. The position
   * itself is still built on first use: its state is per application, and a
   * definition shared across applications keeps one per application.
   *
   * @internal
   */
  get requiredPosition(): RequiredPosition | undefined {
    return undefined;
  }

  /**
   * The wrapper's stable, namespaced kind: `routecraft.retry`. A class
   * name would not survive a minifier.
   */
  protected abstract readonly wrapperKind: string;

  /**
   * The options that define this wrapper, for the digest a deferred
   * exchange resumes against and a cache keys on. Without them, editing an
   * `.error()` handler's recovery value or a `.retry()` predicate would
   * leave both unchanged.
   *
   * Return the configuration, not runtime state: callables as themselves,
   * plain data as plain data, and never a controller, bucket or other live
   * object. A wrapper with no options returns `{}`.
   *
   * Abstract so a new wrapper cannot silently stay out of the digest.
   */
  protected abstract identityOptions(): Omit<Identity, "kind">;

  /**
   * Run the inner step with whatever extra behaviour the subclass adds
   * and return the outcome the pipeline should act on. Return the
   * inner's outcome unchanged when it succeeded; return a substitute
   * outcome (e.g. `continue` with a recovered exchange) when the
   * wrapper handled a failure. Throw to signal the wrapper could not
   * recover; the executor will then fall through to the route-level
   * error handler (or fail the exchange when none is set).
   *
   * There is no scheduling to intercept: the inner step never sees the
   * work queue, so a failed inner step has, by construction, scheduled
   * nothing. The pre-outcome engine required subclasses to capture and
   * replay inner queue pushes (and clear them on recovery); that whole
   * protocol is gone.
   *
   * @param exchange Live exchange to feed to the inner step.
   * @param ctx Executor capability passthrough for the inner step.
   * @returns Outcome the executor schedules.
   */
  protected abstract runInner(
    exchange: Exchange,
    ctx: StepContext,
  ): Promise<StepOutcome>;

  /**
   * Template method called by the pipeline executor. Emits the inner
   * step's lifecycle events with the inner label, delegates to
   * {@link runInner}, and returns the outcome for the executor to
   * schedule. Wrapper-specific failure events are emitted by the
   * subclass before it rethrows.
   */
  async execute(exchange: Exchange, ctx: StepContext): Promise<StepOutcome> {
    const route = getExchangeRoute(exchange);
    const context = getExchangeContext(exchange);
    const stepLabel = this.label ?? String(this.operation);
    const adapterLabel = getAdapterLabel(this.adapter);
    const correlationId = exchange.headers[
      HeadersKeys.CORRELATION_ID
    ] as string;
    const routeId = route?.definition.id;
    // The wrapper only emits step lifecycle events when the inner
    // step does NOT manage its own. Steps with `skipStepEvents = true`
    // (filter, choice, choice's halt, child wrappers in a stack) emit
    // their own pair, so the wrapper must stay silent to avoid
    // duplicates.
    const innerOwnsEvents = this.inner.skipStepEvents === true;
    const shouldEmitEvents = !innerOwnsEvents && route && context && routeId;

    if (shouldEmitEvents) {
      context.emit("route:step:started", {
        routeId,
        exchangeId: exchange.id,
        correlationId,
        operation: stepLabel,
        ...(adapterLabel ? { adapter: adapterLabel } : {}),
      });
    }

    const elapsed = startTimer();
    let outcome: StepOutcome;
    try {
      outcome = await this.runInner(exchange, ctx);
    } catch (err) {
      // Emit route:step:failed before propagating so observers see a
      // balanced started -> failed pair. This matters for stacked
      // wrappers where an inner wrapper threw and an outer wrapper
      // recovers; without this, the inner wrapper's started event
      // would never have a closing event.
      if (shouldEmitEvents) {
        context.emit("route:step:failed", {
          routeId,
          exchangeId: exchange.id,
          correlationId,
          operation: stepLabel,
          ...(adapterLabel ? { adapter: adapterLabel } : {}),
          duration: elapsed(),
          error: err instanceof Error ? err.message : String(err),
        });
      }
      throw err;
    }

    if (shouldEmitEvents) {
      context.emit("route:step:completed", {
        routeId,
        exchangeId: exchange.id,
        correlationId,
        operation: stepLabel,
        ...(adapterLabel ? { adapter: adapterLabel } : {}),
        duration: elapsed(),
        // Mirror the executor: forward the adapter-populated observability
        // metadata carried on the inner step's outcome.
        ...("metadata" in outcome && outcome.metadata
          ? { metadata: outcome.metadata }
          : {}),
      });
    }

    return outcome;
  }
}

/**
 * What a plugin wrapper does around the step it wraps: call `next()` to run
 * that step and return its outcome, a substitute, or throw.
 */
export type WrapperRun = (
  next: () => Promise<StepOutcome>,
  exchange: Exchange,
  ctx: StepContext,
) => Promise<StepOutcome>;

class PluginWrapperStep<T extends Adapter> extends WrapperStep<T> {
  protected override readonly wrapperKind: string;

  constructor(
    inner: Step<T>,
    private readonly run: WrapperRun,
    private readonly identity: Identity,
  ) {
    super(inner);
    this.wrapperKind = identity.kind;
  }

  protected override identityOptions(): Omit<Identity, "kind"> {
    const { version, options } = this.identity;
    return {
      ...(version !== undefined ? { version } : {}),
      options: options ?? {},
    };
  }

  protected override runInner(
    exchange: Exchange,
    ctx: StepContext,
  ): Promise<StepOutcome> {
    return this.run(() => this.runStep(exchange, ctx), exchange, ctx);
  }
}

/**
 * Build what a plugin's `wrappers` entry returns: the wrapper folded around
 * the next step. It is a {@link WrapperStep}, so the inner step's events,
 * the operations no wrapper may wrap (`RC5003`) and the stacking order are
 * those of the core wrappers.
 *
 * The identity enters the continuation digest and a step cache's key: state
 * in `options` everything that configures the wrapper, and bump `version`
 * when its behaviour changes in a way the options do not show.
 *
 * @param run - What happens around the wrapped step
 * @param identity - The wrapper's namespaced kind (`acme.bulkhead`), version and options
 * @returns The fold a `wrappers` entry hands back
 *
 * @example
 * ```ts
 * definePlugin({
 *   id: "acme.bulkhead",
 *   wrappers: {
 *     bulkhead: (opts: { max: number }) =>
 *       wrapper((next) => limiter(opts.max).run(next), {
 *         kind: "acme.bulkhead",
 *         options: opts,
 *       }),
 *   },
 * });
 * ```
 */
export function wrapper(run: WrapperRun, identity: Identity): StepWrapper {
  return (inner) => new PluginWrapperStep(inner, run, identity);
}
