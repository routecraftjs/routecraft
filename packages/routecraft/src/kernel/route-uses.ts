import { STEP_OPTIONS, STEP_PLUGIN, WRAPPED_BY } from "../dsl-symbol.ts";
import type { RouteDefinition } from "../route.ts";
import type { Adapter, Step } from "../types.ts";
import { nestedStepsOf } from "./continuation/sites.ts";

const USES = new WeakMap<object, ReadonlySet<string>>();

/**
 * The plugins a route uses through its builder methods: a step, a wrapper,
 * a route option or a step option a plugin declared, branches included. What a route
 * starts only with (`RC1111`), and what a hook's `uses: true` selects on.
 *
 * @internal
 */
export function pluginsUsedBy(
  definition: Pick<RouteDefinition, "steps" | "pluginOptions">,
): ReadonlySet<string> {
  const cached = USES.get(definition);
  if (cached !== undefined) return cached;
  const used = new Set<string>(Object.keys(definition.pluginOptions ?? {}));
  const walk = (steps: ReadonlyArray<Step<Adapter>>): void => {
    for (const step of steps) {
      const stamped = step as {
        [STEP_PLUGIN]?: string;
        [WRAPPED_BY]?: readonly string[];
        [STEP_OPTIONS]?: Readonly<Record<string, unknown>>;
      };
      if (stamped[STEP_PLUGIN] !== undefined) used.add(stamped[STEP_PLUGIN]);
      for (const plugin of stamped[WRAPPED_BY] ?? []) used.add(plugin);
      for (const plugin of Object.keys(stamped[STEP_OPTIONS] ?? {})) {
        used.add(plugin);
      }
      for (const nested of nestedStepsOf(step)) walk(nested.steps);
    }
  };
  walk(definition.steps);
  USES.set(definition, used);
  return used;
}
