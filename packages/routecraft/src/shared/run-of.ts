import { INTERNALS_KEY } from "../brand.ts";
import type { Exchange } from "../exchange.ts";

/**
 * The run of a route an exchange belongs to, as an object to key on: the same
 * for every attempt of a retried step or route, and for the exchanges a
 * `.split()` or a clone derives from it. A continuation that is resumed is a
 * run of its own, although it keeps the exchange id.
 *
 * Reads the symbol-keyed slot, so it answers the same from either bundle.
 *
 * @internal
 */
export function runOf(exchange: Exchange): object {
  const internals = (
    exchange as { [INTERNALS_KEY]?: { readonly origin?: object } }
  )[INTERNALS_KEY];
  return internals?.origin ?? internals ?? exchange;
}
