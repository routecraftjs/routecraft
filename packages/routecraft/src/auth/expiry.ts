import type { Principal } from "../principal.ts";

/**
 * Whether a verified principal's expiry has passed.
 *
 * The boundary is inclusive and floored to whole seconds, matching `jose`
 * (`exp <= now - tolerance`) and RFC 7519 section 4.1.4, which requires the
 * current time to be strictly before `exp`. A fractional `now` would put this
 * boundary up to a second ahead of the verifier's; an exclusive `>` would put
 * it a second behind and honour a token for a further second.
 *
 * Non-finite inputs fail closed: a NaN comparison is always false and would
 * silently disable the check (see `.standards/security.md` section 7).
 *
 * A principal without an `expiresAt` passes: a credential with no expiry
 * concept (an API key behind a custom validator) is a legitimate result, and
 * requiring `exp` belongs to the verifier layer (section 1), never here.
 *
 * This predicate is the single source of the boundary. Three checkpoints call
 * it: `authorize()` (RC5020), the HTTP bearer middleware, and
 * {@link principalExpirySignal}, which closes a stream when the credential
 * that admitted it lapses. All three pass the same `clockToleranceSec`, which
 * is what keeps them from disagreeing by a second on one credential; calling
 * this predicate while dropping its tolerance argument buys the appearance of
 * that guarantee without the substance.
 */
export function isPrincipalExpired(
  principal: Pick<Principal, "expiresAt">,
  clockToleranceSec = 0,
): boolean {
  if (principal.expiresAt === undefined) return false;
  return (
    !Number.isFinite(principal.expiresAt) ||
    !Number.isFinite(clockToleranceSec) ||
    Math.floor(Date.now() / 1000) >= principal.expiresAt + clockToleranceSec
  );
}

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

/**
 * `setTimeout`'s ceiling: a delay past a signed 32-bit integer overflows and
 * fires on the next tick instead of waiting.
 */
const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * A signal that fires when a verified principal's credential expires.
 *
 * For a response that outlives the single admission check that let it in. An
 * ordinary request is over long before its token is, but a stream can be held
 * open for hours, and `security.md` makes `exp` mandatory precisely so that
 * authority does not outlive it.
 *
 * The timer only schedules the check. Whether the credential has actually
 * lapsed is {@link isPrincipalExpired}'s to say, so the boundary and its clock
 * tolerance stay the framework's single answer rather than a second comparison
 * that can drift by a second, and a timer that fires early against a skewed
 * clock re-arms instead of closing a live stream.
 *
 * Each sleep is clamped to {@link MAX_TIMEOUT_MS}. A credential expiring
 * further out than that overflows `setTimeout`, which fires immediately rather
 * than waiting: the re-arm would then spin as fast as the event loop allows,
 * for the life of the stream. Clamped, a distant expiry simply sleeps in
 * stages.
 *
 * The tolerance is the one the verification that admitted this credential
 * applied, carried on the admit verdict and passed in here. Without it a
 * client inside the tolerance window loops: admission admits, the stream arms
 * and finds the credential expired by its own stricter boundary, closes, and
 * the client reconnects into the same pair of answers.
 *
 * @param principal - The admitted principal, or undefined for an
 *   unauthenticated request
 * @param options.clockToleranceSec - Skew the admitting verification allowed
 * @param options.onExpired - Called once when the credential is found to have
 *   lapsed, for the surface to report it. Runs after the signal aborts, and
 *   a throw from it is swallowed: revocation does not depend on it
 * @returns The signal and a `cancel` to release the timer when the response
 *   ends, or `undefined` when the principal carries no expiry, since a
 *   credential that does not expire granting a stream that does not expire is
 *   the operator's own choice correctly honoured
 */
export function principalExpirySignal(
  principal: Pick<Principal, "expiresAt" | "subject"> | undefined,
  options: {
    /**
     * Required, like the field on the verdict it comes from: a default of
     * `0` here is the stricter boundary that closed a stream the door had
     * just admitted, and an optional field is how a fourth caller reaches
     * for it without noticing.
     */
    clockToleranceSec: number;
    onExpired?: (principal: Pick<Principal, "subject">) => void;
  },
): { signal: AbortSignal; cancel: () => void } | undefined {
  const expiresAt = principal?.expiresAt;
  if (principal === undefined || expiresAt === undefined) return undefined;

  const { clockToleranceSec } = options;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (): void => {
    if (isPrincipalExpired(principal, clockToleranceSec)) {
      // Abort first, and never behind the notification: revoking the stream
      // is this function's contract and telling someone about it is a
      // courtesy, so a notifier that throws must not be able to keep an
      // expired credential's stream open.
      controller.abort(new Error("Credential expired"));
      try {
        options.onExpired?.(principal);
      } catch {
        // Swallowed rather than rethrown because there is nowhere to report
        // it: the notifier is the surface's own logger, and on the timer
        // path a throw here is an uncaught exception that takes the process
        // down over a log line.
      }
      return;
    }
    // The deadline the tolerance actually moves, not `exp` itself: sleeping
    // to `exp` inside a tolerance window would wake, find the credential
    // still good, and re-arm on the 50ms floor for the whole window.
    const remaining = (expiresAt + clockToleranceSec) * 1000 - Date.now();
    timer = setTimeout(arm, Math.min(Math.max(remaining, 50), MAX_TIMEOUT_MS));
  };
  arm();
  return {
    signal: controller.signal,
    cancel: () => clearTimeout(timer),
  };
}
