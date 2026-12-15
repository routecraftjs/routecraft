import type { PositionScope } from "../kernel/positions.ts";
import {
  type Exchange,
  HeadersKeys,
  OperationType,
  DefaultExchange,
  EXCHANGE_INTERNALS,
  emitExchangeDropped,
  getExchangeContext,
  getExchangeRoute,
} from "../exchange.ts";
import { rcError } from "../error.ts";
import { bindRateLimit } from "./rate-limit-refusal.ts";
import { isRoutecraftError } from "../brand.ts";
import {
  type OnParseError,
  PARSE_DROPPED_REASON,
} from "../adapters/shared/parse.ts";
import type { Adapter, Step } from "../types.ts";
import {
  cacheBypassed,
  type BoundCacheOptions,
} from "../operations/cache-wrapper.ts";
import {
  ThrottleController,
  throttleEmitHooks,
  type ResolvedThrottleOptions,
} from "../operations/throttle-wrapper.ts";

/**
 * Synthetic pipeline steps the engine inserts around user steps: the
 * source-parse step and the route-scope cache check/store pair. Moved
 * verbatim from route.ts; these have zero coupling to DefaultRoute and
 * communicate only through the exchange and the step queue.
 */

/**
 * Synthetic adapter used as the carrier for the parse step. Has no behaviour;
 * the step's `execute` does the work.
 */
const PARSE_STEP_ADAPTER: Adapter = { adapterId: "routecraft.parse" };

/**
 * Build a synthetic pipeline step that runs a source-supplied parse function
 * against the exchange body. Inserted by `runPipeline` as the first step when a
 * source attaches `parse` to its message; this is what makes parse failures
 * observable as normal pipeline events (rather than aborting the source).
 * See #187.
 *
 * Behaviour on parse failure depends on `failureMode`:
 * - `"fail"` / `"abort"`: throw `RC5016` so `route:exchange:failed` fires (or the
 *   route's `.error()` handler recovers). The adapter's caller distinguishes
 *   `"abort"` by re-throwing the rejection out of subscribe.
 * - `"drop"`: emit `route:exchange:dropped` with `reason: "parse-failed"` (matching
 *   filter / validate drop semantics) and halt the pipeline cleanly without
 *   invoking `.error()`.
 *
 * When `applyValidation` is supplied, it runs immediately after a successful
 * parse so route-level `.input()` schemas validate the parsed body, not the
 * raw bytes. Validation failure throws out of `applyValidation` and is
 * handled by the step loop's catch path like any step error.
 *
 * The step manages its own `route:step:started` / `route:step:completed` /
 * `route:step:failed` events (`skipStepEvents: true`), so a drop can emit
 * `route:step:failed` followed by `route:exchange:dropped` without the route
 * loop double-emitting.
 */
export function buildParseStep(
  parse: (raw: unknown) => unknown | Promise<unknown>,
  failureMode: OnParseError,
  applyValidation?: (exchange: Exchange) => Promise<Exchange>,
): Step<Adapter> {
  return {
    operation: OperationType.PARSE,
    label: "parse",
    adapter: PARSE_STEP_ADAPTER,
    skipStepEvents: true,
    async execute(exchange) {
      const internals = EXCHANGE_INTERNALS.get(exchange);
      const context = internals?.context;
      const route = internals?.route;
      const routeId =
        route?.definition.id ??
        (exchange.headers[HeadersKeys.ROUTE_ID] as string);
      const correlationId = exchange.headers[
        HeadersKeys.CORRELATION_ID
      ] as string;
      const stepStart = Date.now();

      const emitStepStarted = () => {
        context?.emit("route:step:started", {
          routeId,
          exchangeId: exchange.id,
          correlationId,
          operation: "parse",
          adapter: "parse",
        });
      };
      const emitStepCompleted = () => {
        context?.emit("route:step:completed", {
          routeId,
          exchangeId: exchange.id,
          correlationId,
          operation: "parse",
          adapter: "parse",
          duration: Date.now() - stepStart,
        });
      };
      const emitStepFailed = (err: unknown) => {
        context?.emit("route:step:failed", {
          routeId,
          exchangeId: exchange.id,
          correlationId,
          operation: "parse",
          adapter: "parse",
          duration: Date.now() - stepStart,
          error: err instanceof Error ? err.message : String(err),
        });
      };

      emitStepStarted();

      let parsed: Exchange;
      try {
        const parsedBody = await parse(exchange.body);
        parsed = DefaultExchange.rewrap(exchange, { body: parsedBody });
      } catch (cause) {
        if (failureMode === "drop") {
          // The parse threw, so the step itself failed: emit route:step:failed
          // (honest about what happened), then route:exchange:dropped with a
          // stable reason (carries the policy decision). Subscribers
          // counting parse failures see route:step:failed; subscribers
          // tracking drop policy see route:exchange:dropped.
          emitStepFailed(cause);
          emitExchangeDropped(context, {
            routeId,
            correlationId,
            reason: PARSE_DROPPED_REASON,
            exchange,
          });
          return { kind: "drop" } as const;
        }
        // 'fail' / 'abort': throw RC5016 so the step loop's catch path
        // emits route:exchange:failed (or invokes the route's `.error()`).
        emitStepFailed(cause);
        const causeMessage =
          cause instanceof Error ? cause.message : String(cause);
        throw rcError("RC5016", cause, {
          message: `Source payload parse failed: ${causeMessage}`,
        });
      }

      if (applyValidation) {
        try {
          parsed = await applyValidation(parsed);
        } catch (cause) {
          emitStepFailed(cause);
          throw cause;
        }
      }

      emitStepCompleted();
      // Hand control back to the executor with the parsed exchange.
      return { kind: "continue", exchange: parsed } as const;
    },
  };
}

/**
 * Synthetic adapter used as the carrier for the standalone input-validation
 * step. Has no behaviour; the step's `execute` does the work.
 */
const INPUT_STEP_ADAPTER: Adapter = { adapterId: "routecraft.input" };

/**
 * Build the synthetic `input` chain step (pre-from chain position #4).
 * Inserted by `runPipeline` when the route has `.input()` schemas and the
 * source did NOT attach a parser; with a parser the validator runs inside
 * the parse step instead (position #3 and #4 collapse into one step, since
 * input must validate the parsed body). Either way the validation failure
 * throws `RC5065` into the step loop's catch path, so it is routable
 * through the route-scope `.error()` handler (chain position #1) exactly
 * like `RC5012` / `RC5015` / `RC5016` from the other deterministic gates.
 * See #447 for the fold that replaced the old eager consumer-handler path.
 *
 * The step manages its own lifecycle events (`skipStepEvents: true`),
 * mirroring the parse step: subscribers see `operation: "input"` and
 * `adapter: "input"` on the payloads. (The carrier's `routecraft.input`
 * adapter id is not what reaches subscribers, exactly as the parse step
 * emits `adapter: "parse"` rather than `routecraft.parse`.)
 */
export function buildInputValidationStep(
  applyValidation: (exchange: Exchange) => Promise<Exchange>,
): Step<Adapter> {
  return {
    operation: OperationType.VALIDATE,
    label: "input",
    adapter: INPUT_STEP_ADAPTER,
    skipStepEvents: true,
    async execute(exchange) {
      const internals = EXCHANGE_INTERNALS.get(exchange);
      const context = internals?.context;
      const route = internals?.route;
      const routeId =
        route?.definition.id ??
        (exchange.headers[HeadersKeys.ROUTE_ID] as string);
      const correlationId = exchange.headers[
        HeadersKeys.CORRELATION_ID
      ] as string;
      const stepStart = Date.now();

      context?.emit("route:step:started", {
        routeId,
        exchangeId: exchange.id,
        correlationId,
        operation: "input",
        adapter: "input",
      });

      let validated: Exchange;
      try {
        validated = await applyValidation(exchange);
      } catch (cause) {
        context?.emit("route:step:failed", {
          routeId,
          exchangeId: exchange.id,
          correlationId,
          operation: "input",
          adapter: "input",
          duration: Date.now() - stepStart,
          error: cause instanceof Error ? cause.message : String(cause),
        });
        throw cause;
      }

      context?.emit("route:step:completed", {
        routeId,
        exchangeId: exchange.id,
        correlationId,
        operation: "input",
        adapter: "input",
        duration: Date.now() - stepStart,
      });
      return { kind: "continue", exchange: validated } as const;
    },
  };
}

/**
 * Synthetic adapter carriers for the route-scope cache filter steps.
 * Distinct adapter ids per filter so telemetry / event subscribers
 * correlating by `adapter` can tell read failures (`cache.check`) from
 * write failures (`cache.store`) without parsing the step label.
 * Neither carrier has behaviour; the steps' `execute` does the work.
 */
const CACHE_CHECK_STEP_ADAPTER: Adapter = {
  adapterId: "routecraft.cache.check",
};
const CACHE_STORE_STEP_ADAPTER: Adapter = {
  adapterId: "routecraft.cache.store",
};

/**
 * Build the route-scope cache HIT-CHECK synthetic step. Inserted into
 * `initialSteps` AFTER `buildParseStep` (so parse + `applyValidation`
 * have already run) and BEFORE the user steps. Derives the cache key
 * from the parsed/validated exchange (the default key is namespaced by
 * route id and principal), looks it up in the provider, and
 * on a hit pushes a rewrapped exchange with `steps: []` to short-circuit
 * the rest of the pipeline (including the matching cache-store step).
 * On a miss pushes the exchange with the unchanged `remainingSteps` so
 * the user pipeline runs.
 *
 * Manages its own observability: emits `route:cache:hit` / `route:cache:miss` /
 * `route:cache:failed` plus `route:exchange:restored` on a hit. `skipStepEvents:
 * true` keeps `runPipeline` from emitting generic `route:step:started` /
 * `route:step:completed` for this internal step.
 *
 * @internal The kernel fills the
 * `cacheCheck` position with it, over the store {@link bindCacheStore} settles.
 */
export function buildCacheCheckStep(
  cacheConfig: BoundCacheOptions,
): Step<Adapter> {
  return {
    operation: OperationType.PROCESS,
    label: "cache-check",
    adapter: CACHE_CHECK_STEP_ADAPTER,
    skipStepEvents: true,
    async execute(exchange) {
      const internals = EXCHANGE_INTERNALS.get(exchange);
      const context = internals?.context;
      const route = internals?.route;
      const routeId =
        route?.definition.id ??
        (exchange.headers[HeadersKeys.ROUTE_ID] as string);
      const correlationId = exchange.headers[
        HeadersKeys.CORRELATION_ID
      ] as string;

      // The store step reads the key off the internals, so a bypass must
      // leave none behind: a retry re-runs this check on the same exchange,
      // and an earlier attempt's key would otherwise store this one.
      const bypassed = cacheBypassed(
        cacheConfig,
        exchange,
        {
          routeId,
          exchangeId: exchange.id,
          correlationId,
          stepLabel: "route",
          scope: "route",
        },
        context ? (event, details) => context.emit(event, details) : undefined,
      );
      if (bypassed) {
        if (internals) delete internals.cacheKey;
        return { kind: "continue", exchange } as const;
      }

      let key: string;
      try {
        const pipeline = route?.definition.cachePipeline;
        if (pipeline === undefined) {
          throw rcError("RC5029", undefined, {
            message:
              "This route-scope .cache() is not part of a built route, so the pipeline its key covers is unknown. Build the route through craft()...build() rather than assembling a RouteDefinition by hand.",
          });
        }
        key = cacheConfig.key(exchange, { kind: "route", routeId, pipeline });
      } catch (err) {
        context?.emit("route:cache:failed", {
          routeId,
          exchangeId: exchange.id,
          correlationId,
          stepLabel: "route",
          scope: "route",
          phase: "key",
          error: err instanceof Error ? err.message : String(err),
        });
        throw isRoutecraftError(err)
          ? err
          : rcError("RC5029", err, {
              message: `Route-scope .cache({ key }) for "${routeId}" threw while deriving the cache key`,
            });
      }
      // Hand the key off to the matching cache-store filter via
      // exchange internals. Internals is the framework's per-exchange
      // state bag set at construction time; absence here means the
      // caller built an exchange outside `DefaultExchange.rewrap`,
      // which violates the contract. Fail loudly rather than silently
      // skip the cache write at the tail of the pipeline.
      if (!internals) {
        throw rcError("RC5028", undefined, {
          message: `Route-scope .cache() for "${routeId}" ran on an exchange without framework internals; cache key cannot be propagated to the store step. This indicates an adapter or step constructed an Exchange outside DefaultExchange.rewrap.`,
        });
      }
      internals.cacheKey = key;

      let cached: unknown;
      try {
        cached = await cacheConfig.provider.get(key);
      } catch (err) {
        context?.emit("route:cache:failed", {
          routeId,
          exchangeId: exchange.id,
          correlationId,
          stepLabel: "route",
          scope: "route",
          phase: "get",
          key,
          error: err instanceof Error ? err.message : String(err),
        });
        throw isRoutecraftError(err)
          ? err
          : rcError("RC5028", err, {
              message: `Route-scope .cache() provider read failed for "${routeId}"`,
            });
      }

      if (cached !== undefined) {
        // HIT: short-circuit the pipeline by pushing the rewrapped
        // exchange with no remaining steps. The matching cache-store
        // step (tail of initialSteps) is therefore skipped too.
        context?.emit("route:cache:hit", {
          routeId,
          exchangeId: exchange.id,
          correlationId,
          stepLabel: "route",
          scope: "route",
          key,
        });
        context?.emit("route:exchange:restored", {
          routeId,
          exchangeId: exchange.id,
          correlationId,
          source: "cache",
        });
        // Complete: skip the rest of the pipeline (including the matching
        // cache-store step) and finish the exchange with the cached body.
        return {
          kind: "complete",
          exchange: DefaultExchange.rewrap(exchange, { body: cached }),
        } as const;
      }

      // MISS: continue the pipeline.
      context?.emit("route:cache:miss", {
        routeId,
        exchangeId: exchange.id,
        correlationId,
        stepLabel: "route",
        scope: "route",
        key,
      });
      return { kind: "continue", exchange } as const;
    },
  };
}

/**
 * Build the route-scope cache STORE synthetic step. Inserted as the
 * tail of `initialSteps` after the user steps. Reached only on the
 * miss path (the cache-check step pushes `steps: []` on a hit to skip
 * everything including this step). Writes the terminal body using the
 * key captured by the matching check step.
 *
 * Provider write failures emit `route:cache:failed phase:"set"` for
 * observability but do NOT fail the exchange: the result was already
 * computed by the user pipeline. This diverges from step-scope, where
 * a write failure throws RC5028; the divergence is intentional and
 * documented on the operation reference page.
 *
 * `skipStepEvents: true` keeps `runPipeline` from emitting generic
 * lifecycle events for this internal step.
 *
 * @internal The kernel fills the
 * `cacheStore` position with it, over the store {@link bindCacheStore} settles.
 */
export function buildCacheStoreStep(
  cacheConfig: BoundCacheOptions,
): Step<Adapter> {
  return {
    operation: OperationType.PROCESS,
    label: "cache-store",
    adapter: CACHE_STORE_STEP_ADAPTER,
    skipStepEvents: true,
    async execute(exchange) {
      const internals = EXCHANGE_INTERNALS.get(exchange);
      const context = internals?.context;
      const route = internals?.route;
      const routeId =
        route?.definition.id ??
        (exchange.headers[HeadersKeys.ROUTE_ID] as string);
      const correlationId = exchange.headers[
        HeadersKeys.CORRELATION_ID
      ] as string;
      const key = internals?.cacheKey;

      // Only cache successful runs whose terminal body is not
      // `undefined`. `null` is cached (envelope handles it). Dropped
      // exchanges never reach this step because the queue loop stops
      // pushing on a drop.
      if (key !== undefined && exchange.body !== undefined) {
        try {
          await cacheConfig.provider.set(key, exchange.body, cacheConfig.ttl);
          context?.emit("route:cache:stored", {
            routeId,
            exchangeId: exchange.id,
            correlationId,
            stepLabel: "route",
            scope: "route",
            key,
            ...(cacheConfig.ttl !== undefined ? { ttl: cacheConfig.ttl } : {}),
          });
        } catch (err) {
          context?.emit("route:cache:failed", {
            routeId,
            exchangeId: exchange.id,
            correlationId,
            stepLabel: "route",
            scope: "route",
            phase: "set",
            key,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return { kind: "continue", exchange } as const;
    },
  };
}

/**
 * Synthetic adapter carrier for the route-scope throttle gate. Distinct
 * id so telemetry correlating by `adapter` can tell route-scope rate
 * limiting apart from the user pipeline. No behaviour; the step's
 * `execute` does the work.
 */
const THROTTLE_CHECK_STEP_ADAPTER: Adapter = {
  adapterId: "routecraft.throttle",
};

/**
 * Build a `.throttle()` gate for either scope: the pre-from chain position
 * #5 at route scope, or what a `.throttle()` placed after `.from()` runs
 * before its wrapped step. Acquires a token from the limiter, pacing the
 * exchange when the bucket is empty, then continues unchanged. At route
 * scope it still runs before the cache check, so a paced request does not
 * consume a cache lookup until it is admitted.
 *
 * Unlike `.retry()` / `.timeout()`, throttle does not scope OVER what
 * follows it (it neither re-runs nor bounds it): it is a one-shot gate.
 * Where it sits relative to a retry is the scope's call. At route scope the
 * executor places it outside the circuitBreaker / retry / timeout positions,
 * so a retried attempt re-runs only the tail below it and never re-acquires
 * a token. At step scope the gate is one wrapper in the step's stack, so an
 * enclosing `.retry()` re-enters it on every attempt. Multiple `.throttle()`
 * calls produce multiple gates that all must admit the exchange.
 *
 * The {@link ThrottleController} keys its buckets by Route, so the same
 * definition registered into several contexts gives each Route its own
 * limiter rather than one shared bucket. Reading route/context through
 * `getExchangeRoute`/`getExchangeContext` (symbol-first, cross-instance
 * safe) keeps the gate consistent with the step-scope wrapper. Emits the
 * `route:throttle:*` family with the `scope` it was built for.
 * `skipStepEvents: true` keeps `runPipeline` from emitting generic
 * lifecycle events for this internal step.
 *
 * @internal Exported for the default `RESILIENCE` provider, which fills
 * the `throttle` position with it at both scopes.
 */
export function buildThrottleCheckStep(
  options: ResolvedThrottleOptions,
  scope: PositionScope,
): Step<Adapter> {
  const controller = new ThrottleController(options);
  return {
    operation: OperationType.THROTTLE,
    label: "throttle",
    adapter: THROTTLE_CHECK_STEP_ADAPTER,
    skipStepEvents: true,
    async execute(exchange) {
      const route = getExchangeRoute(exchange);
      const context = getExchangeContext(exchange);
      const correlationId = exchange.headers[
        HeadersKeys.CORRELATION_ID
      ] as string;
      const scoped = {
        routeId: scope.routeId,
        exchangeId: exchange.id,
        correlationId,
        stepLabel: scope.stepLabel,
        scope: scope.scope,
        ...(controller.label !== undefined ? { label: controller.label } : {}),
      };

      const hooks = throttleEmitHooks(context, scoped, true);
      let rejectedAfterMs: number | undefined;
      try {
        await controller.acquire(exchange, route, {
          // Intake: a pacing gap is idle time, and cutting it short at the
          // start of shutdown still runs the exchange.
          ...(route ? { signal: route.intakeSignal } : {}),
          ...hooks,
          onRejected: (retryAfterMs, key) => {
            rejectedAfterMs = retryAfterMs;
            hooks.onRejected(retryAfterMs, key);
          },
        });
      } catch (error) {
        if (
          scope.scope === "route" &&
          rejectedAfterMs !== undefined &&
          error instanceof Error
        ) {
          bindRateLimit(error, {
            routeId: scope.routeId,
            retryAfterMs: rejectedAfterMs,
          });
        }
        throw error;
      }

      return { kind: "continue", exchange } as const;
    },
  };
}
