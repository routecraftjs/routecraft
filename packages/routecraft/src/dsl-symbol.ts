/**
 * Symbol for the builder's internal step append, so a plugin step method
 * and a test can push a step without `pushStep` becoming public API.
 *
 * @internal
 */
export const PUSH_STEP: unique symbol = Symbol.for(
  "routecraft.builder.pushStep",
);

/**
 * Which builder a value is: a type-level brand `Retyped` matches on, so it
 * never has to infer a builder's state to know which builder to return.
 *
 * @internal
 */
export const BUILDER_KIND: unique symbol = Symbol.for(
  "routecraft.builder.kind",
);

/**
 * A builder's state, as a type-level member `BodyOf` reads without
 * inferring through the builder's plugin methods.
 *
 * @internal
 */
export const BUILDER_STATE: unique symbol = Symbol.for(
  "routecraft.builder.state",
);

/**
 * The plugin steps a builder installs as methods, handed to the builders it
 * creates for branches so a branch has the same methods as its route.
 *
 * @internal
 */
export const CATALOGUE: unique symbol = Symbol.for(
  "routecraft.builder.catalogue",
);

/**
 * The id of the plugin whose `steps` entry built a step. A route checks at
 * start that every such plugin is installed.
 *
 * @internal
 */
export const STEP_PLUGIN: unique symbol = Symbol.for("routecraft.step.plugin");

/**
 * The ids of the plugins whose `wrappers` folded a step, stamped on the
 * outermost fold. A route checks at start that each is installed, and a
 * hook declared `uses: true` selects the routes that carry one.
 *
 * @internal
 */
export const WRAPPED_BY: unique symbol = Symbol.for(
  "routecraft.step.wrappedBy",
);

/**
 * The values plugins' `stepOptions` attached to a step, by plugin id and
 * method name, one entry per call in call order. Stamped on the outermost
 * fold, which is the step `step` hooks see.
 *
 * @internal
 */
export const STEP_OPTIONS: unique symbol = Symbol.for(
  "routecraft.step.options",
);

/**
 * The arguments a plugin step's factory was called with, stamped on the
 * step it returned so the continuation hash and the cache fingerprint can
 * tell `.withTax(0.1)` from `.withTax(0.2)`: the factory's closure is not
 * otherwise visible to either.
 *
 * @internal
 */
export const STEP_ARGS: unique symbol = Symbol.for("routecraft.step.args");

/**
 * Symbol used by sub-pipeline builders (the shared PathBuilder for choice and
 * multicast paths) to hand their compiled step array back to their parent Step
 * without exposing a public `.steps()` API. Keeps the "no headless builder"
 * constraint on RouteBuilder intact.
 *
 * @internal
 */
export const COLLECT_STEPS: unique symbol = Symbol.for(
  "routecraft.builder.collectSteps",
);

/**
 * The method a step implements to expose the sub-pipelines it carries
 * (choice branches, multicast paths, dispatch targets, a plugin's own
 * branch) to the walks of a route's step tree: which plugins the route
 * uses, which positions it needs, the continuation digest, and where a
 * `.defer()` may land. A step that runs steps of its own without
 * answering it hides them from every one of those, so a route-scope
 * `.cache()` beside an `.authenticate()` inside it, or an uninstalled
 * plugin's step inside it, goes unrefused, and a park inside it is
 * `RC5051`. A step-scope wrapper forwards it to the step it wraps.
 *
 * A registered symbol, so a step built against another copy of the
 * package (a second install) answers the same walk.
 *
 * @example
 * ```ts
 * const branch: Step<Adapter> & NestingStep = {
 *   operation: OperationType.PROCESS,
 *   adapter: { adapterId: "acme.branch" },
 *   async execute(exchange) {
 *     return { kind: "branch", exchange, steps };
 *   },
 *   [NESTED_STEPS]: () => [{ steps, rejoins: true }],
 * };
 * ```
 */
export const NESTED_STEPS: unique symbol = Symbol.for(
  "routecraft.step.nestedSteps",
);

/**
 * The mark a step carries when it establishes the exchange's principal, as
 * `.authenticate()` does. The builder refuses a route-scope `.cache()` on a
 * route that reaches such a step (`RC5003`): a cache hit would answer
 * before the step ran, with a key that never saw the identity. A step of
 * yours that mints a principal carries the mark for the same reason.
 *
 * A registered symbol, so the shipped step from another copy of the
 * package (a second install) is still seen by the guard.
 */
export const AUTHENTICATES: unique symbol = Symbol.for(
  "routecraft.step.authenticates",
);

/**
 * What a source declares about the route it starts, read by the builder at
 * `.from()` without importing the source. A source carries it under
 * {@link SOURCE_TRAITS}; a wrapper function that returns such a source
 * passes it on unchanged, because the builder reads the source it is given.
 *
 * - `tags`: added to the route's tags, as `.tag()` would.
 * - `sole`: the source must be the only one in its `.from()` (`RC2001`).
 * - `routeCache: false`: a route-scope `.cache()` cannot sit on the route
 *   (`RC2001`), with `routeCacheRefusal` as the reason.
 *
 * @internal
 */
export interface SourceTraits {
  readonly tags?: readonly string[];
  readonly sole?: boolean;
  readonly routeCache?: false;
  readonly routeCacheRefusal?: string;
}

/**
 * The symbol a source carries its {@link SourceTraits} under. A registered
 * symbol, so a source from another copy of the package (a second
 * install) is still read.
 *
 * @internal
 */
export const SOURCE_TRAITS: unique symbol = Symbol.for(
  "routecraft.source.traits",
);

/**
 * Symbol a step implements to declare that it defers the exchange: always,
 * continuing with the step after it (`{ revival: "next-step" }`), or
 * sometimes, running again when revived (`{ revival: "this-step" }`). The
 * kernel resolves where a revival re-enters from the declaration and hands
 * the step `ctx.defer`. A `.to()` / `.enrich()` adapter implements it to
 * declare for the step that carries it.
 *
 * A registered symbol, so a step from another copy of the package (a second
 * install) declares the same thing.
 */
export const DEFERS: unique symbol = Symbol.for("routecraft.step.defers");

/**
 * Symbol a step implements to declare that it resumes deferred exchanges.
 * The kernel hands it `ctx.resume`, and the route needs a continuations
 * provider to start.
 */
export const RESUMES: unique symbol = Symbol.for("routecraft.step.resumes");

/**
 * The name a plugin's catalogue registered a step under, stamped by the
 * builder beside {@link STEP_PLUGIN}. The step's label may be rewritten by
 * the author; its default identity may not.
 *
 * @internal
 */
export const STEP_NAME: unique symbol = Symbol.for("routecraft.step.name");

/**
 * What a `step(fn, { identity })` author added to the identity the builder
 * derives from the factory arguments.
 *
 * @internal
 */
export const STEP_IDENTITY: unique symbol = Symbol.for(
  "routecraft.step.identity",
);

/**
 * A wrapper's identity and the step it folds around, read by the one walk
 * that digests a pipeline.
 *
 * @internal
 */
export const WRAPPER_IDENTITY: unique symbol = Symbol.for(
  "routecraft.step.wrapperIdentity",
);
