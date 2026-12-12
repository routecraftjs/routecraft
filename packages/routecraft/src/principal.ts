/**
 * Accepted audience values for `jwt()` and `jwks()`.
 *
 * - A value or list: `aud` must contain one of them.
 * - `"resource"`: `aud` must contain the canonical URL of the resource the
 *   request addressed (RFC 8707), so a token issued for one mount is refused
 *   on every other mount of the same server. The resource comes from the
 *   ingress: `servers.<name>.resource` joined with the mount's path, or the
 *   MCP mount's `resource.url`.
 * - `"*"`: skip audience validation explicitly (opts out of cross-audience
 *   replay protection; use only when the IdP does not emit `aud`).
 */
export type JwtAudience = string | string[] | "resource" | "*";

/**
 * Per-claim overrides for mapping a verified JWT payload to a {@link Principal}.
 * Each callback receives the decoded payload and returns the value to surface.
 *
 * Use when the IdP places identity claims under non-standard names
 * (e.g. Azure AD uses `oid` instead of `sub`, Keycloak nests roles under
 * `realm_access.roles`).
 */
export interface ClaimMappers {
  /** Map to `Principal.subject`. Default: `payload.sub` then `client_id` then `azp`. */
  subject?: (payload: Record<string, unknown>) => string;
  /** Map to `Principal.clientId`. Default: `payload.client_id` then `azp`. */
  clientId?: (payload: Record<string, unknown>) => string;
  /**
   * Map to `Principal.scopes`. Default: space-split `payload.scope`.
   *
   * Supplying this replaces the default parse entirely, including its
   * undefined results: scopes grant authority, so a top-level `scope`
   * claim is never reinstated behind a mapper that decided against it.
   */
  scopes?: (payload: Record<string, unknown>) => string[] | undefined;
  /**
   * Map to `Principal.roles`. Default: `payload.roles` when it is an array
   * of strings (RFC 9068 section 2.2.3.1, semantics from SCIM). Override for
   * IdPs that nest roles elsewhere, e.g. Keycloak
   * (`realm_access.roles`) or WorkOS (`role`, a single string).
   *
   * Supplying this replaces the default parse entirely, including its
   * undefined results: roles grant authority, so a top-level `roles` claim
   * is never reinstated behind a mapper that decided against it.
   */
  roles?: (payload: Record<string, unknown>) => string[] | undefined;
  /**
   * Map to `Principal.actor` (the delegation chain). Default: the RFC 8693
   * `act` claim, which REQUIRES a `sub` on every entry.
   *
   * Supplying this replaces the default parse entirely, which is the
   * supported way to accept an actor identified by a non-standard claim
   * (for example `client_id` on a client-credentials actor). Without a
   * mapper, a present-but-unparseable `act` claim rejects the token: the
   * parser must not silently drop an actor, because that would promote a
   * delegated token to a direct call and pass an `actor: 'none'` route.
   */
  actor?: (payload: Record<string, unknown>) => Principal | undefined;
  /**
   * Map to `Principal.mayAct`. Default: the RFC 8693 `may_act` claim (an
   * object, or an array of objects, each requiring `sub`).
   *
   * Supplying this replaces the default parse entirely. Without a mapper, a
   * present-but-unparseable `may_act` claim rejects the token: `may_act` is
   * a restriction, and an absent `mayAct` means "unrestricted", so dropping
   * a malformed one would invert the claim's meaning.
   */
  mayAct?: (payload: Record<string, unknown>) => ActorMatcher[] | undefined;
}

/**
 * What kind of entity a principal's subject is. Wire claim: `sub_profile`
 * (aligned with draft-mcguinness-oauth-actor-profile). Orthogonal to
 * `Principal.kind`, which records HOW the principal was authenticated; a
 * human and an agent can both arrive via `kind: "jwks"`.
 *
 * An absent profile means unclassified; policy should treat unclassified
 * principals restrictively rather than assuming `"user"`.
 */
export type PrincipalProfile = "user" | "service" | "ai_agent" | (string & {});

/**
 * Matches an actor (or a permitted future actor) by identity. All provided
 * fields must match (AND). Actor identity is canonically the
 * `(issuer, subject)` pair: per RFC 7519 section 4.1.2 a `sub` is only
 * locally unique within its issuer, so matching on `subject` alone is
 * ambiguous the moment two issuers exist, and a same-named agent from
 * another issuer would match. Omitting `issuer` works but is intended only
 * for single-issuer deployments; set it wherever more than one issuer can
 * mint actors.
 *
 * A matcher with no fields set (`{}`) matches ANY actor, as does one whose
 * only field is an empty `roles` array. That is deliberate (it is the
 * degenerate case of "all constraints satisfied"), but it means a matcher
 * built from partially-populated config is permissive rather than
 * restrictive; validate config before turning it into a matcher.
 */
export interface ActorMatcher {
  /** Actor subject(s) to accept. An array is an OR across values. */
  subject?: string | string[];
  /** Issuer the actor's subject is scoped to. */
  issuer?: string;
  /** Entity profile(s) to accept. An array is an OR across values. */
  profile?: PrincipalProfile | PrincipalProfile[];
  /** Roles that must ALL be present on the actor's own `roles`. */
  roles?: string[];
}

/**
 * Authenticated principal resolved from an incoming request.
 *
 * The `kind` field records how the principal was authenticated (useful for
 * logs and analytics). All variants share the same flat shape -- callers
 * never need to type-narrow on `kind` to access identity fields.
 */
export interface Principal {
  /**
   * How the principal was authenticated. Core verifiers use the known
   * values; ecosystem verifiers may use their own kind strings. The
   * `(string & {})` arm keeps autocomplete on the known set while
   * accepting any value.
   */
  kind: "jwt" | "jwks" | "oauth" | "custom" | (string & {});
  /** HTTP authentication scheme. `"bearer"` for token-based flows; may be another value for custom auth schemes. */
  scheme: "bearer" | string;
  /** Stable identity for the authenticated entity (JWT `sub`, user id, etc.). */
  subject: string;
  /** OAuth client ID (distinct from subject). */
  clientId?: string;
  /** Token issuer (JWT `iss`). */
  issuer?: string;
  /** Intended audiences (JWT `aud`). */
  audience?: string[];
  /** Email address from the `email` claim. */
  email?: string;
  /** Display name from the `name` claim. */
  name?: string;
  /** OAuth 2.0 / JWT scopes. */
  scopes?: string[];
  /** Roles from the `roles` claim. */
  roles?: string[];
  /**
   * Expiry as Unix epoch seconds (JWT `exp`).
   * Required by the MCP SDK bearer middleware when using the OAuth flow.
   */
  expiresAt?: number;
  /** Full decoded JWT payload (when available). */
  claims?: Record<string, unknown>;
  /**
   * Raw OIDC userinfo response (when available). Populated only when
   * `mcpPlugin({ userinfo: ... })` runs in URL or auto-discovery mode and the
   * userinfo endpoint returns a non-empty JSON body. Distinct from `claims`,
   * which always carries the verified JWT payload.
   *
   * Function-mode enrichment is free to merge into this field directly if
   * the user wants the raw upstream response surfaced; the framework does
   * not populate it automatically for the function variant.
   */
  userinfoClaims?: Record<string, unknown>;

  /**
   * What kind of entity the subject is. Wire claim: `sub_profile`. Absent
   * means unclassified; treat restrictively. See {@link PrincipalProfile}.
   */
  subjectProfile?: PrincipalProfile;

  /**
   * Current actor when this identity is being exercised by a delegate.
   * `subject` remains the party the action is taken ON BEHALF OF; `actor`
   * is the party PERFORMING it. Wire claim: `act` (RFC 8693 section 4.1).
   *
   * Nests to express a delegation chain: the outermost entry is the current
   * actor and the ONLY access-control input; nested entries are prior
   * actors, informational for audit only (RFC 8693 section 4.1 makes this a
   * MUST for token consumers). `authorize({ actor })` therefore matches the
   * outermost actor exclusively.
   *
   * Set only by `delegate()` (or parsed from a verified token's `act`
   * claim); there is no API that attaches an actor to an existing
   * principal, so authenticity always covers the whole chain.
   */
  actor?: Principal;

  /**
   * Parties permitted to become this principal's actor. Wire claim:
   * `may_act` (RFC 8693 section 4.4). RFC 8693 defines it as input to the
   * authorization server at token-exchange time; Routecraft additionally
   * enforces the same semantics in-process at the `delegate()` boundary,
   * which throws RC5037 when the requested actor matches no entry. Absent
   * means no in-process restriction (route-level `authorize({ actor })`
   * still applies).
   */
  mayAct?: ActorMatcher[];

  /**
   * Identifier of the consent record (delegation grant) this principal was
   * minted under, when the delegating caller supplied one. Opaque to the
   * framework; carried for audit and revocation correlation.
   */
  grantId?: string;
}

/**
 * Principal variant that guarantees a known token expiry. Used anywhere a
 * bearer-token lifecycle contract must be expressed at the type level
 * (most notably the OAuth flow: the MCP SDK's bearer middleware requires
 * `expiresAt`).
 */
export type OAuthPrincipal = Principal & { expiresAt: number };

/**
 * Verifies a bearer token and resolves the authenticated principal.
 * Throw to reject access; return a {@link Principal} to allow it.
 * May be synchronous or asynchronous.
 */
export type TokenVerifier = (
  token: string,
  context?: TokenVerifyContext,
) => Principal | Promise<Principal>;

/**
 * What the ingress knows about the request a token was presented on.
 * Optional on the verifier signature because a verifier may also be called
 * outside a request (a test, a delegated check).
 */
export interface TokenVerifyContext {
  /**
   * Canonical URL of the resource the request addressed (RFC 8707): the
   * server's configured `resource` origin, or the request's own origin when
   * none is configured, joined with the mount's path. A verifier binding
   * tokens to one resource compares `aud` against this.
   */
  readonly resource: string;
}

/**
 * OAuth-flavoured {@link TokenVerifier}. Guarantees the returned principal
 * carries a known `expiresAt`, which the MCP SDK's bearer middleware
 * requires. Any verifier composed into `oauth({ verify })` must satisfy
 * this shape.
 */
export type OAuthTokenVerifier = (
  token: string,
  context?: TokenVerifyContext,
) => OAuthPrincipal | Promise<OAuthPrincipal>;

/**
 * Validator-based auth: a bearer token verified on every request.
 * Returned by `jwt()` and `jwks()` helpers; also accepted as a plain object
 * with a custom `validator` function.
 *
 * @example
 * ```ts
 * import { jwt } from "@routecraft/routecraft";
 * auth: jwt({ secret: process.env.JWT_SECRET! })
 *
 * // Custom validator -- throw to reject
 * auth: {
 *   validator: async (token) => {
 *     const user = await lookupApiKey(token);
 *     if (!user) throw new Error("unknown token");
 *     return { kind: "custom", scheme: "bearer", subject: user.id };
 *   }
 * }
 *
 * // A single shared secret. Compare it in constant time: `===` returns as
 * // soon as two bytes differ, and that timing is measurable.
 * import { timingSafeStringEqual } from "@routecraft/routecraft";
 * auth: {
 *   validator: (token) => {
 *     if (!timingSafeStringEqual(process.env.OPS_SECRET!, token)) {
 *       throw new Error("unknown token");
 *     }
 *     return { kind: "custom", scheme: "bearer", subject: "ops" };
 *   }
 * }
 * ```
 */
export interface ValidatorAuthOptions {
  /** Verifier called with the raw bearer token on every request. Throw to reject. */
  validator: TokenVerifier;
  /**
   * Issuer(s) of the tokens this validator accepts. Advertised as
   * `authorization_servers` in the RFC 9728 protected-resource metadata, so
   * a client refused with a `401` can discover where to sign in. `jwt()` and
   * `jwks()` set it from their own `issuer`; a custom validator (an
   * authorization-server plugin's in-process verifier) sets it here. Unset,
   * the metadata names no authorization server.
   */
  issuer?: string | string[];
}

/**
 * OAuth-flavoured {@link ValidatorAuthOptions}. The `validator` is guaranteed
 * to resolve an {@link OAuthPrincipal} (with `expiresAt`). Returned by
 * `jwt()` and `jwks()` because both helpers require `exp` on verified tokens.
 *
 * Structurally a subtype of `ValidatorAuthOptions`, so the same value is
 * also usable in non-OAuth contexts.
 */
export interface OAuthValidatorAuthOptions {
  /** Verifier called with the raw bearer token on every request. Throw to reject. */
  validator: OAuthTokenVerifier;
  /**
   * Expected token issuer(s), surfaced from the underlying helper (`jwt()` /
   * `jwks()`). Read by `mcpPlugin({ userinfo: true })` to locate the OIDC
   * Discovery document. Optional because custom validators may not declare an
   * issuer; if absent, OIDC auto-discovery cannot be used and the caller must
   * pass an explicit userinfo URL or function.
   */
  issuer?: string | string[];
  /**
   * Clock skew the underlying helper allowed when it checked `exp`, surfaced
   * so a downstream expiry check can apply the same tolerance. Without it a
   * consumer re-checking `expiresAt` would refuse the very token `jwt()` /
   * `jwks()` just accepted within skew.
   */
  clockToleranceSec?: number;
}

// See .standards/type-safety-and-schemas.md#module-augmentation for why this
// targets the package specifier and not a relative path.
declare module "@routecraft/routecraft" {
  interface RoutecraftHeaders {
    /**
     * Authenticated principal resolved from the request, when available.
     *
     * One header carries the entire structured `Principal` rather than ten
     * flat string keys (subject, issuer, audience, ...). The `ex.principal`
     * getter is sugar over reading this header. See
     * `.standards/exchange-state-model.md` for the rationale (cross-cutting
     * concerns get one header key, never a special field).
     */
    "routecraft.auth.principal"?: Principal;
  }
}

/**
 * Identity claims accepted by {@link authenticate}. Derived from
 * {@link Principal} so the two never drift: `kind` and `scheme` are optional
 * (they default), `actor` and `grantId` are excluded because delegation
 * state is established by `delegate()` and never claimed, every other
 * `Principal` field is carried through, and `subject` stays required because
 * every minted identity must name who it represents.
 */
export type PrincipalClaims = Partial<Pick<Principal, "kind" | "scheme">> &
  Omit<Principal, "kind" | "scheme" | "actor" | "grantId">;
