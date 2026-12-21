import { IDENTITY, type Identity } from "../kernel/continuation/identity.ts";
import type { Adapter, Step, StepOutcome } from "../types.ts";
import {
  type Exchange,
  OperationType,
  HeadersKeys,
  getExchangeContext,
  getExchangeRoute,
  emitExchangeDropped,
} from "../exchange.ts";
import { rcError } from "../error.ts";
import { BUILDER_KIND, COLLECT_STEPS, NESTED_STEPS } from "../dsl-symbol.ts";
import type { NestedSteps } from "../kernel/continuation/sites.ts";
import {
  StepBuilderBase,
  type BuilderState,
  type FetchedBody,
  type PathState,
} from "../step-builder-base.ts";
import type { Destination } from "./to.ts";
import type { Enricher } from "./enrich.ts";
import type { PluginMethods, StepCatalogue } from "../kernel/steps.ts";
import type { ShippedPlugins } from "../kernel/steps.ts";

/**
 * Predicate that decides whether a choice branch matches an exchange.
 *
 * Predicates are synchronous by design for phase 1. Async predicates can be
 * introduced later without changing the runtime shape; the branch registration
 * API would add an `asyncWhen` or widen `predicate` to return a Promise.
 *
 * @template T - Body type of the exchange at the point of the choice
 */
export type ChoicePredicate<T = unknown> = (exchange: Exchange<T>) => boolean;

/**
 * What a branch callback receives: a path builder with the same plugin step
 * methods as its route.
 *
 * @template S - The state entering the branch
 */
export type BranchBuilder<S extends BuilderState> = PathBuilder<S> &
  PluginMethods<S, PathBuilder<S>>;

/**
 * A single fan-out path: either a bare destination (the exchange is sent to
 * it) or a callback that builds a sub-pipeline on a {@link PathBuilder}. This
 * is the one shared path shape used by `choice` (`when` / `otherwise`),
 * `multicast`, and future branch operations.
 *
 * A callable destination (a bare function with a `send` method) is NOT a
 * valid bare path here, because it is indistinguishable at runtime from a
 * builder callback; wrap it as `(b) => b.to(callableDest)` instead.
 *
 * @template In  - Body type entering the path
 * @template Out - Body type the path produces (defaults to `In`)
 * @template P - The plugins installed where the route runs, so a branch has
 *   the same step methods and facets as its route
 */
export type Path<In = unknown, Out = In, P = ShippedPlugins> =
  | Destination<In>
  | Enricher<In, unknown>
  | ((b: BranchBuilder<PathState<In, P>>) => PathBuilder<PathState<Out, P>>);

/**
 * Internal representation of one registered branch: a predicate plus the
 * compiled step array that runs when the predicate matches.
 *
 * @internal
 */
interface ChoiceBranch {
  predicate: ChoicePredicate<unknown>;
  steps: Step<Adapter>[];
  label: "when" | "otherwise";
}

/**
 * Descriptor produced by {@link when}: a predicate plus the path that runs
 * when it matches. Opaque to callers; consumed by `.choice(...)`.
 *
 * @template In  - Body type entering the branch
 * @template Out - Body type the branch produces
 */
export interface WhenDescriptor<In = unknown, Out = In, P = ShippedPlugins> {
  readonly kind: "when";
  readonly predicate: ChoicePredicate<In>;
  readonly path: Path<In, Out, P>;
}

/**
 * Descriptor produced by {@link otherwise}: the default path taken when no
 * `when` predicate matches. Opaque to callers; consumed by `.choice(...)`.
 *
 * @template In  - Body type entering the branch
 * @template Out - Body type the branch produces
 */
export interface OtherwiseDescriptor<
  In = unknown,
  Out = In,
  P = ShippedPlugins,
> {
  readonly kind: "otherwise";
  readonly path: Path<In, Out, P>;
}

/**
 * Either kind of branch descriptor accepted by `.choice(...)`.
 *
 * @template In  - Body type entering the branches
 * @template Out - Body type every branch must converge on
 */
export type ChoiceDescriptor<In = unknown, Out = In, P = ShippedPlugins> =
  WhenDescriptor<In, Out, P> | OtherwiseDescriptor<In, Out, P>;

/**
 * Register a conditional branch for `.choice(...)`. The predicate receives
 * the exchange at the point of the choice; the path runs when it returns
 * true. Branches are evaluated in registration order and the first match
 * wins.
 *
 * Three overloads, so the branch's OUTPUT type is checked against the choice's
 * converged `Out` either way: a sub-pipeline callback `(b) => b...` produces
 * the body type its chain ends on, and a bare adapter follows `.to()`
 * semantics (a Destination's send leaves the body unchanged, a fetch-only
 * Enricher replaces it with the fetched value). When the branches differ, set
 * the choice output to the union and narrow downstream:
 * `.choice<Report | Audit>(when(p, b => b.transform(toReport)), otherwise(...))`.
 *
 * When `when(...)` is passed directly as a `.choice(...)` argument, the body
 * type flows in by contextual typing, so `ex.body` is typed without an
 * annotation. Only when a descriptor is built OUTSIDE the call (assigned to a
 * variable first) is there no context to infer from; annotate the predicate
 * parameter or supply the `In` type argument
 * (`when<Order>((ex) => ex.body.priority === "urgent", ...)`) in that case.
 *
 * @param predicate - Receives the exchange; returns true if this branch handles it
 * @param branch - Sub-pipeline callback (overload 1) or bare destination (overload 2)
 */
export function when<In = unknown, Out = In, P = ShippedPlugins>(
  predicate: ChoicePredicate<In>,
  branch: (
    b: BranchBuilder<PathState<In, P>>,
  ) => PathBuilder<PathState<Out, P>>,
): WhenDescriptor<In, Out, P>;
export function when<In = unknown, P = ShippedPlugins>(
  predicate: ChoicePredicate<In>,
  destination: Destination<In>,
): WhenDescriptor<In, In, P>;
export function when<In = unknown, R = unknown, P = ShippedPlugins>(
  predicate: ChoicePredicate<In>,
  enricher: Enricher<In, R>,
): WhenDescriptor<In, FetchedBody<In, R>, P>;
// The implementation takes `unknown`: checking each overload against a
// typed path would compare builder types structurally, which is deep.
export function when(predicate: ChoicePredicate<unknown>, path: unknown) {
  return { kind: "when", predicate, path } as WhenDescriptor<unknown, unknown>;
}

/**
 * Register the default branch for `.choice(...)`, taken when no `when`
 * predicate matches. Equivalent to Camel's `.otherwise()`. If omitted and no
 * branch matches, the exchange is dropped with `reason: "unmatched"`. At most
 * one `otherwise` may be passed to a single `.choice(...)`.
 *
 * Like {@link when}, the overloads accept a sub-pipeline callback or a bare
 * adapter, both with their output checked against the choice's `Out`.
 *
 * @param branch - Sub-pipeline callback (overload 1) or bare adapter (overloads 2 and 3)
 */
export function otherwise<In = unknown, Out = In, P = ShippedPlugins>(
  branch: (
    b: BranchBuilder<PathState<In, P>>,
  ) => PathBuilder<PathState<Out, P>>,
): OtherwiseDescriptor<In, Out, P>;
export function otherwise<In = unknown, P = ShippedPlugins>(
  destination: Destination<In>,
): OtherwiseDescriptor<In, In, P>;
export function otherwise<In = unknown, R = unknown, P = ShippedPlugins>(
  enricher: Enricher<In, R>,
): OtherwiseDescriptor<In, FetchedBody<In, R>, P>;
export function otherwise(path: unknown) {
  return { kind: "otherwise", path } as OtherwiseDescriptor<unknown, unknown>;
}

/**
 * Compile one {@link Path} into the step array the executor inlines. A bare
 * destination becomes a single `.to()` step; a callback is run against a
 * fresh {@link PathBuilder} and its collected steps are returned.
 *
 * @param catalogue - The enclosing builder's plugin steps, so the branch
 *   builder has the same methods
 * @internal
 */
export function compilePath(
  path: Path<unknown, unknown, unknown>,
  catalogue: StepCatalogue,
): Step<Adapter>[] {
  const builder = new PathBuilder<PathState<unknown, unknown>>(catalogue);
  if (typeof path === "function") {
    path(builder);
  } else {
    // The union collapses at runtime: ToStep resolves send/fetch
    // structurally, so the compile-time overload split is irrelevant here.
    builder.to(path as Destination<unknown>);
  }
  return builder[COLLECT_STEPS]();
}

/**
 * Compile the variadic `.choice(...)` descriptors into the evaluation-ordered
 * branch list: registered `when` branches first, then the optional
 * `otherwise`. Throws (RC5001) if more than one `otherwise` is supplied.
 *
 * @internal
 */
export function compileChoiceBranches(
  descriptors: readonly ChoiceDescriptor<unknown, unknown, unknown>[],
  catalogue: StepCatalogue,
): ChoiceBranch[] {
  const whenBranches: ChoiceBranch[] = [];
  let otherwiseBranch: ChoiceBranch | undefined;
  for (const descriptor of descriptors) {
    if (descriptor.kind === "when") {
      whenBranches.push({
        predicate: descriptor.predicate,
        steps: compilePath(descriptor.path, catalogue),
        label: "when",
      });
    } else {
      if (otherwiseBranch) {
        // RC2001 (DSL, build-time) rather than RC5001 (Adapter, runtime): a
        // duplicate otherwise() is an authoring error caught while compiling
        // the route, not a step-execution failure.
        throw rcError("RC2001", undefined, {
          message:
            "choice() may have at most one otherwise() branch; received two",
        });
      }
      otherwiseBranch = {
        predicate: () => true,
        steps: compilePath(descriptor.path, catalogue),
        label: "otherwise",
      };
    }
  }
  return otherwiseBranch
    ? [...whenBranches, otherwiseBranch]
    : [...whenBranches];
}

/**
 * Build the {@link ChoiceStep} for a variadic `.choice(...)` call. Keeps the
 * {@link ChoiceStep} value encapsulated in this module so the builder only
 * depends on the helper.
 *
 * @internal
 */
export function buildChoiceStep(
  descriptors: readonly ChoiceDescriptor<unknown, unknown, unknown>[],
  catalogue: StepCatalogue,
): ChoiceStep {
  return new ChoiceStep(compileChoiceBranches(descriptors, catalogue));
}

/**
 * Marker adapter for the HaltStep. Halt has no configuration; the adapter is
 * a zero-field marker so the Step interface shape stays uniform and telemetry
 * can surface the adapter label.
 */
export interface HaltAdapter extends Adapter {
  readonly adapterId: "routecraft.operation.halt";
}

/**
 * Step that short-circuits the pipeline for the current exchange. Used by
 * `b.halt()` inside a path to signal "this path should not continue past the
 * choice / multicast." Emits `route:exchange:dropped` with reason `"halted"`.
 *
 * Halt is an explicit stop. It is distinct from filter (predicate rejection)
 * and from choice-unmatched (no branch matched); callers can distinguish the
 * three via the `reason` field on the `route:exchange:dropped` event.
 */
export class HaltStep implements Step<HaltAdapter> {
  operation: OperationType = OperationType.HALT;
  adapter: HaltAdapter = { adapterId: "routecraft.operation.halt" };

  /** @internal */
  [IDENTITY](): Identity {
    return { kind: "routecraft.halt" };
  }

  async execute(exchange: Exchange): Promise<StepOutcome> {
    const context = getExchangeContext(exchange);
    const route = getExchangeRoute(exchange);
    const routeId =
      route?.definition.id ??
      (exchange.headers[HeadersKeys.ROUTE_ID] as string);
    const correlationId = exchange.headers[
      HeadersKeys.CORRELATION_ID
    ] as string;

    emitExchangeDropped(context, {
      routeId,
      correlationId,
      reason: "halted",
      exchange,
    });

    return { kind: "drop" };
  }
}

/**
 * Sub-builder that defines the step pipeline for a single fan-out path.
 *
 * Exposed to the user as the `b` parameter inside `when(pred, b => ...)`,
 * `otherwise(b => ...)`, and `multicast(b => ...)`. Pipeline operations
 * (`to`, `transform`, `enrich`, ...) are inherited from
 * {@link StepBuilderBase} and behave identically to their counterparts on
 * `RouteBuilder`; the polymorphic return types ensure a chained call re-types
 * this builder as `PathBuilder<NewT>`.
 *
 * PathBuilder adds `.halt()` for explicit short-circuit of the enclosing
 * path. Path-unsafe ops like `.split()` / `.aggregate()` / `.from()` are
 * deliberately absent because they have no coherent meaning inside a path.
 *
 * @template S - The {@link BuilderState} bag entering this path
 */
export class PathBuilder<
  S extends BuilderState = BuilderState,
> extends StepBuilderBase<S> {
  declare readonly [BUILDER_KIND]: "path";
  private readonly steps: Step<Adapter>[] = [];

  constructor(catalogue?: StepCatalogue) {
    super(catalogue);
    this.installMethods();
  }

  protected override pushStep<T extends Adapter>(step: Step<T>): void {
    this.steps.push(this.applyPendingWrappers(step));
  }

  /**
   * Short-circuit the pipeline for this exchange. Once `halt()` executes, no
   * further steps run -- neither the remaining path steps nor (for a choice
   * branch) the steps after the enclosing `.choice()` on the main pipeline.
   * The exchange emits `route:exchange:dropped` with `reason: "halted"`.
   *
   * Useful for branches that handle error cases and do not want the rest of
   * the main pipeline to run, e.g.
   * `.otherwise(b => b.to(errorSink).halt())`.
   *
   * @returns This builder (for chaining, though no further steps will execute)
   */
  halt(): PathBuilder<S> {
    this.pushStep(new HaltStep());
    return this;
  }

  /**
   * Hand the compiled step array to the enclosing step. Symbol-keyed so it
   * does not pollute the public autocomplete surface on the builder.
   *
   * @internal
   */
  [COLLECT_STEPS](): Step<Adapter>[] {
    this.assertNoPendingWrappers("before the end of the path");
    return this.steps;
  }
}

/**
 * Marker adapter for the ChoiceStep. Exposes no configuration; branches live
 * on the step itself.
 */
export interface ChoiceAdapter extends Adapter {
  readonly adapterId: "routecraft.operation.choice";
}

/**
 * Step that evaluates registered branch predicates in order and inlines the
 * matching branch's steps into the main execution queue. If no branch
 * matches, the exchange is dropped.
 *
 * The branch steps are inlined before the remaining main-pipeline steps, so
 * a matched branch flows naturally back into the main pipeline (convergence
 * semantics). A branch can opt out of convergence by ending in `.halt()`,
 * which sets the dropped flag and prevents further steps from executing.
 */
export class ChoiceStep<In = unknown> implements Step<ChoiceAdapter> {
  operation: OperationType = OperationType.CHOICE;
  adapter: ChoiceAdapter = { adapterId: "routecraft.operation.choice" };
  skipStepEvents = true;

  constructor(private readonly branches: ChoiceBranch[]) {}

  /**
   * Expose the branch pipelines to framework-level walks of the route's
   * step tree. `rejoins: true`: a matched branch is inlined ahead of the
   * remaining main-pipeline steps, so a `.defer()` inside a branch has a
   * continuation that spans the branch tail and the main tail.
   *
   * @internal
   */
  [NESTED_STEPS](): ReadonlyArray<NestedSteps> {
    return this.branches.map((branch) => ({
      steps: branch.steps,
      rejoins: true,
      selector: branch.label === "otherwise" ? "otherwise" : branch.predicate,
    }));
  }

  /** @internal */
  [IDENTITY](): Identity {
    return { kind: "routecraft.choice" };
  }

  async execute(exchange: Exchange<In>): Promise<StepOutcome> {
    const context = getExchangeContext(exchange);
    const route = getExchangeRoute(exchange);
    const routeId =
      route?.definition.id ??
      (exchange.headers[HeadersKeys.ROUTE_ID] as string);
    const correlationId = exchange.headers[
      HeadersKeys.CORRELATION_ID
    ] as string;
    const stepStart = Date.now();

    if (context) {
      context.emit("route:step:started", {
        routeId,
        exchangeId: exchange.id,
        correlationId,
        operation: this.operation,
      });
    }

    let matchedIndex = -1;
    let matchedBranch: ChoiceBranch | undefined;
    for (let i = 0; i < this.branches.length; i++) {
      const branch = this.branches[i];
      let result: boolean;
      try {
        result = branch.predicate(exchange as Exchange<unknown>);
      } catch (error: unknown) {
        if (context) {
          context.emit("route:step:failed", {
            routeId,
            exchangeId: exchange.id,
            correlationId,
            operation: this.operation,
            duration: Date.now() - stepStart,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        throw rcError("RC5001", error, {
          message: `choice predicate threw (branch index ${i})`,
        });
      }
      if (result) {
        matchedIndex = i;
        matchedBranch = branch;
        break;
      }
    }

    if (!matchedBranch) {
      if (context) {
        context.emit("route:step:completed", {
          routeId,
          exchangeId: exchange.id,
          correlationId,
          operation: this.operation,
          duration: Date.now() - stepStart,
          metadata: { matched: false },
        });
        context.emit("route:operation:choice:unmatched", {
          routeId,
          exchangeId: exchange.id,
          correlationId,
        });
      }
      emitExchangeDropped(context, {
        routeId,
        correlationId,
        reason: "unmatched",
        exchange,
      });
      return { kind: "drop" };
    }

    if (context) {
      context.emit("route:step:completed", {
        routeId,
        exchangeId: exchange.id,
        correlationId,
        operation: this.operation,
        duration: Date.now() - stepStart,
        metadata: { matched: true, branchIndex: matchedIndex },
      });
      context.emit("route:operation:choice:matched", {
        routeId,
        exchangeId: exchange.id,
        correlationId,
        branchIndex: matchedIndex,
        branchLabel: matchedBranch.label,
      });
    }

    return { kind: "branch", exchange, steps: matchedBranch.steps };
  }
}
