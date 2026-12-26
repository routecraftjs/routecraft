import { engineOwnedHeaderSuggestion } from "../engine-headers.ts";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { rcError } from "../error.ts";
import {
  DefaultExchange,
  routeIdOf,
  sourceOf,
  type Exchange,
} from "../exchange.ts";
import type { ExchangeHeaders } from "../exchange.ts";
import { OperationType, exchangeTagsOf } from "../exchange.ts";
import type { ForwardFn } from "../route.ts";
import type { Adapter, Step } from "../types.ts";
import type { Logger } from "../logger.ts";
import type { PluginOptionValues } from "./steps.ts";
import { answeringCheck, misplacedOutcome } from "./misplaced-outcome.ts";
import {
  isOutcome,
  isRefusal,
  prescribedBy,
  REFUSAL_KINDS,
  type EndingAnswer,
  type Outcome,
  type OutcomeDeferRequest,
  type Refusal,
  type RefusalKind,
} from "./outcome.ts";
import { answerOf, bindAnswer, bindRefusal } from "./run-refusal.ts";

/**
 * The slots of the route chain, in order. Positions sit between them and
 * belong to the framework; a slot is where any number of plugins add.
 */
export const SLOTS = [
  "error",
  "beforeAuth",
  "afterAuth",
  "admitted",
  "perAttempt",
  "step",
  "exit",
] as const;

/** A slot of the route chain. */
export type Slot = (typeof SLOTS)[number];

/** The slots that take exchange hooks, as opposed to wrappers or error hooks. */
export type ExchangeSlot = "beforeAuth" | "afterAuth" | "admitted" | "exit";

/**
 * The slots that run on admission, which `buildSlotStep` always runs as
 * kind `normal`: `afterAuth` and `admitted` on a first run and on an
 * admission resume, `beforeAuth` on a first run only. A hook there whose
 * `runs` leaves `normal` out can never run.
 */
const ADMISSION_SLOTS: readonly string[] = [
  "beforeAuth",
  "afterAuth",
  "admitted",
];

/** What a hook does, which decides when it runs inside its slot. */
export type Phase = "observe" | "mutate" | "validate";

/** The kinds of run an exchange can be in. */
export const RUN_KINDS = [
  "normal",
  "resume",
  "debounce",
  "errorChannel",
] as const;
export type RunKind = (typeof RUN_KINDS)[number];

/** What a hook learns beside the exchange. */
export interface HookInfo {
  readonly routeId: string;
  /** The route's tags: `.tag()` before `.from()`. */
  readonly tags: readonly string[];
  /**
   * The exchange's tags: `.tag()` after `.from()` on the steps it has passed,
   * in the order they were added. Empty when it has none.
   */
  readonly exchangeTags: readonly string[];
  /** The slot or point the hook is running in. */
  readonly slot: string;
  readonly kind: RunKind;
}

/**
 * Machine-readable detail on the cause of an `RC5068`: which hook or
 * step refused, where, on which route, and how a door should
 * answer. The public detail is for diagnostics: {@link isHookRefusal} reads
 * it off `error.cause`. A door never maps from it; it classifies through
 * `callerRefusalOf`, which reads the private binding taken at the throw and
 * maps only when the route is the one it dispatched, so a refusal raised by
 * a nested `direct()` call stays the instance's. In-process only, never
 * persisted.
 */
export interface HookRefusal extends Error {
  readonly refused: {
    /** Which kind of refuser raised it: a plugin's validate hook, or a step (`.validate()` or a `step()` declared `refuses: true`). */
    readonly origin: "hook" | "step";
    /**
     * The hook, as `pluginId/hookId`; for a step, its label: `validate`
     * for an unlabelled `.validate()`, the method name for a plugin step,
     * `step` for an unlabelled `step()`.
     */
    readonly hook: string;
    /** The slot or point the hook ran in; {@link STEP_REFUSAL_SLOT} for a step. */
    readonly slot: string;
    readonly routeId: string;
    readonly kind: RefusalKind;
    readonly reason: string;
  };
}

const KNOWN_KINDS: ReadonlySet<string> = new Set(REFUSAL_KINDS);

/**
 * The `slot` a step's refusal carries: the step ran in the
 * chain's pipeline position, not in a hook slot.
 *
 * @internal
 */
export const STEP_REFUSAL_SLOT = "pipeline";

/**
 * What a door trusts about a hook refusal: the detail as the kernel raised
 * it, frozen at the throw site and bound to the error in {@link RAISED}.
 * The public `cause.refused` stays for diagnostics; this is what
 * attribution and the wire read.
 *
 * @internal
 */
export type RaisedHookRefusal = HookRefusal["refused"];

/**
 * The `RC5068` errors this module raised, each bound to the detail it was
 * raised with. The binding is private and the detail frozen, so neither a
 * hand-built detail, a detail lifted out of a genuine refusal and replayed
 * under a new error, a replaced `cause` nor a replaced `cause.refused` can
 * move a refusal onto another route.
 */
const RAISED = new WeakMap<Error, RaisedHookRefusal>();

/**
 * The same refusal on another exchange that shared the refused work: every
 * waiter of one cached computation is refused as itself.
 *
 * @internal
 */
export function refusalFor(error: Error, exchangeId: string): Error {
  const refused = RAISED.get(error);
  return refused === undefined
    ? error
    : refusalError(refused, error.message, exchangeId, {
        answer: answerOf(error, refused.routeId),
        cause: (error.cause as Error | undefined)?.cause,
      });
}

/**
 * Whether `value` (an `RC5068` error's `cause`) carries the
 * {@link HookRefusal} detail.
 *
 * @param value - Any value, usually `error.cause`
 * @returns `true` when the value is an Error carrying a well-formed `refused` detail
 */
export function isHookRefusal(value: unknown): value is HookRefusal {
  if (!(value instanceof Error)) return false;
  const refused = (value as { refused?: unknown }).refused;
  if (typeof refused !== "object" || refused === null) return false;
  const fields = refused as Record<string, unknown>;
  return (
    (fields["origin"] === "hook" || fields["origin"] === "step") &&
    typeof fields["hook"] === "string" &&
    typeof fields["slot"] === "string" &&
    typeof fields["routeId"] === "string" &&
    typeof fields["reason"] === "string" &&
    KNOWN_KINDS.has(fields["kind"] as string)
  );
}

/**
 * The trusted detail of an `RC5068` raised through {@link refusalError}
 * for a validate hook or a refusing step, or `undefined` for the same
 * shape built by hand or carried by any other error. What a door maps to
 * the caller; {@link isHookRefusal} reads the public detail off any error.
 *
 * @internal
 */
export function raisedHookRefusalOf(
  error: unknown,
): RaisedHookRefusal | undefined {
  return error instanceof Error ? RAISED.get(error) : undefined;
}

/**
 * The `RC5068` for a refusal, bound to the frozen detail it was raised
 * with so a door can attribute it by origin. The one raising site for the
 * kernel's validate hooks, the `.validate()` step and a `step()` declared
 * `refuses: true`, which are the three places a refusal is written for the
 * caller.
 *
 * @param refused - The detail; copied and frozen here, so the caller's own
 *   object never reaches the binding
 * @param message - The operator-facing message
 * @returns The error to throw
 * @internal
 */
export function refusalError(
  refused: RaisedHookRefusal,
  message: string,
  exchangeId: string,
  detail: {
    /** What the refusal prescribes for the caller. */
    readonly answer?: EndingAnswer | undefined;
    /** The failure a handler answered with this refusal, for the operator. */
    readonly cause?: unknown;
  } = {},
): Error {
  const bound: RaisedHookRefusal = Object.freeze({ ...refused });
  const cause = Object.assign(
    new Error(
      bound.reason,
      detail.cause !== undefined ? { cause: detail.cause } : undefined,
    ),
    { refused: bound },
  );
  const error = rcError("RC5068", cause, { message });
  RAISED.set(error, bound);
  bindRefusal(error, { routeId: bound.routeId, exchangeId, by: "decision" });
  const answer = prescribedBy(detail.answer ?? {});
  if (answer !== undefined) {
    bindAnswer(error, { routeId: bound.routeId, exchangeId }, answer);
  }
  return error;
}

/**
 * Run a step's callback and turn a {@link Refusal} it throws or returns into
 * the `RC5068` a door maps: a `.validate()` step, or a function-form `step()`
 * declared `refuses: true`. Anything else it throws passes through unchanged.
 * The error is bound to the route the exchange runs on, so a door maps it
 * only when that route is the one it dispatched.
 *
 * @param label - The step's label, which names it in the detail and the message
 * @param exchange - The exchange the step runs on
 * @param call - The step's callback
 * @returns What the callback returned, when it was not a refusal
 * @internal
 */
export async function unlessRefused<T>(
  label: string,
  exchange: Exchange,
  call: () => T | Refusal | Promise<T | Refusal>,
): Promise<T> {
  let result: T | Refusal;
  try {
    result = await call();
  } catch (error) {
    if (isOutcome(error)) throw stepRefusal(label, exchange, error);
    throw error;
  }
  if (isOutcome(result)) throw stepRefusal(label, exchange, result);
  return result as T;
}

function stepRefusal(label: string, exchange: Exchange, given: Outcome): Error {
  const where = `The ${label} step`;
  if (!isRefusal(given)) return misplacedOutcome(where, given);
  if (prescribedBy(given) !== undefined) return answeringCheck(where);
  return refusalError(
    {
      origin: "step",
      hook: label,
      slot: STEP_REFUSAL_SLOT,
      routeId: routeIdOf(exchange),
      kind: given.kind,
      reason: given.reason,
    },
    `The ${label} step refused the exchange (${given.kind}): ${given.reason}`,
    exchange.id,
  );
}

/** What a `mutate` hook may return: the headers to set and the body to replace. */
export interface ExchangePatch {
  readonly headers?: ExchangeHeaders;
  readonly body?: unknown;
}

interface HookBase {
  /**
   * The hook's name, which `hooks.order` and `hooks.disable` address as
   * `pluginId/id`. Required, and stable across the plugin's releases: an
   * application that disables or reorders a hook names it, so a name that
   * followed the function's name or its position would move under that
   * config on a bundle or a patch release.
   */
  readonly id: string;
  /** Only these routes. Combined with `tags` as alternatives. */
  readonly routes?: readonly string[];
  /** Only routes carrying one of these tags. */
  readonly tags?: readonly string[];
  /**
   * The kinds of run this hook applies to. Defaults to `normal` only.
   * `afterAuth` and `admitted` see every admission, a resumed one included,
   * as `normal`, and `beforeAuth` sees first runs only, so a `runs` in any
   * of the three that leaves `normal` out could never match and is refused
   * at install (`RC1115`).
   */
  readonly runs?: readonly RunKind[];
  /**
   * Only exchanges admitted through one of these sources, by `adapterId`
   * (what {@link sourceOf} returns). Both this and `routes` / `tags` must
   * match. Not available in `perAttempt`, whose wrappers are placed when the
   * route is built. A selector, never authentication.
   *
   * The source is the exchange's first admission, so in `afterAuth` and
   * `admitted` a resumed exchange still matches the source it was parked
   * under, whoever resumed it.
   */
  readonly sources?: readonly string[];
  /**
   * Only routes that use one of this plugin's builder methods: a step, a
   * wrapper or a route option it declared. Both this and `routes` / `tags`
   * must match. A plugin whose route method asks for its hooks this way
   * leaves every other route as it was, a hook that may park included.
   */
  readonly uses?: true;
}

/** An `observe` hook: reads, never changes. */
export interface ObserveHook<I extends HookInfo = HookInfo> extends HookBase {
  readonly phase: "observe";
  run(exchange: Exchange, info: I): void | Promise<void>;
}

/** A `mutate` hook: returns the headers and body it changes, or nothing. */
export interface MutateHook<I extends HookInfo = HookInfo> extends HookBase {
  readonly phase: "mutate";
  /**
   * The headers this hook writes. Declared, two hooks writing one header in
   * one slot are reported when the application starts rather than on the
   * first request that hits both.
   */
  readonly writes?: readonly string[];
  run(
    exchange: Exchange,
    info: I,
  ): ExchangePatch | void | Promise<ExchangePatch | void>;
}

/** A `validate` hook: allows by returning nothing, refuses with {@link refuse}. */
export interface ValidateHook<I extends HookInfo = HookInfo> extends HookBase {
  readonly phase: "validate";
  run(exchange: Exchange, info: I): Refusal | void | Promise<Refusal | void>;
}

/** A hook in an exchange slot or a declared point. */
export type ExchangeHook = ObserveHook | MutateHook | ValidateHook;

/**
 * The step a `step` slot hook runs around, as the hook may read it. The
 * adapter's own behaviour stays out of reach: a hook sees what enters the
 * step and what comes back, never what the adapter does in between.
 */
export interface StepView {
  /** The step's operation: `to`, `enrich`, `transform`, `tap`, ... */
  readonly operation: string;
  /** The step's DSL label, or its operation when it has none. */
  readonly label: string;
  /** The adapter's id, when the step runs one. */
  readonly adapterId?: string;
  /**
   * The arguments the adapter's factory was called with, as the factory
   * recorded them: `http({ url })` records `[{ url }]`. Absent for a
   * function-form step and for an adapter whose factory records nothing.
   */
  readonly args?: readonly unknown[];
  /**
   * The values plugins' `stepOptions` methods attached to this step, by
   * plugin id then method name, one entry per call in call order:
   * `.policy("a").policy("b").to(x)` gives `{ [id]: { policy: [a, b] } }`.
   * Absent when none did.
   */
  readonly options?: PluginOptionValues;
}

/** What a resumed exchange hands back to the `step` hook that parked it. */
export interface StepHookResume {
  /** The resume payload, validated against the hook's `input`. */
  readonly input: unknown;
}

/** What a `step` slot hook learns beside the exchange. */
export interface StepHookInfo extends HookInfo {
  readonly slot: "step";
  /** Whether the hook runs before the step or after it. */
  readonly when: "before" | "after";
  readonly step: StepView;
  /**
   * Park the exchange at this step and end the run. A resume re-runs the
   * step, and this hook runs first with {@link StepHookInfo.resumed} set.
   * Present only for a `before` hook that declared `mayDefer`, at a step
   * that can park in place: absent inside a split, a tap's copy, or any
   * other position a deferral cannot be revived from.
   */
  readonly defer?: (request?: OutcomeDeferRequest) => never;
  /**
   * Set on the one run where this hook parked the exchange and it was
   * resumed: the step is about to run again and this hook decides it.
   */
  readonly resumed?: StepHookResume;
}

interface StepHookFields {
  /** Run before the step receives the exchange, or after it produced one. */
  readonly when: "before" | "after";
  /**
   * This hook may park the exchange through `info.defer()`. Declared
   * rather than detected, as on an `error` hook, because it makes every
   * route the hook applies to deferrable. A `before` `validate` hook only.
   */
  readonly mayDefer?: boolean;
  /** What a resume payload must satisfy when this hook parked the exchange. */
  readonly input?: StandardSchemaV1;
}

/**
 * A hook in the `step` slot. It runs around every step of the pipeline,
 * nested sub-pipelines included. `before` sees the exchange about to enter
 * the step: a `validate` refusal stops the step from running. `after` sees
 * what the step produced, before the route continues with it: a `validate`
 * refusal keeps it from reaching the rest of the route.
 */
export type StepHook =
  | (ObserveHook<StepHookInfo> & StepHookFields)
  | (MutateHook<StepHookInfo> & StepHookFields)
  | (ValidateHook<StepHookInfo> & StepHookFields);

/**
 * A wrapper in the `perAttempt` slot. It surrounds every attempt of the
 * route's work, inside retry and outside timeout: it may time, trace or
 * guard an attempt, and it may throw, but it does not change the exchange.
 */
export interface WrapperHook extends HookBase {
  wrap(
    proceed: () => Promise<void>,
    exchange: Exchange,
    info: HookInfo,
  ): Promise<void>;
}

/** What an `error` hook learns beside the error and the exchange. */
export interface ErrorHookInfo extends HookInfo {
  /**
   * `1` on the exchange's first run, `2` once it is a resumed continuation.
   * A hook that parks on a failure reads this, or a failure the resume itself
   * causes parks the same exchange again and the human is asked twice.
   */
  readonly execution: 1 | 2;
  /** Send to a direct endpoint carrying the failing exchange's principal. */
  readonly forward: ForwardFn;
}

/**
 * A hook in the `error` slot. It hears every failure the route's own
 * `.error()` did not settle. In `observe` it only hears. In `mutate` it
 * answers as `.error()` does: with an `outcome`, or with a value the run goes
 * on with. `undefined` passes to the next hook, and the first answer decides.
 * Any other value is an answer, a logger's return included, so a mutate hook
 * that means to pass returns nothing.
 */
export interface ErrorHook extends HookBase {
  readonly phase: "observe" | "mutate";
  /**
   * This hook may answer with `outcome.defer()`. Declared rather than
   * detected because a hook is an opaque closure: it makes every route it
   * applies to deferrable, so the application refuses to start without a
   * deferral runtime.
   */
  readonly mayDefer?: boolean;
  /**
   * What a resume payload must satisfy when this hook parks the exchange
   * with `outcome.defer()`. Declared on the hook so the resume door reads
   * it live and validates against it (`RC5049`); a changed or removed
   * schema refuses the resume (`RC5048`).
   */
  readonly input?: StandardSchemaV1;
  run(
    error: unknown,
    exchange: Exchange,
    info: ErrorHookInfo,
  ): unknown | Promise<unknown>;
}

type OneOrMany<T> = T | readonly T[];

/** The hooks a plugin declares, keyed by slot or by a declared point. */
export interface Hooks {
  readonly error?: OneOrMany<ErrorHook>;
  readonly beforeAuth?: OneOrMany<ExchangeHook>;
  readonly afterAuth?: OneOrMany<ExchangeHook>;
  readonly admitted?: OneOrMany<ExchangeHook>;
  readonly perAttempt?: OneOrMany<WrapperHook>;
  readonly step?: OneOrMany<StepHook>;
  readonly exit?: OneOrMany<ExchangeHook>;
  /**
   * Hooks at points other plugins declare, by point name. Kept apart from
   * the slots so a misspelled slot is a compile error rather than a point
   * nobody declared.
   */
  readonly points?: Readonly<Record<string, OneOrMany<ExchangeHook>>>;
}

/** A point a plugin declares and invokes from its own steps. */
export interface PointDeclaration {
  /** Dotted, under the declaring plugin's namespace: `approvals.decided`. */
  readonly name: string;
}

/** The application's say over the order and presence of hooks. */
export interface HooksConfig {
  /**
   * The exact order for one phase of one slot, by hook id
   * (`pluginId/name`), keyed `slot/phase`. Hooks it does not name run after
   * the named ones, in plugin order.
   */
  readonly order?: Readonly<Record<string, readonly string[]>>;
  /** Hooks switched off, by id. Slots only; a position is never disabled. */
  readonly disable?: readonly string[];
}

/**
 * One installed hook, resolved: its plugin, its id, where it runs.
 *
 * @internal
 */
export interface InstalledHook<
  H = ExchangeHook | WrapperHook | ErrorHook | StepHook,
> {
  readonly pluginId: string;
  /** `pluginId/name`. */
  readonly id: string;
  readonly slot: string;
  readonly hook: H;
}

/**
 * One hook as it applies to one route, for whoever reads the route from
 * outside: the ops route detail, a plugin listing what runs on a route.
 * Names the plugin and the hook, never the hook's code.
 */
export interface RouteHookView {
  /** The slot, or the point when `point` is true. */
  readonly slot: string;
  /** True for a point a plugin declared rather than a slot of the chain. */
  readonly point: boolean;
  /** Absent for a `perAttempt` wrapper, which has no phase. */
  readonly phase?: Phase;
  /** For a `step` hook: whether it runs before or after each step. */
  readonly when?: "before" | "after";
  readonly plugin: string;
  /** `pluginId/hookId`, the name `hooks.order` and `hooks.disable` address. */
  readonly id: string;
}

const PHASE_ORDER: readonly Phase[] = ["observe", "mutate", "validate"];

function asList<T>(value: OneOrMany<T> | undefined): readonly T[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? (value as readonly T[]) : [value as T];
}

/**
 * Every hook every plugin declared, placed and checked once the application
 * froze, plus the per-route selection the executor reads.
 *
 * @internal
 */
export class HookTable {
  private readonly bySlot = new Map<string, InstalledHook[]>();
  private readonly points = new Map<string, string>();
  private readonly warned = new Set<string>();
  private readonly declaredConflicts = new Set<string>();
  /** The table is complete once constructed, so a route's selection is too. */
  private readonly selections = new Map<string, InstalledHook[]>();
  private stepHooked: boolean | undefined;
  private readonly usesSlots = new Map<string, boolean>();
  /** Per selection, read once per step, so split once. */
  private readonly stepSelections = new WeakMap<
    readonly InstalledHook[],
    {
      before: readonly InstalledHook[];
      after: readonly InstalledHook[];
    }
  >();

  constructor(
    plugins: readonly {
      readonly id: string;
      readonly hooks?: Hooks;
      readonly points?: readonly PointDeclaration[];
    }[],
    private readonly config: HooksConfig,
    private readonly logger: Logger,
    private readonly routeUses: (
      routeId: string,
    ) => ReadonlySet<string> | undefined,
  ) {
    for (const plugin of plugins) {
      for (const point of plugin.points ?? []) {
        if (SLOTS.includes(point.name as Slot)) {
          throw rcError("RC1113", undefined, {
            message: `Plugin "${plugin.id}" declares the point "${point.name}", which is a slot of the chain.`,
          });
        }
        const owner = this.points.get(point.name);
        if (owner !== undefined) {
          throw rcError("RC1113", undefined, {
            message: `Plugins "${owner}" and "${plugin.id}" both declare the point "${point.name}".`,
          });
        }
        this.points.set(point.name, plugin.id);
      }
    }
    for (const plugin of plugins) {
      const { points: atPoints, ...slots } = plugin.hooks ?? {};
      // A hook's name addresses it in hooks.order and hooks.disable, so one
      // name in two slots would make both answer to one entry.
      const names = new Map<string, string>();
      for (const [point] of Object.entries(atPoints ?? {})) {
        if (!this.points.has(point)) {
          throw rcError("RC1112", undefined, {
            message: `Plugin "${plugin.id}" declares a hook at the point "${point}", which no installed plugin declares.`,
          });
        }
      }
      for (const [slot, declared] of [
        ...Object.entries(slots),
        ...Object.entries(atPoints ?? {}),
      ]) {
        if (!SLOTS.includes(slot as Slot) && !this.points.has(slot)) {
          throw rcError("RC1112", undefined, {
            message: `Plugin "${plugin.id}" declares a hook in "${slot}", which is not a slot of the chain (${SLOTS.join(", ")}). A hook at a point goes under hooks.points.`,
          });
        }
        for (const hook of asList(declared)) {
          const h = hook as ExchangeHook & WrapperHook & ErrorHook;
          this.checkShape(plugin.id, slot, h);
          const id = `${plugin.id}/${h.id}`;
          const elsewhere = names.get(id);
          if (elsewhere !== undefined && elsewhere !== slot) {
            throw rcError("RC1112", undefined, {
              message: `Plugin "${plugin.id}" declares "${id}" in both "${elsewhere}" and "${slot}". A hook's name addresses one hook, in hooks.order and hooks.disable alike; give one of them another id.`,
            });
          }
          names.set(id, slot);
          const list = this.bySlot.get(slot) ?? [];
          if (list.some((existing) => existing.id === id)) {
            throw rcError("RC1112", undefined, {
              message: `Plugin "${plugin.id}" declares two hooks named "${id}" in "${slot}". Give one an explicit id.`,
            });
          }
          list.push({ pluginId: plugin.id, id, slot, hook: h });
          this.bySlot.set(slot, list);
        }
      }
    }
    this.checkConfig();
    this.reportDeclaredConflicts();
  }

  private checkShape(
    pluginId: string,
    slot: string,
    hook: Partial<ExchangeHook & WrapperHook & ErrorHook>,
  ): void {
    const where = `Plugin "${pluginId}" hook in "${slot}"`;
    if (typeof hook.id !== "string" || hook.id.length === 0) {
      throw rcError("RC1117", undefined, {
        message: `${where} has no id. Every hook names itself, so hooks.order and hooks.disable can address it as "${pluginId}/<id>".`,
      });
    }
    if (hook.uses !== undefined && hook.uses !== true) {
      throw rcError("RC1115", undefined, {
        message: `${where} declares uses as ${JSON.stringify(hook.uses)}; uses is true or left out.`,
      });
    }
    if (hook.runs !== undefined && !Array.isArray(hook.runs)) {
      throw rcError("RC1115", undefined, {
        message: `${where} declares runs as ${typeof hook.runs}; runs is an array of run kinds (${RUN_KINDS.join(", ")}).`,
      });
    }
    for (const run of hook.runs ?? []) {
      if (!(RUN_KINDS as readonly string[]).includes(run)) {
        throw rcError("RC1115", undefined, {
          message: `${where} declares the run kind "${String(run)}", which is not one of ${RUN_KINDS.join(", ")}. The hook would never run.`,
        });
      }
    }
    if (hook.sources !== undefined) {
      if (
        !Array.isArray(hook.sources) ||
        hook.sources.length === 0 ||
        hook.sources.some((s) => typeof s !== "string" || s.length === 0)
      ) {
        throw rcError("RC1115", undefined, {
          message: `${where} declares sources that is not a non-empty array of adapter ids (for example ["routecraft.adapter.argv"]). The hook would never run.`,
        });
      }
      if (slot === "perAttempt") {
        throw rcError("RC1115", undefined, {
          message: `${where} declares sources, which a perAttempt wrapper cannot take: wrappers are placed when the route is built, before any exchange exists. Branch on sourceOf(exchange) inside wrap().`,
        });
      }
    }
    if (slot === "error" && "schema" in hook) {
      throw rcError("RC1115", undefined, {
        message: `${where} declares "schema", which was renamed: the schema a resume payload must satisfy is declared as "input". Left as it is, the hook would park with no contract.`,
      });
    }
    if (slot === "perAttempt") {
      if (typeof hook.wrap !== "function") {
        throw rcError("RC1115", undefined, {
          message: `${where} must be a wrapper: { wrap(proceed, exchange, info) }.`,
        });
      }
      return;
    }
    if (typeof hook.run !== "function") {
      throw rcError("RC1115", undefined, {
        message: `${where} needs a run function.`,
      });
    }
    const allowed: readonly string[] =
      slot === "error" ? ["observe", "mutate"] : PHASE_ORDER;
    if (!allowed.includes(hook.phase as string)) {
      throw rcError("RC1115", undefined, {
        message: `${where} declares phase "${String(hook.phase)}"; "${slot}" takes ${allowed.join(", ")}.`,
      });
    }
    if (slot === "step") {
      this.checkStepShape(where, hook as Partial<StepHook>);
    } else if ((hook as Partial<StepHook>).when !== undefined) {
      throw rcError("RC1115", undefined, {
        message: `${where} declares when "${String((hook as Partial<StepHook>).when)}", which only a step hook takes. Remove when or move the hook to the step slot.`,
      });
    }
    if (
      ADMISSION_SLOTS.includes(slot) &&
      hook.runs !== undefined &&
      !hook.runs.includes("normal")
    ) {
      throw rcError("RC1115", undefined, {
        message: `${where} declares runs [${hook.runs.join(", ")}] without "normal". afterAuth and admitted see every admission, a resumed one included, as a normal run, and beforeAuth sees first runs only, so this hook would never run. Drop runs or include "normal".`,
      });
    }
  }

  private checkStepShape(where: string, hook: Partial<StepHook>): void {
    if (hook.when !== "before" && hook.when !== "after") {
      throw rcError("RC1115", undefined, {
        message: `${where} declares when "${String(hook.when)}"; a step hook runs "before" or "after" the step.`,
      });
    }
    if (
      hook.mayDefer === true &&
      (hook.when !== "before" || hook.phase !== "validate")
    ) {
      throw rcError("RC1115", undefined, {
        message: `${where} declares mayDefer as a ${hook.when} ${String(hook.phase)} hook. Only a before validate hook decides whether a step runs, so only it may park the exchange in front of the step.`,
      });
    }
    if (hook.input !== undefined && hook.mayDefer !== true) {
      throw rcError("RC1115", undefined, {
        message: `${where} declares input without mayDefer. input is what a resume payload must satisfy after this hook parked the exchange, and a hook that never parks never receives one.`,
      });
    }
  }

  private checkConfig(): void {
    const known = new Set(
      [...this.bySlot.values()].flat().map((entry) => entry.id),
    );
    for (const id of this.config.disable ?? []) {
      if (!known.has(id)) {
        throw rcError("RC1112", undefined, {
          message: `hooks.disable names "${id}", which no installed plugin declares. Known hooks: ${[...known].join(", ") || "none"}.`,
        });
      }
    }
    for (const [key, ids] of Object.entries(this.config.order ?? {})) {
      const [slot, phase] = key.split("/");
      if (
        slot === undefined ||
        phase === undefined ||
        !PHASE_ORDER.includes(phase as Phase)
      ) {
        throw rcError("RC1112", undefined, {
          message: `hooks.order key "${key}" must be "slot/phase", e.g. "beforeAuth/mutate".`,
        });
      }
      const named = new Set<string>();
      for (const id of ids) {
        const entry = (this.bySlot.get(slot) ?? []).find((e) => e.id === id);
        if (!entry || (entry.hook as { phase?: string }).phase !== phase) {
          throw rcError("RC1112", undefined, {
            message: `hooks.order["${key}"] names "${id}", which is not a ${phase} hook in "${slot}".`,
          });
        }
        if (named.has(id)) {
          throw rcError("RC1112", undefined, {
            message: `hooks.order["${key}"] names "${id}" twice. A hook runs once per exchange; name it once.`,
          });
        }
        named.add(id);
      }
    }
  }

  /** Two mutate hooks declaring one header in one slot: the later wins, said now. */
  private reportDeclaredConflicts(): void {
    for (const slot of this.bySlot.keys()) {
      const writers = new Map<string, string>();
      for (const entry of this.ordered(slot, "mutate")) {
        for (const header of (entry.hook as MutateHook).writes ?? []) {
          const earlier = writers.get(header);
          if (earlier !== undefined) {
            this.declaredConflicts.add(
              `${slot}\0${header}\0${earlier}\0${entry.id}`,
            );
            this.logger.warn(
              { slot, header, earlier, later: entry.id },
              `${slot}/mutate: ${earlier} and ${entry.id} both write ${header}; ${entry.id} wins (it runs later). Settle it with hooks.order or hooks.disable.`,
            );
          }
          writers.set(header, entry.id);
        }
      }
    }
  }

  /** Whether any plugin hooks the `step` slot, so a route nobody hooks skips the lookup. */
  get hasStepHooks(): boolean {
    this.stepHooked ??= this.ordered("step").length > 0;
    return this.stepHooked;
  }

  /** Whether a hook of this slot selects routes by `uses`, so a selection reads the route's plugins. */
  private selectsOnUse(slot: string): boolean {
    let selects = this.usesSlots.get(slot);
    if (selects === undefined) {
      selects = (this.bySlot.get(slot) ?? []).some(
        (entry) => (entry.hook as HookBase).uses === true,
      );
      this.usesSlots.set(slot, selects);
    }
    return selects;
  }

  /** A registered route's plugin set never changes, so it is looked up once. */
  private usedBy(routeId: string): ReadonlySet<string> | undefined {
    let used = this.usesByRoute.get(routeId);
    if (used === undefined) {
      used = this.routeUses(routeId);
      if (used !== undefined) this.usesByRoute.set(routeId, used);
    }
    return used;
  }

  private readonly usesByRoute = new Map<string, ReadonlySet<string>>();

  /** Whether a point of this name was declared. */
  hasPoint(name: string): boolean {
    return this.points.has(name);
  }

  /**
   * Every hook that applies to a route, in the order it runs: slot by slot
   * in chain order and phase by phase within a slot (the step slot's before
   * hooks ahead of its after hooks), then the declared points in
   * declaration order.
   */
  describeRoute(
    routeId: string,
    tags: readonly string[],
  ): readonly RouteHookView[] {
    const places = [
      ...SLOTS.map((slot) => ({ slot, point: false })),
      ...[...this.points.keys()].map((slot) => ({ slot, point: true })),
    ];
    const whenOf = (entry: InstalledHook): unknown =>
      (entry.hook as { when?: unknown }).when;
    const inRunOrder = (slot: string): readonly InstalledHook[] => {
      const hooks = this.forRoute(slot, routeId, tags);
      if (slot !== "step") return hooks;
      return [
        ...hooks.filter((entry) => whenOf(entry) === "before"),
        ...hooks.filter((entry) => whenOf(entry) !== "before"),
      ];
    };
    return places.flatMap(({ slot, point }) =>
      inRunOrder(slot).map((entry) => {
        const { phase, when } = entry.hook as {
          phase?: Phase;
          when?: "before" | "after";
        };
        return {
          slot,
          point,
          ...(phase !== undefined ? { phase } : {}),
          ...(when !== undefined ? { when } : {}),
          plugin: entry.pluginId,
          id: entry.id,
        };
      }),
    );
  }

  /**
   * The hooks of one phase of one slot, in effective order: the configured
   * order first, then the rest in plugin order, without disabled ones.
   */
  ordered(slot: string, phase?: Phase | "observe" | "mutate"): InstalledHook[] {
    const disabled = new Set(this.config.disable ?? []);
    const all = (this.bySlot.get(slot) ?? []).filter(
      (entry) =>
        !disabled.has(entry.id) &&
        (phase === undefined ||
          (entry.hook as { phase?: string }).phase === phase),
    );
    if (phase === undefined) return all;
    const preferred = this.config.order?.[`${slot}/${phase}`] ?? [];
    const head = preferred
      .map((id) => all.find((entry) => entry.id === id))
      .filter((entry): entry is InstalledHook => entry !== undefined);
    return [...head, ...all.filter((entry) => !head.includes(entry))];
  }

  /** The hooks of a slot that apply to one route, phase by phase. */
  forRoute(
    slot: string,
    routeId: string,
    tags: readonly string[],
  ): readonly InstalledHook[] {
    const used = this.selectsOnUse(slot) ? this.usedBy(routeId) : undefined;
    const key = `${slot}\u0000${routeId}\u0000${tags.join("\u0000")}\u0001${used === undefined ? "" : [...used].join("\u0000")}`;
    const cached = this.selections.get(key);
    if (cached !== undefined) return cached;
    const phases = slot === "perAttempt" ? [undefined] : PHASE_ORDER;
    const selected = phases.flatMap((phase) =>
      this.ordered(slot, phase).filter(
        (entry) =>
          appliesTo(entry.hook as HookBase, routeId, tags) &&
          ((entry.hook as HookBase).uses !== true ||
            (used?.has(entry.pluginId) ?? false)),
      ),
    );
    this.selections.set(key, selected);
    return selected;
  }

  /**
   * The `error` slot hooks that apply to one route: the `observe` ones,
   * which hear the failure, and the `mutate` ones, which may decide it, each
   * in effective order.
   */
  errorHooks(
    routeId: string,
    tags: readonly string[],
  ): {
    observe: readonly InstalledHook[];
    decide: readonly InstalledHook[];
  } {
    const all = this.forRoute("error", routeId, tags);
    return {
      observe: all.filter((e) => (e.hook as ErrorHook).phase === "observe"),
      decide: all.filter((e) => (e.hook as ErrorHook).phase === "mutate"),
    };
  }

  /**
   * Whether a live `error` slot hook that applies to this route declared it
   * may park an exchange. Selected exactly as dispatch selects, so a hook
   * aimed at one route by `routes` or `tags` makes that route deferrable
   * and leaves every other route as it was.
   */
  mayDefer(routeId: string, tags: readonly string[]): boolean {
    return (
      this.forRoute("error", routeId, tags).some(
        (entry) => (entry.hook as ErrorHook).mayDefer === true,
      ) ||
      this.forRoute("step", routeId, tags).some(
        (entry) => (entry.hook as StepHook).mayDefer === true,
      )
    );
  }

  /**
   * The `step` slot hooks that apply to one route, split by when they run,
   * each list in phase order.
   */
  stepHooks(
    routeId: string,
    tags: readonly string[],
  ): {
    before: readonly InstalledHook[];
    after: readonly InstalledHook[];
  } {
    const all = this.forRoute("step", routeId, tags);
    const cached = this.stepSelections.get(all);
    if (cached !== undefined) return cached;
    const split = {
      before: all.filter((e) => (e.hook as StepHook).when === "before"),
      after: all.filter((e) => (e.hook as StepHook).when === "after"),
    };
    this.stepSelections.set(all, split);
    return split;
  }

  /**
   * The live `step` hook a park names, when it still runs before the steps
   * of that route and may park: what a resume validates its payload against
   * and hands the decision back to.
   */
  stepParker(
    id: string,
    routeId: string,
    tags: readonly string[],
  ): InstalledHook | undefined {
    return this.stepHooks(routeId, tags).before.find(
      (entry) => entry.id === id && (entry.hook as StepHook).mayDefer === true,
    );
  }

  /** Warn once per route, slot, header and pair when two mutate hooks collided at runtime. */
  warnCollision(
    routeId: string,
    slot: string,
    header: string,
    earlier: string,
    later: string,
  ): void {
    // Declared up front, so already said once at build.
    if (
      this.declaredConflicts.has(`${slot}\0${header}\0${earlier}\0${later}`)
    ) {
      return;
    }
    const key = `${routeId}\0${slot}\0${header}\0${earlier}\0${later}`;
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.logger.warn(
      { route: routeId, slot, header, earlier, later },
      `${slot}/mutate: ${earlier} and ${later} both wrote ${header} on route "${routeId}"; ${later} wins (it runs later). Settle it with hooks.order or hooks.disable.`,
    );
  }
}

function appliesTo(
  hook: HookBase,
  routeId: string,
  tags: readonly string[],
): boolean {
  const byRoute = hook.routes;
  const byTag = hook.tags;
  if (byRoute === undefined && byTag === undefined) return true;
  return (
    (byRoute?.includes(routeId) ?? false) ||
    (byTag?.some((tag) => tags.includes(tag)) ?? false)
  );
}

/**
 * Whether a hook's `sources` selector admits the exchange. A hook that
 * declares none applies whatever the source.
 *
 * @internal
 */
export function admittedBy(
  hook: { sources?: readonly string[] },
  exchange: Pick<Exchange, "headers">,
): boolean {
  if (hook.sources === undefined) return true;
  const source = sourceOf(exchange);
  return source !== undefined && hook.sources.includes(source);
}

const EVERY_RUN: readonly RunKind[] = [
  "normal",
  "resume",
  "debounce",
  "errorChannel",
];

/**
 * The tags a route's hooks are selected by: its discovery tags. Every
 * selection site reads them here, so a hook can never apply in one slot of
 * a route and miss another.
 *
 * @internal
 */
export function routeTags(definition: {
  readonly discovery?: { readonly tags?: readonly string[] };
}): readonly string[] {
  return definition.discovery?.tags ?? [];
}

/**
 * Whether a hook applies to a kind of run. A hook that declares no `runs`
 * applies to normal runs only, except in the `error` slot, which hears every
 * failure that escapes the chain on any run and tells its hooks which one
 * through `info.execution`.
 */
export function runsOn(
  hook: { runs?: readonly RunKind[] },
  kind: RunKind,
  slot?: string,
): boolean {
  return (hook.runs ?? (slot === "error" ? EVERY_RUN : ["normal"])).includes(
    kind,
  );
}

/**
 * What a caller of {@link runExchangeHooks} hands one hook: its own info,
 * and `force` to run it whatever its `runs` declares.
 *
 * @internal
 */
export interface HookCall {
  readonly info: HookInfoBase;
  readonly force?: boolean;
}

/** Hook info as a runner builds it; the exchange tags are read per hook. */
export type HookInfoBase = Omit<HookInfo, "exchangeTags">;

/** The info a hook sees, with the tags the exchange carries at this point. */
function withExchangeTags<I extends HookInfoBase>(
  info: I,
  exchange: Exchange,
): I & Pick<HookInfo, "exchangeTags"> {
  return { ...info, exchangeTags: exchangeTagsOf(exchange) };
}

/**
 * Run the exchange hooks of one slot or point over an exchange, phase by
 * phase, and return the exchange as the last mutate left it.
 *
 * `infoFor` gives a hook its own info where it differs per hook: a `step`
 * hook's `defer` handle and resume decision belong to that hook alone.
 *
 * @throws RC5068 when a validate hook refuses; RC1115 when a hook breaks its phase
 * @internal
 */
export async function runExchangeHooks(
  table: HookTable,
  hooks: readonly InstalledHook[],
  exchange: Exchange,
  base: HookInfoBase,
  infoFor?: (entry: InstalledHook, current: Exchange) => HookCall | undefined,
): Promise<Exchange> {
  let current = exchange;
  const wroteBy = new Map<string, string>();
  for (const entry of hooks) {
    const hook = entry.hook as ExchangeHook;
    const call = infoFor?.(entry, current);
    const info = withExchangeTags(call?.info ?? base, current);
    if (call?.force !== true && !runsOn(hook, base.kind)) continue;
    if (!admittedBy(hook, current)) continue;
    const result = await hook.run(current, info);
    if (hook.phase === "observe") {
      if (result !== undefined) {
        throw rcError("RC1115", undefined, {
          message: `Observe hook ${entry.id} in "${info.slot}" returned a value. An observe hook reads; change the exchange from a mutate hook.`,
        });
      }
      continue;
    }
    if (hook.phase === "validate") {
      if (result === undefined) continue;
      if (isRefusal(result)) {
        if (prescribedBy(result) !== undefined) {
          throw answeringCheck(`Validate hook ${entry.id}`);
        }
        throw refusalError(
          {
            origin: "hook",
            hook: entry.id,
            slot: info.slot,
            routeId: info.routeId,
            kind: result.kind,
            reason: result.reason,
          },
          `${entry.id} refused the exchange in "${info.slot}" (${result.kind}): ${result.reason}`,
          current.id,
        );
      }
      throw rcError("RC1115", undefined, {
        message: `Validate hook ${entry.id} in "${info.slot}" returned something other than a refusal. A validate hook allows by returning nothing and refuses with outcome.refuse(reason); it never changes the exchange.`,
      });
    }
    if (result === undefined) continue;
    const patch = result as ExchangePatch;
    for (const header of Object.keys(patch.headers ?? {})) {
      const owned = engineOwnedHeaderSuggestion(header);
      if (owned !== undefined) {
        throw rcError("RC1115", undefined, {
          message: `Mutate hook ${entry.id} in "${info.slot}" wrote the engine-owned header "${header}". ${owned}`,
        });
      }
      const earlier = wroteBy.get(header);
      if (earlier !== undefined && earlier !== entry.id) {
        table.warnCollision(info.routeId, info.slot, header, earlier, entry.id);
      }
      wroteBy.set(header, entry.id);
    }
    current = DefaultExchange.rewrap(current, {
      ...("body" in patch ? { body: patch.body } : {}),
      ...(patch.headers !== undefined
        ? { headers: { ...current.headers, ...patch.headers } }
        : {}),
    });
  }
  return current;
}

const HOOKS_ADAPTER: Adapter = { adapterId: "routecraft.hooks" };

/**
 * A synthetic step that runs one slot's hooks for a route. Absent when no
 * hook applies, so a route nobody hooks pays nothing.
 *
 * @internal
 */
export function buildSlotStep(
  table: HookTable,
  slot: ExchangeSlot,
  routeId: string,
  tags: readonly string[],
): Step<Adapter> | undefined {
  const hooks = table.forRoute(slot, routeId, tags);
  if (hooks.length === 0) return undefined;
  return {
    operation: OperationType.HOOKS,
    label: slot,
    adapter: HOOKS_ADAPTER,
    skipStepEvents: true,
    async execute(exchange) {
      const next = await runExchangeHooks(table, hooks, exchange, {
        routeId,
        tags,
        slot,
        kind: "normal",
      });
      return { kind: "continue", exchange: next };
    },
  };
}
