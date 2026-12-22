import { HeadersKeys, type Exchange } from "@routecraft/routecraft";

/**
 * The correlation id this exchange belongs to.
 *
 * The framework runtime sets `routecraft.correlation_id` on every exchange
 * that flows through a real route. A synthetic exchange (mostly tests) may
 * lack it, and falls back to the exchange id so a consumer always has a
 * stable, non-empty value.
 *
 * @internal
 */
export function correlationOf(exchange: Exchange<unknown>): string {
  const corr = exchange.headers[HeadersKeys.CORRELATION_ID];
  return typeof corr === "string" ? corr : exchange.id;
}
