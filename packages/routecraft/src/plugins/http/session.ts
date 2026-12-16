import { rcError } from "../../error";
import { isPrincipalExpired } from "../../auth/expiry";
import type { Authority } from "../../kernel/authority.ts";
import type { Logger } from "../../logger";
import type { Principal } from "../../principal";
import { isBrowserOrigin } from "../server/request-validation.ts";
import { isDevelopmentRuntime } from "../../shared/runtime-env.ts";
import type { AuthHint, AuthResult, CredentialMember } from "./auth.ts";
import { parseCookies } from "./cookies.ts";
import { reject } from "./credentials.ts";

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

const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * Build a {@link SessionAuthOptions}.
 *
 * @throws RC5003 when `cookie` is not a cookie name, `origin` is not an
 *   origin or is http outside loopback and a development or test
 *   `NODE_ENV`, the `__Host-` prefix does not match the origin's scheme, or
 *   `resolve` / `signIn` is not a function
 */
export function session(
  options: Omit<SessionAuthOptions, "kind">,
): SessionAuthOptions {
  const built: SessionAuthOptions = { ...options, kind: "session" };
  validateSession(built);
  return Object.freeze(built);
}

/** Run at construction and again when a mount builds the member, so a hand-written `{ kind: "session" }` gets the same checks. */
function validateSession(options: SessionAuthOptions): void {
  const { cookie, origin } = options;
  if (typeof cookie !== "string" || !COOKIE_NAME.test(cookie)) {
    throw rcError("RC5003", undefined, {
      message:
        "session() `cookie` must be a cookie name (an HTTP token, RFC 6265 section 4.1.1).",
    });
  }
  if (typeof origin !== "string" || !isBrowserOrigin(origin)) {
    throw rcError("RC5003", undefined, {
      message: `session() \`origin\` must be an origin exactly as browsers send it in the Origin header (scheme, host and port, no path, query, fragment or trailing slash); got ${JSON.stringify(origin)}.`,
    });
  }
  const secure = origin.startsWith("https:");
  if (!secure && !isDevelopmentRuntime() && !isLoopbackOrigin(origin)) {
    throw rcError("RC5003", undefined, {
      message: `session() origin ${origin} is http: the cookie would cross the network in clear text. Use https, or a loopback origin; http is accepted elsewhere only when NODE_ENV is "development" or "test".`,
    });
  }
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
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

function isLoopbackOrigin(origin: string): boolean {
  return LOOPBACK.has(new URL(origin).hostname);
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

function crossSiteRefusal(): AuthResult {
  return {
    kind: "reject",
    response: new Response(
      JSON.stringify({ error: "forbidden", reason: "cross_site_request" }),
      { status: 403, headers: { "content-type": "application/json" } },
    ),
    reason: "cross_site_request",
    scheme: "session",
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
  validateSession(options);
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
      if (!admitted) return crossSiteRefusal();

      const invalid = (): AuthResult => {
        // Only a top-level load is redirected, and only it may clear the
        // cookie: a late 401 from a background tab must not delete the cookie
        // a new sign-in just set.
        const signIn =
          row === "N" || row === "S3" ? signInFor(request, hint) : undefined;
        return reject(
          "invalid_session",
          "session",
          request.url,
          undefined,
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
        logger.error(
          { err: error, cookie: options.cookie },
          "session(): resolve threw; answering 500",
        );
        return reject("infrastructure", "session", request.url, error);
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

/**
 * Whether `location` lands on `origin`, read the way a browser reads a
 * `Location` header: resolved against the origin by the URL parser. Tab, CR
 * and LF are refused first, because the parser strips them (`/\t/evil`
 * becomes `//evil`) and a header cannot carry them.
 */
function isSameOrigin(location: string, origin: string): boolean {
  if (/[\t\n\r]/.test(location)) return false;
  try {
    return new URL(location, origin).origin === origin;
  } catch {
    return false;
  }
}
