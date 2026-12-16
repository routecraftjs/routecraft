import type { OpsRouteStart } from "./route.ts";

/**
 * The body the ops mount answers for something that does not exist, both
 * for an unknown path and for an ops item route whose read found nothing.
 */
export const NOT_FOUND = { error: "not found" } as const;

/**
 * Finish an ops item route: read the item named by one path parameter, and
 * answer it, or 404 with {@link NOT_FOUND} when the read finds nothing.
 *
 * One step order for every item route: the status is decided from the
 * read's own result before the body is replaced, which a route assembled by
 * hand could get the wrong way round and answer every miss with 200.
 *
 * @param param - The path parameter naming the item, such as `id` for `/deferrals/:id`
 * @param read - Reads the item, `undefined` when there is none
 * @internal
 */
export function opsItem<T>(
  param: string,
  read: (value: string) => Promise<T | undefined> | T | undefined,
): (route: OpsRouteStart) => { build(): ReturnType<OpsRouteStart["build"]> } {
  return (route) =>
    route
      .transform(async (_body, exchange) => {
        const value = exchange.headers["routecraft.http.params"]?.[param];
        if (value === undefined) {
          throw new Error(`Ops item route has no :${param} path parameter`);
        }
        return read(value);
      })
      .header("routecraft.http.response.status", (exchange) =>
        exchange.body === undefined ? 404 : 200,
      )
      .transform((item) => (item === undefined ? NOT_FOUND : item));
}
