import { outcome } from "../../kernel/outcome.ts";
import type { RouteDefinition } from "../../route.ts";
import type { OpsRouteStart } from "./route.ts";

/**
 * The body the ops mount answers for something that does not exist, both
 * for an unknown path and for an ops item route whose read found nothing.
 */
export const NOT_FOUND = { error: "not found" } as const;

/**
 * Finish an ops item route: read the item the input names, and answer it,
 * or refuse as `not_found` when the read finds nothing. The http door
 * answers that 404, an MCP tool call a tool error naming it.
 *
 * @param what - The item's kind as the caller reads it, such as `"route"`
 * @param read - Reads the item, `undefined` when there is none
 * @internal
 */
export function opsItem<B, T>(
  what: string,
  read: (body: B) => Promise<T | undefined> | T | undefined,
): (route: OpsRouteStart<B>) => { build(): RouteDefinition[] } {
  return (route) =>
    route.validate(
      async (exchange) =>
        (await read(exchange.body)) ??
        outcome.refuse(`No ${what} with that id.`, { kind: "not_found" }),
    );
}
