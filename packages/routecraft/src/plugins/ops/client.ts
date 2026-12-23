/**
 * HTTP client for a running instance's ops server.
 *
 * Spans two surfaces that behave differently and must not be flattened.
 * `/health` never walls, so a probe with no credential works, and it
 * returns MORE when authenticated: per-component `details` are gated by
 * `health.details`. `/ops` answers by tier: 404 when a tier is off, open
 * when `true`, scope-checked when a scope string is configured.
 *
 * So this client presents a credential whenever one is configured, on both
 * surfaces, and degrades when none is. That is a correctness requirement
 * rather than a nicety: unauthenticated, a route component says `degraded`
 * and nothing else; authenticated, it says `degraded` because a breaker is
 * open. The bare status does not answer the question an operator is asking.
 *
 * The `craft` CLI drives one instance from a terminal with it. The client
 * lives in core beside the server it speaks to, so the wire is spoken in one
 * place, and a caller supplies only the words its own reader needs (where the
 * address came from, and what to do when refused).
 */

import type {
  OpsExchangeDetail,
  OpsExchangePage,
} from "../../telemetry/ops-routes.ts";
import type { TelemetryExchangeStatus } from "../../telemetry/exchange-types.ts";
import type { TraceContextCarrier } from "../../trace-context.ts";
import type { DeferralState } from "../../kernel/continuation/types.ts";
import {
  compareRuntimeVersion,
  parseRuntimeVersion,
  type RuntimeVersion,
} from "../../shared/runtime-version.ts";
import type { Duration } from "../../shared/duration.ts";
import { parseDuration } from "../../shared/duration.ts";
import { DOCS_BASE, findErrorMeta } from "../../error.ts";
import {
  MAX_WIRE_ISSUES,
  type WireIssue,
} from "../../pipeline/caller-refusal.ts";
import type {
  HealthComponent,
  HealthReport,
  RouteHealthReport,
  OpsDeferralSummary,
  OpsDispatchOutcome,
  OpsPage,
  OpsRouteDetail,
  OpsRouteFilter,
  OpsRouteSummary,
} from "./types";

/**
 * How long one request may take before the client gives up.
 *
 * A connection the instance accepts and then never answers is otherwise
 * indistinguishable from work in progress, and a caller that hangs with no
 * output is the worst way for a read to fail. The abort lands in the same
 * catch as a refused connection, so it is reported with the address named.
 */
const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * How long the follow-up fetch of an RFC 9728 metadata document may take.
 *
 * Much shorter than the request timeout: the refusal is already decided,
 * and this fetch only enriches the message. A caller must never wait
 * longer to be told no than they would have waited to be told yes.
 */
const DISCOVERY_TIMEOUT_MS = 5_000;

/**
 * The first Bun that refuses to re-send a non-idempotent request when a
 * reused keep-alive socket closes before any response byte arrives.
 *
 * Below it, `fetch` retried the POST on a fresh connection on its own, so a
 * dispatch whose connection dropped mid-flight ran the route TWICE on the
 * instance while this client saw one attempt and one failure. That is the
 * exact outcome the `interrupted` classification exists to prevent, and it
 * happened below the layer that classifies. Node's `fetch` never had the
 * behaviour.
 *
 * Measured rather than read off a changelog: a stand-in server that serves
 * its inventory over keep-alive and drops the reused socket on the dispatch
 * counts two executions on 1.3.11 and one on 1.3.14 and 1.4.2.
 */
const BUN_WITHOUT_DISPATCH_REPLAY: RuntimeVersion = {
  major: 1,
  minor: 3,
  patch: 14,
};

/**
 * Whether this runtime re-sends a dropped non-idempotent request by itself.
 *
 * Read once per process. An unparseable version answers true: the cost of
 * being wrong is a handshake per dispatch, and the cost of the other answer
 * is running somebody's payout route twice.
 *
 * @internal Exported for its own unit test. The connection policy it drives
 *   is not observable on the wire, so this predicate is where the decision
 *   can be checked; that the policy works end to end is proven by the
 *   dropped-socket case in `ops-client-dispatch.bun.test.ts`.
 *
 * @param bunVersion - `null` means "not running on Bun". Deliberately not
 *   `undefined`, which JS default-parameter semantics would replace with
 *   the real version, so a test for the Node path would silently read
 *   Bun's own while the suite runs under Bun.
 */
export function runtimeReplaysDroppedRequests(
  bunVersion: string | null = process.versions["bun"] ?? null,
): boolean {
  if (bunVersion === null) return false;
  const version = parseRuntimeVersion(bunVersion);
  return (
    version === undefined ||
    compareRuntimeVersion(version, BUN_WITHOUT_DISPATCH_REPLAY) < 0
  );
}

/**
 * Methods a runtime may safely re-send, per RFC 9110 section 9.2.2.
 *
 * The set is deliberately the safe methods rather than the full idempotent
 * ones: this decides whether a call may travel on a pooled socket, and
 * being wrong about a `PUT` or `DELETE` this API might grow later costs a
 * duplicate side effect, while being wrong the other way costs a
 * handshake.
 */
const IDEMPOTENT_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function isIdempotentMethod(method: string): boolean {
  return IDEMPOTENT_METHODS.has(method.toUpperCase());
}

/** Why a call did not produce an answer. Each needs a different remedy. */
export type OpsFailureKind =
  /** The instance could not be reached at all; the request never left. */
  | "unreachable"
  /**
   * The request may have reached the instance: the connection was lost
   * after it was sent, or while the answer was being read. Whatever it
   * asked for may have run.
   */
  | "interrupted"
  /** The door refused: no credential, a bad one, or a missing scope. */
  | "refused"
  /** The tier is disabled, or the thing asked for does not exist. */
  | "absent"
  /** The instance answered, and the answer was an error. */
  | "error";

/** A call that did not produce an answer, with what to do about it. */
export class OpsClientError extends Error {
  constructor(
    readonly kind: OpsFailureKind,
    message: string,
    readonly status?: number,
    readonly detail?: unknown,
  ) {
    super(message);
    this.name = "OpsClientError";
  }
}

/** A response body carrying the API's structured refusal or error. */
interface WireError {
  error?: string;
  reason?: string;
  scope?: string;
  scope_mode?: string;
  code?: string;
  message?: string;
  /** An input refusal's schema issues, sanitised and bounded. */
  issues?: WireIssue[];
  /** Issues the body or this client left out of `issues`. */
  truncated?: number;
}

/**
 * The bearer presented on every call: a string, or a function evaluated
 * per request. A rotation reaches a running process only through a function
 * that reads a source that changes (a mounted secret file, a secret manager);
 * a change made outside the process never reaches its `process.env`. A
 * function returning `undefined` presents no credential for that call.
 */
export type OpsBearerToken =
  string | (() => string | undefined | Promise<string | undefined>);

/** What a caller supplies to build a client. */
export interface OpsHttpClientOptions {
  /** The instance's base URL. A trailing slash is tolerated. */
  url: string;
  /** Credential for both surfaces. Absent means every call is unauthenticated. */
  token?: OpsBearerToken;
  /** Per-request deadline. Defaults to 30 seconds. */
  timeout?: Duration;
  /**
   * How the address is named in an error a reader must act on. A wrong
   * pinned address is otherwise indistinguishable from a stopped instance,
   * so the CLI says where it read the address from.
   */
  describeAddress?: () => string;
  /** Sentences appended to a refusal or a transport failure, naming the caller's own remedy. */
  advice?: {
    /** What to do when the door wants a credential and none was presented. */
    missingCredential?: string;
    /** What to do when nothing answered at the address. */
    unreachable?: string;
    /** What to do when the instance took longer than {@link OpsHttpClientOptions.timeout}. */
    timeout?: string;
  };
  /**
   * Override the runtime detection behind the per-dispatch connection.
   *
   * A test seam rather than a knob: the behaviour is a property of the
   * runtime, not of a deployment, so nothing in production should set it.
   * It exists because the alternative is asserting a connection policy by
   * running the suite twice on two Bun builds.
   *
   * @internal
   */
  replaysDroppedRequests?: boolean;
}

export interface OpsHttpClient {
  /** Whether a credential is configured, for rendering the view. */
  readonly authenticated: boolean;
  health(): Promise<HealthReport>;
  ready(): Promise<HealthReport>;
  /** Every route's component, the per-route view the aggregate leaves out. */
  routesHealth(): Promise<RouteHealthReport>;
  routeHealth(id: string): Promise<HealthComponent>;
  indicatorHealth(name: string): Promise<HealthComponent>;
  listRoutes(filter?: OpsRouteFilter): Promise<OpsRouteSummary[]>;
  describeRoute(id: string): Promise<OpsRouteDetail>;
  /**
   * Dispatch an exchange to a route on the instance.
   *
   * @param id - The route id
   * @param body - The exchange body
   * @param trace - The trace context to send, so the dispatched exchange continues the caller's journey; none when omitted
   */
  dispatch(
    id: string,
    body: unknown,
    trace?: TraceContextCarrier,
  ): Promise<OpsDispatchOutcome>;
  /**
   * One page of deferrals, and the cursor for the next when there is one.
   *
   * The page rather than the whole collection, which is the opposite of
   * {@link OpsHttpClient.listRoutes}. A route inventory is bounded by what
   * an author wrote; an instance can hold every exchange it has ever
   * deferred, so walking it would be a request to load an unbounded set
   * into memory to print the first screen of it.
   */
  listDeferrals(
    filter?: OpsDeferralFilter,
  ): Promise<OpsPage<OpsDeferralSummary>>;
  describeDeferral(id: string): Promise<OpsDeferralSummary>;
  /** One page of recorded exchanges, newest first, and the cursor for the next. */
  listExchanges(filter?: OpsExchangeFilter): Promise<OpsExchangePage>;
  /** One exchange with its steps; its latest run when several recorded the id. */
  describeExchange(id: string): Promise<OpsExchangeDetail>;
}

/** What {@link OpsHttpClient.listExchanges} narrows `GET /ops/exchanges` by. */
export interface OpsExchangeFilter {
  /** Only exchanges of this route. */
  route?: string;
  /** Only exchanges in this state. */
  status?: TelemetryExchangeStatus;
  /** Rows in one page. The server bounds it and refuses a larger ask. */
  limit?: number;
  /** The previous page's `nextCursor`, passed back unchanged. */
  after?: string;
}

/** What `GET /ops/deferrals` accepts. */
export interface OpsDeferralFilter {
  /** Waiting by default on the server; `all` asks for both states. */
  state?: DeferralState | "all";
  /** Only deferrals belonging to this route. */
  route?: string;
  /** Rows in one page. The server bounds it and refuses a larger ask. */
  limit?: number;
  /** The previous page's `nextCursor`, passed back unchanged. */
  after?: string;
}

/**
 * localhost, 127.0.0.0/8 and ::1, as `URL.hostname` renders them.
 *
 * The one place a bearer may travel over plain `http:`: the bytes never
 * leave the machine. Every caller that refuses clear-text bearers decides
 * with this predicate so the exception cannot drift between them.
 */
export function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return (
    host === "localhost" || host === "::1" || /^127(?:\.\d{1,3}){3}$/.test(host)
  );
}

/** The URL without its trailing slashes, in one pass: the input is the caller's. */
function withoutTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 47) end -= 1;
  return url.slice(0, end);
}

export function createOpsHttpClient(
  options: OpsHttpClientOptions,
): OpsHttpClient {
  const base = withoutTrailingSlashes(options.url);
  const token = options.token;
  const timeoutMs =
    options.timeout === undefined
      ? DEFAULT_TIMEOUT_MS
      : parseDuration(options.timeout, "timeout");
  const addressBlame = options.describeAddress ?? (() => base);
  const advice = options.advice ?? {};
  const replaysDroppedRequests =
    options.replaysDroppedRequests ?? runtimeReplaysDroppedRequests();

  async function resolveToken(): Promise<string | undefined> {
    if (typeof token !== "function") return token;
    const resolved = await token();
    return resolved === undefined || resolved.length === 0
      ? undefined
      : resolved;
  }

  async function call<T>(
    path: string,
    init: {
      method?: string;
      body?: unknown;
      /**
       * Statuses whose body is an answer rather than an error. The health
       * surface replies 503 with a full report when a component is down, and
       * that is precisely the report an operator is asking for.
       */
      answeredBy?: readonly number[];
      /** Extra request headers, such as the trace context of a dispatch. */
      headers?: Readonly<Record<string, string>>;
    } = {},
  ): Promise<T> {
    const headers: Record<string, string> = { ...init.headers };
    const bearer = await resolveToken();
    if (bearer !== undefined) headers["authorization"] = `Bearer ${bearer}`;
    if (init.body !== undefined) {
      headers["content-type"] = "application/json";
    }

    const method = init.method ?? "GET";
    let response: Response;
    try {
      response = await fetch(`${base}${path}`, {
        method,
        headers,
        signal: AbortSignal.timeout(timeoutMs),
        // Bun cuts a request after five quiet minutes of its own accord;
        // the deadline above is the only one here.
        ...({ timeout: false } as RequestInit),
        // Derived from the method rather than declared per call, so the
        // next non-idempotent call added here is protected on arrival
        // instead of inheriting the hazard by forgetting a flag.
        // `connection: close` does not work here: fetch treats it as a
        // forbidden header name, drops it silently, and retries anyway.
        ...(replaysDroppedRequests && !isIdempotentMethod(method)
          ? { keepalive: false }
          : {}),
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      });
    } catch (error: unknown) {
      throw classifyTransportFailure(error, addressBlame(), "request");
    }

    // Inside its own guard: an abort part-way through the body is the same
    // class of failure as one during the request, and leaving it outside
    // turned a timeout into an unhandled rejection with a stack trace.
    let text: string;
    try {
      text = await response.text();
    } catch (error: unknown) {
      throw classifyTransportFailure(error, addressBlame(), "response");
    }
    const parsed: unknown = text.length === 0 ? undefined : parseJson(text);

    if (response.ok || (init.answeredBy?.includes(response.status) ?? false)) {
      // A 200 from something that is not this API (a wrong port, a proxy's
      // error page) would otherwise be cast to the caller's type and crash
      // in the renderer rather than here, where the address can be named.
      if (
        parsed === null ||
        typeof parsed !== "object" ||
        Array.isArray(parsed)
      ) {
        throw new OpsClientError(
          "error",
          `The instance at ${addressBlame()} answered ${String(response.status)} with a body this client does not recognise. Check that the address is a routecraft ops server.`,
          response.status,
        );
      }
      return parsed as T;
    }

    // A body that is not JSON still carries the reason on the error path: a
    // proxy's plain-text refusal names the thing that refused.
    const wire = sanitizeWire(
      parsed === null || typeof parsed !== "object"
        ? { ...textAsWireError(text) }
        : (parsed as Record<string, unknown>),
    );
    if (response.status === 401 || response.status === 403) {
      const challenge = parseBearerChallenge(
        response.headers.get("www-authenticate"),
      );
      const discovery = await fetchDiscovery(challenge.resourceMetadata, base);
      throw new OpsClientError(
        "refused",
        refusalMessage(
          response.status,
          wire,
          bearer !== undefined,
          challenge,
          discovery,
        ),
        response.status,
        wire,
      );
    }
    if (response.status === 404) {
      throw new OpsClientError(
        "absent",
        wire.message ?? "not found",
        404,
        wire,
      );
    }
    throw new OpsClientError(
      "error",
      wire.message ??
        (wire.issues !== undefined
          ? `The instance refused the payload: ${renderIssues(wire.issues, wire.truncated)}.`
          : describeWireError(wire, response.status)),
      response.status,
      wire,
    );
  }

  /**
   * Render the door's own refusal rather than a summary of it. A missing
   * scope and a missing credential need opposite actions, and the server
   * already distinguishes them on the wire.
   *
   * When the challenge carried an RFC 9728 `resource_metadata` hint and the
   * document resolved, the refusal also says who issues acceptable tokens
   * and which scopes the surface understands. One message path for every
   * refusal: the discovery lines append to the existing text, they never
   * replace it.
   */
  function refusalMessage(
    status: number,
    wire: WireError,
    presented: boolean,
    challenge: BearerChallenge,
    discovery: Discovery | undefined,
  ): string {
    const lines: string[] = [];
    if (status === 403 && wire.reason === "insufficient_scope") {
      lines.push(
        wire.scope_mode === "any"
          ? `Refused: the credential carries none of the scopes "${
              wire.scope ?? "(unnamed)"
            }", any one of which would do. The identity is valid and the credential is not, so this needs a token carrying one of them rather than signing in again.`
          : `Refused: the credential does not carry the scope "${
              wire.scope ?? challenge.scope ?? "(unnamed)"
            }". The identity is valid and the credential is not, so this needs a token carrying that scope rather than signing in again.`,
      );
    } else if (status === 403 && wire.reason === "insufficient_permissions") {
      lines.push(
        "Refused: the route's policy does not admit this identity with the claims its credential carries (roles, subject, actor or delegation). Retrying with the same credential will not change this; if access has been granted since it was issued, a refreshed token carrying the new claims can.",
      );
    } else if (!presented) {
      lines.push(
        `Refused: this surface requires a credential and none was presented.${
          advice.missingCredential === undefined
            ? ""
            : ` ${advice.missingCredential}`
        }`,
      );
    } else {
      lines.push(
        `Refused: the instance rejected the credential${
          wire.reason === undefined ? "" : ` (${wire.reason})`
        }.`,
      );
    }
    if (discovery !== undefined) {
      lines.push(
        discovery.issuers !== undefined && discovery.issuers.length > 0
          ? `Tokens are issued by ${discovery.issuers.join(", ")}.`
          : "The instance advertises no authorization server, so discovery cannot say who issues. Ask whoever operates the instance how to obtain a credential.",
      );
      if (discovery.scopes !== undefined && discovery.scopes.length > 0) {
        lines.push(
          `Scopes this surface understands: ${discovery.scopes.join(", ")}.`,
        );
      }
    }
    return lines.join("\n");
  }

  /**
   * Tell a request that never left from one the instance may have received.
   *
   * They need opposite reactions. "Could not reach it, start one" invites a
   * retry, which for a dispatch means running a possibly non-idempotent
   * route a second time while the first is still going. So a failure is
   * `unreachable` only when the connection provably never opened; a
   * connection lost after that, a timeout, or a failure while reading the
   * answer all mean the request may have run.
   */
  function classifyTransportFailure(
    error: unknown,
    address: string,
    phase: "request" | "response",
  ): OpsClientError {
    const aborted =
      error instanceof Error &&
      (error.name === "TimeoutError" || error.name === "AbortError");
    if (aborted) {
      return new OpsClientError(
        "error",
        `The instance at ${address} accepted the request but did not answer within ${String(timeoutMs / 1000)}s. Any work it started is still running there, so do not simply re-run this.${
          advice.timeout === undefined ? "" : `\n${advice.timeout}`
        }`,
      );
    }
    if (phase === "request" && neverConnected(error)) {
      return new OpsClientError(
        "unreachable",
        `Could not reach a running instance at ${address}: ${messageOf(error)}${
          advice.unreachable === undefined ? "" : `\n${advice.unreachable}`
        }`,
      );
    }
    return new OpsClientError(
      "interrupted",
      `The instance at ${address} may have received the request, but the connection was lost before it answered: ${messageOf(error)}. Any work it started may still be running there, so do not simply re-run this.`,
    );
  }

  // The health surface answers 503 with a complete report when something is
  // down. Treating that as a failure would blank the output at the one moment
  // the command exists for.
  const DOWN_IS_AN_ANSWER = { answeredBy: [503] } as const;

  return {
    authenticated: token !== undefined,

    health: () => call<HealthReport>("/health", DOWN_IS_AN_ANSWER),
    ready: () => call<HealthReport>("/health/ready", DOWN_IS_AN_ANSWER),
    routesHealth: () => call<RouteHealthReport>("/health/routes"),
    routeHealth: (id: string) =>
      call<HealthComponent>(
        `/health/routes/${encodeURIComponent(id)}`,
        DOWN_IS_AN_ANSWER,
      ),
    indicatorHealth: (name: string) =>
      call<HealthComponent>(
        `/health/indicators/${encodeURIComponent(name)}`,
        DOWN_IS_AN_ANSWER,
      ),

    /**
     * Walk the whole collection rather than showing page one and stopping.
     *
     * The envelope's contract is that a present cursor means there is more,
     * and a client that ignores it silently reports a partial inventory as
     * a complete one. The cursor is replayed under the same filter it was
     * minted with, which is the only way the server will honour it.
     */
    async listRoutes(filter: OpsRouteFilter = {}): Promise<OpsRouteSummary[]> {
      // Serialised here, the one place that knows the wire, so no caller has
      // to spell a filter name as a string the compiler does not own.
      const query: Record<string, string> = {
        ...(filter.dispatchable !== undefined
          ? { dispatchable: String(filter.dispatchable) }
          : {}),
        ...(filter.id !== undefined ? { id: filter.id } : {}),
        ...(filter.source !== undefined ? { source: filter.source } : {}),
      };
      const items: OpsRouteSummary[] = [];
      const seen = new Set<string>();
      let cursor: string | undefined;
      do {
        const params = new URLSearchParams(query);
        if (cursor !== undefined) params.set("after", cursor);
        const suffix = params.toString();
        const page = await call<OpsPage<OpsRouteSummary>>(
          `/ops/routes${suffix.length > 0 ? `?${suffix}` : ""}`,
        );
        items.push(...page.items);
        cursor = page.nextCursor;
        // The loop trusts the instance to advance, and this client talks to
        // instances it did not build: a repeated cursor would page forever and
        // grow `items` without bound. Refusing beats hanging, and beats
        // silently returning a listing with the same rows in it many times.
        if (cursor !== undefined && !seen.add(cursor)) {
          throw new OpsClientError(
            "error",
            "The instance repeated a pagination cursor, so the route listing cannot be completed. This is a fault in the instance rather than in the request.",
          );
        }
      } while (cursor !== undefined);
      return items;
    },

    describeRoute: (id: string) =>
      call<OpsRouteDetail>(`/ops/routes/${encodeURIComponent(id)}`),

    listDeferrals(filter: OpsDeferralFilter = {}) {
      const params = new URLSearchParams({
        ...(filter.state !== undefined ? { state: filter.state } : {}),
        ...(filter.route !== undefined ? { route: filter.route } : {}),
        ...(filter.limit !== undefined ? { limit: String(filter.limit) } : {}),
        ...(filter.after !== undefined ? { after: filter.after } : {}),
      });
      const suffix = params.toString();
      return call<OpsPage<OpsDeferralSummary>>(
        `/ops/deferrals${suffix.length > 0 ? `?${suffix}` : ""}`,
      );
    },

    describeDeferral: (id: string) =>
      call<OpsDeferralSummary>(`/ops/deferrals/${encodeURIComponent(id)}`),

    listExchanges(filter: OpsExchangeFilter = {}) {
      const params = new URLSearchParams({
        ...(filter.route !== undefined ? { route: filter.route } : {}),
        ...(filter.status !== undefined ? { status: filter.status } : {}),
        ...(filter.limit !== undefined ? { limit: String(filter.limit) } : {}),
        ...(filter.after !== undefined ? { after: filter.after } : {}),
      });
      const suffix = params.toString();
      return call<OpsExchangePage>(
        `/ops/exchanges${suffix.length > 0 ? `?${suffix}` : ""}`,
      );
    },

    describeExchange: (id: string) =>
      call<OpsExchangeDetail>(`/ops/exchanges/${encodeURIComponent(id)}`),

    dispatch: (id: string, body: unknown, trace?: TraceContextCarrier) =>
      call<OpsDispatchOutcome>(
        `/ops/routes/${encodeURIComponent(id)}/exchanges`,
        {
          method: "POST",
          body,
          ...(trace !== undefined ? { headers: { ...trace } } : {}),
        },
      ),
  };
}

/** What a refusal's `WWW-Authenticate` header said, reduced to what is used. */
interface BearerChallenge {
  scope?: string;
  resourceMetadata?: string;
}

/**
 * Read the RFC 6750 challenge parameters off a refusal.
 *
 * Quoted `key="value"` pairs only, which is what every routecraft surface
 * emits and what RFC 9728 prescribes for `resource_metadata`. A header
 * that is absent, not a Bearer challenge, or otherwise unparseable yields
 * an empty result rather than an error: the challenge only enriches a
 * refusal that already stands on its own.
 */
function parseBearerChallenge(header: string | null): BearerChallenge {
  if (header === null || !/^\s*bearer[\s,]/i.test(header)) return {};
  const result: BearerChallenge = {};
  for (const match of header.matchAll(/([a-z_]+)\s*=\s*"([^"]*)"/gi)) {
    const key = match[1]!.toLowerCase();
    if (key === "scope") result.scope = match[2]!;
    if (key === "resource_metadata") result.resourceMetadata = match[2]!;
  }
  return result;
}

/** What the RFC 9728 document said, reduced to what a refusal can report. */
interface Discovery {
  issuers?: string[];
  scopes?: string[];
}

/**
 * Follow a challenge's `resource_metadata` hint.
 *
 * Best-effort by design: the hint names the instance's own document, but a
 * proxy can strip it, the fetch can time out, and a non-routecraft server
 * can answer nonsense. Every failure resolves to `undefined` so the
 * refusal degrades to what the status line already proves, never to a
 * second error about the enrichment.
 *
 * The hint is followed only to the origin the caller addressed
 * (RFC 9728 section 3.3): a `WWW-Authenticate` header is unvalidated
 * input, and a refusing server that could point this process anywhere
 * would hold an SSRF primitive aimed from the caller's network.
 * Redirects are refused for the same reason: a 302 on the first hop
 * would carry the fetch past the origin check.
 */
async function fetchDiscovery(
  url: string | undefined,
  base: string,
): Promise<Discovery | undefined> {
  if (url === undefined) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return undefined;
  }
  try {
    if (parsed.origin !== new URL(base).origin) return undefined;
  } catch {
    return undefined;
  }
  try {
    const response = await fetch(url, {
      redirect: "error",
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    });
    if (!response.ok) return undefined;
    const doc = (await response.json()) as {
      authorization_servers?: unknown;
      scopes_supported?: unknown;
    };
    const strings = (value: unknown): string[] | undefined =>
      Array.isArray(value) && value.every((entry) => typeof entry === "string")
        ? (value as string[]).map(printable)
        : undefined;
    const issuers = strings(doc.authorization_servers);
    const scopes = strings(doc.scopes_supported);
    return {
      ...(issuers !== undefined ? { issuers } : {}),
      ...(scopes !== undefined ? { scopes } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * Strip control characters from a server-supplied string before it reaches
 * a terminal or a log, so a hostile document cannot smuggle ANSI escapes or
 * fake extra lines into the refusal message. Bounded too: an issuer is a
 * URL, not a page.
 */
function printable(value: string): string {
  // eslint-disable-next-line no-control-regex -- removing control chars is the point
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").slice(0, 256);
}

/**
 * Parse a response body, or `undefined` when it is not JSON.
 *
 * Wrapping unparseable text in an object would let it through the
 * success guard, which only checks that the body is an object: a proxy
 * answering 200 with an HTML error page would then be handed to the caller
 * as a page whose `items` is missing, and the crash would land in the
 * renderer rather than here, where the address can be named.
 */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Describe an error body that carries no message.
 *
 * The framework's error code belongs to a bounded, documented vocabulary and
 * is safe to show, so it is shown: without it a route that refused the
 * caller's own credential (`RC5038`) is indistinguishable from one that
 * crashed, and the operator is told only that the instance answered 500.
 */
function describeWireError(wire: WireError, status: number): string {
  const answered = `The instance answered ${String(status)}`;
  if (wire.error === undefined && wire.code === undefined)
    return `${answered}.`;
  const parts = [wire.error, wire.code].filter(
    (part): part is string => part !== undefined,
  );
  return `${answered}: ${parts.join(" ")}. See ${docsFor(wire.code)} for what the code means.`;
}

/**
 * The documentation the code's own metadata points at, which is anchored at
 * the code rather than the top of a long page. The reader was handed a code,
 * so they have already done the part a search box would help with.
 *
 * A code this process has never registered falls back to the index. That is
 * the normal case for an ecosystem code, because the client runs wherever
 * the reader is and the instance is what imported the package that defines
 * it. Deriving the anchor from the string instead would produce a confident
 * link into the core page for a code documented somewhere else entirely.
 */
function docsFor(code: string | undefined): string {
  if (code === undefined) return DOCS_BASE;
  return findErrorMeta(code)?.docs ?? DOCS_BASE;
}

/** A non-JSON error body, carried as the reason so it still reaches the reader. */
function textAsWireError(text: string): WireError {
  const message = text.trim();
  return message.length > 0 ? { message } : {};
}

/**
 * Strip and bound every string the wire supplied before it reaches an error
 * message. The body came from whatever answered at the address, which may
 * be a proxy or a stranger, and an error message reaches terminals and logs.
 */
function sanitizeWire(wire: Readonly<Record<string, unknown>>): WireError {
  const out: WireError = {};
  for (const key of [
    "error",
    "reason",
    "scope",
    "scope_mode",
    "code",
    "message",
  ] as const) {
    const value = wire[key];
    if (typeof value === "string") out[key] = printable(value);
  }
  const raw = wire["issues"];
  if (Array.isArray(raw) && raw.length > 0) {
    out.issues = raw.slice(0, MAX_WIRE_ISSUES).map(sanitizeIssue);
    const truncated = wire["truncated"];
    const omitted =
      raw.length -
      out.issues.length +
      (typeof truncated === "number" && Number.isInteger(truncated)
        ? Math.max(0, truncated)
        : 0);
    if (omitted > 0) out.truncated = omitted;
  }
  return out;
}

/** How many issues reach an error message before it says how many more. */
const MAX_RENDERED_ISSUES = 5;

function sanitizeIssue(issue: unknown): WireIssue {
  const { path, message } = (issue ?? {}) as {
    path?: unknown;
    message?: unknown;
  };
  return {
    ...(typeof path === "string" ? { path: printable(path) } : {}),
    message: typeof message === "string" ? printable(message) : "invalid",
  };
}

/**
 * Render an input refusal's issues as `path: message; ...`, bounded, since
 * a payload with a thousand bad array items would otherwise produce a
 * thousand-line error message.
 */
function renderIssues(issues: readonly WireIssue[], truncated = 0): string {
  const rendered = issues
    .slice(0, MAX_RENDERED_ISSUES)
    .map((issue) =>
      issue.path !== undefined
        ? `${issue.path}: ${issue.message}`
        : issue.message,
    );
  const more = issues.length - rendered.length + truncated;
  return more > 0
    ? `${rendered.join("; ")}; and ${String(more)} more`
    : rendered.join("; ");
}

/**
 * The codes a runtime raises when no connection was ever established, so
 * nothing was sent: refused, no route to the host, or a name that did not
 * resolve. Node reports them on the cause of `fetch failed`, Bun on the
 * error itself under its own names. Anything else is treated as possibly
 * delivered, which is the safe reading for a request that may run work.
 *
 * `ETIMEDOUT` is deliberately absent: Node raises it for a connect that
 * never completed and for a socket that went quiet after the request was
 * written, and the code alone cannot tell the two apart. undici's own
 * connect timeout has its own code and is listed.
 */
const NEVER_CONNECTED = new Set([
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EADDRNOTAVAIL",
  "UND_ERR_CONNECT_TIMEOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EAI_NONAME",
  "EAI_FAIL",
  "ConnectionRefused",
  "FailedToOpenSocket",
  "DNSException",
]);

function neverConnected(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== undefined; depth += 1) {
    if (typeof current !== "object" || current === null) return false;
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && NEVER_CONNECTED.has(code)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** A thrown value's message; non-Error throws (a `ResolveMessage`) still carry one. */
function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "object" && error !== null && "message" in error
    ? String((error as { message: unknown }).message)
    : String(error);
}
