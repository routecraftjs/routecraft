import { DEFERS, RESUMES, STEP_IDENTITY } from "../dsl-symbol.ts";
import type { DeferDeclaration } from "./continuation/sites.ts";
import type { DeferHandleFor, ResumeFn } from "./continuation/handles.ts";
import type { IdentityValue } from "./continuation/identity.ts";
import { rcError } from "../error.ts";
import { shippedPlugins } from "./defaults.ts";
import { PROTOCOL_NAMES } from "./facets.ts";
import { DefaultExchange, OperationType, type Exchange } from "../exchange.ts";
import { unlessRefused } from "./hooks.ts";
import type { Refusal } from "./outcome.ts";
import {
  toSignalContext,
  type Adapter,
  type Step,
  type StepSignalContext,
} from "../types.ts";
import type { BuilderState, Retyped, SetBody } from "../step-builder-base.ts";
import type { WrapperStep } from "../operations/wrapper.ts";

declare const BODY: unique symbol;

/**
 * The body a step is called on, whatever it is.
 *
 * A placeholder for a step factory's types: `step<Body, Body>` with
 * `(fn: (body: Body) => string)` in the factory's arguments gives a
 * body-preserving method whose `fn` is typed at the body the route has when
 * the method is called. At runtime it is whatever the body is.
 */
export interface Body {
  readonly [BODY]: "the body at the call site";
}

declare const STEP_IO: unique symbol;

/**
 * A step that says what body it accepts and what body it leaves. Built by
 * {@link step}; the types exist only for the builder method a plugin's
 * `steps` entry becomes.
 */
export interface TypedStep<In, Out> extends Step<Adapter> {
  readonly [STEP_IO]?: { readonly in: In; readonly out: Out };
}

/** What a plugin's `steps` entry is: the method's arguments in, a step out. */
export type StepFactory = (...args: never[]) => Step<Adapter>;

/** Folds a wrapper around the step it wraps. Built with `wrapper()`. */
export type StepWrapper = (inner: Step<Adapter>) => WrapperStep<Adapter>;

/**
 * What a plugin's `wrappers` entry is: the method's arguments in, the
 * {@link StepWrapper} for the next step out.
 */
export type WrapperFactory = (...args: never[]) => StepWrapper;

/**
 * What a plugin's `routeOptions` entry is: the method's arguments in, the
 * value stored on the route out. Validate the arguments here: a throw fails
 * the build at the call.
 */
export type RouteOptionFactory = (...args: never[]) => unknown;

/**
 * What a plugin's `stepOptions` entry is: the method's arguments in, the
 * value attached to the next step out. `step` hooks read it as
 * `info.step.options[pluginId][name]`. Validate the arguments here: a throw
 * fails the build at the call.
 */
export type StepOptionFactory = (...args: never[]) => unknown;

/**
 * What plugins' `routeOptions` stored on a route, or their `stepOptions`
 * attached to one step: by plugin id, then method name, one entry per call
 * in call order.
 */
export type PluginOptionValues = Readonly<
  Record<string, Readonly<Record<string, readonly unknown[]>>>
>;

/**
 * Freeze option values as they are recorded: the record and its lists, not
 * the values the plugin's factories returned.
 *
 * @internal
 */
export function freezeOptionValues(
  options: Record<string, Record<string, unknown[]>>,
): PluginOptionValues {
  for (const own of Object.values(options)) {
    for (const values of Object.values(own)) Object.freeze(values);
    Object.freeze(own);
  }
  return Object.freeze(options);
}

/**
 * The adapter of a function-form {@link step}: the callback it was built
 * with, kept where the continuation digest reads a step's definition.
 */
interface CallbackAdapter<In, Out> extends Adapter {
  readonly execute: (
    exchange: Exchange<In>,
    ctx: StepSignalContext,
  ) => Out | Promise<Out>;
}

/**
 * Build a typed step.
 *
 * The function form replaces the body with what it returns. The step form
 * wraps a step written against {@link Step} directly, for one that drops,
 * branches or defers rather than continuing.
 *
 * A step's definition is part of the continuation digest: a deferred
 * exchange resumes only into the step it was parked under (`RC5048`). A
 * step built here is identified by its plugin, its name, the arguments the
 * builder recorded for its factory, and its adapter, so nothing has to be
 * restated. A bare `step(fn)` outside a catalogue has only its callback's
 * source, which does not show a value the callback closes over: state that
 * value in `identity.options`. `identity.version` is for a change in
 * behaviour none of those show. A raw step that implements `IDENTITY`
 * states its own identity instead; the override is stamped on that step
 * object, so one raw step carries one override.
 *
 * A step that defers says so with `defers`, and is handed `ctx.defer`; one
 * that resumes deferred exchanges says so with `resumes`, and is handed
 * `ctx.resume`. Both are how the kernel knows where a revival re-enters
 * and that the route needs a continuations provider.
 *
 * A function-form step that may refuse the caller says so with
 * `refuses: true`. A {@link Refusal} it throws or returns, built with
 * `outcome.refuse()`, fails the run with `RC5068` naming the step's label, exactly
 * as one from `.validate()` does, so the door that dispatched the route
 * answers the caller with the kind and the reason. Any other error it
 * throws is the instance's, as without the option, and `.retry()` still
 * retries it; a refusal is never retried. Without `refuses: true` a
 * refusal is no different from any other value or error.
 *
 * @template In - The body the step accepts; the method exists only on a
 *   route whose body is assignable to it
 * @template Out - The body the route has after the step
 */
export function step<
  In,
  Out,
  const D extends DeferDeclaration = DeferDeclaration,
>(
  execute: (
    exchange: Exchange<In>,
    ctx: StepSignalContext & { readonly defer: DeferHandleFor<D> },
  ) => Out | Refusal | Promise<Out | Refusal>,
  options: StepOptions & { readonly refuses: true; readonly defers: D },
): TypedStep<In, Out>;
export function step<In, Out>(
  execute: (
    exchange: Exchange<In>,
    ctx: StepSignalContext & { readonly resume: ResumeFn },
  ) => Out | Refusal | Promise<Out | Refusal>,
  options: StepOptions & { readonly refuses: true; readonly resumes: true },
): TypedStep<In, Out>;
export function step<In, Out>(
  execute: (
    exchange: Exchange<In>,
    ctx: StepSignalContext,
  ) => Out | Refusal | Promise<Out | Refusal>,
  options: StepOptions & { readonly refuses: true },
): TypedStep<In, Out>;
export function step<
  In,
  Out,
  const D extends DeferDeclaration = DeferDeclaration,
>(
  execute: (
    exchange: Exchange<In>,
    ctx: StepSignalContext & { readonly defer: DeferHandleFor<D> },
  ) => Out | Promise<Out>,
  options: StepOptions & { readonly defers: D },
): TypedStep<In, Out>;
export function step<In, Out>(
  execute: (
    exchange: Exchange<In>,
    ctx: StepSignalContext & { readonly resume: ResumeFn },
  ) => Out | Promise<Out>,
  options: StepOptions & { readonly resumes: true },
): TypedStep<In, Out>;
export function step<In, Out>(
  execute: (
    exchange: Exchange<In>,
    ctx: StepSignalContext,
  ) => Out | Promise<Out>,
  options?: StepOptions,
): TypedStep<In, Out>;
export function step<In, Out>(
  raw: Step<Adapter>,
  options?: StepOptions & { readonly refuses?: never },
): TypedStep<In, Out>;
export function step<In, Out>(
  impl:
    | Step<Adapter>
    | ((exchange: Exchange<In>, ctx: never) => Out | Promise<Out>),
  options?: StepOptions,
): TypedStep<In, Out> {
  if (typeof impl !== "function") return declared(impl, options);
  const run = impl as (
    exchange: Exchange<In>,
    ctx: StepSignalContext,
  ) => Out | Promise<Out>;
  const adapter: CallbackAdapter<In, Out> = {
    adapterId: "routecraft.step",
    execute: run,
  };
  const refuses = options?.refuses === true;
  const built: Step<Adapter> = {
    operation: OperationType.PROCESS,
    adapter,
    async execute(exchange, ctx) {
      // The label is read at run time: the builder stamps it after the factory returns.
      const body = refuses
        ? await unlessRefused(built.label ?? "step", exchange, () =>
            run(exchange as Exchange<In>, toSignalContext(ctx)),
          )
        : await run(exchange as Exchange<In>, toSignalContext(ctx));
      return {
        kind: "continue",
        exchange: DefaultExchange.rewrap<Out>(exchange, { body }),
      };
    },
  };
  return declared(built, options);
}

/** Options of {@link step}. */
export interface StepOptions {
  /** Laid over the identity the builder derives from the factory arguments, or the one a raw step states. */
  readonly identity?: {
    /** Bumped when the step's behaviour changes in a way its arguments do not show. */
    readonly version?: string | number;
    /** What defines the step, replacing the derived arguments: restate each argument that matters, `secret()` or `versioned()` the ones the digest should not read. */
    readonly options?: IdentityValue;
  };
  /** The step defers the exchange: the kernel resolves its site and hands it `ctx.defer`. */
  readonly defers?: DeferDeclaration;
  /** The step resumes deferred exchanges: the kernel hands it `ctx.resume`. */
  readonly resumes?: true;
  /** Function form only: a `outcome.refuse()` the callback throws or returns fails the run with `RC5068`, which a door maps for its caller. */
  readonly refuses?: true;
}

/** Stamp what the options declare onto the step, beside its identity. */
function declared<S extends Step<Adapter>>(
  built: S,
  options: StepOptions | undefined,
): S {
  const marked = built as S & {
    [DEFERS]?: () => DeferDeclaration;
    [RESUMES]?: () => true;
  };
  if (options?.defers !== undefined) {
    const declaration = options.defers;
    marked[DEFERS] = () => declaration;
  }
  if (options?.resumes === true) marked[RESUMES] = () => true;
  return withIdentity(built, options);
}

function withIdentity<S extends Step<Adapter>>(
  built: S,
  options: StepOptions | undefined,
): S {
  if (options?.identity !== undefined) {
    (built as { [STEP_IDENTITY]?: StepOptions["identity"] })[STEP_IDENTITY] =
      options.identity;
  }
  return built;
}

/**
 * Methods whose types a `steps` entry cannot express: those generic at the
 * call site (`.defer<Schema>()`). A plugin merges its methods in under its
 * namespace, and the `steps` entry of the same name still provides the
 * runtime.
 *
 * ```ts
 * declare module "@routecraft/routecraft" {
 *   interface StepMethods<S extends BuilderState, This> {
 *     acme: { pick<K extends keyof S["body"]>(key: K): Retyped<This, SetBody<S, S["body"][K]>> };
 *   }
 * }
 * ```
 *
 * @template S - The route's state at the call
 * @template This - The builder the method is called on
 */
export interface StepMethods<S extends BuilderState, This> {
  /** Carries the parameters a merged declaration types its methods with. */
  readonly [STEP_METHOD_TYPES]?: readonly [S, This];
}

declare const STEP_METHOD_TYPES: unique symbol;

/**
 * Facets whose type depends on the route's state, as `ex.deferral.input`
 * depends on the last `.defer({ input: schema })`. A plugin merges its facet type
 * in under its namespace; otherwise the facet is typed by what `facet`
 * returns.
 *
 * @template S - The route's state where the exchange is read
 */
export interface FacetTypes<S extends BuilderState> {
  /** Carries the parameter a merged declaration types its facet with. */
  readonly [FACET_TYPES]?: S;
}

declare const FACET_TYPES: unique symbol;

type Depth = [never, 0, 1, 2, 3, 4];

/**
 * Whether a {@link Body} placeholder appears in `T`, a few levels deep.
 *
 * Only the placeholder triggers a rewrite. A rewritten function type loses
 * its own type parameters, so a generic callback with no placeholder in it
 * (`<T>(ex: Exchange<T>) => T`) is left exactly as declared; the facets are
 * added to an exchange only where the rewrite happens anyway, which is the
 * documented way to write a plugin step's callable (`Exchange<Body>`).
 */
type NeedsSubst<T, D extends number = 4> = [D] extends [never]
  ? false
  : 0 extends 1 & T
    ? false
    : T extends Body
      ? true
      : T extends (...args: infer A extends readonly unknown[]) => infer R
        ? true extends NeedsSubst<A[number], Depth[D]> | NeedsSubst<R, Depth[D]>
          ? true
          : false
        : T extends object
          ? true extends {
              [K in keyof T]-?: NeedsSubst<T[K], Depth[D]>;
            }[keyof T]
            ? true
            : false
          : false;

/**
 * `T` with every {@link Body} replaced by `B` and every `Exchange` given the
 * facets `F`, a few levels deep. A type with neither in it is returned as
 * it is, so an output like `Date` or `Order & { gross: number }` keeps its
 * identity.
 *
 * @template F - What an exchange in `T` gains: the route's facets for a
 *   step's arguments, where its callables read `ex.<namespace>`, and
 *   nothing for its output, which is a body
 */
type Subst<T, B, F = unknown, D extends number = 4> =
  true extends NeedsSubst<T, D> ? SubstIn<T, B, F, D> : T;

type SubstIn<T, B, F, D extends number> = [D] extends [never]
  ? T
  : 0 extends 1 & T
    ? T
    : T extends Body
      ? // `Body & { ref: string }` keeps what it adds to the body.
        [Body] extends [T]
        ? B
        : B & Subst<Omit<T, typeof BODY>, B, F, Depth[D]>
      : T extends Exchange<infer X>
        ? // `Exchange<Body> & { trace: string }` keeps what it adds to the exchange.
          Exchange<Subst<X, B, F, Depth[D]>> &
            Subst<Omit<T, keyof Exchange<X>>, B, F, Depth[D]> &
            F
        : T extends (...args: infer A extends readonly unknown[]) => infer R
          ? (...args: Subst<A, B, F, Depth[D]>) => Subst<R, B, F, Depth[D]>
          : T extends object
            ? { [K in keyof T]: Subst<T[K], B, F, Depth[D]> }
            : T;

type UnionToIntersection<U> = (
  U extends unknown ? (k: U) => void : never
) extends (k: infer I) => void
  ? I
  : never;

type LastSegment<S extends string> = S extends `${string}.${infer Rest}`
  ? LastSegment<Rest>
  : S;

/** A plugin's namespace as a type: declared, or the last segment of its id. */
export type NamespaceOf<P> = P extends {
  readonly namespace: infer N extends string;
}
  ? N
  : P extends { readonly id: infer I extends string }
    ? LastSegment<I>
    : never;

type StepMethod<F, S extends BuilderState, This> = F extends (
  ...args: infer A extends readonly unknown[]
) => TypedStep<infer In, infer Out>
  ? S["body"] extends Subst<In, S["body"]>
    ? (
        ...args: Subst<A, S["body"], FacetsOf<S>>
      ) => Retyped<This, SetBody<S, Subst<Out, S["body"]>>>
    : never
  : never;

/**
 * The methods a plugin's `steps` become at state `S`: one per entry whose
 * input the body satisfies. Public because a route's emitted declaration
 * names it.
 */
export type DerivedStepMethods<St, S extends BuilderState, This> = {
  [
    K in keyof St as [StepMethod<St[K], S, This>] extends [never] ? never : K
  ]: StepMethod<St[K], S, This>;
};

/**
 * What a plugin without the contribution adds: nothing, as an empty object
 * rather than `unknown`. The union of every installed plugin's contribution
 * is intersected, and `unknown` in a union absorbs the rest of it, so one
 * plugin that only provides a port would hide every other plugin's steps.
 */
type Nothing = Record<never, never>;

type StepMethodsOfPlugin<P, S extends BuilderState, This> = P extends {
  readonly steps: infer St;
}
  ? NamespaceOf<P> extends keyof StepMethods<S, This>
    ? StepMethods<S, This>[NamespaceOf<P>]
    : DerivedStepMethods<St, S, This>
  : Nothing;

/**
 * The methods a plugin's `wrappers` become after `.from()`: each wraps the
 * next step and leaves the body as it is.
 */
type WrapperMethodsOfPlugin<P, S extends BuilderState, This> = P extends {
  readonly wrappers: infer W;
}
  ? {
      [K in keyof W]: W[K] extends (
        ...args: infer A extends readonly unknown[]
      ) => StepWrapper
        ? (...args: Subst<A, S["body"], FacetsOf<S>>) => Retyped<This, S>
        : never;
    }
  : Nothing;

/**
 * The methods a plugin's `stepOptions` become after `.from()`: each attaches
 * a value to the next step and leaves the body as it is.
 */
type StepOptionMethodsOfPlugin<P, S extends BuilderState, This> = P extends {
  readonly stepOptions: infer O;
}
  ? {
      [K in keyof O]: O[K] extends (
        ...args: infer A extends readonly unknown[]
      ) => unknown
        ? (...args: Subst<A, S["body"], FacetsOf<S>>) => Retyped<This, S>
        : never;
    }
  : Nothing;

type MethodsOfPlugin<P, S extends BuilderState, This> = StepMethodsOfPlugin<
  P,
  S,
  This
> &
  WrapperMethodsOfPlugin<P, S, This> &
  StepOptionMethodsOfPlugin<P, S, This>;

/**
 * The step methods the installed plugins add to a builder at state `S`.
 *
 * @template S - The route's state, whose `plugins` field lists the installed
 *   plugin types
 * @template This - The builder the methods return a retyped copy of
 */
export type PluginMethods<S extends BuilderState, This> = UnionToIntersection<
  MethodsOfPlugin<PluginsOf<S>, S, This>
>;

type RouteOptionsOfPlugin<P, S extends BuilderState> = P extends {
  readonly routeOptions: infer R;
}
  ? {
      [K in keyof R]: R[K] extends (
        ...args: infer A extends readonly unknown[]
      ) => unknown
        ? <This>(this: This, ...args: Subst<A, S["body"], FacetsOf<S>>) => This
        : never;
    }
  : Nothing;

/**
 * The route-scope methods the installed plugins add before `.from()`: one
 * per `routeOptions` entry, each returning the builder it was called on.
 *
 * @template S - The state carried into the next route
 */
export type PluginRouteOptions<S extends BuilderState> = UnionToIntersection<
  RouteOptionsOfPlugin<PluginsOf<S>, S>
>;

type FacetOfPlugin<P, S extends BuilderState> = P extends {
  readonly facet: (exchange: never) => infer F;
}
  ? {
      readonly [K in NamespaceOf<P>]: K extends keyof FacetTypes<S>
        ? FacetTypes<S>[K]
        : F;
    }
  : Nothing;

/**
 * The facets the installed plugins add to an exchange at state `S`:
 * `ex.<namespace>` for each plugin that declares one.
 */
export type FacetsOf<S extends BuilderState> = UnionToIntersection<
  FacetOfPlugin<PluginsOf<S>, S>
>;

/** The installed plugin types a state carries; none when it carries none. */
type PluginsOf<S extends BuilderState> = S extends {
  readonly plugins: infer P;
}
  ? P
  : never;

/**
 * What one builder method a plugin adds does: a step it pushes, a wrapper
 * it folds around the next step, a value it stores on the route, or the
 * last two by position (before `.from()` or after it).
 *
 * @internal
 */
export interface CatalogueEntry {
  readonly plugin: string;
  readonly factory?: StepFactory;
  readonly wrapper?: WrapperFactory;
  readonly routeOption?: RouteOptionFactory;
  readonly stepOption?: StepOptionFactory;
}

/**
 * Every plugin method a builder can install, by method name.
 *
 * @internal
 */
export type StepCatalogue = ReadonlyMap<string, CatalogueEntry>;

const CATALOGUE_FIELDS = [
  ["steps", "factory", "a step"],
  ["wrappers", "wrapper", "a wrapper"],
  ["routeOptions", "routeOption", "a route option"],
  ["stepOptions", "stepOption", "a step option"],
] as const;

/**
 * The method catalogue of a plugin list: every `steps`, `wrappers`,
 * `routeOptions` and `stepOptions` entry, by name, with the plugin that
 * provides it. A route option of one plugin may share its name with a
 * wrapper or a step option of the same plugin: one method whose position
 * picks the mode, like the core resilience wrappers.
 *
 * @throws RC1116 when two plugins provide a method of the same name, one
 *   plugin names a step that is also another kind of method, or a wrapper
 *   that is also a step option
 * @internal
 */
export function catalogueOf(plugins: readonly unknown[]): StepCatalogue {
  const catalogue = new Map<string, CatalogueEntry>();
  for (const plugin of plugins) {
    if (typeof plugin !== "object" || plugin === null) continue;
    const { id } = plugin as { id?: unknown };
    if (typeof id !== "string") continue;
    for (const [field, key, what] of CATALOGUE_FIELDS) {
      const entries = (plugin as Record<string, unknown>)[field] as
        Record<string, (...args: never[]) => unknown> | undefined;
      if (!entries) continue;
      for (const [name, made] of Object.entries(entries)) {
        if (PROTOCOL_NAMES.has(name)) {
          throw rcError("RC1116", undefined, {
            message: `Plugin "${id}" declares ${what} named "${name}", which the language reads off every object: await calls then, JSON.stringify calls toJSON. A builder with that method hangs or serialises wrong. Rename it.`,
          });
        }
        const held = catalogue.get(name);
        if (held && held.plugin !== id) {
          throw rcError("RC1116", undefined, {
            message: `Plugins "${held.plugin}" and "${id}" both provide a method named "${name}". A route method can mean one thing; remove one of the plugins.`,
          });
        }
        if (held?.factory !== undefined) {
          throw rcError("RC1116", undefined, {
            message: `Plugin "${id}" declares "${name}" as a step and as ${what}. A step is a method of its own; a route option may share a name with a wrapper or a step option.`,
          });
        }
        if (
          (key === "stepOption" && held?.wrapper !== undefined) ||
          (key === "wrapper" && held?.stepOption !== undefined)
        ) {
          throw rcError("RC1116", undefined, {
            message: `Plugin "${id}" declares "${name}" as a wrapper and as a step option. After .from() a method either wraps the next step or attaches a value to it; pick one.`,
          });
        }
        catalogue.set(name, { ...held, plugin: id, [key]: made });
      }
    }
  }
  return catalogue;
}

/**
 * The plugin types the root `craft()` is typed by: every plugin
 * `@routecraft/routecraft` ships that adds route methods or facets. Each
 * merges itself in under its namespace, so the kernel names none of them.
 * A merge target for first-party plugins only: its runtime twin,
 * `registerShippedPlugin`, is internal, so a third-party merge would type a
 * method nothing provides. Third parties type their routes through
 * `defineProject` and {@link ConfigKeyPlugins}.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- filled by declaration merging
export interface ShippedPluginTypes {}

/**
 * The plugin types every application installs by default. A project's
 * `craft()` always has these. First-party only, like
 * {@link ShippedPluginTypes}.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- filled by declaration merging
export interface DefaultPluginTypes {}

/**
 * The plugin type each config key installs, for keys whose plugin adds
 * route methods or facets. A package registering such a key merges it in
 * beside its `registerConfigApplier`, so `defineProject` types the routes
 * of a project that sets the key without naming the plugin.
 *
 * @example
 * ```ts
 * declare module "@routecraft/routecraft" {
 *   interface ConfigKeyPlugins { approvals: ApprovalsPlugin }
 * }
 * ```
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- filled by declaration merging
export interface ConfigKeyPlugins {}

/** The union of {@link ShippedPluginTypes}. */
export type ShippedPlugins = ShippedPluginTypes[keyof ShippedPluginTypes];

/** The union of {@link DefaultPluginTypes}. */
export type DefaultPlugins = DefaultPluginTypes[keyof DefaultPluginTypes];

/**
 * The step catalogue of every shipped plugin: the root `craft()`'s methods.
 *
 * @internal
 */
export function shippedCatalogue(): StepCatalogue {
  return catalogueOf(shippedPlugins());
}
