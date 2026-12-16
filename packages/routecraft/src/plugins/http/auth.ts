import { createHash } from "node:crypto";
import { rcError } from "../../error";
import { bearerChallenge } from "../server/protected-resource.ts";
import { classifyRejectionReason } from "../../auth/error-classification";
import { isPrincipalExpired } from "../../auth/expiry";
import type { Authority } from "../../kernel/authority.ts";
import { defaultLogger, type Logger } from "../../logger";
import type { Principal, TokenVerifier } from "../../principal";
import type {
  ApiKeyAuthOptions,
  HttpAuth,
  OAuthAuthOptionsReserved,
} from "../../adapters/http/types";
import {
  sessionMember,
  type AnyOfAuthOptions,
  type AuthHint,
  type SessionAuthOptions,
} from "./session.ts";

/**
 * Result of running the auth middleware on a request.
 *
 * - `admit` always carries a {@link Principal}: every implemented strategy
 *   (apiKey static / verify, validator bearer) produces one on the admit
 *   path.
 * - `absent` is returned when the request carried no credential at all (no
 *   `Authorization` header for bearer; no header / query parameter for
 *   apiKey). The dispatcher converts this to 401 on `auth: "required"`
 *   routes and lets the request through with no principal on
 *   `auth: "optional"` routes. Carries the `scheme` only; the dispatcher
 *   decides whether to issue a Response based on the route's auth mode.
 * - `reject` is returned when a credential was presented but failed
 *   verification. It carries the canonical response the dispatcher should
 *   return (401, or 500 when verification itself failed on the server
 *   side), plus the `reason` and `scheme` that drive the `auth:rejected`
 *   event payload.
 *
 * `signIn` on `absent` and `reject` is set only by a session member, only
 * for a page load, and asks the dispatcher to redirect there instead of
 * answering the 401; `clearCookie` rides with it when the cookie is dead.
 */
export type AuthResult =
  | {
      kind: "admit";
      principal: Principal;
      /**
       * Raw credential passed through for protocol adapters such as MCP.
       * This is secret material: never log it, emit it in an event, include it
       * in an error, or persist it outside the request lifetime.
       */
      credential: string;
      /**
       * Clock skew the verification that admitted this credential allowed.
       *
       * Carried on the verdict rather than re-derived from config by each
       * consumer, because anything re-checking the same credential later (a
       * stream that outlives its admission) must apply the same boundary.
       * Two resolutions of one setting can drift; an inherited value cannot.
       */
      clockToleranceSec: number;
      /**
       * Aborted when the credential is revoked (a session the provider
       * ended). A stream admitted on it closes then, as at `expiresAt`.
       */
      revoked?: AbortSignal;
      /** A session's non-secret handle, set on the exchange as `routecraft.http.session`. */
      handle?: string;
    }
  | { kind: "absent"; scheme: string; signIn?: string }
  | {
      kind: "reject";
      response: Response;
      reason: string;
      scheme: string;
      cause?: unknown;
      signIn?: string;
      clearCookie?: string;
    };

/** Request-level middleware produced by {@link createAuthMiddleware}. */
export type HttpAuthMiddleware = (
  req: Request,
  hint?: AuthHint,
) => Promise<AuthResult>;

/**
 * One credential's admission, run alone or as a member of `anyOf`.
 *
 * @internal
 */
export interface CredentialMember {
  /** The scheme an `absent` answer names. */
  readonly scheme: string;
  /** Whether the request carries this member's credential at all. */
  present(req: Request): boolean;
  run(req: Request, hint: AuthHint | undefined): Promise<AuthResult>;
  /** The sign-in redirect for a page load, from a session member. */
  signInFor?(req: Request, hint: AuthHint | undefined): string | undefined;
}

/**
 * Build an API-key auth strategy. Use with `http: { auth: apiKey({...}) }`.
 *
 * @example Static allowlist (most common case)
 * ```ts
 * http: { port: 8080, auth: apiKey({ keys: [process.env.API_KEY!] }) }
 * ```
 *
 * @example Database-backed lookup that resolves to a per-user principal
 * ```ts
 * apiKey({
 *   in: "header",
 *   name: "x-api-key",
 *   verify: async (key) => {
 *     const user = await db.users.findByApiKey(key);
 *     if (!user) return null;
 *     return { kind: "custom", scheme: "apiKey", subject: user.id, roles: user.roles };
 *   },
 * })
 * ```
 *
 * @experimental
 */
export function apiKey(
  opts: Omit<ApiKeyAuthOptions, "kind">,
): ApiKeyAuthOptions {
  const hasKeys = Array.isArray(opts.keys) && opts.keys.length > 0;
  if (!hasKeys && !opts.verify) {
    throw rcError("RC5003", undefined, {
      message:
        "apiKey() requires a non-empty `keys` allowlist or a `verify` function.",
    });
  }
  if (hasKeys && opts.verify) {
    throw rcError("RC5003", undefined, {
      message:
        "apiKey() accepts either `keys` or `verify`, not both. Pick the static allowlist (`keys`) or the dynamic verifier (`verify`).",
    });
  }
  if (opts.scopes !== undefined && opts.verify) {
    throw rcError("RC5003", undefined, {
      message:
        "apiKey() `scopes` applies to the static `keys` allowlist only. A `verify` function returns the principal itself, so put the scopes on what it returns rather than here, where they would be silently ignored.",
    });
  }
  if (opts.name !== undefined) {
    if (opts.name.trim() === "") {
      throw rcError("RC5003", undefined, {
        message:
          "apiKey() received an empty `name`. Provide a non-empty header or query parameter name, or omit `name` for the default.",
      });
    }
    // RFC 7230 §3.2.6: header field names must be valid tokens. Validate only
    // when the key is sourced from a header; query parameter names are less
    // restricted and a bad one fails loudly at request time anyway.
    if (
      (opts.in ?? "header") === "header" &&
      !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(opts.name)
    ) {
      throw rcError("RC5003", undefined, {
        message:
          "apiKey() received an invalid header `name`. Use a valid HTTP header token (RFC 7230 §3.2.6).",
      });
    }
  }
  // Spread first so the `kind` literal always wins over an untyped caller that
  // sneaks a different discriminator through `as any`.
  return { ...opts, kind: "apiKey" };
}

/**
 * Map the auth scheme to the canonical "missing credential" reason.
 * Returned to clients in the 401 body and emitted as the `reason` field on
 * `auth:rejected` events when the dispatcher synthesises a missing-credential
 * 401. Centralised so the response body and the event payload cannot drift.
 *
 * Bearer uses `missing_header`, the same bounded token MCP emits, so the
 * shared vocabulary in `.standards/security.md` section 10 holds across
 * surfaces; api-key keeps its documented literal.
 */
export function missingCredentialReason(scheme: string): string {
  if (scheme === "apiKey") return "missing api key";
  return scheme === "session" ? "missing_session" : "missing_header";
}

function reject(
  reason: string,
  scheme: string,
  requestUrl: string,
  cause?: unknown,
): AuthResult {
  // An infrastructure failure (JWKS unreachable, userinfo fetch failed) is a
  // server-side fault, never the caller's credential: it maps to 500 so the
  // client retries later instead of discarding a valid cached token and
  // stampeding the IdP with refreshes (`.standards/security.md` Boundaries).
  // The classification string stays on the AuthResult for the event payload
  // but is not echoed to anonymous callers in the body.
  const infrastructure = reason === "infrastructure";
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  // `WWW-Authenticate` advertises a scheme the server actually accepts. Only
  // emit it for the bearer scheme; sending `Bearer` on an api-key rejection
  // mis-signals the protocol (RFC 7235) and confuses auto-refreshing clients.
  // A 500 carries no challenge at all: the credential was never judged.
  // `resource_metadata` (RFC 9728 section 5.1) points a refused caller at
  // the document naming who issues acceptable tokens; the ingress serves it
  // for every mount, so the hint goes on every bearer challenge.
  if (scheme === "bearer" && !infrastructure) {
    headers["www-authenticate"] = bearerChallenge({ requestUrl });
  }
  const response = new Response(
    JSON.stringify(
      infrastructure
        ? { error: "authentication_unavailable" }
        : { error: "unauthorized", reason },
    ),
    {
      status: infrastructure ? 500 : 401,
      headers,
    },
  );
  return {
    kind: "reject",
    response,
    reason,
    scheme,
    ...(cause !== undefined ? { cause } : {}),
  };
}

function kindOf(auth: unknown): string | undefined {
  return typeof auth === "object" && auth !== null
    ? (auth as { kind?: string }).kind
    : undefined;
}

function isApiKeyAuth(auth: unknown): auth is ApiKeyAuthOptions {
  return kindOf(auth) === "apiKey";
}

function isOAuthReserved(auth: unknown): auth is OAuthAuthOptionsReserved {
  return kindOf(auth) === "oauth";
}

function isSessionAuth(auth: unknown): auth is SessionAuthOptions {
  return kindOf(auth) === "session";
}

function isAnyOfAuth(auth: unknown): auth is AnyOfAuthOptions {
  return kindOf(auth) === "anyOf";
}

const NOT_VALIDATOR_KINDS = new Set(["apiKey", "oauth", "session", "anyOf"]);

function isValidatorAuth(auth: unknown): auth is { validator: TokenVerifier } {
  const kind = kindOf(auth);
  return (
    (kind === undefined || !NOT_VALIDATOR_KINDS.has(kind)) &&
    typeof (auth as { validator?: unknown } | null)?.validator === "function"
  );
}

/** The members of an auth config: an `anyOf`'s list, else the config itself. */
function membersOf(auth: HttpAuth | false | undefined): readonly unknown[] {
  if (auth === undefined || auth === false) return [];
  return isAnyOfAuth(auth) ? auth.members : [auth];
}

// Default key name differs per location to match each convention: `x-api-key`
// for headers, `api_key` for query strings. Lookups also differ on casing:
// header names are case-insensitive (HTTP), so the header path lowercases;
// query parameter names are case-sensitive (URL spec), so the query path
// matches verbatim. Both behaviours are documented on the adapters reference
// page.
function defaultApiKeyName(where: "header" | "query"): string {
  return where === "header" ? "x-api-key" : "api_key";
}

/**
 * Where a mount's auth reads API keys from, one entry per `apiKey` member
 * (alone or inside `anyOf`). Header names are lowercased, as request headers
 * are.
 *
 * @internal
 */
export function apiKeyLocationsOf(
  auth: HttpAuth | false | undefined,
): readonly { readonly in: "header" | "query"; readonly name: string }[] {
  return membersOf(auth)
    .filter(isApiKeyAuth)
    .map((key) => {
      const where = key.in ?? "header";
      const name = key.name ?? defaultApiKeyName(where);
      return {
        in: where,
        name: where === "header" ? name.toLowerCase() : name,
      };
    });
}

/**
 * The session cookie a mount's auth reads (alone or inside `anyOf`), or
 * `undefined` when it has no session member.
 *
 * @internal
 */
export function sessionCookieOf(
  auth: HttpAuth | false | undefined,
): string | undefined {
  return membersOf(auth).find(isSessionAuth)?.cookie;
}

/**
 * The issuer a mount's auth advertises: a validator's declared `issuer`,
 * alone or as the first validator inside `anyOf`.
 *
 * @internal
 */
export function issuerOfAuth(
  auth: HttpAuth | false | undefined,
): string | string[] | undefined {
  const validator = membersOf(auth).find(isValidatorAuth) as
    { issuer?: string | string[] } | undefined;
  return validator?.issuer;
}

/**
 * Refuse a browser credential (`session()`, or `anyOf` holding one) where a
 * cookie must never admit a call: server-level auth and protocol mounts.
 *
 * @throws RC5003 naming `where`
 * @internal
 */
export function refuseBrowserCredential(auth: unknown, where: string): void {
  if (isSessionAuth(auth) || isAnyOfAuth(auth)) {
    throw rcError("RC5003", undefined, {
      message: `${where}: ${isSessionAuth(auth) ? "session()" : "anyOf()"} is accepted only on an http mount's auth or ops.auth. A cookie never admits a protocol call or a whole server; use jwt(...) / jwks(...) here.`,
      suggestion:
        "Put the session (or the anyOf holding it) on the http mount or ops.auth that serves the browser, and keep a bearer validator here.",
    });
  }
}

function syntheticApiKeyPrincipal(
  key: string,
  scopes: readonly string[] | undefined,
): Principal {
  // SHA-256, truncated to 16 hex chars. Stable across processes, collision-safe
  // at any realistic key count, and reveals nothing about the source string
  // regardless of its length. The earlier substring approach leaked short keys
  // verbatim into `subject` (and therefore into logs and `auth:success`
  // payloads), which is exactly what the security standard forbids.
  const digest = createHash("sha256").update(key).digest("hex").slice(0, 16);
  return {
    kind: "custom",
    scheme: "apiKey",
    subject: `apiKey:${digest}`,
    ...(scopes !== undefined && scopes.length > 0
      ? { scopes: [...scopes] }
      : {}),
  };
}

/**
 * Build the middleware that runs once per incoming request. Returns
 * `undefined` (callers should treat as "no auth, admit all") when the
 * plugin was configured without an `auth` block.
 *
 * Throws `RC5003` at plugin init when the supplied options are malformed
 * (notably: OAuth reserved sentinel, since OAuth 2.1 is a v2 follow-up).
 */
export function createAuthMiddleware(
  auth: HttpAuth | undefined,
  authority: Authority,
  logger: Logger = defaultLogger(),
): HttpAuthMiddleware | undefined {
  if (auth === undefined) return undefined;
  if (!isAnyOfAuth(auth)) {
    const member = memberFor(auth, authority, logger);
    return (req, hint) => member.run(req, hint);
  }
  const members = auth.members.map((m) => memberFor(m, authority, logger));
  // Nothing presented names the first bearer member, so agents and the CLI
  // still get the RFC 9728 challenge; a browser still gets its redirect.
  const challenger = members.find((m) => m.scheme === "bearer") ?? members[0]!;
  const session = members.find((m) => m.signInFor !== undefined);
  return async (req, hint) => {
    for (const member of members) {
      if (member.present(req)) return member.run(req, hint);
    }
    const signIn = session?.signInFor?.(req, hint);
    return {
      kind: "absent",
      scheme: challenger.scheme,
      ...(signIn !== undefined ? { signIn } : {}),
    };
  };
}

function memberFor(
  auth: unknown,
  authority: Authority,
  logger: Logger,
): CredentialMember {
  if (isOAuthReserved(auth)) {
    throw rcError("RC5003", undefined, {
      message:
        "OAuth 2.1 auth is reserved on the http plugin but not implemented in this release. Use jwt(...) / jwks(...) for bearer auth, or apiKey(...) for API-key auth.",
    });
  }
  if (isSessionAuth(auth)) return sessionMember(auth, authority, logger);
  if (isApiKeyAuth(auth)) return apiKeyMember(auth, authority);
  if (isValidatorAuth(auth)) return validatorMember(auth, authority);
  throw rcError("RC5003", undefined, {
    message:
      "http plugin: unsupported auth shape. Pass jwt(...) / jwks(...), apiKey({...}), session({...}), anyOf(...), or { validator: (token) => Principal }.",
  });
}

function apiKeyMember(
  auth: ApiKeyAuthOptions,
  authority: Authority,
): CredentialMember {
  const where = auth.in ?? "header";
  const name = auth.name ?? defaultApiKeyName(where);
  const lowerName = name.toLowerCase();
  const allowedSet =
    auth.keys && auth.keys.length > 0 ? new Set(auth.keys) : undefined;
  const verify = auth.verify;

  // The factory guarantees exactly one of `allowedSet` / `verify` is set;
  // assert here so a future bug in the factory surfaces as RC5003 instead
  // of a silent 401.
  if (!allowedSet && !verify) {
    throw rcError("RC5003", undefined, {
      message:
        "apiKey middleware reached construction with neither `keys` nor `verify`. Check the apiKey() factory.",
    });
  }

  const read = (req: Request): string | null => {
    if (where === "header") return req.headers.get(lowerName);
    try {
      return new URL(req.url).searchParams.get(name);
    } catch {
      return null;
    }
  };

  return {
    scheme: "apiKey",
    present: (req) => read(req) !== null,
    async run(req) {
      const raw = read(req);
      // `absent` is reserved for "no credential was presented at all" (the
      // header / query parameter is missing). An empty string or whitespace
      // is a *presented* credential that fails validation -- treat it as
      // reject so `auth: "optional"` cannot silently downgrade it to
      // anonymous access.
      if (raw === null) {
        return { kind: "absent", scheme: "apiKey" };
      }
      if (raw.trim() === "") {
        return reject("invalid api key", "apiKey", req.url);
      }
      if (allowedSet) {
        if (!allowedSet.has(raw)) {
          return reject("invalid api key", "apiKey", req.url);
        }
        return {
          kind: "admit",
          principal: authority.brand(
            syntheticApiKeyPrincipal(raw, auth.scopes),
          ),
          credential: raw,
          // An api key is compared, never dated: this path applies no
          // tolerance, so anything inheriting the verdict applies none either.
          clockToleranceSec: 0,
        };
      }
      try {
        const principal = await verify!(raw);
        if (!principal) {
          return reject("invalid api key", "apiKey", req.url);
        }
        return {
          kind: "admit",
          principal: authority.brand(principal),
          credential: raw,
          clockToleranceSec: 0,
        };
      } catch {
        return reject("invalid api key", "apiKey", req.url);
      }
    },
  };
}

function validatorMember(
  auth: { validator: TokenVerifier },
  authority: Authority,
): CredentialMember {
  const validator = auth.validator;
  const declared = (auth as { clockToleranceSec?: unknown }).clockToleranceSec;
  const clockToleranceSec = typeof declared === "number" ? declared : 0;
  return {
    scheme: "bearer",
    present: (req) => req.headers.get("authorization") !== null,
    async run(req) {
      // `absent` is reserved for "no Authorization header at all". A header
      // with a different scheme (Basic, Digest, etc.) or a Bearer scheme
      // with an empty token is a *presented* credential that fails
      // verification; route it through `reject` so `auth: "optional"` does
      // not silently downgrade it to anonymous access.
      const header = req.headers.get("authorization");
      if (header === null) {
        return { kind: "absent", scheme: "bearer" };
      }
      if (!header.toLowerCase().startsWith("bearer ")) {
        return reject("unsupported_scheme", "bearer", req.url);
      }
      const token = header.slice(7).trim();
      if (!token) {
        return reject("invalid_token", "bearer", req.url);
      }
      try {
        const principal = await validator(token);
        if (!principal) {
          return reject("invalid_token", "bearer", req.url);
        }
        // Defense in depth for custom validators that return an already
        // elapsed `expiresAt` instead of throwing: the built-in verifiers
        // enforce `exp` themselves, but a hand-rolled one may not.
        if (isPrincipalExpired(principal, clockToleranceSec)) {
          return reject("expired", "bearer", req.url);
        }
        return {
          kind: "admit",
          principal: authority.brand(principal),
          credential: token,
          clockToleranceSec,
        };
      } catch (error) {
        return reject(classifyRejectionReason(error), "bearer", req.url, error);
      }
    },
  };
}
