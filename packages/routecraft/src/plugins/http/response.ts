import type { HttpResponseHeaders } from "../../adapters/http/types.ts";
import { missingCredentialReason } from "./auth.ts";
import {
  bearerChallenge,
  type ResourceSite,
} from "../server/protected-resource.ts";

/**
 * The JSON response every routecraft-owned HTTP surface answers with.
 *
 * Shared so the wire format is decided once: a change to it (a `cache-control`
 * on probe responses, a `vary` header) would otherwise be applied to whichever
 * copy the author happened to be looking at, and the surfaces on one listener
 * would drift apart.
 */
export function jsonResponse(
  payload: unknown,
  init: { status: number; headers?: Record<string, string> },
): Response {
  return new Response(JSON.stringify(payload), {
    status: init.status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...(init.headers ?? {}),
    },
  });
}

/**
 * The 401 every routecraft-owned surface answers when a credential is
 * required and none was presented.
 *
 * Shared alongside {@link jsonResponse} for the same reason: the http
 * dispatcher and the ops management tiers both refuse a credential-free
 * caller, and two copies of this shape would drift the moment one of them
 * gained a header. The reason string comes from `missingCredentialReason`
 * so the body and the `auth:rejected` event it pairs with cannot disagree.
 */
export function missingCredentialResponse(
  scheme: string,
  site: ResourceSite,
): Response {
  return jsonResponse(
    { error: errorLabel(401), reason: missingCredentialReason(scheme) },
    { status: 401, headers: bearerChallengeHeaders(scheme, site) },
  );
}

/**
 * The `WWW-Authenticate` header a refusal carries, present only for the
 * bearer scheme.
 *
 * RFC 7235: announcing `Bearer` to an api-key client points it at a
 * ceremony it cannot perform. The bearer challenge carries the RFC 9728
 * `resource_metadata` hint, so a refused caller can discover who issues.
 * One helper so every refusal decides the scheme question the same way.
 */
export function bearerChallengeHeaders(
  scheme: string | undefined,
  site: ResourceSite,
  params?: Record<string, string>,
): Record<string, string> {
  if (scheme !== "bearer") return {};
  return {
    "www-authenticate": bearerChallenge({
      resourceUrl: site.resourceUrl,
      ...(params !== undefined ? { params } : {}),
    }),
  };
}

/**
 * The 403 a caller gets when its identity is valid and its credential lacks
 * a scope: the ops tier check's refusal and a route's own `RC5038` alike,
 * so a client reads both the same way.
 *
 * `anyOf` marks a list that is an accepted set, of which one entry
 * suffices, with `scope_mode: "any"`; read as requirements it would send a
 * consent flow after every member of the family. The challenge then omits
 * `scope`, since RFC 6750 reads that attribute as the scope the token needs.
 */
export function insufficientScopeResponse(
  scheme: string | undefined,
  site: ResourceSite,
  refusal: { scope: string; anyOf?: boolean },
): Response {
  const { scope, anyOf = false } = refusal;
  return jsonResponse(
    {
      error: errorLabel(403),
      reason: "insufficient_scope",
      scope,
      ...(anyOf ? { scope_mode: "any" } : {}),
    },
    {
      status: 403,
      headers: bearerChallengeHeaders(scheme, site, {
        error: "insufficient_scope",
        ...(anyOf || scope.length === 0 ? {} : { scope }),
      }),
    },
  );
}

/**
 * The empty-body 405 every routecraft-owned surface answers.
 *
 * Shared for the same reason as the shapes above: the ops mount, the health
 * report and the http built-ins all refuse a wrong method identically, and
 * separate copies drift the first time one gains a header.
 */
export function methodNotAllowed(allow: string): Response {
  return new Response(null, { status: 405, headers: { Allow: allow } });
}

/** Reason phrases for the statuses a door refuses with (RFC 9110 names). */
const STATUS_TEXT = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  409: "Conflict",
  410: "Gone",
  413: "Content Too Large",
  429: "Too Many Requests",
  500: "Internal Server Error",
  503: "Service Unavailable",
} as const satisfies Readonly<Record<number, string>>;

/** A status a door refuses with; {@link errorLabel} only accepts these. */
export type RefusalStatus = keyof typeof STATUS_TEXT;

/**
 * The `error` word a JSON refusal carries for its status: the reason phrase in
 * lower case. One table, so a status and the word sent with it cannot drift.
 */
export function errorLabel(status: RefusalStatus): string {
  return STATUS_TEXT[status].toLowerCase();
}

/**
 * A refusal re-rendered for a browser loading a page: the same status as
 * plain text with its reason phrase, `cache-control: no-store`, and the
 * `retry-after` and `www-authenticate` headers kept. A person sees a readable page instead of a JSON body; a client that
 * fetches keeps the JSON shape.
 */
export function textRefusal(response: Response): Response {
  const headers = new Headers({
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
  });
  for (const name of ["retry-after", "www-authenticate"]) {
    const value = response.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  void response.body?.cancel();
  const text = (STATUS_TEXT as Readonly<Record<number, string>>)[
    response.status
  ];
  return new Response(text ?? String(response.status), {
    status: response.status,
    headers,
  });
}

/**
 * Fold one {@link HttpResponseHeaders} layer into `into`, by lower-case name:
 * a name replaces what an earlier layer set, an empty array removes it, and
 * spellings of `set-cookie` within one layer are gathered in order rather
 * than replaced, so `set-cookie` and `Set-Cookie` both arrive.
 *
 * @internal
 */
export function foldResponseHeaders(
  into: Map<string, string[]>,
  layer: HttpResponseHeaders | undefined,
): Map<string, string[]> {
  if (layer === undefined) return into;
  const gathered = new Set<string>();
  for (const [name, value] of Object.entries(layer)) {
    const key = name.toLowerCase();
    const entries = Array.isArray(value)
      ? [...(value as readonly string[])]
      : [value as string];
    // An empty array removes, so it also clears cookies an earlier spelling
    // of set-cookie gathered in this same layer.
    const keep =
      key === "set-cookie" && entries.length > 0 && gathered.has(key);
    into.set(key, keep ? [...(into.get(key) ?? []), ...entries] : entries);
    gathered.add(key);
  }
  return into;
}
