import { rcError } from "../../error";
import { isPrincipalExpired } from "../../auth/expiry";
import type { Authority } from "../../kernel/authority.ts";
import type { Logger } from "../../logger";
import type {
  OAuthValidatorAuthOptions,
  Principal,
  ValidatorAuthOptions,
} from "../../principal";
import type { ApiKeyAuthOptions } from "../../adapters/http/types";
import type { AuthResult, CredentialMember } from "./auth.ts";
import { parseCookies } from "./cookies.ts";

/** What a session provider answers for a live cookie. */
export interface SessionResolution {
  /**
   * The principal for this request. Must carry `expiresAt`: a stream
   * admitted on it closes there. Without one the request is answered as
   * `invalid_session` and the provider fault is logged (RC5003). Core brands
   * a copy whose `scheme` is `"session"`.
   */
  readonly principal: Principal;
  /**
   * Aborted by the provider when this session is revoked. Core holds it only
   * for the life of a stream it admitted, merged into the same signal as the
   * credential expiry, so a revoke closes open tails at once.
   */
  readonly revoked?: AbortSignal;
  /**
   * Opaque, non-secret id of this session (a row id), so a route can ask the
   * provider about "this session" without the cookie. Core sets it on the
   * exchange as header `routecraft.http.session`; it must not work as a
   * credential. Omitted: the header is absent.
   */
  readonly handle?: string;
}

/** What core knows about the request when it asks the provider. */
export interface SessionRequestContext {
  /**
   * The request is a document request to a route whose entry serves
   * documents (a `site()` route). A provider uses it to slide an idle
   * timeout only on real page loads, not on background fetches. `false` for
   * fallbacks, built-ins and ops tiers.
   */
  readonly document: boolean;
}

/**
 * A browser session carried in a cookie, resolved by the sign-in plugin that
 * issued it. Produced by {@link session}; accepted by an http mount's `auth`
 * (configured or contributed) and `ops.auth`, alone or inside {@link anyOf}.
 * Refused (RC5003) by `servers.<name>.auth`, `mcp.auth` and the ACP mount:
 * a cookie never admits a protocol call.
 *
 * @experimental
 */
export interface SessionAuthOptions {
  readonly kind: "session";
  /**
   * Cookie name, exactly as the provider sets it. Starts with `__Host-`
   * exactly when `origin` is https, so a sibling subdomain cannot set or
   * shadow it.
   */
  readonly cookie: string;
  /**
   * The exact origin browsers use (`https://acme.example`). Compared with
   * the `Origin` header by the cross-site rule; never derived from `Host` or
   * forwarded headers.
   */
  readonly origin: string;
  /**
   * Resolve the cookie value. `null`: unknown, expired or revoked, answered
   * as `invalid_session`. Throwing is a server-side failure: 500 and
   * `auth:rejected` with reason `infrastructure`. The value is secret
   * material: core never logs it, emits it or stores it.
   */
  resolve(
    value: string,
    request: Request,
    context: SessionRequestContext,
  ): Promise<SessionResolution | null>;
  /**
   * Where a document request without a live session is sent to sign in.
   * Receives the path and query to return to (`/console/live?x=1`) and
   * returns a same-origin path or a URL on `origin`; anything else is logged
   * (RC5003) and answered with the 401. Omitted: no redirect, document
   * requests get the 401 like any other.
   */
  signIn?(returnTo: string, request: Request): string;
}

/**
 * Several credentials on one mount. A member decides when its credential is
 * present on the request (an `Authorization` header for a validator, the key
 * for `apiKey`, the cookie for `session`), in the order given; a credential
 * that is present and rejected is the answer, it never falls through to the
 * next member.
 *
 * @experimental
 */
export interface AnyOfAuthOptions {
  readonly kind: "anyOf";
  readonly members: readonly AnyOfMember[];
}

/** A credential {@link anyOf} accepts as a member. */
export type AnyOfMember =
  | ValidatorAuthOptions
  | OAuthValidatorAuthOptions
  | ApiKeyAuthOptions
  | SessionAuthOptions;

/** What the caller of admission knows about the matched route. */
export interface AuthHint {
  /**
   * The matched route serves documents and the request is a page load.
   * Omitted: false.
   */
  readonly document?: boolean;
}

const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * Build a {@link SessionAuthOptions}.
 *
 * @throws RC5003 when `cookie` is not a cookie name, `origin` is not an
 *   origin, the `__Host-` prefix does not match the origin's scheme, or
 *   `resolve` / `signIn` is not a function
 * @experimental
 */
export function session(
  options: Omit<SessionAuthOptions, "kind">,
): SessionAuthOptions {
  const { cookie, origin } = options;
  if (typeof cookie !== "string" || !COOKIE_NAME.test(cookie)) {
    throw rcError("RC5003", undefined, {
      message:
        "session() `cookie` must be a cookie name (an HTTP token, RFC 6265 section 4.1.1).",
    });
  }
  let parsed: URL | undefined;
  try {
    parsed = new URL(origin);
  } catch {
    parsed = undefined;
  }
  if (
    parsed === undefined ||
    (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
    parsed.origin !== origin
  ) {
    throw rcError("RC5003", undefined, {
      message: `session() \`origin\` must be an origin exactly as browsers send it in the Origin header (scheme, host and port, no path, query, fragment or trailing slash); got ${JSON.stringify(origin)}.`,
    });
  }
  const secure = parsed.protocol === "https:";
  if (secure !== cookie.startsWith("__Host-")) {
    throw rcError("RC5003", undefined, {
      message: secure
        ? `session() cookie "${cookie}" must start with "__Host-" on an https origin, so a sibling subdomain cannot set or shadow it.`
        : `session() cookie "${cookie}" starts with "__Host-" but the origin is http; browsers refuse a __Host- cookie without Secure, so it would never be sent.`,
    });
  }
  if (typeof options.resolve !== "function") {
    throw rcError("RC5003", undefined, {
      message: "session() requires a `resolve` function.",
    });
  }
  if (options.signIn !== undefined && typeof options.signIn !== "function") {
    throw rcError("RC5003", undefined, {
      message: "session() `signIn` must be a function when given.",
    });
  }
  return { ...options, kind: "session" };
}

/**
 * Combine credentials on one mount: `anyOf(access.auth(url), access.session)`.
 *
 * @throws RC5003 for fewer than two members, a nested `anyOf`, two session
 *   members, a session member that is not last, a member of an unknown
 *   shape, or two members that read the same header or query parameter
 * @experimental
 */
export function anyOf(...members: readonly AnyOfMember[]): AnyOfAuthOptions {
  if (members.length < 2) {
    throw rcError("RC5003", undefined, {
      message:
        "anyOf() needs at least two credentials; pass the one credential directly.",
    });
  }
  const sessions = members.filter((member) => kindOf(member) === "session");
  if (sessions.length > 1) {
    throw rcError("RC5003", undefined, {
      message: "anyOf() accepts at most one session() member.",
    });
  }
  if (sessions.length === 1 && kindOf(members.at(-1)) !== "session") {
    throw rcError("RC5003", undefined, {
      message:
        "anyOf(): the session() member must come last, so a bearer token or API key presented beside a cookie decides.",
    });
  }
  const reads = new Map<string, number>();
  members.forEach((member, index) => {
    const read = readsFrom(member);
    if (read === undefined) {
      throw rcError("RC5003", undefined, {
        message: `anyOf(): member ${index + 1} is not a credential anyOf accepts. Pass jwt(...) / jwks(...) / a { validator }, apiKey({...}) or session({...}); anyOf() does not nest.`,
      });
    }
    const earlier = reads.get(read);
    if (earlier !== undefined) {
      throw rcError("RC5003", undefined, {
        message: `anyOf(): members ${earlier + 1} and ${index + 1} both read ${read}, so the first would always decide and the second could never be reached.`,
      });
    }
    reads.set(read, index);
  });
  return { kind: "anyOf", members: Object.freeze([...members]) };
}

function kindOf(value: unknown): string | undefined {
  return typeof value === "object" && value !== null
    ? (value as { kind?: string }).kind
    : undefined;
}

/** Where a member reads its credential, or `undefined` for an unknown shape. */
function readsFrom(member: AnyOfMember): string | undefined {
  const kind = kindOf(member);
  if (kind === "session") return "the cookie header";
  if (kind === "apiKey") {
    const key = member as ApiKeyAuthOptions;
    const where = key.in ?? "header";
    const name = key.name ?? (where === "header" ? "x-api-key" : "api_key");
    return where === "header"
      ? `the ${name.toLowerCase()} header`
      : `the ${name} query parameter`;
  }
  if (kind === "anyOf" || kind === "oauth") return undefined;
  return typeof (member as { validator?: unknown }).validator === "function"
    ? "the authorization header"
    : undefined;
}

/** Which row of the cross-site rule admitted or refused a cookie. */
type Row = "N" | "S1" | "S2" | "S3";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS", "TRACE"]);

/**
 * The cross-site rule, judged before a cookie reaches the provider.
 *
 * N admits a top-level navigation to a document route from anywhere, so
 * bookmarks and the sign-in redirect chain land. S1 trusts Fetch Metadata
 * when the browser sends it. S2 and S3 fall back to `Origin` for a browser
 * without it; an unsafe method with neither header fails closed.
 */
function judge(
  request: Request,
  origin: string,
  hint: AuthHint | undefined,
): { row: Row; admitted: boolean } {
  const header = (name: string) => request.headers.get(name)?.toLowerCase();
  if (
    hint?.document === true &&
    header("sec-fetch-mode") === "navigate" &&
    header("sec-fetch-dest") === "document"
  ) {
    return { row: "N", admitted: true };
  }
  const site = header("sec-fetch-site");
  if (site !== undefined) {
    return { row: "S1", admitted: site === "same-origin" };
  }
  const sentOrigin = request.headers.get("origin");
  if (!SAFE_METHODS.has(request.method.toUpperCase())) {
    return { row: "S2", admitted: sentOrigin === origin };
  }
  return { row: "S3", admitted: sentOrigin === null || sentOrigin === origin };
}

function refusal(
  status: 401 | 403 | 500,
  reason: string,
  extra?: { cause?: unknown; signIn?: string; clearCookie?: string },
): AuthResult {
  const body =
    status === 500
      ? { error: "authentication_unavailable" }
      : { error: status === 403 ? "forbidden" : "unauthorized", reason };
  return {
    kind: "reject",
    response: new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    }),
    reason,
    scheme: "session",
    ...(extra?.cause !== undefined ? { cause: extra.cause } : {}),
    ...(extra?.signIn !== undefined ? { signIn: extra.signIn } : {}),
    ...(extra?.clearCookie !== undefined
      ? { clearCookie: extra.clearCookie }
      : {}),
  };
}

/**
 * The admission member for a {@link SessionAuthOptions}, run alone or inside
 * `anyOf`.
 *
 * @internal
 */
export function sessionMember(
  options: SessionAuthOptions,
  authority: Authority,
  logger: Logger,
): CredentialMember {
  const secure = options.origin.startsWith("https:");
  const clearCookie = `${options.cookie}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
  const cookieOf = (request: Request): string | undefined =>
    parseCookies(request.headers.get("cookie"))[options.cookie];

  const signInFor = (
    request: Request,
    hint: AuthHint | undefined,
  ): string | undefined => {
    if (hint?.document !== true || options.signIn === undefined) {
      return undefined;
    }
    const url = new URL(request.url);
    let location: unknown;
    try {
      location = options.signIn(url.pathname + url.search, request);
    } catch (error) {
      logger.error(
        { err: error, cookie: options.cookie },
        "session(): signIn threw; answering the 401 instead of redirecting",
      );
      return undefined;
    }
    if (
      typeof location === "string" &&
      isSameOrigin(location, options.origin)
    ) {
      return location;
    }
    logger.error(
      {
        err: rcError("RC5003", undefined, {
          message:
            "session() signIn must return a same-origin path or a URL on the session origin.",
        }),
        cookie: options.cookie,
      },
      "session(): signIn returned a location off the session origin; answering the 401 instead of redirecting",
    );
    return undefined;
  };

  return {
    scheme: "session",
    present: (request) => cookieOf(request) !== undefined,
    signInFor,
    async run(request, hint) {
      const value = cookieOf(request);
      if (value === undefined) {
        const signIn = signInFor(request, hint);
        return {
          kind: "absent",
          scheme: "session",
          ...(signIn !== undefined ? { signIn } : {}),
        };
      }
      const { row, admitted } = judge(request, options.origin, hint);
      if (!admitted) return refusal(403, "cross_site_request");

      const invalid = (): AuthResult => {
        // Only a top-level load is redirected, and only it may clear the
        // cookie: a late 401 from a background tab must not delete the cookie
        // a new sign-in just set.
        const signIn =
          row === "N" || row === "S3" ? signInFor(request, hint) : undefined;
        return refusal(
          401,
          "invalid_session",
          signIn !== undefined ? { signIn, clearCookie } : undefined,
        );
      };
      if (value === "") return invalid();

      let resolution: SessionResolution | null;
      try {
        resolution = await options.resolve(value, request, {
          document: hint?.document === true,
        });
      } catch (error) {
        return refusal(500, "infrastructure", { cause: error });
      }
      if (resolution === null || resolution === undefined) return invalid();
      const principal = resolution.principal;
      if (typeof principal?.expiresAt !== "number") {
        logger.error(
          {
            err: rcError("RC5003", undefined, {
              message:
                "session() resolve returned a principal without expiresAt; a stream admitted on it could never close.",
            }),
            cookie: options.cookie,
          },
          "session(): the provider resolved a principal without expiresAt; answering invalid_session",
        );
        return invalid();
      }
      if (
        isPrincipalExpired(principal, 0) ||
        resolution.revoked?.aborted === true
      ) {
        return invalid();
      }
      return {
        kind: "admit",
        principal: authority.brand({ ...principal, scheme: "session" }),
        credential: value,
        clockToleranceSec: 0,
        ...(resolution.revoked !== undefined
          ? { revoked: resolution.revoked }
          : {}),
        ...(resolution.handle !== undefined
          ? { handle: resolution.handle }
          : {}),
      };
    },
  };
}

/** A same-origin path (`/x`, never `//host`) or an absolute URL on `origin`. */
function isSameOrigin(location: string, origin: string): boolean {
  if (location.startsWith("/")) {
    return !location.startsWith("//") && !location.startsWith("/\\");
  }
  try {
    return new URL(location).origin === origin;
  } catch {
    return false;
  }
}
