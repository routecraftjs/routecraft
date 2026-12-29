import type { CraftContext } from "../context.ts";
import { type Exchange, emitExchangeRefused } from "../exchange.ts";
import { processError, type RoutecraftError } from "../error.ts";
import {
  routeTags,
  runExchangeHooks,
  type ExchangeHook,
  type RunKind,
} from "../kernel/hooks.ts";
import { ownRefusalOf } from "../kernel/run-refusal.ts";
import type { RouteDefinition } from "../route.ts";
import { announceFailure, observeError } from "./error-decision.ts";
import type { ExecutorDeps } from "./executor.ts";
import { hasCompleted, type RunResult } from "./run-result.ts";
import { applyOutputStage } from "./validation.ts";

/** The run a check looks at, from its start to the end of its last step. */
export interface EndingRun {
  deps: ExecutorDeps;
  /** The exchange the run started with, which its events name. */
  run: Exchange;
  kind: RunKind;
  elapsed: () => number;
}

/** Checks a completed run: returns it, changed or not, or throws to fail it. */
export type EndCheck = (
  ending: EndingRun,
  result: RunResult,
) => Promise<RunResult>;

/**
 * Everything that stands between a route's last step and its answer, in the
 * order it runs. Each entry looks at a route and returns the check that route
 * needs, or nothing, so a route without any answers straight away.
 *
 * Exit hooks run in two passes. `observe` and `mutate` come before the
 * output check, so what they add is what the caller receives and what the
 * route's `.output()` schema checks. `validate` comes after it, over the
 * reply the caller would receive, so neither a transforming schema nor an
 * `.error()` recovery of an output failure can hand back a reply the check
 * never saw.
 */
const END_CHECKS: ReadonlyArray<
  (route: RouteDefinition, context: CraftContext) => EndCheck | undefined
> = [
  (route, context) =>
    exitHooks(route, context, (hook) => hook.phase !== "validate"),
  outputCheck,
  (route, context) =>
    exitHooks(route, context, (hook) => hook.phase === "validate"),
];

/** The checks one route needs. Fixed once the application froze its hooks. */
export function endChecksOf(
  route: RouteDefinition,
  context: CraftContext,
): readonly EndCheck[] {
  return END_CHECKS.flatMap((checkFor) => checkFor(route, context) ?? []);
}

/**
 * Take a run through its route's checks. A run that dropped, parked or failed
 * has nothing to hand the caller, so it leaves the list there.
 *
 * A check that throws fails the exchange with its error; the work is done, so
 * there is nothing for an `.error()` handler to recover.
 */
export async function runEndChecks(
  ending: EndingRun,
  result: RunResult,
): Promise<RunResult> {
  for (const check of ending.deps.endChecks) {
    if (!hasCompleted(result)) break;
    try {
      result = await check(ending, result);
    } catch (thrown) {
      return failedAtEnd(ending, result, processError(thrown));
    }
  }
  return result;
}

async function failedAtEnd(
  { deps, run, elapsed }: EndingRun,
  result: RunResult,
  error: RoutecraftError,
): Promise<RunResult> {
  const { exchange } = result;
  const duration = elapsed();
  if (ownRefusalOf(error, exchange.id) === "decision") {
    await observeError(deps, exchange, error);
    emitExchangeRefused(
      deps.context,
      deps.routeId,
      run,
      duration,
      error,
      exchange,
    );
    return { ...result, refused: true, error };
  }
  // The one place this failure is logged: the check threw after the work
  // completed, so no handler ring sees it.
  exchange.logger.error({ err: error, slot: "exit" }, error.meta.message);
  announceFailure(deps, run, error, duration, undefined, exchange);
  return { ...result, failed: true, error };
}

function outputCheck({ discovery }: RouteDefinition): EndCheck | undefined {
  const output = discovery?.output;
  if (!output?.body && !output?.headers) return undefined;
  return ({ deps, run, elapsed }, result) =>
    applyOutputStage(deps, run, output, result, elapsed);
}

function exitHooks(
  route: RouteDefinition,
  { hooks: table }: CraftContext,
  inPass: (hook: ExchangeHook) => boolean,
): EndCheck | undefined {
  if (!table) return undefined;
  const tags = routeTags(route);
  const hooks = table
    .forRoute("exit", route.id, tags)
    .filter(({ hook }) => inPass(hook as ExchangeHook));
  if (hooks.length === 0) return undefined;
  return async ({ kind }, result) => ({
    ...result,
    exchange: await runExchangeHooks(table, hooks, result.exchange, {
      routeId: route.id,
      tags,
      slot: "exit",
      kind,
    }),
  });
}
