import type {
  ActorMatcher,
  ClaimMappers,
  JwtAudience,
  OAuthPrincipal,
  Principal,
  TokenVerifyContext,
} from "../principal.ts";
import type { DiagnosableClaim, JoseErrorCode } from "../types.ts";
import { rcError } from "../error.ts";

function stringClaim(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function isNonEmpty(value: string | string[] | undefined): boolean {
  if (typeof value === "string") return value.length > 0;
  if (Array.isArray(value))
    return (
      value.length > 0 &&
      value.every((v) => typeof v === "string" && v.length > 0)
    );
  return false;
}

/**
 * Assert that `issuer` is supplied and `audience` is either a non-empty value
 * or the `"*"` sentinel. Shared by `jwt()` and `jwks()` so the error wording
 * and the exact validation shape stay in sync.
 *
 * @internal
 */
export function assertIssuerAudience(
  kind: "jwt" | "jwks",
  issuer: string | string[] | undefined,
  audience: JwtAudience | undefined,
): void {
  if (!isNonEmpty(issuer)) {
    throw new TypeError(
      `${kind}: \`issuer\` is required. Set it to the expected \`iss\` claim value(s) to prevent cross-issuer token replay.`,
    );
  }
  if (audience === undefined || audience === null) {
    throw new TypeError(
      `${kind}: \`audience\` is required. Set it to the expected \`aud\` value(s), "resource" to bind tokens to the mount they address, or "*" to skip audience validation (cross-audience replay risk).`,
    );
  }
  if (audience === "*" || audience === "resource") return;
  if (!isNonEmpty(audience)) {
    throw new TypeError(
      `${kind}: \`audience\` must be a non-empty string or array, or "*" to skip the check.`,
    );
  }
}

/**
 * A refusal carrying the code `jose` gives the same failure, and the claim
 * that failed, so `auth:rejected` tells a wrong issuer from a wrong audience
 * from a bad signature whichever built-in verifier refused the token.
 *
 * @internal
 */
export function refusal(
  message: string,
  code: JoseErrorCode,
  claim?: DiagnosableClaim,
): Error {
  return Object.assign(new Error(message), {
    code,
    ...(claim !== undefined ? { claim } : {}),
  });
}

/**
 * The string values of a payload's `aud`, whether it holds one string or an
 * array. Empty when absent.
 *
 * @internal
 */
export function audiencesOf(payload: Record<string, unknown>): string[] {
  const aud = payload["aud"];
  if (Array.isArray(aud)) {
    return aud.filter((a): a is string => typeof a === "string");
  }
  return typeof aud === "string" ? [aud] : [];
}

/** One trailing slash is not identity: `https://a.example/mcp/` is `https://a.example/mcp`. */
function canonicalResource(value: string): string {
  return value.endsWith("/") ? value.slice(0, -1) : value;
}

/**
 * Refuse a token whose `aud` does not name the resource the request
 * addressed (RFC 8707). Refuses as well when the verifier was called with no
 * resource: `audience: "resource"` promises a binding, and a call that cannot
 * supply one must not silently skip it.
 */
function assertResourceAudience(
  kind: "jwt" | "jwks",
  payload: Record<string, unknown>,
  context: TokenVerifyContext | undefined,
): void {
  const tokenAud = audiencesOf(payload);
  const resource =
    context?.resource !== undefined
      ? canonicalResource(context.resource)
      : undefined;
  if (
    resource === undefined ||
    !tokenAud.some((value) => canonicalResource(value) === resource)
  ) {
    throw refusal(
      `${kind}: token audience does not name the addressed resource`,
      "ERR_JWT_CLAIM_VALIDATION_FAILED",
      "aud",
    );
  }
}

/**
 * Whether a JOSE header `typ` is the expected one. Compared the way RFC 7515
 * section 4.1.9 and RFC 9068 section 4 define it: case-insensitive, with the
 * `application/` prefix optional, so `at+jwt` and `application/at+JWT` match.
 */
function normalizeTyp(value: string): string {
  const lower = value.toLowerCase();
  return lower.startsWith("application/")
    ? lower.slice("application/".length)
    : lower;
}

/**
 * Refuse a token whose header `typ` is not the expected one, so an ID token
 * (`typ: JWT`) cannot be replayed where an access token (`at+jwt`) is due.
 */
function assertTyp(
  kind: "jwt" | "jwks",
  header: Record<string, unknown>,
  expected: string,
): void {
  const typ = header["typ"];
  if (typeof typ !== "string" || normalizeTyp(typ) !== normalizeTyp(expected)) {
    throw refusal(
      `${kind}: unexpected token type`,
      "ERR_JWT_CLAIM_VALIDATION_FAILED",
      "typ",
    );
  }
}

/**
 * The token binding checks both built-in verifiers run once the signature
 * and the temporal and issuer claims hold: the header `typ` when one is
 * configured (RFC 9068), and `aud` against the addressed resource when the
 * audience is `"resource"` (RFC 8707).
 *
 * @internal
 */
export function assertTokenBinding(
  kind: "jwt" | "jwks",
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  expected: {
    readonly typ?: string | undefined;
    readonly audience: JwtAudience;
  },
  context: TokenVerifyContext | undefined,
): void {
  if (expected.typ !== undefined) assertTyp(kind, header, expected.typ);
  if (expected.audience === "resource") {
    assertResourceAudience(kind, payload, context);
  }
}

/**
 * Refuse an empty `typ` option at construction: it would refuse every token.
 *
 * @internal
 */
export function assertTypOption(
  kind: "jwt" | "jwks",
  typ: string | undefined,
): void {
  if (typ === undefined) return;
  if (typeof typ !== "string" || typ.trim().length === 0) {
    throw rcError("RC5003", undefined, {
      message: `${kind}: \`typ\` must be a non-empty string such as "at+jwt", or omitted to skip the check.`,
    });
  }
}

/**
 * Map a verified JWT payload to an {@link OAuthPrincipal}.
 *
 * Subject fallback order: `claims.subject(payload)` -> `sub` -> `client_id`
 * -> `azp`. This supports client-credentials tokens (often no `sub`) and IdPs
 * that emit only `azp`.
 *
 * Callers must ensure `exp` is already verified (jwt() enforces it before
 * calling; jwks() passes `requiredClaims: ["exp"]` to `jose.jwtVerify`). This
 * function throws if `exp` is missing, upholding the {@link OAuthPrincipal}
 * contract at the boundary.
 *
 * Package-internal helper shared between `jwt.ts` and `jwks.ts`. Never
 * re-exported from `packages/routecraft/src/index.ts`; do not import from
 * outside `src/auth/`.
 *
 * @internal
 */
export function principalFromJwtPayload(
  payload: Record<string, unknown>,
  options: { kind: "jwt" | "jwks"; claims?: ClaimMappers },
): OAuthPrincipal {
  const sub = stringClaim(payload["sub"]);
  const payloadClientId = stringClaim(payload["client_id"]);
  const azp = stringClaim(payload["azp"]);

  const subject =
    options.claims?.subject?.(payload) ?? sub ?? payloadClientId ?? azp;
  if (typeof subject !== "string" || subject.length === 0) {
    throw new TypeError(
      `${options.kind}: verified token has no subject. Expected \`sub\`, \`client_id\`, or \`azp\`; provide claims.subject to map from a non-standard field.`,
    );
  }

  const payloadClientIdOrAzp = payloadClientId ?? azp;
  const clientIdValue =
    options.claims?.clientId?.(payload) ?? payloadClientIdOrAzp;

  const audience =
    payload["aud"] === undefined ? undefined : audiencesOf(payload);

  if (typeof payload["exp"] !== "number") {
    throw new TypeError(
      `${options.kind}: verified token has no \`exp\` claim. Tokens composed into OAuth / MCP bearer flows must carry an expiry.`,
    );
  }

  const principal: OAuthPrincipal = {
    kind: options.kind,
    scheme: "bearer",
    subject,
    expiresAt: payload["exp"],
    claims: payload,
  };

  if (clientIdValue !== undefined) principal.clientId = clientIdValue;

  const email = stringClaim(payload["email"]);
  if (email) principal.email = email;

  const name = stringClaim(payload["name"]);
  if (name) principal.name = name;

  if (typeof payload["iss"] === "string") principal.issuer = payload["iss"];
  if (audience !== undefined) principal.audience = audience;

  // Presence-checked for the same reason as `roles` below: scopes grant
  // authority (authorize() reads them for RC5038), so a mapper that
  // deliberately returns undefined must not have the top-level `scope`
  // claim silently reinstated.
  const scopes = options.claims?.scopes
    ? options.claims.scopes(payload)
    : typeof payload["scope"] === "string"
      ? (payload["scope"] as string).split(" ").filter(Boolean)
      : undefined;
  if (scopes !== undefined) principal.scopes = scopes;

  // Presence-checked like the delegation mappers below, not `??`-chained:
  // roles grant authority, so a mapper that deliberately returns undefined
  // (e.g. a Keycloak realm_access mapper on a token without realm_access)
  // must not have a top-level `roles` claim silently reinstated.
  const roles = options.claims?.roles
    ? options.claims.roles(payload)
    : Array.isArray(payload["roles"])
      ? (payload["roles"] as unknown[]).filter(
          (r): r is string => typeof r === "string",
        )
      : undefined;
  if (roles !== undefined) principal.roles = roles;

  // Same fail-closed discipline as `sub_profile` inside act / may_act
  // entries: a present-but-malformed profile must not silently leave the
  // principal unclassified, or a predicate written as an exclusion
  // (p.subjectProfile !== 'ai_agent') would pass the malformed token.
  const subProfileRaw = payload["sub_profile"];
  if (subProfileRaw !== undefined) {
    const subjectProfile = stringClaim(subProfileRaw);
    if (subjectProfile === undefined) {
      throw new TypeError(
        `${options.kind}: verified token has a malformed \`sub_profile\` claim (expected a non-empty string). Refusing rather than leaving the principal unclassified.`,
      );
    }
    principal.subjectProfile = subjectProfile;
  }

  // Both delegation claims fail closed when present but unparseable (see
  // the parsers). A supplied mapper replaces the default parse ENTIRELY,
  // including its undefined results: presence-checked, not `??`-chained,
  // because a mapper that deliberately returns undefined for an
  // RFC-8693-shaped claim must not have the default parser silently
  // reinstate the actor or restriction it decided against.
  const actor = options.claims?.actor
    ? options.claims.actor(payload)
    : actorFromActClaim(payload["act"], options.kind);
  if (actor !== undefined) principal.actor = actor;

  const mayAct = options.claims?.mayAct
    ? options.claims.mayAct(payload)
    : mayActFromClaim(payload["may_act"], options.kind);
  if (mayAct !== undefined) principal.mayAct = mayAct;

  return principal;
}

/**
 * Maximum `act` nesting depth accepted from a token. RFC 8693 places no
 * bound on the chain, but the parse is recursive and the depth beyond a
 * route's `maxDelegationDepth` is never used, so an unbounded chain buys a
 * caller nothing but stack pressure. Exceeding the cap rejects the token
 * rather than truncating it: a silently shortened chain would misreport the
 * current actor.
 */
const MAX_ACT_DEPTH = 16;

/**
 * Read an optional string field off a delegation-claim entry, failing
 * closed on a present-but-malformed value. Dropping a malformed
 * constraint would change the claim's meaning: a dropped `iss` on an
 * `act` entry misidentifies the actor (a same-named actor from another
 * issuer would match issuer-less matchers), and a dropped constraint on
 * a `may_act` entry widens the restriction the token stated.
 *
 * @internal
 */
function optionalConstraint(
  record: Record<string, unknown>,
  key: string,
  claim: "act" | "may_act",
  kind: "jwt" | "jwks",
): string | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  const parsed = stringClaim(value);
  if (parsed === undefined) {
    throw new TypeError(
      `${kind}: verified token has a \`${claim}\` entry whose \`${key}\` is not a non-empty string. Refusing rather than dropping the constraint; provide claims.${claim === "act" ? "actor" : "mayAct"} to map a non-standard shape.`,
    );
  }
  return parsed;
}

/**
 * Map an RFC 8693 section 4.1 `act` claim (possibly nested) to a
 * {@link Principal} actor chain. The outermost entry is the current actor.
 *
 * **Fails closed.** RFC 8693 requires `sub` on every `act` entry. A present
 * but unparseable claim THROWS rather than resolving to `undefined`,
 * because a dropped actor is not a neutral outcome: it promotes a delegated
 * token to a direct call, which is exactly what the `authorize({ actor })`
 * default of `'none'` exists to refuse. Deployments whose IdP identifies
 * actors by a non-standard claim (for example `client_id` on a
 * client-credentials actor) map it explicitly via `ClaimMappers.actor`.
 *
 * Nested actors are plain objects at construction; the verifier boundary
 * brands and deep-freezes the chain through `markAuthentic`.
 *
 * @internal
 */
function actorFromActClaim(
  act: unknown,
  kind: "jwt" | "jwks",
  depth = 1,
): Principal | undefined {
  // Only an ABSENT claim is a direct call. A present `act: null` is a
  // malformed delegation claim and must reject like any other
  // unparseable shape, or a delegated token could pass actor: 'none'.
  if (act === undefined) return undefined;
  if (depth > MAX_ACT_DEPTH) {
    throw new TypeError(
      `${kind}: verified token has an \`act\` chain deeper than ${MAX_ACT_DEPTH}. Refusing the token rather than truncating the delegation chain.`,
    );
  }
  if (typeof act !== "object" || act === null || Array.isArray(act)) {
    throw new TypeError(
      `${kind}: verified token has a non-object \`act\` claim. RFC 8693 section 4.1 requires a JSON object identifying the current actor; provide claims.actor to map a non-standard shape.`,
    );
  }
  const record = act as Record<string, unknown>;
  const subject = stringClaim(record["sub"]);
  if (subject === undefined) {
    throw new TypeError(
      `${kind}: verified token has an \`act\` claim without a \`sub\`. An actor the policy layer cannot identify must not be silently dropped, which would let a delegated token pass an actor: 'none' route; provide claims.actor to map a non-standard shape.`,
    );
  }
  const actor: Principal = { kind, scheme: "bearer", subject };
  const issuer = optionalConstraint(record, "iss", "act", kind);
  if (issuer !== undefined) actor.issuer = issuer;
  const profile = optionalConstraint(record, "sub_profile", "act", kind);
  if (profile !== undefined) actor.subjectProfile = profile;
  const nested = actorFromActClaim(record["act"], kind, depth + 1);
  if (nested !== undefined) actor.actor = nested;
  return actor;
}

/**
 * Map an RFC 8693 section 4.4 `may_act` claim to {@link ActorMatcher}
 * entries. The wire claim is a single JSON object naming one permitted
 * party; an array of such objects is also accepted since multi-party
 * deployments emit it in practice.
 *
 * **Fails closed**, for the same reason as {@link actorFromActClaim} and in
 * the same direction: `may_act` is a RESTRICTION, so a present-but-
 * unparseable claim must never resolve to `undefined`, which `delegate()`
 * reads as "no restriction" and would turn a narrowing claim into a
 * permissive one. Map non-standard shapes with `ClaimMappers.mayAct`.
 *
 * @internal
 */
function mayActFromClaim(
  mayAct: unknown,
  kind: "jwt" | "jwks",
): ActorMatcher[] | undefined {
  // Only an ABSENT claim means unrestricted. `may_act: null` is a
  // malformed restriction and rejects (the singleton path below throws
  // on null); an empty array is a stated restriction that permits
  // nobody and is preserved as such, never widened to undefined.
  if (mayAct === undefined) return undefined;
  const entries = Array.isArray(mayAct) ? mayAct : [mayAct];
  const matchers: ActorMatcher[] = [];
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new TypeError(
        `${kind}: verified token has a malformed \`may_act\` entry (expected a JSON object). Refusing rather than treating a delegation restriction as absent; provide claims.mayAct to map a non-standard shape.`,
      );
    }
    const record = entry as Record<string, unknown>;
    const subject = stringClaim(record["sub"]);
    if (subject === undefined) {
      throw new TypeError(
        `${kind}: verified token has a \`may_act\` entry without a \`sub\`. Refusing rather than treating a delegation restriction as absent; provide claims.mayAct to map a non-standard shape.`,
      );
    }
    const matcher: ActorMatcher = { subject };
    // Carry the narrowing constraints the wire claim expressed, and
    // reject present-but-malformed ones. Dropping either would widen the
    // matcher relative to what the token stated.
    const issuer = optionalConstraint(record, "iss", "may_act", kind);
    if (issuer !== undefined) matcher.issuer = issuer;
    const profile = optionalConstraint(record, "sub_profile", "may_act", kind);
    if (profile !== undefined) matcher.profile = profile;
    const rolesRaw = record["roles"];
    if (rolesRaw !== undefined) {
      if (
        !Array.isArray(rolesRaw) ||
        !rolesRaw.every((r) => typeof r === "string" && r.length > 0)
      ) {
        throw new TypeError(
          `${kind}: verified token has a \`may_act\` entry whose \`roles\` is not an array of non-empty strings. Refusing rather than dropping the constraint; provide claims.mayAct to map a non-standard shape.`,
        );
      }
      if (rolesRaw.length > 0) matcher.roles = rolesRaw as string[];
    }
    matchers.push(matcher);
  }
  return matchers;
}
