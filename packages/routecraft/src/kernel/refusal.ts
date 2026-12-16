/**
 * The refusal value a validate hook or step returns. Kept apart from the
 * hook table so a light module (such as `opsItem` on `/internal`) can build
 * one without pulling in the exchange and its logger.
 *
 * @module
 */

/**
 * The brand a refusal carries. Registered rather than module-local, so a
 * hook written against another copy of the package (a second install) returns
 * a refusal this host still reads as one, not as a contract breach.
 */
const REFUSAL: unique symbol = Symbol.for("routecraft.hook.refusal");

/**
 * What a validate hook's refusal means to the caller, in a vocabulary no
 * transport owns. Each door renders it in its own protocol: the http doors as
 * a status (`invalid` 400, `unauthenticated` 401, `forbidden` 403,
 * `not_found` 404, `conflict` 409, `gone` 410, `rate_limited` 429,
 * `unavailable` 503), the MCP server as a tool error naming it.
 */
export const REFUSAL_KINDS = [
  "invalid",
  "unauthenticated",
  "forbidden",
  "not_found",
  "conflict",
  "gone",
  "rate_limited",
  "unavailable",
] as const;

/** How a door answers a refusal; one of {@link REFUSAL_KINDS}. */
export type RefusalKind = (typeof REFUSAL_KINDS)[number];

/** A refusal, built with {@link refuse}, from a validate hook, a `.validate()` step or a `step()` declared `refuses: true`. */
export interface Refusal {
  readonly [REFUSAL]: true;
  readonly reason: string;
  readonly kind: RefusalKind;
}

/**
 * Refuse the exchange from a `validate` hook, or return or throw it from a
 * route's `.validate()` step or a plugin step built with
 * `step(fn, { refuses: true })`. The run fails with `RC5068` naming the hook
 * or the step and the reason, and the failure reaches the `error` slot
 * like any other. A door that dispatched the route answers the caller with
 * the kind and the reason, so write the reason for the refused party, never
 * with anything the instance owns.
 *
 * @param reason - Why, in words the caller reads
 * @param options - `kind`: how a door answers it; `forbidden` unless given
 * @returns The refusal to return from the hook, the validator or the step
 */
export function refuse(
  reason: string,
  options: { readonly kind?: RefusalKind } = {},
): Refusal {
  const refusal: Refusal = {
    [REFUSAL]: true,
    reason,
    kind: options.kind ?? "forbidden",
  };
  return Object.freeze(refusal);
}

/**
 * Whether `value` is a {@link Refusal} built with {@link refuse}, judged by
 * its brand rather than its shape.
 *
 * @internal
 */
export function isRefusal(value: unknown): value is Refusal {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { [REFUSAL]?: unknown })[REFUSAL] === true
  );
}
