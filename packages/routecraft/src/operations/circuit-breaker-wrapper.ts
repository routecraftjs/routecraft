import { type Exchange, DefaultExchange } from "../exchange.ts";
import { rcError } from "../error.ts";
import { defaultLogger, type Logger } from "../logger.ts";
import type { CraftContext } from "../context.ts";
import type { ForwardFn, Route } from "../route.ts";
import type { RouteKey } from "../kernel/positions.ts";
import type { Adapter, Step, StepContext, StepOutcome } from "../types.ts";
import { WrapperStep, givenOptions, type RequiredPosition } from "./wrapper.ts";
import type { Identity } from "../kernel/continuation/identity.ts";
import { type Duration, parseDuration } from "../shared/duration.ts";
import { rejectStaleOptions } from "../shared/stale-options.ts";
import { defaultRetryOn } from "./retry-wrapper.ts";
import { RouteScopedController } from "./route-scoped-controller.ts";
import { runStepPosition } from "./position-run.ts";
import { RESILIENCE, type Position } from "../kernel/positions.ts";

/**
 * The three states of a circuit breaker.
 *
 * - `closed`: calls flow through; failures within the sliding window are
 *   counted, and the breaker trips to `open` once they reach the
 *   threshold.
 * - `open`: calls fast-fail (fallback or `RC5025`) without running the
 *   protected work, until `cooldown` has elapsed.
 * - `half-open`: a bounded number of probe calls are allowed through to
 *   test whether the downstream has recovered; one success closes the
 *   breaker, one failure re-opens it.
 */
export type CircuitBreakerState = "closed" | "open" | "half-open";

/**
 * Options for the `.circuitBreaker()` operation (step scope and route
 * scope). A breaker tracks failures over a sliding window and short-circuits
 * execution when the target is known to be failing, so a flaky downstream
 * does not turn into a pile of slow, doomed calls.
 */
export interface CircuitBreakerOptions {
  /**
   * Number of failures within `window` that trips the breaker from
   * `closed` to `open`. Must be a finite integer >= 1.
   */
  failureThreshold: number;
  /**
   * Sliding window over which failures are counted. Failures older than
   * this no longer count toward the threshold. Default `60_000`.
   */
  window?: Duration;
  /**
   * How long the breaker stays `open` before allowing a probe
   * (transition to `half-open`). Default `30_000`.
   */
  cooldown?: Duration;
  /**
   * Maximum concurrent probe calls allowed in the `half-open` state.
   * Default `1`. Values above 1 are best-effort: the first probe to
   * succeed closes the breaker, so concurrent probes resolving after it
   * are accounted against the now-closed breaker.
   */
  halfOpenMax?: number;
  /**
   * Produce the value to use when the breaker rejects a call (open, or
   * half-open at capacity). When set, the rejected exchange's body becomes
   * the result of `fallback` and the pipeline continues; when omitted, the
   * breaker throws `RC5025` so a `.error()` handler (or the default error
   * path) can react.
   *
   * The second argument is `forward`, the same direct-route caller the
   * `.error()` handler receives: `forward(endpoint, payload)` sends to a
   * direct route and resolves with that route's result, so a fallback can
   * be dynamic (serve from a cache route, a secondary provider, etc.)
   * rather than a static value. May be async.
   *
   * @example Static fallback
   * ```ts
   * .circuitBreaker({ failureThreshold: 5, fallback: () => ({ degraded: true }) })
   * ```
   * @example Dynamic fallback via a direct route
   * ```ts
   * .circuitBreaker({
   *   failureThreshold: 5,
   *   fallback: (exchange, forward) => forward("recs-fallback", exchange.body),
   * })
   * ```
   */
  fallback?: (
    exchange: Exchange,
    forward: ForwardFn,
  ) => unknown | Promise<unknown>;
  /**
   * Decide whether a failed call counts toward the failure threshold.
   * Default: count everything except `RoutecraftError`s flagged
   * `retryable: false` (auth `RC5012`, validation `RC5002`, etc.), which
   * are deterministic and not evidence the downstream is unhealthy. This
   * mirrors `.retry()`'s `retryOn` default.
   */
  isFailure?: (error: Error) => boolean;
  /**
   * Optional label carried on this breaker's `route:circuitBreaker:*`
   * events, so stacked or sibling breakers can be told apart in logs and
   * metrics. Has no effect on behaviour. Observe transitions by
   * subscribing to those events (`route:circuitBreaker:opened` /
   * `:halfOpen` / `:closed` / `:rejected`); the breaker exposes no
   * notification callback, consistent with the other operations.
   */
  label?: string;
}

/**
 * {@link CircuitBreakerOptions} with every behavioural field populated.
 * This is the shape stored behind {@link CircuitBreakerController} and is
 * shared by the step-scope wrapper and the route-scope segment.
 *
 * @internal
 */
export interface ResolvedCircuitBreakerOptions {
  failureThreshold: number;
  windowMs: number;
  cooldownMs: number;
  halfOpenMax: number;
  fallback?: (
    exchange: Exchange,
    forward: ForwardFn,
  ) => unknown | Promise<unknown>;
  isFailure: (error: Error) => boolean;
  label?: string;
}

/**
 * Validate user-supplied {@link CircuitBreakerOptions} into a
 * {@link ResolvedCircuitBreakerOptions}. Rejects at build time (RC5003)
 * so a typo fails when the route is built rather than at first dispatch.
 *
 * @internal
 */
export function resolveCircuitBreakerOptions(
  options: CircuitBreakerOptions,
): ResolvedCircuitBreakerOptions {
  rejectStaleOptions(options, "circuitBreaker");
  const {
    failureThreshold,
    window = 60_000,
    cooldown = 30_000,
    halfOpenMax = 1,
    fallback,
    isFailure = defaultRetryOn,
    label,
  } = options;

  if (!Number.isInteger(failureThreshold) || failureThreshold < 1) {
    throw rcError("RC5003", undefined, {
      message: `circuitBreaker({ failureThreshold }) must be an integer >= 1, got ${String(failureThreshold)}.`,
    });
  }
  const windowMs = parseDuration(window, "circuitBreaker({ window })");
  const cooldownMs = parseDuration(cooldown, "circuitBreaker({ cooldown })");
  if (!Number.isInteger(halfOpenMax) || halfOpenMax < 1) {
    throw rcError("RC5003", undefined, {
      message: `circuitBreaker({ halfOpenMax }) must be an integer >= 1, got ${String(halfOpenMax)}.`,
    });
  }

  return {
    failureThreshold,
    windowMs,
    cooldownMs,
    halfOpenMax,
    isFailure,
    ...(fallback ? { fallback } : {}),
    ...(label !== undefined ? { label } : {}),
  };
}

/**
 * Decision returned by {@link CircuitBreakerMachine.acquire}. `probe` is
 * true when the admitted call is a half-open probe, so the matching
 * record call knows to release the probe slot and apply half-open
 * transition semantics.
 *
 * @internal
 */
export type CircuitBreakerDecision =
  | { admitted: true; probe: boolean }
  | { admitted: false; state: "open" | "half-open"; retryAfterMs: number };

/**
 * Lifecycle hooks the breaker reports transitions to, so the step-scope
 * wrapper and the route-scope segment emit the same
 * `route:circuitBreaker:*` events with their own `scope` / `stepLabel`
 * bindings.
 *
 * @internal
 */
export interface CircuitBreakerHooks {
  /** Closed/half-open -> open (the breaker tripped). */
  onOpened(failureCount: number): void;
  /** Open -> half-open (cooldown elapsed; a probe is being admitted). */
  onHalfOpen(): void;
  /** Half-open -> closed (a probe succeeded; the breaker recovered). */
  onClosed(): void;
  /** A call was rejected because the breaker is open or half-open at capacity. */
  onRejected(state: "open" | "half-open", retryAfterMs: number): void;
}

/**
 * The per-route state machine. Holds the sliding window of failure
 * timestamps (a ring buffer, pruned on access, not a flat counter so the
 * window genuinely slides), the current state, the open timestamp, and
 * the in-flight half-open probe count. One instance per Route (see
 * {@link CircuitBreakerController}), never one per exchange.
 *
 * @internal
 */
export class CircuitBreakerMachine {
  #state: CircuitBreakerState = "closed";
  /** Timestamps of counted failures within the window, oldest first. */
  readonly #failures: number[] = [];
  #openedAt = 0;
  #halfOpenInFlight = 0;
  readonly #options: ResolvedCircuitBreakerOptions;

  constructor(options: ResolvedCircuitBreakerOptions) {
    this.#options = options;
  }

  /** Current breaker state (exposed for diagnostics and tests). */
  get state(): CircuitBreakerState {
    return this.#state;
  }

  #prune(now: number): void {
    const cutoff = now - this.#options.windowMs;
    while (this.#failures.length > 0 && this.#failures[0]! < cutoff) {
      this.#failures.shift();
    }
  }

  /**
   * Decide whether the calling exchange may proceed. May transition
   * open -> half-open when the cooldown has elapsed. Emits `halfOpen` /
   * `rejected` via `hooks`.
   */
  acquire(now: number, hooks: CircuitBreakerHooks): CircuitBreakerDecision {
    if (this.#state === "open") {
      const elapsed = now - this.#openedAt;
      if (elapsed >= this.#options.cooldownMs) {
        this.#halfOpenInFlight = 0;
        this.#state = "half-open";
        hooks.onHalfOpen();
      } else {
        const retryAfterMs = Math.ceil(this.#options.cooldownMs - elapsed);
        hooks.onRejected("open", retryAfterMs);
        return { admitted: false, state: "open", retryAfterMs };
      }
    }

    if (this.#state === "half-open") {
      if (this.#halfOpenInFlight < this.#options.halfOpenMax) {
        this.#halfOpenInFlight += 1;
        return { admitted: true, probe: true };
      }
      hooks.onRejected("half-open", 0);
      return { admitted: false, state: "half-open", retryAfterMs: 0 };
    }

    // closed
    return { admitted: true, probe: false };
  }

  /** Record a successful call. A successful probe closes the breaker. */
  recordSuccess(probe: boolean, hooks: CircuitBreakerHooks): void {
    if (probe && this.#halfOpenInFlight > 0) this.#halfOpenInFlight -= 1;
    // Only the probe's outcome decides a half-open breaker. A non-probe
    // success here is stale work from a call admitted while the breaker
    // was still closed (long enough to outlive the trip + cooldown); it
    // must not close the breaker out from under the in-flight probe.
    if (this.#state === "half-open" && probe) {
      this.#failures.length = 0;
      this.#state = "closed";
      hooks.onClosed();
    }
    // In `closed`, a success does not retract windowed failures; the
    // window expiry does. In `open` a success cannot occur (no call ran).
  }

  /**
   * Record a failed call. `counts` is false for deterministic errors that
   * should not trip the breaker (the probe slot is still released so it
   * does not leak, but no state transition is applied).
   */
  recordFailure(
    now: number,
    probe: boolean,
    counts: boolean,
    hooks: CircuitBreakerHooks,
  ): void {
    if (probe && this.#halfOpenInFlight > 0) this.#halfOpenInFlight -= 1;
    if (!counts) return;

    if (this.#state === "half-open") {
      // Symmetric with recordSuccess: only the probe re-opens a half-open
      // breaker. A non-probe failure here is stale work from a call
      // admitted before the trip and must not override the probe's verdict.
      if (!probe) return;
      this.#openedAt = now;
      this.#state = "open";
      // Exactly one failed probe re-opened the breaker. Report 1 rather
      // than `#failures.length`, which still holds the original
      // closed-state trip's timestamps (cleared only on close) and is
      // therefore a stale, window-dependent number here.
      hooks.onOpened(1);
      return;
    }

    if (this.#state === "closed") {
      this.#failures.push(now);
      this.#prune(now);
      if (this.#failures.length >= this.#options.failureThreshold) {
        this.#openedAt = now;
        this.#state = "open";
        hooks.onOpened(this.#failures.length);
      }
    }
  }
}

/**
 * Owns the circuit-breaker state for one `.circuitBreaker()` across every
 * Route the enclosing step (or segment) runs in. Keyed by Route in a
 * WeakMap, so a single definition registered into multiple contexts gives
 * each Route its OWN breaker rather than one shared circuit (which would
 * let the contexts trip each other). Mirrors {@link ThrottleController}.
 *
 * @internal
 */
export class CircuitBreakerController extends RouteScopedController<CircuitBreakerMachine> {
  readonly #options: ResolvedCircuitBreakerOptions;

  constructor(options: ResolvedCircuitBreakerOptions) {
    super();
    this.#options = options;
  }

  /** The resolved options (fallback, threshold, cooldown, label, ...). */
  get options(): ResolvedCircuitBreakerOptions {
    return this.#options;
  }

  /** Optional gate label, surfaced on the `route:circuitBreaker:*` events. */
  get label(): string | undefined {
    return this.#options.label;
  }

  protected createState(): CircuitBreakerMachine {
    return new CircuitBreakerMachine(this.#options);
  }

  acquire(
    route: RouteKey | undefined,
    hooks: CircuitBreakerHooks,
  ): CircuitBreakerDecision {
    return this.stateFor(route).acquire(performance.now(), hooks);
  }

  recordSuccess(
    route: RouteKey | undefined,
    probe: boolean,
    hooks: CircuitBreakerHooks,
  ): void {
    this.stateFor(route).recordSuccess(probe, hooks);
  }

  releaseProbe(
    route: RouteKey | undefined,
    probe: boolean,
    hooks: CircuitBreakerHooks,
  ): void {
    this.stateFor(route).recordFailure(performance.now(), probe, false, hooks);
  }

  recordFailure(
    route: RouteKey | undefined,
    error: Error,
    probe: boolean,
    hooks: CircuitBreakerHooks,
    logger: Logger = defaultLogger(),
  ): void {
    // `isFailure` is user code. Isolate it like `onStateChange`: a throwing
    // predicate must not mask the original step error (re-thrown by the
    // caller after this returns), skip breaker accounting, or leak the
    // half-open probe slot. Default to counting the failure on a throw.
    let counts = true;
    try {
      counts = this.#options.isFailure(error);
    } catch (err) {
      logger.warn(
        { err },
        "circuitBreaker isFailure callback threw; counting the failure",
      );
    }
    this.stateFor(route).recordFailure(performance.now(), probe, counts, hooks);
  }
}

/** Event-scope bindings shared by the `route:circuitBreaker:*` payloads. */
export interface CircuitBreakerEventScope {
  routeId: string;
  exchangeId: string;
  correlationId: string;
  stepLabel: string;
  scope: "route" | "step";
  /** Optional breaker label, when configured. */
  label?: string;
}

/**
 * Build the {@link CircuitBreakerHooks} that emit the
 * `route:circuitBreaker:*` events. Shared by the step-scope wrapper and
 * the route-scope segment so the payload shape lives in one place (only
 * the `scoped` descriptor and the `emit` guard differ). `context?.emit`
 * no-ops when the exchange carries no context.
 *
 * @internal
 */
export function circuitBreakerEmitHooks(
  context: Pick<CraftContext, "emit"> | undefined,
  scoped: CircuitBreakerEventScope,
  emit: boolean,
  options: ResolvedCircuitBreakerOptions,
): CircuitBreakerHooks {
  return {
    onOpened: (failureCount) => {
      if (emit) {
        context?.emit("route:circuitBreaker:opened", {
          ...scoped,
          failureCount,
          threshold: options.failureThreshold,
          cooldownMs: options.cooldownMs,
        });
      }
    },
    onHalfOpen: () => {
      if (emit) context?.emit("route:circuitBreaker:halfOpen", { ...scoped });
    },
    onClosed: () => {
      if (emit) context?.emit("route:circuitBreaker:closed", { ...scoped });
    },
    onRejected: (state, retryAfterMs) => {
      if (emit) {
        context?.emit("route:circuitBreaker:rejected", {
          ...scoped,
          state,
          retryAfterMs,
        });
      }
    },
  };
}

/**
 * Build the `forward` passed to a `fallback`: the route's direct-route
 * caller, or (when the step ran without a route binding, e.g. a unit test)
 * a stub that fails loudly only if the fallback actually calls it, so a
 * static fallback that ignores `forward` still works. Mirrors the
 * step-scope `.error()` handler's forward handling.
 *
 * @internal
 */
export function circuitBreakerForward(
  route: Route | undefined,
  caller: Exchange,
): ForwardFn {
  if (route) return route.getForward(caller);
  return () =>
    Promise.reject(
      rcError("RC5001", undefined, {
        message:
          "circuitBreaker fallback called forward() but the step ran without a route binding; forward() requires a route.",
      }),
    );
}

/**
 * Outcome for a rejected call (breaker open, or half-open at capacity):
 * substitute the configured `fallback` body and continue, or throw
 * `RC5025` so the route's `.error()` handler (or the default error path)
 * decides what to do. The `fallback` receives `forward` so it can produce
 * a dynamic body from a direct route, and may be async. Shared by the
 * step-scope wrapper and the route-scope segment.
 *
 * @internal
 */
export async function circuitOpenOutcome(
  exchange: Exchange,
  options: ResolvedCircuitBreakerOptions,
  forward: ForwardFn,
  scopeDescription: string,
): Promise<StepOutcome> {
  if (options.fallback) {
    const body = await options.fallback(exchange, forward);
    return {
      kind: "continue",
      exchange: DefaultExchange.rewrap(exchange, { body }),
    };
  }
  throw rcError("RC5025", undefined, {
    message: `Circuit breaker ${scopeDescription} is open; failing fast (no fallback configured).`,
  });
}

/**
 * Run `run` under the breaker `controller` for `route`, recording the
 * outcome: a resolve (success, or a drop) records a success, a throw
 * records a counted failure and re-throws. When the breaker rejects the
 * call (open, or half-open at capacity) the protected work is skipped and
 * `onOpen()` produces the substitute outcome (a `fallback` continue, or a
 * thrown `RC5025`).
 *
 * Shared by the step-scope wrapper and the route-scope segment so the
 * acquire / record protocol lives in one place, mirroring the retry
 * operation's `executeWithRetry`.
 *
 * @internal
 */
export async function executeWithCircuitBreaker(
  controller: CircuitBreakerController,
  route: RouteKey | undefined,
  hooks: CircuitBreakerHooks,
  onOpen: () => Promise<StepOutcome>,
  run: () => Promise<StepOutcome>,
  logger?: Logger,
): Promise<StepOutcome> {
  const decision = controller.acquire(route, hooks);
  if (!decision.admitted) return onOpen();
  try {
    const outcome = await run();
    if (outcome.kind === "refuse") {
      // The protected work was never tried: neither verdict, but the probe slot is freed.
      controller.releaseProbe(route, decision.probe, hooks);
      return outcome;
    }
    if (outcome.kind === "fail") {
      controller.recordFailure(
        route,
        outcome.error,
        decision.probe,
        hooks,
        logger,
      );
      return outcome;
    }
    controller.recordSuccess(route, decision.probe, hooks);
    return outcome;
  } catch (err) {
    controller.recordFailure(
      route,
      err instanceof Error ? err : new Error(String(err)),
      decision.probe,
      hooks,
      logger,
    );
    throw err;
  }
}

/**
 * Step-scope `.circuitBreaker()` wrapper. Protects the immediately-next
 * step: counts its failures over a sliding window, trips after the
 * threshold, then fast-fails subsequent calls (fallback or `RC5025`)
 * until the cooldown elapses and a probe is allowed through. The breaker
 * state lives on a {@link CircuitBreakerController} keyed by Route, so
 * every exchange on a given Route shares one breaker while distinct
 * Routes (even from the same definition) stay isolated. This is the
 * deliberate per-ROUTE shared-state exception to the `WrapperStep` rule
 * (see `.standards/resilience-wrappers.md` section 8).
 *
 * Emits the `route:circuitBreaker:opened` / `:halfOpen` / `:closed` /
 * `:rejected` family with `scope: "step"`.
 */
export class CircuitBreakerWrapperStep<
  T extends Adapter = Adapter,
> extends WrapperStep<T> {
  readonly #options: ResolvedCircuitBreakerOptions;
  readonly #given: unknown;
  readonly #positions = new WeakMap<object, Position>();

  constructor(inner: Step<T>, options: CircuitBreakerOptions) {
    super(inner);
    this.#options = resolveCircuitBreakerOptions(options);
    this.#given = givenOptions(options);
  }

  protected override readonly wrapperKind = "routecraft.circuitBreaker";

  protected override identityOptions(): Omit<Identity, "kind"> {
    return { options: this.#given };
  }

  override get requiredPosition(): RequiredPosition {
    return { port: RESILIENCE, method: "circuitBreaker" };
  }

  protected override runInner(
    exchange: Exchange,
    ctx: StepContext,
  ): Promise<StepOutcome> {
    return runStepPosition(
      this,
      this.inner,
      this.#positions,
      "circuitBreaker",
      (provider) => provider.circuitBreaker(this.#options),
      exchange,
      ctx,
    );
  }
}
