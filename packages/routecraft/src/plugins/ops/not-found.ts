/**
 * The body an ops route answers for an item that does not exist, the same
 * one the management handler sends for an unknown path.
 */
export const NOT_FOUND = { error: "not found" } as const;

/**
 * The status an ops item route answers: 404 when its read found nothing,
 * otherwise 200. Set as `routecraft.http.response.status` after the read.
 *
 * @internal
 */
export function notFoundStatus(exchange: { body: unknown }): number {
  return exchange.body === undefined ? 404 : 200;
}
