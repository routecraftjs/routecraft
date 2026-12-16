/**
 * Admission to a management tier.
 *
 * Two decisions, kept apart on purpose. The mount's `auth` (its own, or the
 * named server's, per the server plugin's inheritance) decides WHO the
 * caller is. The tier's own value decides what that identity must carry.
 * One validator serves every tier; only the requirement differs, which is
 * what makes "this token may read routes but may not dispatch" a rule an
 * operator can also enforce at a proxy.
 */

import { missingScopes } from "../../auth/authorize";
import type { Principal } from "../../principal";
import type { AuthResult } from "../http/auth";
import type { HttpMountContext } from "../server/types";
import type { OpsTier } from "./types";

/**
 * What admission decided. Transport-neutral apart from the `rejected` arm,
 * which passes the auth middleware's own canonical response through: that
 * response carries the 401-versus-500 classification the security standard
 * requires (an unreachable JWKS is a server fault, never a bad credential),
 * and re-deriving it here would be a second place for that to drift.
 */
export type TierVerdict =
  | { kind: "disabled" }
  | {
      kind: "admit";
      principal?: Principal;
      /**
       * Clock skew the verification that admitted this caller allowed,
       * carried through so a tail re-checking the same credential applies
       * the boundary that let it in rather than a stricter one of its own.
       *
       * Required, like the field it comes from: an optional one would be a
       * re-derivation with nicer syntax, and the value a consumer would
       * reach for is `?? 0`, which is exactly the stricter boundary that
       * closed a stream the door had just admitted. A verdict with no
       * principal carries `0` honestly, because no credential was checked.
       */
      clockToleranceSec: number;
      /** Aborted when the admitting credential is revoked (a session ended). */
      revoked?: AbortSignal;
    }
  | { kind: "unauthenticated"; scheme: string }
  | { kind: "rejected"; response: Response }
  | { kind: "insufficient"; missing: string; scheme: string };

/**
 * Decide whether this request may act on a tier.
 *
 * On an open (`true`) tier a presented credential is still resolved, so a
 * dispatch carries the real principal into the route rather than running
 * anonymously just because the tier asked for nothing. A credential that
 * fails there leaves the caller anonymous rather than refused, matching the
 * rule already applied to an opted-out mcp mount: on a surface with no wall,
 * presenting a credential must never leave a caller worse off than silence.
 *
 * On a scope-gated tier the scope check is exact membership against
 * `principal.scopes`, through the same `missingScopes` that backs
 * `authorize({ scopes })`, so an operator reasons about one scope model
 * rather than two. A tier reads the subject's own ring and nothing else:
 * `authorize({ effective })` can widen a ROUTE's check to the outermost
 * actor's scopes, and that widening is a property of that gate, never of
 * this one.
 */
export async function admitToTier(
  tier: OpsTier | undefined,
  context: HttpMountContext,
): Promise<TierVerdict> {
  if (tier === undefined || tier === false) return { kind: "disabled" };

  if (tier === true) {
    if (!context.auth.configured) {
      return { kind: "admit", clockToleranceSec: 0 };
    }
    const result = await context.authenticate();
    return result?.kind === "admit"
      ? admitted(result)
      : { kind: "admit", clockToleranceSec: 0 };
  }

  const result = await context.authenticate();
  if (!result) {
    // Unreachable: a scope-gated tier with no validator in scope fails the
    // boot. Kept as an explicit refusal so a future gap fails closed rather
    // than admitting every caller to a tier that asked for a scope.
    return { kind: "unauthenticated", scheme: "bearer" };
  }
  if (result.kind === "absent") {
    return { kind: "unauthenticated", scheme: result.scheme };
  }
  if (result.kind === "reject")
    return { kind: "rejected", response: result.response };

  if (missingScopes(result.principal, [tier]).length > 0) {
    // The scheme rides along because the refusal carries a challenge, and a
    // challenge naming the wrong scheme tells an api-key client to go and
    // get a bearer token it has no way to obtain.
    return {
      kind: "insufficient",
      missing: tier,
      scheme: result.principal.scheme,
    };
  }
  return admitted(result);
}

function admitted(result: Extract<AuthResult, { kind: "admit" }>): TierVerdict {
  return {
    kind: "admit",
    principal: result.principal,
    clockToleranceSec: result.clockToleranceSec,
    ...(result.revoked !== undefined ? { revoked: result.revoked } : {}),
  };
}
