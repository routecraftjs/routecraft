import type { Exchange } from "../exchange.ts";
import { setStepHookResume, takeStepHookResume } from "../exchange.ts";
import { rcError } from "../error.ts";
import { getAdapterArgs } from "../adapters/shared/factory-tag.ts";
import {
  routeTags,
  runExchangeHooks,
  type HookCall,
  type HookTable,
  type InstalledHook,
  type StepHook,
  type StepHookInfo,
  type StepView,
} from "../kernel/hooks.ts";
import type { ErrorPathDeferRequest } from "../recovery.ts";
import type { Route } from "../route.ts";
import type { Adapter, Step, StepOutcome } from "../types.ts";
import { STEP_OPTIONS } from "../dsl-symbol.ts";
import type { PluginOptionValues } from "../kernel/steps.ts";
import type { ExecutorDeps } from "./executor.ts";
import { parkAtSite } from "./park-at-site.ts";

/** The `step` hooks around one step, with what they share between `before` and `after`. */
export interface StepHookRun {
  /**
   * Run the `before` hooks. A refusal throws `RC5068` and the step never
   * runs; a hook that called `info.defer()` parks the exchange at the step.
   */
  before(
    exchange: Exchange,
  ): Promise<
    | { readonly kind: "continue"; readonly exchange: Exchange }
    | { readonly kind: "parked"; readonly exchange: Exchange }
  >;
  /**
   * Run the `after` hooks over what the step produced. A split's children
   * are each checked; a dropped or parked exchange produced nothing to check.
   */
  after(outcome: StepOutcome): Promise<StepOutcome>;
}

interface Selection {
  readonly table: HookTable;
  readonly tags: readonly string[];
  readonly before: readonly InstalledHook[];
  readonly after: readonly InstalledHook[];
}

/** Per route, since a route's hooks are fixed once its application froze them. */
const SELECTIONS = new WeakMap<Route, Selection | null>();
const VIEWS = new WeakMap<Step<Adapter>, StepView>();

function selectionOf(deps: ExecutorDeps): Selection | undefined {
  const cached = SELECTIONS.get(deps.route);
  if (cached !== undefined) return cached ?? undefined;
  const table = deps.context.hooks;
  let selection: Selection | null = null;
  if (table?.hasStepHooks) {
    const tags = routeTags(deps.route.definition);
    const { before, after } = table.stepHooks(deps.routeId, tags);
    if (before.length > 0 || after.length > 0) {
      selection = { table, tags, before, after };
    }
  }
  SELECTIONS.set(deps.route, selection);
  return selection ?? undefined;
}

function viewOf(step: Step<Adapter>): StepView {
  let view = VIEWS.get(step);
  if (view !== undefined) return view;
  const args = getAdapterArgs(step.adapter);
  const adapterId = step.adapter?.adapterId;
  const options = (step as { [STEP_OPTIONS]?: PluginOptionValues })[
    STEP_OPTIONS
  ];
  view = {
    operation: step.operation,
    label: step.label ?? step.operation,
    ...(adapterId !== undefined ? { adapterId } : {}),
    ...(args !== undefined ? { args: Object.freeze([...args]) } : {}),
    ...(options !== undefined ? { options } : {}),
  };
  VIEWS.set(step, view);
  return view;
}

/** Raised by `info.defer()` and caught where the step's `before` hooks run. */
class StepHookDeferral {
  constructor(
    readonly hook: InstalledHook,
    readonly request: ErrorPathDeferRequest,
    readonly exchange: Exchange,
  ) {}
}

/**
 * The before hooks a resume runs: a parking hook ordered ahead of the one
 * that parked already let the exchange through, so asking it again would
 * park the exchange once more and no chain of approvals could finish.
 */
function passedParkersDropped(
  hooks: readonly InstalledHook[],
  parker: string,
): readonly InstalledHook[] {
  const at = hooks.findIndex((entry) => entry.id === parker);
  if (at <= 0) return hooks;
  return hooks.filter(
    (entry, i) => i >= at || (entry.hook as StepHook).mayDefer !== true,
  );
}

/**
 * The `step` hooks that run around this step, or `undefined` when none do,
 * so a route nobody hooks pays one cached lookup per step.
 *
 * They run around the steps a route's author wrote, sub-pipelines included:
 * the steps the defer-site walk addressed. The chain carriers, the slot
 * steps and the admission steps are the framework's own. A wrapper stands
 * for the step it folds around, so a wrapped step is hooked once, outside
 * its retries.
 *
 * @internal
 */
export function stepHooksAround(
  deps: ExecutorDeps,
  step: Step<Adapter>,
): StepHookRun | undefined {
  const selection = selectionOf(deps);
  if (selection === undefined) return undefined;
  const site = deps.route.definition.errorPathSites?.get(step);
  if (site === undefined) return undefined;
  const base = {
    routeId: deps.routeId,
    tags: selection.tags,
    slot: "step",
    kind: deps.runKind ?? "normal",
    step: viewOf(step),
  } as const;
  return {
    async before(exchange) {
      if (selection.before.length === 0) {
        return { kind: "continue", exchange };
      }
      const resume = takeStepHookResume(exchange);
      const canPark = site.kind === "site";
      const info: Omit<StepHookInfo, "exchangeTags"> = {
        ...base,
        when: "before",
      };
      let raised: StepHookDeferral | undefined;
      let next: Exchange;
      try {
        next = await runExchangeHooks(
          selection.table,
          resume === undefined
            ? selection.before
            : passedParkersDropped(selection.before, resume.hook),
          exchange,
          info,
          (entry, current): HookCall | undefined => {
            const mayPark =
              (entry.hook as StepHook).mayDefer === true && canPark;
            const resumed =
              resume?.hook === entry.id ? { input: resume.input } : undefined;
            if (!mayPark && resumed === undefined) return undefined;
            return {
              info: {
                ...info,
                ...(mayPark
                  ? {
                      defer: (request: ErrorPathDeferRequest = {}): never => {
                        raised = new StepHookDeferral(entry, request, current);
                        throw raised;
                      },
                    }
                  : {}),
                ...(resumed !== undefined ? { resumed } : {}),
              } as Omit<StepHookInfo, "exchangeTags">,
              // The hook that parked decides its own resume, whatever runs it declared.
              force: resumed !== undefined,
            };
          },
        );
      } catch (thrown) {
        if (!(thrown instanceof StepHookDeferral)) {
          // A retry re-enters this step, and the parker must still get its decision there.
          if (resume !== undefined) setStepHookResume(exchange, resume);
          throw thrown;
        }
        raised = thrown;
      }
      // A hook that swallowed its own info.defer() still parks: the gate fails closed.
      if (raised !== undefined) {
        return { kind: "parked", exchange: await park(deps, step, raised) };
      }
      return { kind: "continue", exchange: next! };
    },
    async after(outcome) {
      if (selection.after.length === 0) return outcome;
      const info: Omit<StepHookInfo, "exchangeTags"> = {
        ...base,
        when: "after",
      };
      const check = (exchange: Exchange): Promise<Exchange> =>
        runExchangeHooks(selection.table, selection.after, exchange, info);
      switch (outcome?.kind) {
        case "continue":
        case "complete":
        case "branch":
          return { ...outcome, exchange: await check(outcome.exchange) };
        case "fanOut": {
          const exchanges: Exchange[] = [];
          for (const child of outcome.exchanges) {
            exchanges.push(await check(child));
          }
          return { ...outcome, exchanges };
        }
        default:
          return outcome;
      }
    },
  };
}

/**
 * Park the exchange as the parking hook saw it, earlier `before` mutations
 * included, at the site the error path would use for the same step: the
 * resume re-runs the step and the hook that parked decides it first. The
 * hook's `input` is what the resume payload is validated against, read
 * back live.
 */
async function park(
  deps: ExecutorDeps,
  step: Step<Adapter>,
  deferral: StepHookDeferral,
): Promise<Exchange> {
  const resolved = deps.route.definition.errorPathSites?.get(step);
  if (resolved?.kind !== "site") {
    throw rcError("RC5051", undefined, {
      message: `Step hook ${deferral.hook.id} on route "${deps.routeId}" asked to park at a step that cannot be revived.`,
    });
  }
  const schema = (deferral.hook.hook as StepHook).input;
  return await parkAtSite(deps, deferral.exchange, {
    site: resolved.site,
    request: deferral.request,
    ...(schema !== undefined ? { schema } : {}),
    errorPath: {
      origin: "step",
      handler: deferral.hook.id,
      handlerSlot: "step",
    },
    caller: "info.defer",
  });
}
