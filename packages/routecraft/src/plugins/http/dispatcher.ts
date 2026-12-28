import type { EndingAnswer } from "../../kernel/outcome.ts";
import { answerOf } from "../../kernel/run-refusal.ts";
import {
  errorLabel,
  foldResponseHeaders,
  jsonResponse,
  missingCredentialResponse,
  textRefusal,
} from "./response.ts";
import { callerRefusalResponse } from "./caller-refusal.ts";
import { settlementOf, type RunSettlement } from "../../pipeline/settlement.ts";
import { anySignal } from "../../shared/abort.ts";
import { startTimer } from "../../shared/timer.ts";
import { defaultLogger, type Logger } from "../../logger";
import { type ExchangeHeaders, HeadersKeys } from "../../exchange";
import { isRoutecraftError, rcCodeOf } from "../../brand";
import { rcError } from "../../error";
import { isDeferred } from "../../kernel/continuation/deferred";
import { principalExpirySignal } from "../../auth/expiry.ts";
import type { Principal } from "../../principal";
import {
  adoptTraceContext,
  type TraceContextMode,
} from "../../trace-context.ts";
import type {
  HttpMethod,
  HttpResponseDescriptor,
  HttpResponseHeaders,
  HttpResponseHint,
} from "../../adapters/http/types";
import type { ResourceSite } from "../server/protected-resource.ts";
import type { AuthHint, AuthResult } from "./auth.ts";
import type { HttpRouteEntry, HttpRouteRegistry } from "./registry";
import { compareSpecificity, isLiteralPath } from "./path-matcher";
import { RequestTarget } from "./request-target.ts";
import { isDocumentRequest } from "./document.ts";
import { parseCookies, withoutCookie } from "./cookies.ts";
import {
  isSignatureRejection,
  parseRequestBody,
  type HttpBodyError,
} from "./body-parser";
import {
  isAsyncIterable,
  isReadableStream,
  SSE_CACHE_CONTROL,
  SSE_CONTENT_TYPE,
  streamResponseBody,
} from "./sse";
import type { HttpWebhookSignatureRejection } from "./webhook-signature";

/** Function called once per completed dispatch when per-request events are enabled. */
export type RequestCompletedHandler = (event: {
  method: HttpMethod;
  path: string;
  status: number;
  durationMs: number;
  routeId?: string;
  principal?: Pick<Principal, "subject"> | undefined;
  /** Set when a streaming body failed after its status line was sent. */
  error?: { name: string; message: string };
}) => void;

/** Synthetic handler for built-in endpoints (/health, /ready, /openapi.json). */
export type BuiltinHandler = (
  req: Request,
  pathname: string,
) => Response | Promise<Response> | null;

/**
 * Built-ins that require authentication before serving. The dispatcher checks
 * `paths` first (cheap, no commit to a response) and only invokes `handler`
 * after the auth middleware admits.
 */
export interface GatedBuiltins {
  paths: ReadonlySet<string>;
  handler: BuiltinHandler;
}

/**
 * Built-ins that always return a response (200) but vary the body based on
 * whether the request was authenticated. Used by `/ready` under
 * `requireAuth: true` on a walled mount: anonymous callers get a minimal
 * body, authenticated callers get the full one. The endpoint never returns
 * 401 so k8s readiness probes keep working without a credential.
 */
export interface AuthAwareBuiltins {
  paths: ReadonlySet<string>;
  handler: (
    req: Request,
    pathname: string,
    isAuthenticated: boolean,
  ) => Response | Promise<Response> | null;
}

export interface DispatcherOptions {
  registry: HttpRouteRegistry;
  /**
   * The mount has an effective validator and did not opt out: every route
   * requires an admitted credential. When false, routes are served without
   * credentials ever being inspected, except entries flagged
   * `requiresPrincipal` (a route-entry `.authorize()`), which pull
   * verification individually.
   */
  walled: boolean;
  /**
   * On a mount without a wall, identify every caller the validator admits,
   * not only callers of a route that declares `.authorize()`. A missing or
   * rejected credential leaves the caller anonymous rather than refusing
   * the request; a route that needs identity still refuses through its own
   * `.authorize()`.
   */
  identifyOptionally?: boolean;
  /**
   * Where the mount's auth reads API keys. A key is left off the exchange:
   * the wall is its only reader, and an exchange is copied into events and
   * persisted when it defers.
   */
  apiKeyAt?: readonly {
    readonly in: "header" | "query";
    readonly name: string;
  }[];
  /**
   * The session cookie the mount's auth reads. Left off the exchange and the
   * responder's request for the same reason as an API key; a route that
   * needs "this session" reads `routecraft.http.session`.
   */
  sessionCookie?: string;
  maxBodySize: number;
  builtins: BuiltinHandler;
  /** Optional gated built-ins (e.g. /openapi.json under `access: "authenticated"`). */
  gatedBuiltins?: GatedBuiltins;
  /** Optional auth-aware built-ins (/ready under `requireAuth: true`). */
  authAwareBuiltins?: AuthAwareBuiltins;
  onRequestCompleted?: RequestCompletedHandler;
  /**
   * Fires when the context begins stopping.
   *
   * A streaming response is in-flight work for as long as it runs, so
   * without this a graceful close waits out its whole grace window on a
   * stream that would happily have ended on request. Combined with the
   * client's own signal, so either end can close the stream.
   */
  shutdownSignal?: AbortSignal;
  /**
   * Whether a request's trace context joins the exchange to the caller's
   * journey; see {@link HttpPluginOptions.traceContext}. Defaults to
   * `"authenticated"`.
   */
  traceContext?: TraceContextMode;
  /**
   * Called when the dispatcher itself synthesises a 401 because a route
   * with `auth: "required"` saw no credential. The plugin uses this to
   * emit `auth:rejected` for the missing-credential case: the shared
   * ingress only emits auth events when the `authenticate` thunk resolves
   * an admit or a reject, and `absent` is neither, so this hook is the one
   * place that case can still surface.
   */
  onAuthAbsent?: (scheme: string, routeId?: string) => void;
  /**
   * Called when a route's webhook-signature gate rejects a request (RC5039
   * out of the body parser). The plugin uses this to emit `auth:rejected`
   * with `scheme: "signature"`, keeping signature failures on the same
   * observability surface as credential failures.
   */
  onSignatureRejected?: (
    reason: HttpWebhookSignatureRejection,
    routeId: string,
  ) => void;
  /**
   * Called when a route's `.authorize()` refuses an authenticated caller
   * for a missing scope. The plugin emits `auth:rejected` with reason
   * `insufficient_scope`, the same event the ops tiers raise for the same
   * refusal, so a scope-gated route is counted like a scope-gated tier.
   */
  onScopeRefused?: (scheme: string, routeId: string) => void;
  /** Where the dispatcher logs. Default `defaultLogger()`. */
  logger?: Logger;
}

/** What the ingress knows about one request beyond the `Request` itself. */
export interface DispatchRequest extends ResourceSite {
  /**
   * Resolves the request's credential through the mount's auth, memoized on
   * the first call, hint included.
   */
  authenticate?: (hint?: AuthHint) => Promise<AuthResult | undefined>;
  /** Claims a streaming slot; `undefined` back means the listener is full. */
  claimStreamingSlot?: () => (() => void) | undefined;
  /** The caller's address as the listener resolved it. */
  peerAddress?: string | undefined;
  /**
   * The method completion events name, when it differs from the request's:
   * a `HEAD` served by running the `GET` is reported as the `HEAD` it was.
   *
   * @internal
   */
  reportAs?: HttpMethod;
  /**
   * The request's URL as the ingress already read it.
   *
   * @internal
   */
  target?: RequestTarget;
}

interface RouteMatch {
  readonly entry: HttpRouteEntry;
  readonly params: Readonly<Record<string, string>>;
}

const NO_PARAMS: Readonly<Record<string, string>> = Object.freeze({});

/**
 * Build the Web-Fetch handler used by both the Bun and Node servers. The
 * dispatcher does not know which server it is talking to -- it only deals in
 * `Request` and `Response`. Pure-ish: state lives in the supplied `registry`,
 * which the plugin owns.
 */
export function createDispatcher(
  opts: DispatcherOptions,
): (req: Request, request: DispatchRequest) => Promise<Response> {
  const log = opts.logger ?? defaultLogger();
  const keysAt = opts.apiKeyAt ?? [];
  const queryKeys = new Set(
    keysAt.filter((at) => at.in === "query").map((at) => at.name),
  );
  const headerKeys = new Set(
    keysAt.filter((at) => at.in === "header").map((at) => at.name),
  );
  // Routes without a parameter, by method and path, kept once matched.
  const literalRoutes = new Map<string, HttpRouteEntry>();
  /** The route that is exactly this path, unless it left the registry since. */
  const literalMatch = (key: string): RouteMatch | null => {
    const entry = literalRoutes.get(key);
    if (entry === undefined) return null;
    if (opts.registry.get(entry.routeId) === entry) {
      return { entry, params: NO_PARAMS };
    }
    literalRoutes.delete(key);
    return null;
  };

  return async function dispatch(
    req: Request,
    request: DispatchRequest,
  ): Promise<Response> {
    const { authenticate, claimStreamingSlot, peerAddress } = request;
    const elapsed = startTimer();
    const target = request.target ?? new RequestTarget(req.url);
    const method = req.method.toUpperCase() as HttpMethod;
    const reported = request.reportAs ?? method;
    const pathname = target.pathname;
    // The ingress-supplied thunk memoizes per request and emits the auth
    // events at its single resolution, so calling it from more than one
    // branch below never verifies twice.
    const resolveAuth = async (
      hint?: AuthHint,
    ): Promise<AuthResult | undefined> => authenticate?.(hint);

    // 1. Match against the user registry. Among the entries whose pattern
    //    matches, the most specific wins whatever the registration order:
    //    literal beats `:param` beats `*rest` (see compareSpecificity).
    const literalKey = `${method} ${pathname}`;
    const literal = literalMatch(literalKey);
    let methodMatch = literal;
    const pathMatchMethods: HttpMethod[] = [];
    // HEAD is answered from GET only when the GET that would answer this
    // path is a framework route or a document route: an application GET
    // handler never runs for HEAD.
    let bestGet: HttpRouteEntry | undefined;
    let onlyRest = true;
    for (const entry of literal === null ? opts.registry.values() : []) {
      const params =
        entry.matcher.matchSegments !== undefined
          ? entry.matcher.matchSegments(target.segments)
          : entry.matcher.match(pathname);
      if (!params) continue;
      if (!pathMatchMethods.includes(entry.method)) {
        pathMatchMethods.push(entry.method);
      }
      if (entry.matcher.rest === undefined) onlyRest = false;
      if (
        entry.method === "GET" &&
        (bestGet === undefined ||
          compareSpecificity(entry.matcher, bestGet.matcher) < 0)
      ) {
        bestGet = entry;
      }
      if (
        entry.method === method &&
        (methodMatch === null ||
          compareSpecificity(entry.matcher, methodMatch.entry.matcher) < 0)
      ) {
        methodMatch = { entry, params };
      }
    }
    const headFromGet =
      bestGet?.registeredBy.kind === "plugin" || bestGet?.document === true;

    // 2. Built-ins answer when no user route claims the path, and before a
    //    route that claims it only through a rest segment, so a site at "/"
    //    never shadows /health, /ready or /openapi.json. Three layers:
    //      a) Public: bypass auth and per-request events (probe-heavy
    //         deployments). Always-200.
    //      b) Auth-aware: run auth without forcing 401. The handler returns
    //         a richer response when admitted, a minimal one otherwise.
    //         Used by /ready under `requireAuth: true` so readiness probes
    //         keep working without a credential.
    //      c) Gated: require admission, 401 otherwise. Used by
    //         /openapi.json under `requireAuth: true`.
    if (literal === null && (pathMatchMethods.length === 0 || onlyRest)) {
      const builtin = await answerBuiltin(
        opts,
        req,
        pathname,
        request,
        resolveAuth,
      );
      if (builtin !== null) return builtin;
    }

    if (!methodMatch && method === "HEAD" && headFromGet) {
      const answer = await dispatch(
        new Request(req.url, {
          method: "GET",
          headers: req.headers,
          signal: req.signal,
        }),
        { ...request, reportAs: "HEAD" },
      );
      await answer.body?.cancel();
      return new Response(null, {
        status: answer.status,
        statusText: answer.statusText,
        headers: answer.headers,
      });
    }

    if (!methodMatch) {
      if (pathMatchMethods.length > 0) {
        if (headFromGet && !pathMatchMethods.includes("HEAD")) {
          pathMatchMethods.push("HEAD");
        }
        const response = jsonResponse(
          { error: errorLabel(405), allowed: pathMatchMethods },
          { status: 405, headers: { Allow: pathMatchMethods.join(", ") } },
        );
        emitCompleted(opts, {
          method: reported,
          path: pathname,
          status: 405,
          durationMs: elapsed(),
        });
        return response;
      }
      const response = jsonResponse(
        { error: errorLabel(404), path: pathname },
        { status: 404 },
      );
      emitCompleted(opts, {
        method: reported,
        path: pathname,
        status: 404,
        durationMs: elapsed(),
      });
      return response;
    }

    const { entry, params } = methodMatch;
    if (literal === null && isLiteralPath(entry.matcher, pathname)) {
      literalRoutes.set(literalKey, entry);
    }
    // A browser loading a page gets its refusals as text, never as JSON.
    const documentRequest = entry.document === true && isDocumentRequest(req);

    // 3. Admission per the mount posture. The mount is the wall: `walled`
    //    demands an admitted credential for every route. On a public mount
    //    (`walled: false`) credentials are never inspected, except for a
    //    route that declares `.authorize()` (`requiresPrincipal`), which
    //    can only make itself stricter, never looser.
    let principal: Principal | undefined;
    // Kept beside the principal rather than re-read from config later: the
    // stream expiry check below re-examines this very credential, and the
    // boundary it applies has to be the one that admitted it.
    let clockToleranceSec = 0;
    let revoked: AbortSignal | undefined;
    let sessionHandle: string | undefined;
    const hint: AuthHint = {
      document: documentRequest,
      routeId: entry.routeId,
    };
    if (opts.walled || entry.requiresPrincipal) {
      const result = await resolveAuth(hint);
      if (!result) {
        // No validator anywhere. Unreachable for `walled` (a wall implies
        // a validator) and for `requiresPrincipal` (refused at bind); kept
        // as a served fallthrough so a future gap fails open loudly in
        // authorize() (RC5012) rather than silently 500ing here.
      } else if (result.kind === "reject") {
        const response =
          result.signIn !== undefined
            ? signInRedirect(result.signIn, result.clearCookie)
            : documentRequest
              ? textRefusal(result.response)
              : result.response;
        emitCompleted(opts, {
          method: reported,
          path: entry.matcher.pattern,
          status: response.status,
          durationMs: elapsed(),
          routeId: entry.routeId,
        });
        return response;
      } else if (result.kind === "absent") {
        safeNotify(() => opts.onAuthAbsent?.(result.scheme, entry.routeId));
        const missing = missingCredentialResponse(result.scheme, request);
        const response =
          result.signIn !== undefined
            ? signInRedirect(result.signIn)
            : documentRequest
              ? textRefusal(missing)
              : missing;
        emitCompleted(opts, {
          method: reported,
          path: entry.matcher.pattern,
          status: response.status,
          durationMs: elapsed(),
          routeId: entry.routeId,
        });
        return response;
      } else {
        principal = result.principal;
        clockToleranceSec = result.clockToleranceSec;
        revoked = result.revoked;
        sessionHandle = result.handle;
      }
    } else if (opts.identifyOptionally) {
      // A missing or refused credential leaves the caller anonymous here, so
      // a sign-in redirect on the result is never followed.
      const result = await resolveAuth(hint);
      if (result?.kind === "admit") {
        principal = result.principal;
        clockToleranceSec = result.clockToleranceSec;
        revoked = result.revoked;
        sessionHandle = result.handle;
      }
    }

    // 4. Parse the body. Failures here are user-input errors (malformed JSON,
    //    body too large, failed signature) -> 4xx; never 5xx. The signature
    //    gate runs inside parseRequestBody, after the maxBodySize checks and
    //    before content-type parsing.
    let parsedBody: unknown;
    let rawBytes: Uint8Array | undefined;
    try {
      const parsed = await parseRequestBody(req, {
        maxBodySize: opts.maxBodySize,
        ...(entry.signature !== undefined
          ? { signature: entry.signature }
          : {}),
        ...(entry.rawBody ? { rawBody: true } : {}),
      });
      parsedBody = parsed.body;
      // Only retain the wire buffer when the route asked for it; holding it
      // unconditionally would pin up to maxBodySize per in-flight request on
      // routes that never opted in.
      rawBytes = entry.rawBody ? parsed.rawBytes : undefined;
    } catch (err) {
      if (isSignatureRejection(err)) {
        // Signature rejections use the same wire shape as the other 401s
        // (missing/invalid credential). No WWW-Authenticate: the mechanism
        // is not an RFC 7235 challenge scheme, matching the apiKey
        // precedent. The bounded reason rides the typed field on the error,
        // never err.message (see .standards/security.md section 10).
        safeNotify(() =>
          opts.onSignatureRejected?.(err.signatureRejection, entry.routeId),
        );
        const response = jsonResponse(
          { error: errorLabel(err.httpStatus), reason: err.signatureRejection },
          { status: err.httpStatus },
        );
        emitCompleted(opts, {
          method: reported,
          path: entry.matcher.pattern,
          status: err.httpStatus,
          durationMs: elapsed(),
          routeId: entry.routeId,
        });
        return response;
      }
      const status = isRoutecraftError(err)
        ? ((err as HttpBodyError).httpStatus ?? 400)
        : 400;
      const message =
        err instanceof Error ? err.message : "request body could not be parsed";
      const response = jsonResponse(
        { error: errorLabel(status), message },
        { status },
      );
      emitCompleted(opts, {
        method: reported,
        path: entry.matcher.pattern,
        status,
        durationMs: elapsed(),
        routeId: entry.routeId,
      });
      return response;
    }

    // 5. Build the headers passed to the runtime handler. The parsed request
    //    envelope (method, path, url) is promoted to its own dotted keys, with
    //    typed nested maps for params and query; the open-ended pass-through
    //    wire headers go into the single `routecraft.http.rawHeaders` map.
    let requestUrl = req.url;
    const queryObject: Record<string, string> = {};
    if (target.hasQuery) {
      const { searchParams } = target.parsed;
      if ([...queryKeys].some((name) => searchParams.has(name))) {
        const withoutKey = new URL(req.url);
        for (const name of queryKeys) withoutKey.searchParams.delete(name);
        requestUrl = withoutKey.href;
      }
      for (const [k, v] of searchParams) {
        if (queryKeys.has(k)) continue;
        queryObject[k] = v;
      }
    }
    if (entry.queryAsBody === true) {
      parsedBody = queryBodyOf(target.parsed.searchParams, queryKeys, params);
    }
    const reqHeaders: Record<string, string> = {};
    req.headers.forEach((value, key) => {
      if (headerKeys.has(key)) return;
      if (key === "cookie" && opts.sessionCookie !== undefined) {
        const kept = withoutCookie(value, opts.sessionCookie);
        if (kept !== null) reqHeaders[key] = kept;
        return;
      }
      reqHeaders[key] = value;
    });
    const cookies = parseCookies(reqHeaders["cookie"] ?? null);

    const handlerHeaders: Record<string, unknown> = {
      "routecraft.http.method": method,
      "routecraft.http.path": entry.matcher.pattern,
      "routecraft.http.url": requestUrl,
      "routecraft.http.params": params,
      "routecraft.http.query": Object.freeze(queryObject),
      "routecraft.http.rawHeaders": Object.freeze(reqHeaders),
      "routecraft.http.cookies": cookies,
    };
    if (sessionHandle !== undefined) {
      handlerHeaders["routecraft.http.session"] = sessionHandle;
    }
    if (entry.rawBody && rawBytes !== undefined) {
      handlerHeaders["routecraft.http.rawBody"] = rawBytes;
    }
    if (principal !== undefined) {
      handlerHeaders[HeadersKeys.AUTH_PRINCIPAL] = principal;
    }
    if (peerAddress !== undefined) {
      handlerHeaders[HeadersKeys.PEER_ADDRESS] = peerAddress;
    }
    const traceparent = req.headers.get("traceparent");
    if (traceparent !== null) {
      // Adopted only from a caller this mount verified, unless it opted
      // out of the rule: see `adoptTraceContext`.
      Object.assign(
        handlerHeaders,
        adoptTraceContext(
          { traceparent, tracestate: req.headers.get("tracestate") },
          { mode: opts.traceContext, authenticated: principal !== undefined },
        ),
      );
    }

    // 6. Run the route and answer how it ended.
    const unauthenticated = await unauthenticatedAnswer(
      opts,
      principal,
      resolveAuth,
      request,
      entry.routeId,
    );
    const origin = {
      routeId: entry.routeId,
      principal,
      credentialCouldHelp: unauthenticated !== undefined,
    };
    /**
     * Cancel a stream nobody will read: it holds its socket or file
     * descriptor until GC finalises it. Cancelling can itself reject (a
     * locked stream throws), and the request is answered already.
     */
    const discard = (body: unknown): void => {
      if (!isReadableStream(body)) return;
      void body.cancel().catch((error: unknown) => {
        log.warn(
          { err: error, routeId: entry.routeId, method, path: pathname },
          "http source: could not cancel the unread body of a run",
        );
      });
    };
    const stream = (plan: StreamPlan): Response => {
      // A stream may stay quiet far longer than the listener's idle
      // reaper allows, and the mount cannot know at bind time which of
      // its routes will stream, so the slot is claimed here, for this
      // request, once the body proves to be one. A listener already at
      // its cap refuses rather than opening a stream it cannot bound.
      const release = claimStreamingSlot?.();
      if (claimStreamingSlot !== undefined && release === undefined) {
        const response = jsonResponse(
          { error: errorLabel(503), reason: "streaming_capacity" },
          { status: 503, headers: { "retry-after": "5" } },
        );
        emitCompleted(opts, {
          method: reported,
          path: entry.matcher.pattern,
          status: 503,
          durationMs: elapsed(),
          routeId: entry.routeId,
        });
        return response;
      }
      // A stream admitted on a credential that expires mid-flight would
      // otherwise keep serving on authority that has lapsed, and this is
      // the first surface where one admission check covers an unbounded
      // window. Closing is the whole remedy: a 401 cannot follow a 200, and
      // an SSE client reconnects by specification, so the reconnect goes
      // through ordinary admission and gets its 401 from the path that
      // already exists. A principal with no `expiresAt` is left alone,
      // because a credential with no expiry granting an unexpiring stream
      // is the operator's choice honoured rather than a gap.
      const expiry = principalExpirySignal(principal, {
        clockToleranceSec,
        onExpired: ({ subject }) => {
          log.info(
            { subject, routeId: entry.routeId, path: pathname },
            "http source: closing stream, the admitted credential has expired",
          );
        },
      });
      const body = streamResponseBody(plan.body, {
        signal: anySignal(
          req.signal,
          opts.shutdownSignal,
          expiry?.signal,
          revoked,
        ),
        preamble: plan.preamble,
        onCleanupError: (error) => {
          log.error(
            { err: error, routeId: entry.routeId, method, path: pathname },
            "http source: streaming route failed to clean up after the response ended",
          );
        },
        onEnd: (error) => {
          release?.();
          expiry?.cancel();
          if (error !== undefined) {
            log.error(
              { err: error, routeId: entry.routeId, method, path: pathname },
              "http source: streaming response body failed after the status line was sent",
            );
          }
          emitCompleted(opts, {
            method: reported,
            path: entry.matcher.pattern,
            status: plan.status,
            durationMs: elapsed(),
            routeId: entry.routeId,
            principal: principal ? { subject: principal.subject } : undefined,
            ...(error !== undefined
              ? {
                  error: {
                    name: error instanceof Error ? error.name : "Error",
                    message:
                      error instanceof Error ? error.message : String(error),
                  },
                }
              : {}),
          });
        },
      });
      return new Response(body, {
        status: plan.status,
        headers: plan.headers,
      });
    };
    try {
      let settlement: RunSettlement;
      if (entry.respond !== undefined) {
        // Refused for every responder, not just one that answers early: which
        // it is cannot be known before calling it. See HttpResponder.
        if (opts.shutdownSignal?.aborted === true) {
          const response = jsonResponse(
            { error: errorLabel(503), reason: "shutting_down" },
            { status: 503, headers: { "retry-after": "5" } },
          );
          emitCompleted(opts, {
            method: reported,
            path: entry.matcher.pattern,
            status: 503,
            durationMs: elapsed(),
            routeId: entry.routeId,
          });
          return response;
        }
        // Started before the responder so the exchange is in-flight for the
        // shutdown drain whether or not the responder waits for it.
        const settled = settlementOf(
          entry.handler(parsedBody, handlerHeaders),
          origin,
        );
        // A run the responder answered never reaches the catch below, so its
        // scope refusal is counted here; a deferred run, or a refusal the
        // responder rethrew, is counted there.
        const countDetachedRefusal = (rethrown?: unknown): void => {
          void settled.then((run) => {
            if (
              run.ending === "refused" &&
              run.error !== rethrown &&
              run.refusal.kind === "insufficient_scope" &&
              principal !== undefined
            ) {
              safeNotify(() =>
                opts.onScopeRefused?.(principal.scheme, entry.routeId),
              );
            }
          });
        };
        // The response is built by the responder, so nothing else will read
        // the run's body.
        const cancelUnreadBody = (): void => {
          void settled.then((run) => {
            if ("exchange" in run) discard(run.exchange.body);
          });
        };
        let descriptor: HttpResponseDescriptor | undefined;
        try {
          descriptor = await entry.respond({
            request: {
              body: parsedBody,
              headers: Object.freeze(reqHeaders),
              cookies,
              params,
              method,
              path: entry.matcher.pattern,
              ...(principal !== undefined ? { principal } : {}),
            },
            settled,
          });
        } catch (error) {
          // The pipeline is already running and cannot be un-started, so the
          // orphaned body still needs releasing before the 500 goes out.
          cancelUnreadBody();
          countDetachedRefusal(error);
          throw error;
        }
        if (descriptor !== undefined) {
          cancelUnreadBody();
          countDetachedRefusal();
          const response = serialiseDescriptor(descriptor);
          emitCompleted(opts, {
            method: reported,
            path: entry.matcher.pattern,
            status: response.status,
            durationMs: elapsed(),
            routeId: entry.routeId,
            principal: principal ? { subject: principal.subject } : undefined,
          });
          return response;
        }
        // Deferred: await the run already in flight, never start a second one,
        // which would process the delivery twice.
        settlement = await settled;
      } else {
        settlement = await settlementOf(
          entry.handler(parsedBody, handlerHeaders),
          origin,
        );
      }
      const answered = resultOf(settlement);
      // A dropped body is nobody's answer, unless the drop named it itself.
      if (
        settlement.ending === "dropped" &&
        settlement.exchange.body !== answered.body
      ) {
        discard(settlement.exchange.body);
      }
      const plan = planStream(answered.body, answered.headers);
      if (plan) return stream(plan);
      discard(answered.body);
      const response = serialiseResponse(answered.body, answered.headers);
      emitCompleted(opts, {
        method: reported,
        path: entry.matcher.pattern,
        status: response.status,
        durationMs: elapsed(),
        routeId: entry.routeId,
        principal: principal ? { subject: principal.subject } : undefined,
      });
      return response;
    } catch (err) {
      const refusalContext = {
        resourceUrl: request.resourceUrl,
        principal,
        unauthenticated,
        onScopeRefused: () => {
          if (principal !== undefined) {
            safeNotify(() =>
              opts.onScopeRefused?.(principal.scheme, entry.routeId),
            );
          }
        },
        document: documentRequest,
      };
      const dispatched =
        entry.answersFor !== undefined ? params[entry.answersFor] : undefined;
      // The dispatched route's answer is this caller's too, as its refusal is.
      const answering = [entry.routeId, dispatched].filter(
        (routeId) => routeId !== undefined,
      );
      const refusal = answering
        .map((routeId) =>
          callerRefusalResponse(err, {
            ...refusalContext,
            routeId,
            ...(routeId === entry.routeId
              ? { queryAsBody: entry.queryAsBody }
              : {}),
          }),
        )
        .find((response) => response !== undefined);
      const prescribed = answering
        .map((routeId) => answerOf(err, routeId))
        .find((answer) => answer !== undefined);
      const own =
        refusal ?? jsonResponse({ error: errorLabel(500) }, { status: 500 });
      const plan = prescribed && prescribedStream(prescribed, own);
      if (plan === undefined) discard(prescribed?.body);
      const refused =
        prescribed === undefined
          ? refusal
          : plan !== undefined
            ? stream(plan)
            : prescribedResponse(prescribed, own);
      if (refused !== undefined) {
        if (refusal === undefined) {
          log.error(
            { err, routeId: entry.routeId, method, path: pathname },
            "http source: route failed with a prescribed answer",
          );
        } else {
          log.debug(
            { err, routeId: entry.routeId, method, path: pathname },
            "http source: route refused the caller",
          );
        }
        // A stream reports itself when it ends.
        if (plan !== undefined) return refused;
        emitCompleted(opts, {
          method: reported,
          path: entry.matcher.pattern,
          status: refused.status,
          durationMs: elapsed(),
          routeId: entry.routeId,
          principal: principal ? { subject: principal.subject } : undefined,
        });
        return refused;
      }
      const framework = entry.registeredBy.kind === "plugin";
      const code = rcCodeOf(err);
      if (framework && code === "RC5059") {
        log.debug(
          { err, routeId: entry.routeId, method, path: pathname },
          "http source: route refused the caller's page query",
        );
        emitCompleted(opts, {
          method: reported,
          path: entry.matcher.pattern,
          status: 400,
          durationMs: elapsed(),
          routeId: entry.routeId,
          principal: principal ? { subject: principal.subject } : undefined,
        });
        return jsonResponse(
          { error: errorLabel(400), message: (err as Error).message },
          { status: 400 },
        );
      }
      log.error(
        { err, routeId: entry.routeId, method, path: pathname },
        entry.respond !== undefined
          ? "http source: respond threw; the pipeline it started keeps running"
          : "http source: route handler threw",
      );
      const response = jsonResponse(
        framework && code !== undefined
          ? { error: errorLabel(500), code }
          : { error: errorLabel(500) },
        { status: 500 },
      );
      emitCompleted(opts, {
        method: reported,
        path: entry.matcher.pattern,
        status: 500,
        durationMs: elapsed(),
        routeId: entry.routeId,
      });
      return response;
    }
  };
}

/**
 * What the door answers a route that needed an identity the request went
 * without, when a credential could have supplied one. Only an
 * optional-identity mount runs a route principal-less after reading a
 * credential: a walled mount or a route-entry `.authorize()` refuses before
 * the route runs, and a mount with no validator reads none. A failed
 * credential gets the rejection the ingress already reported; a missing one
 * gets the 401 and the `auth:rejected` a walled route gives it.
 */
async function unauthenticatedAnswer(
  opts: DispatcherOptions,
  principal: Principal | undefined,
  resolveAuth: () => Promise<AuthResult | undefined>,
  site: ResourceSite,
  routeId: string,
): Promise<(() => Response) | undefined> {
  if (opts.identifyOptionally !== true || principal !== undefined) {
    return undefined;
  }
  const result = await resolveAuth();
  if (result === undefined || result.kind === "admit") return undefined;
  return () => credentialRefusal(opts, result, site, routeId);
}

/**
 * The answer to a credential that failed or was never sent: the rejection
 * the ingress already reported, or the 401 and `auth:rejected` for none.
 */
function credentialRefusal(
  opts: DispatcherOptions,
  result: Exclude<AuthResult, { kind: "admit" }>,
  site: ResourceSite,
  routeId?: string,
): Response {
  if (result.kind === "reject") return result.response.clone();
  safeNotify(() => opts.onAuthAbsent?.(result.scheme, routeId));
  return missingCredentialResponse(result.scheme, site);
}

/**
 * The built-in endpoints' answer for a path, or `null` when none serves it.
 * Public built-ins (and unknown paths) bypass auth entirely: probes must
 * never pay validator work or emit auth events.
 */
async function answerBuiltin(
  opts: DispatcherOptions,
  req: Request,
  pathname: string,
  site: ResourceSite,
  resolveAuth: (hint?: AuthHint) => Promise<AuthResult | undefined>,
): Promise<Response | null> {
  const builtinRes = await opts.builtins(req, pathname);
  if (builtinRes) return builtinRes;

  if (opts.authAwareBuiltins?.paths.has(pathname)) {
    if (req.method !== "GET") {
      return new Response(null, {
        status: 405,
        headers: { Allow: "GET" },
      });
    }
    const result = await resolveAuth({ probe: true });
    const authAwareRes = await opts.authAwareBuiltins.handler(
      req,
      pathname,
      result?.kind === "admit",
    );
    if (authAwareRes) return authAwareRes;
  }

  if (opts.gatedBuiltins?.paths.has(pathname)) {
    const result = await resolveAuth();
    // Built-ins never produce request:completed events regardless of auth
    // outcome. Treat `absent` like `reject`: gated built-ins are by
    // definition `openapi.access: "authenticated"`, so a missing credential
    // is a 401 just like a bad one. The ingress emits `auth:rejected` for
    // `reject` at resolution; `absent` surfaces through `onAuthAbsent`.
    if (result !== undefined && result.kind !== "admit") {
      return credentialRefusal(opts, result, site);
    }
    const gatedRes = await opts.gatedBuiltins.handler(req, pathname);
    if (gatedRes) return gatedRes;
  }
  return null;
}

/**
 * Run a user-facing listener without letting its exceptions reach the
 * request path, mirroring the guard emitCompleted applies to its handler.
 */
function safeNotify(fn: () => void): void {
  try {
    fn();
  } catch {
    // never let listener exceptions propagate into the request path
  }
}

function emitCompleted(
  opts: DispatcherOptions,
  event: Parameters<RequestCompletedHandler>[0],
): void {
  if (opts.onRequestCompleted) {
    try {
      opts.onRequestCompleted(event);
    } catch {
      // never let listener exceptions propagate into the request path
    }
  }
}

/** A streaming body, with the status and headers its response carries. */
interface StreamPlan {
  body: AsyncIterable<unknown> | ReadableStream<Uint8Array>;
  status: number;
  headers: Headers;
  /** The response is an event stream, so it opens with the SSE comment. */
  preamble: boolean;
}

/**
 * Recognise a streaming body and decide the response it heads.
 *
 * Two arms, split on what the route handed back rather than on any option.
 * An `AsyncIterable` is framed as Server-Sent Events, because that is the
 * only thing a sequence of yielded values can mean over HTTP without the
 * route saying more. A `ReadableStream` is already bytes and is passed
 * through untouched, so a route that has its own wire format reaches for
 * that one.
 *
 * Overrides win over both defaults, which is how a caller chooses
 * `application/x-ndjson`. Framing follows the body type, not the content
 * type: an iterable of objects is SSE-framed whatever the header says, and
 * a route wanting different bytes yields strings.
 */
function planStream(
  body: unknown,
  headers: ExchangeHeaders,
): StreamPlan | undefined {
  if (body === null || body === undefined) return undefined;
  const raw = isReadableStream(body);
  if (!raw && !isAsyncIterable(body)) return undefined;

  const hint = readResponseHint(headers);
  if (hint.status !== undefined && NULL_BODY_STATUSES.has(hint.status)) {
    return undefined;
  }
  const responseHeaders = withOverrides(
    raw
      ? { "content-type": hint.contentType ?? "application/octet-stream" }
      : {
          "content-type": hint.contentType ?? SSE_CONTENT_TYPE,
          "cache-control": SSE_CACHE_CONTROL,
        },
    hint.headers,
  );
  return {
    body: body as AsyncIterable<unknown> | ReadableStream<Uint8Array>,
    status: hint.status ?? 200,
    headers: responseHeaders,
    // Conditioned on the content type rather than on the body type, because
    // the comment is only legal in an event stream. A route that named a
    // different format owns its bytes from the first one.
    preamble:
      responseHeaders.get("content-type")?.startsWith("text/event-stream") ===
      true,
  };
}

/**
 * The framework's own response headers with a route's overrides applied.
 *
 * Each overridden name replaces the framework's value outright, matched
 * case-insensitively: HTTP header names are, and object keys are not, so a
 * route spelling an override `Content-Type` used to add a second key beside
 * the framework's own `content-type`, `Headers` joined the two into one
 * nonsensical field, and the streaming arm read the wrong one when deciding
 * whether to open with the SSE comment.
 *
 * Built as `Headers` rather than spread into an object, so an array value is
 * appended entry by entry: `set-cookie` keeps one field per cookie, which
 * the node server writes through `getSetCookie()` and Bun sends as it is,
 * and any other name combines its entries the way HTTP combines repeated
 * fields. An empty array removes the header. Spellings of `set-cookie` are
 * gathered in order, so `set-cookie` and `Set-Cookie` in one override both
 * arrive; any other name keeps its last spelling, since joining two
 * spellings of `content-type` would send a type that is neither.
 */
function withOverrides(
  defaults: Readonly<Record<string, string>>,
  overrides: HttpResponseHeaders | undefined,
): Headers {
  const headers = new Headers(defaults);
  const byName = foldResponseHeaders(new Map(), overrides);
  for (const [name, values] of byName) {
    headers.delete(name);
    for (const value of values) headers.append(name, value);
  }
  return headers;
}

/**
 * Statuses the Fetch specification forbids a body on. Node throws when one
 * carries a body and Bun does not, so the body is dropped here and the two
 * runtimes answer the same way rather than one of them 500ing.
 */
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([101, 204, 205, 304]);

/**
 * Turn a responder's descriptor into a Response. Body serialisation follows
 * the same rules as a pipeline result, so one set of rules governs both
 * paths; the status is taken as given, because choosing it is the whole
 * reason a responder exists, and an absent body sends nothing rather than
 * collapsing to 204.
 *
 * Streaming is deliberately absent. A stream needs the listener's slot
 * accounting and its own expiry handling, both of which belong to the
 * framework's path, so a route that streams does not configure a responder.
 */
function serialiseDescriptor(descriptor: HttpResponseDescriptor): Response {
  const { status, body } = descriptor;
  if (!Number.isInteger(status) || status < 200 || status > 599) {
    // Left to the platform this is a RangeError caught by the 500 arm, which
    // reads as a route failure and names the wrong culprit. An omitted status
    // is worse: `new Response(x, { status: undefined })` is a silent 200, so a
    // sender would read a forgotten field as an acknowledgement.
    throw rcError("RC5003", undefined, {
      message: `http() source: respond returned status ${String(status)}; it must be an integer between 200 and 599, e.g. { status: 202 }.`,
    });
  }
  if (isReadableStream(body) || isAsyncIterable(body)) {
    // Without this the stream falls through to the JSON arm and the caller
    // receives "{}" with a 200, while the stream itself is never read and
    // holds its resource open. Streaming belongs to the framework's own
    // path, which has the listener's slot accounting and the credential
    // expiry handling a stream needs.
    throw rcError("RC5003", undefined, {
      message:
        "http() source: respond returned a streaming body, which it cannot serialise. Omit respond on a route that streams, or return a string, bytes, or a JSON-serialisable value.",
    });
  }
  const { init, contentType } = NULL_BODY_STATUSES.has(status)
    ? { init: null, contentType: undefined }
    : bodyToWire(body);
  return new Response(init, {
    status,
    headers: withOverrides(
      contentType !== undefined ? { "content-type": contentType } : {},
      descriptor.headers,
    ),
  });
}

/**
 * The wire form of a body value: what to hand `Response`, and the content type
 * it implies. Shared by both response paths so the promise that a responder's
 * descriptor serialises by the same rules as a pipeline result is kept by the
 * code rather than by a comment. Status and any route-supplied overrides stay
 * with the caller, which is the only thing the two paths disagree about.
 */
function bodyToWire(body: unknown): {
  init: BodyInit | null;
  contentType: string | undefined;
} {
  if (body === null || body === undefined) {
    return { init: null, contentType: undefined };
  }
  if (typeof body === "string") {
    return { init: body, contentType: "text/plain; charset=utf-8" };
  }
  if (body instanceof Uint8Array) {
    // Uint8Array is a valid BodyInit at runtime, but TS picks the
    // URLSearchParams overload of the union under bun-types/node-types mixing.
    return {
      init: body as unknown as BodyInit,
      contentType: "application/octet-stream",
    };
  }
  if (body instanceof ArrayBuffer) {
    return { init: body, contentType: "application/octet-stream" };
  }
  return {
    init: JSON.stringify(body),
    contentType: "application/json; charset=utf-8",
  };
}

/**
 * Translate the final exchange body + response hint headers into a Response
 * according to the documented convention.
 */
function serialiseResponse(body: unknown, headers: ExchangeHeaders): Response {
  const hint = readResponseHint(headers);

  // A deferred exchange answers 202 with the acknowledgment as its body. HTTP
  // is the one transport with an out-of-band status channel, so the status
  // carries the `Output | Deferred` discrimination and the declared 200
  // body type stays the route's own output. A status on the deferral still
  // wins, because a route that chose one meant it.
  if (isDeferred(body)) {
    return new Response(JSON.stringify(body), {
      status: hint.status ?? 202,
      headers: withOverrides(
        {
          "content-type": hint.contentType ?? "application/json; charset=utf-8",
        },
        hint.headers,
      ),
    });
  }

  // An absent body is 204 unless the route overrode the status; everything
  // else is 200. The content type is the body's own unless the route named
  // one, and an absent body carries none at all.
  const { init, contentType } =
    hint.status !== undefined && NULL_BODY_STATUSES.has(hint.status)
      ? { init: null, contentType: undefined }
      : bodyToWire(body);
  const defaults: Record<string, string> =
    contentType !== undefined
      ? { "content-type": hint.contentType ?? contentType }
      : {};
  return new Response(init, {
    status: hint.status ?? (init === null ? 204 : 200),
    headers:
      hint.headers === undefined
        ? defaults
        : withOverrides(defaults, hint.headers),
  });
}

/**
 * What a run that produced an answer puts on the wire. A refusal and a
 * failure are thrown, to the one place that renders both.
 */
function resultOf(settlement: RunSettlement): {
  body: unknown;
  headers: ExchangeHeaders;
} {
  switch (settlement.ending) {
    case "completed":
    case "dropped":
      return { body: settlement.body, headers: settlement.headers };
    case "deferred":
      return { body: settlement.acknowledgment, headers: settlement.headers };
    case "refused":
    case "failed":
      throw settlement.error;
  }
}

/** The plan for a refusal or a failure whose prescribed body is a stream, or `undefined`. */
function prescribedStream(
  answer: EndingAnswer,
  own: Response,
): StreamPlan | undefined {
  const plan = planStream(answer.body, answer.headers ?? {});
  if (plan === undefined) return undefined;
  own.headers.forEach((value, name) => {
    if (!plan.headers.has(name)) plan.headers.set(name, value);
  });
  const status = readResponseHint(answer.headers ?? {}).status ?? own.status;
  return { ...plan, status };
}

/** The door's own answer with what the ending prescribes laid over it. */
function prescribedResponse(answer: EndingAnswer, own: Response): Response {
  const hint = readResponseHint(answer.headers ?? {});
  const status = hint.status ?? own.status;
  const replaced =
    answer.body === undefined ? undefined : bodyToWire(answer.body);
  const kept: Record<string, string> = {};
  own.headers.forEach((value, name) => (kept[name] = value));
  const headers = withOverrides(
    {
      ...kept,
      ...(replaced?.contentType !== undefined
        ? { "content-type": hint.contentType ?? replaced.contentType }
        : {}),
    },
    hint.headers,
  );
  const init = replaced === undefined ? own.body : replaced.init;
  const empty = NULL_BODY_STATUSES.has(status);
  if (empty) headers.delete("content-type");
  return new Response(empty ? null : init, {
    status,
    headers,
  });
}

function readResponseHint(headers: ExchangeHeaders): HttpResponseHint {
  const status = headers["routecraft.http.response.status"];
  const contentType = headers["routecraft.http.response.contentType"];
  const responseHeaders = headers["routecraft.http.response.headers"];
  return {
    ...(typeof status === "number" ? { status } : {}),
    ...(typeof contentType === "string" ? { contentType } : {}),
    ...(responseHeaders ? { headers: responseHeaders } : {}),
  };
}

/**
 * The redirect a page load without a live session gets: to the provider's
 * sign-in, never cached, clearing a dead cookie when one was presented.
 */
function signInRedirect(location: string, clearCookie?: string): Response {
  return new Response(null, {
    status: 302,
    headers: {
      location,
      "cache-control": "no-store",
      ...(clearCookie !== undefined ? { "set-cookie": clearCookie } : {}),
    },
  });
}

/**
 * The body of a `queryAsBody` route: each query key once, as an array when
 * the query repeats it, then the path parameters over them. A credential
 * carried in the query is no part of it.
 */
function queryBodyOf(
  search: URLSearchParams,
  skip: ReadonlySet<string>,
  params: Readonly<Record<string, string>>,
): Record<string, string | string[]> {
  // fromEntries defines own properties, so `__proto__` reaches the schema as a key.
  const body = Object.fromEntries(
    [...new Set(search.keys())]
      .filter((key) => !skip.has(key))
      .map((key) => {
        const values = search.getAll(key);
        return [key, values.length === 1 ? values[0]! : values];
      }),
  ) as Record<string, string | string[]>;
  return { ...body, ...params };
}
