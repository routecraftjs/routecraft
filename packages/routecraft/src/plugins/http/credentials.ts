import { rcError } from "../../error";
import {
  bearerChallenge,
  type ResourceSite,
} from "../server/protected-resource.ts";
import type { TokenVerifier } from "../../principal";
import type {
  ApiKeyAuthOptions,
  OAuthAuthOptionsReserved,
} from "../../adapters/http/types";
import type { AuthResult } from "./auth.ts";
import type { AnyOfAuthOptions } from "./any-of.ts";
import type { SessionAuthOptions } from "./session.ts";

/**
 * What every credential kind shares: how a member is recognised, where an
 * API key is read, and the refusal it answers with. A leaf module so
 * `auth.ts`, `session.ts` and `any-of.ts` agree on one copy without a
 * runtime import cycle.
 *
 * @module
 * @internal
 */

/** @internal */
export function kindOf(auth: unknown): string | undefined {
  return typeof auth === "object" && auth !== null
    ? (auth as { kind?: string }).kind
    : undefined;
}

/** @internal */
export function isApiKeyAuth(auth: unknown): auth is ApiKeyAuthOptions {
  return kindOf(auth) === "apiKey";
}

/** @internal */
export function isOAuthReserved(
  auth: unknown,
): auth is OAuthAuthOptionsReserved {
  return kindOf(auth) === "oauth";
}

/** @internal */
export function isSessionAuth(auth: unknown): auth is SessionAuthOptions {
  return kindOf(auth) === "session";
}

/** @internal */
export function isAnyOfAuth(auth: unknown): auth is AnyOfAuthOptions {
  return kindOf(auth) === "anyOf";
}

/** @internal */
export function isValidatorAuth(
  auth: unknown,
): auth is { validator: TokenVerifier } {
  return (
    !isApiKeyAuth(auth) &&
    !isOAuthReserved(auth) &&
    !isSessionAuth(auth) &&
    !isAnyOfAuth(auth) &&
    typeof (auth as { validator?: unknown } | null)?.validator === "function"
  );
}

/**
 * Where one `apiKey` member reads its key. The default name differs per
 * location to match each convention (`x-api-key` header, `api_key` query
 * parameter). Header names are lowercased because HTTP header names are
 * case-insensitive; query parameter names are case-sensitive and kept
 * verbatim. Both behaviours are documented on the adapters reference page.
 *
 * @internal
 */
export function apiKeyLocationOf(key: ApiKeyAuthOptions): {
  readonly in: "header" | "query";
  readonly name: string;
} {
  const where = key.in ?? "header";
  const name = key.name ?? (where === "header" ? "x-api-key" : "api_key");
  return { in: where, name: where === "header" ? name.toLowerCase() : name };
}

/**
 * The refusal of a presented credential: 401 with the bounded `reason`, or
 * 500 when verification itself failed on the server side (`infrastructure`),
 * so a client retries later instead of discarding a valid credential and
 * stampeding the issuer. Only a bearer 401 carries `WWW-Authenticate`
 * (RFC 7235: never advertise a scheme the caller cannot use); its
 * `resource_metadata` (RFC 9728 section 5.1) points at the document the
 * ingress serves for every mount. The infrastructure classification stays on
 * the result for the event payload and is not echoed in the body.
 *
 * @internal
 */
export function reject(
  reason: string,
  scheme: string,
  site: ResourceSite,
  cause?: unknown,
  redirect?: { readonly signIn: string; readonly clearCookie?: string },
): AuthResult {
  const infrastructure = reason === "infrastructure";
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (scheme === "bearer" && !infrastructure) {
    headers["www-authenticate"] = bearerChallenge(site);
  }
  const response = new Response(
    JSON.stringify(
      infrastructure
        ? { error: "authentication_unavailable" }
        : { error: "unauthorized", reason },
    ),
    { status: infrastructure ? 500 : 401, headers },
  );
  return {
    kind: "reject",
    response,
    reason,
    scheme,
    ...(cause !== undefined ? { cause } : {}),
    ...(redirect !== undefined ? redirect : {}),
  };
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
