import type { Principal } from "../principal.ts";

const ADMITTED_TOLERANCE = Symbol.for("routecraft.auth.admitted-tolerance");

/**
 * The clock tolerance each principal was admitted under. Keyed by object
 * identity, like the authenticity brand: a copy of an admitted principal
 * carries nothing unless {@link carryAdmission} moves it across.
 *
 * One map per process, not per bundle: the main entry and the `/internal`
 * subpath are bundled separately, so a module-level map would give the door
 * and `carryAdmission` two different stores.
 */
const admittedTolerance: WeakMap<object, number> = ((
  globalThis as Record<symbol, unknown>
)[ADMITTED_TOLERANCE] ??= new WeakMap<object, number>()) as WeakMap<
  object,
  number
>;

/**
 * Record the clock tolerance the verification that admitted `principal`
 * applied, so `authorize()` re-checks expiry on the boundary that let the
 * credential in rather than refusing a token the door accepted within skew.
 * A principal admitted twice (a validator that caches its result) keeps the
 * stricter of the two.
 *
 * @internal
 */
export function admitWithin<P extends Principal>(
  principal: P,
  clockToleranceSec: number,
): P {
  const prior = admittedTolerance.get(principal);
  admittedTolerance.set(
    principal,
    prior === undefined
      ? clockToleranceSec
      : Math.min(prior, clockToleranceSec),
  );
  return principal;
}

/**
 * Carry the admission tolerance of `from` onto `to`, a re-branded copy of the
 * same identity (a snapshot, a clone handed to a tool). A minted or delegated
 * principal is a new identity and never goes through here.
 *
 * @internal
 */
export function carryAdmission<P extends Principal>(from: object, to: P): P {
  const tolerance = admittedTolerance.get(from);
  return tolerance === undefined ? to : admitWithin(to, tolerance);
}

/**
 * The clock tolerance `principal` was admitted under, or 0 when no door
 * recorded one.
 *
 * @internal
 */
export function admittedToleranceOf(principal: Principal): number {
  return admittedTolerance.get(principal) ?? 0;
}
