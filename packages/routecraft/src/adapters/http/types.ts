import type { Duration } from "../../shared/duration.ts";
import type { TraceContextMode } from "../../trace-context.ts";
import type { Exchange } from "../../exchange";
import type { RunSettlement } from "../../pipeline/settlement.ts";
import type {
  OAuthValidatorAuthOptions,
  Principal,
  ValidatorAuthOptions,
} from "../../principal";
import type { HttpOpenApiInfo } from "../../plugins/http/openapi";
import type { AnyOfAuthOptions } from "../../plugins/http/any-of.ts";
import type { SessionAuthOptions } from "../../plugins/http/session.ts";
import type {
  HttpWebhookSignatureOptions,
  HttpWebhookSignatureScheme,
} from "../../plugins/http/webhook-signature";

export type {
  HttpOpenApiInfo,
  HttpWebhookSignatureOptions,
  HttpWebhookSignatureScheme,
};

/** HTTP request methods supported by both the destination and the source. */
export type HttpMethod =
  "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS";

/** Query string values accepted by the destination's `query` option. */
export type QueryParams = Record<string, string | number | boolean>;

// --------------------------------------------------------------------------
// Destination (client side). Option type named per the Server/Client
// convention for two-sided adapters.
// --------------------------------------------------------------------------

/**
 * What the client does when the server answers with a 3xx. Mirrors the
 * platform `RequestInit.redirect` values, and nothing more: the option
 * reports what happened and hands control back to the route.
 *
 * - `"follow"` (the default): the runtime follows the chain and the result
 *   describes the final response.
 * - `"manual"`: the 3xx itself is returned, `Location` readable in
 *   {@link HttpResult.headers}, so a route that validated the URL it asked
 *   for can re-run that rule on the next hop instead of having the adapter
 *   walk somewhere the route never approved. Such a 3xx does not trip
 *   `throwOnHttpError`, because it is the outcome the route asked for;
 *   every other non-2xx still does, `304` included, since a cache answer is
 *   not a hop.
 * - `"error"`: the request fails rather than following.
 */
export type HttpRedirectMode = "follow" | "manual" | "error";

/**
 * What the client accepts as a request body.
 *
 * Deliberately not `unknown`: a union containing `unknown` collapses to
 * `unknown`, which took the contextual parameter type off the callback form of
 * {@link HttpClientOptions.body} and made every call site annotate its own
 * exchange by hand. Anything a `fetch` body can be is here, plus the plain
 * values the client serialises to JSON for you.
 *
 * `object` is deliberately broad. Narrowing it to `Record<string, unknown>`
 * would make a callback's return type checked, but it also refuses an
 * interface-typed body, which is the ordinary case: an `interface` has no
 * implicit index signature where an otherwise identical `type` alias does, so
 * the two spellings of the same shape would stop behaving alike. It refuses
 * arrays, class instances and Maps too, all of which the client serialises
 * correctly, and
 * `object & { call?: never }` refuses a plain object literal because the
 * intersection triggers excess-property checking. So the value arm admits
 * functions and a callback's return goes unchecked; the contextual parameter
 * type it exists for still works.
 *
 * `undefined` is a member rather than only the property being optional,
 * because the callback form has to be able to decide per exchange that there
 * is no body to send (`body: (ex) => ex.body.attachment ?? undefined`). The
 * client sends none for it, as it always has.
 */
export type HttpRequestPayload =
  | string
  | number
  | boolean
  | null
  | undefined
  | object
  | Uint8Array
  | ArrayBuffer
  | URLSearchParams
  | FormData;

/**
 * How the client hands the response body to the route.
 *
 * - `"text"` (the default): decoded as UTF-8, then parsed as JSON when the
 *   response says it is JSON. What every route got before this option existed.
 * - `"bytes"`: the body is a `Uint8Array` of exactly what arrived, with no
 *   decoding and no JSON parsing. Required for anything that is not text,
 *   because UTF-8 decoding is lossy in one direction: an invalid sequence
 *   becomes U+FFFD and the original bytes cannot be recovered.
 *
 * Chosen explicitly rather than sniffed from the content type, which would
 * silently change the body type of an existing route that happens to receive
 * `application/octet-stream` and reads it as a string today.
 */
export type HttpResponseBodyMode = "text" | "bytes";

/**
 * Options of an `http()` client. The `url`, `headers`, `query` and `body`
 * callbacks receive a plain `Exchange`, also when written inline in a route:
 * the adapter is built before the builder sees it, so a plugin's facet
 * (`ex.auth`, `ex.<namespace>`) is not on their type. Read plugin state
 * there through the plugin's exported helper, `principalOf(exchange)` for
 * the principal.
 */
export interface HttpClientOptions<T = unknown> {
  method?: HttpMethod;
  url: string | ((exchange: Exchange<T>) => string);
  headers?:
    | Record<string, string>
    | ((exchange: Exchange<T>) => Record<string, string>);
  query?: QueryParams | ((exchange: Exchange<T>) => QueryParams);
  body?: HttpRequestPayload | ((exchange: Exchange<T>) => HttpRequestPayload);
  /** Abandon the request after this long. No deadline when unset. */
  timeout?: Duration;
  throwOnHttpError?: boolean;
  /**
   * Send the exchange's W3C trace context (`traceparent`, `tracestate`) so
   * the service called continues the journey: an OpenTelemetry service
   * parents its spans under this one, and a Routecraft service keeps the
   * correlation id and records this exchange as the cause. On by default:
   * a server that does not participate ignores both headers. They carry the
   * exchange id and the correlation id, which the engine minted or the
   * application chose (a source, `.correlate()`), so a call to a third party
   * that must not see them sets `false`, or the config sets
   * `traceContext: { outbound: false }` for every call that does not say. A
   * `traceparent` the route sets in `headers` wins, and then neither header
   * is added. `false` sends nothing.
   */
  traceContext?: boolean;
  /**
   * Maximum response body size in bytes. Defaults to 10 MB, the same name
   * and the same number as the http plugin's inbound cap, so one concept
   * means one thing on both sides of the framework.
   *
   * A declared `Content-Length` above the cap is refused before a byte is
   * read; otherwise the body streams and is abandoned the moment the count
   * crosses the ceiling, which bounds what an oversized response can cost
   * the process rather than only what it hands the route. Exceeding it
   * fails the exchange with `RC5061`: a truncated body would hand the
   * route half a document and let it parse as though it were whole.
   *
   * `Infinity` is the named way to opt out entirely. Zero and negatives are
   * refused rather than read as "no limit", so an options object built
   * programmatically cannot arrive at unbounded by accident.
   */
  maxBodySize?: number;
  /**
   * What to do with a 3xx response. Defaults to `"follow"`, the platform
   * default and the behaviour of every existing route. See
   * {@link HttpRedirectMode}.
   */
  redirect?: HttpRedirectMode;
  /**
   * How to hand the response body to the route. Defaults to `"text"`, which
   * is what every route did before this option existed.
   *
   * Use `"bytes"` for anything that is not text. The default decodes the
   * response as UTF-8, and that is lossy in one direction: a JPEG's leading
   * `ff d8 ff e0` is not valid UTF-8, so each byte becomes U+FFFD and
   * re-encodes as three bytes. The corruption is silent and asymmetric,
   * which is what makes it dangerous: an Ogg page header is ASCII, so a
   * voice note survives while an image beside it does not.
   *
   * `maxBodySize` and `timeout` apply unchanged; the cap counts bytes as
   * they arrive on both modes.
   *
   * @see {@link HttpResponseBodyMode}
   */
  responseBody?: HttpResponseBodyMode;
}

export type HttpResult<T = string | unknown> = {
  status: number;
  headers: Record<string, string>;
  body: T;
  url: string;
};

// --------------------------------------------------------------------------
// Source + plugin
// --------------------------------------------------------------------------

/**
 * API-key auth options accepted by the http plugin. Mirrors the validator
 * shape used by `jwt()` / `jwks()` so the plugin's `auth` slot remains a
 * single uniform surface.
 *
 * `keys` is the static-allowlist shortcut: any caller presenting one of the
 * listed keys is admitted with a synthetic `Principal { kind: "custom",
 * scheme: "apiKey", subject: "<key fingerprint>" }`. Use `verify` instead
 * when a key needs to resolve to a per-user identity (database lookup).
 *
 * @experimental
 */
export interface ApiKeyAuthOptions {
  /** Discriminator: this is API-key auth, not bearer. */
  readonly kind: "apiKey";
  /** Where to look for the key. Defaults to `"header"`. */
  in?: "header" | "query";
  /**
   * Header (or query) parameter name. Defaults to `"x-api-key"` for header
   * lookups and `"api_key"` for query lookups.
   */
  name?: string;
  /** Static allowlist of accepted keys. Mutually exclusive with `verify`. */
  keys?: readonly string[];
  /**
   * Scopes granted to a caller admitted by the static `keys` allowlist.
   *
   * Every listed key carries the same scopes, because a flat allowlist has
   * no place to hang per-key authority; when different callers need
   * different scopes, `verify` returns a principal per key and this field
   * is not the tool. Without it a static key mints a principal carrying no
   * scopes at all, which any scope check refuses.
   *
   * Refused alongside `verify` with `RC5003` rather than ignored: a verifier
   * returns the principal itself, so the scopes belong on what it returns and
   * a second place to declare them could only disagree with it.
   */
  scopes?: readonly string[];
  /**
   * Custom verifier. Receives the raw key and returns a {@link Principal}
   * (admit) or `null` (reject). Throwing is also a rejection.
   */
  verify?: (key: string) => Principal | null | Promise<Principal | null>;
}

/**
 * Reserved future shape so adding OAuth 2.1 as a follow-up is non-breaking.
 * Today it serves only as a sentinel in the discriminated union.
 *
 * @internal
 */
export interface OAuthAuthOptionsReserved {
  readonly kind: "oauth";
}

/**
 * Auth strategy accepted at the plugin level:
 *
 * - {@link ValidatorAuthOptions} / {@link OAuthValidatorAuthOptions}:
 *   anything that exposes a `validator(token) -> Principal` -- typically the
 *   result of `jwt(...)` or `jwks(...)`. Activated by the presence of
 *   `Authorization: Bearer <token>`.
 * - {@link ApiKeyAuthOptions}: header or query API key. Discriminated by
 *   `kind: "apiKey"`.
 * - {@link SessionAuthOptions}: a browser session cookie resolved by the
 *   sign-in plugin that issued it (`session({...})`).
 * - {@link AnyOfAuthOptions}: several of the above on one mount
 *   (`anyOf(...)`), the first credential present deciding.
 * - {@link OAuthAuthOptionsReserved}: placeholder for the upcoming OAuth
 *   2.1 server flow (`kind: "oauth"`). Not implementable in v1.
 */
export type HttpAuth =
  | ValidatorAuthOptions
  | OAuthValidatorAuthOptions
  | ApiKeyAuthOptions
  | SessionAuthOptions
  | AnyOfAuthOptions
  | OAuthAuthOptionsReserved;

/** Event toggles for the http plugin. */
export interface HttpPluginEventOptions {
  /**
   * Emit `plugin:http:request:completed` after every response. Built-in
   * endpoints (`/health`, `/ready`, `/openapi.json`) never produce this
   * event regardless of the flag. Defaults to `true`.
   */
  perRequest?: boolean;
}

/**
 * Configuration for `defineProject({ http: {...} })`. Materialised into a
 * plugin via the registered config applier; users rarely import this type
 * directly.
 *
 * @experimental
 */
export interface HttpPluginOptions {
  /**
   * Single-mount shorthand: named entry from `CraftConfig.servers` for the
   * implicit `default` mount at `"/"`. Defaults to `"default"`. Mutually
   * exclusive with `mounts`, where each mount names its own server; the top
   * level of this options object is the mount definition when there is only
   * one, exactly as mcp and ops options are theirs.
   */
  server?: string;
  /**
   * Single-mount shorthand: auth for the implicit `default` mount at `"/"`.
   * Mutually exclusive with `mounts`. The mount is the wall: with a
   * validator in scope every route on it requires a valid credential; the
   * only route-level escalation is `.authorize()`. Omit (with a
   * server-level `servers.<name>.auth`) to inherit the server validator,
   * or pass `false` for a surface with no wall.
   */
  auth?: HttpAuth | false;
  /**
   * Named path-scoped surfaces, each a complete self-description: path,
   * server, auth. Mutually exclusive with the top-level `server` and `auth`
   * shorthand.
   *
   * ```ts
   * http: {
   *   mounts: {
   *     api:     { path: "/api" },           // servers.default, inherits its wall
   *     admin:   { path: "/admin", server: "internal" },
   *     default: { path: "/", auth: false }, // public catch-all
   *   },
   * }
   * ```
   *
   * Routes select a mount with `http({ mount: "api", path: "/orders" })`;
   * an omitted `mount` resolves only to a mount literally named `default`.
   */
  mounts?: Record<string, HttpMountDefinition>;
  /**
   * Maximum request body size in bytes. Requests exceeding this cap return
   * 413 Content Too Large. Defaults to 10 MB, the same number as the
   * `http()` client's response cap.
   *
   * Must be a positive integer. Unlike the client option of the same name,
   * `Infinity` is refused: an inbound request comes from a stranger and is
   * held in memory as it is read, so an unbounded cap here
   * means one request can exhaust the process, which is what this option
   * exists to prevent. The default for every mount; a mount's own
   * `maxBodySize` wins.
   */
  maxBodySize?: number;
  /** Event emission toggles. */
  events?: HttpPluginEventOptions;
  /**
   * Whether a request's W3C trace context (`traceparent`, `tracestate`)
   * joins the exchange to the caller's journey. `"authenticated"` (the
   * default) adopts it only from a request whose credential the mount
   * verified; `"always"` from any caller, for a mount whose callers are all
   * trusted; `"never"` starts a new chain for every request. The default
   * for every mount; a mount's own `traceContext` wins.
   */
  traceContext?: TraceContextMode;
  /**
   * Built-in endpoint configuration. See {@link HttpBuiltinsOptions}.
   * Built-ins serve from the mount named `default` when its path is `"/"`;
   * with no such mount they are disabled.
   */
  builtins?: HttpBuiltinsOptions;
}

/**
 * One path-scoped surface under {@link HttpPluginOptions.mounts}. Each mount
 * describes itself completely: which listener it sits on and which validator
 * applies. There is no plugin-level default to override.
 *
 * The mount decides authentication for every route on it:
 * - `auth` unset inherits the server validator (`servers.<name>.auth`) as
 *   a wall when one is configured, else the mount is open.
 * - `auth` set is the mount's own wall, replacing the server's validator.
 * - `auth: false` removes the wall: requests are served without credentials
 *   being demanded, and the inherited validator stays reachable, so a route
 *   that declares `.authorize()` still pulls verification through it.
 *   Identity demands can only tighten a public mount, never the reverse.
 */
export interface HttpMountDefinition {
  /** Path prefix this mount owns. `"/"` is the catch-all fallback. */
  path: string;
  /** Named entry from `CraftConfig.servers`. Defaults to `"default"`. */
  server?: string;
  auth?: HttpAuth | false;
  /** This mount's inbound trace-context rule; see {@link HttpPluginOptions.traceContext}. */
  traceContext?: TraceContextMode;
  /**
   * This mount's request body cap in bytes; see
   * {@link HttpPluginOptions.maxBodySize}, which it replaces for this mount
   * alone. For the one surface that takes large bodies (an upload path),
   * so raising it there leaves every other mount at the plugin's cap.
   */
  maxBodySize?: number;
}

/**
 * Configuration for the built-in endpoints (`/health`, `/ready`,
 * `/openapi.json`). Each entry takes the {@link HttpBuiltinOptions}
 * shape; openapi additionally accepts an `info` block to populate the
 * OpenAPI document's `info` object. The meaning of `requireAuth` varies
 * per endpoint as documented on {@link HttpBuiltinOptions}.
 *
 * @experimental
 */
export interface HttpBuiltinsOptions {
  health?: HttpBuiltinOptions;
  ready?: HttpBuiltinOptions;
  openapi?: HttpOpenApiBuiltinOptions;
}

/**
 * Configuration for `/openapi.json` specifically. Extends the uniform
 * {@link HttpBuiltinOptions} shape with `info`, the OpenAPI `info` block
 * (`title`, `version`, `description`, `contact`, `license`). When omitted,
 * `title` and `version` auto-detect from the host project's `package.json`;
 * see {@link HttpOpenApiInfo} for the security rationale on which fields
 * are auto-pulled and which are opt-in.
 *
 * @experimental
 */
export interface HttpOpenApiBuiltinOptions extends HttpBuiltinOptions {
  info?: HttpOpenApiInfo;
}

/**
 * Uniform config shape for every built-in endpoint. Inspired by Spring
 * Boot Actuator's `management.endpoint.<name>.enabled` plus
 * `management.endpoint.health.show-details`, but compressed to a single
 * boolean for the auth gate.
 *
 * What `requireAuth` controls, per endpoint:
 *
 * | Endpoint | `requireAuth: false` | `requireAuth: true` |
 * | --- | --- | --- |
 * | `/health` | n/a (response is `{ status: "ok" }`, nothing to gate) | n/a |
 * | `/ready` | always `{ status: "ready", routes }` | anon: `{ status: "ready" }`; authed: `{ status: "ready", routes }`. Always 200 (k8s probes keep working). |
 * | `/openapi.json` | doc to anyone | 401 to anon; doc to authed |
 *
 * Defaults differ per endpoint based on security best practice:
 *
 * - `health`:  `{ enabled: true }` (k8s liveness must be open; `requireAuth` is a no-op)
 * - `ready`:   `{ enabled: true, requireAuth: true }` (gates the `routes` count)
 * - `openapi`: `{ enabled: true, requireAuth: false }` (matches the
 *   Stripe / GitHub / Twilio / OpenAI convention of publishing the
 *   schema publicly)
 *
 * `requireAuth` has no effect when no global `auth` is configured: there
 * is nothing to authenticate against, so the response collapses to the
 * `requireAuth: false` shape.
 *
 * @experimental
 */
export interface HttpBuiltinOptions {
  /** Whether the endpoint is reachable. Default: `true`. When `false` the path returns 404. */
  enabled?: boolean;
  /** Whether seeing the endpoint's full response requires authentication. See the table above for per-endpoint behaviour. */
  requireAuth?: boolean;
}

/**
 * Back-compat alias. Older code wrote `CraftConfig["http"]: HttpConfig`
 * where `HttpConfig` was a placeholder `Record<string, unknown>`. The
 * placeholder is gone; `HttpConfig` now resolves to the real plugin
 * options shape so the slot continues to type-check.
 */
export type HttpConfig = HttpPluginOptions;

/**
 * Extra response headers a route or a responder adds, by name.
 *
 * A name is matched case-insensitively and replaces the framework's own
 * header of that name; an empty array removes it. An array value sends one
 * field per entry, which is what `set-cookie` needs to set or clear several
 * cookies in one response; for any other name the entries are combined into
 * one comma-separated field, as HTTP combines repeated fields. Spellings of
 * `set-cookie` that differ only in case (`set-cookie`, `Set-Cookie`) all
 * arrive, in order; for any other name the last spelling wins, as it did
 * before arrays were accepted.
 */
export type HttpResponseHeaders = Readonly<
  Record<string, string | readonly string[]>
>;

/**
 * What a {@link HttpResponder} returns to send an answer of its own, described
 * rather than constructed. The dispatcher serialises it exactly as it serialises a
 * pipeline result, so one place owns the wire format.
 *
 * A `body` of `undefined` sends no body at all, which is what a bare
 * acknowledgement wants: `{ status: 202 }`.
 */
export interface HttpResponseDescriptor {
  /** Status code to send. Required: a responder exists to choose it. */
  status: number;
  /** Extra response headers; see {@link HttpResponseHeaders}. */
  headers?: HttpResponseHeaders;
  /**
   * Response body. Serialised by the same rules as a pipeline result
   * (string, `Uint8Array`, `ArrayBuffer`, else JSON). Omit for an empty body.
   * Streaming is not available here; a route that streams has no responder.
   */
  body?: unknown;
}

/**
 * What the request looked like by the time every gate had passed. The same
 * values the route receives, never the `Request` itself: its body has already
 * been read to parse and to verify the signature, so it cannot be read again.
 */
export interface HttpRespondRequest {
  /** Parsed request body, by the same content-type rules the route sees. */
  body: HttpRequestBody;
  /**
   * Raw request headers, lower-cased, so `authorization` arrives verbatim
   * wherever the caller sent one. The one exception: on a mount whose auth
   * reads a `session()` cookie, that cookie is left out of `cookie`. A responder that logs or
   * echoes this map leaks the bearer; read `principal` for identity instead.
   */
  headers: Readonly<Record<string, string>>;
  /**
   * The request's cookies by name, as the route reads them on
   * `routecraft.http.cookies`. A session cookie is a credential: a responder
   * that logs or echoes this map leaks it, as it would leak `headers`. On a
   * mount whose auth reads a `session()` cookie, that cookie is left out of
   * this map and of `headers.cookie`.
   */
  cookies: Readonly<Record<string, string>>;
  /** Resolved path parameters. */
  params: Readonly<Record<string, string>>;
  /** Request method. */
  method: HttpMethod;
  /** Matched route pattern. */
  path: string;
  /** The admitted principal, where the mount or the route demanded one. */
  principal?: Principal;
}

/** Everything a {@link HttpResponder} is given. */
export interface HttpRespondContext {
  /** The request, as the route sees it. */
  request: HttpRespondRequest;
  /**
   * How the run ends. It is already running: awaiting this answers with the
   * ending in hand, which is what the framework does when no responder is
   * configured, and returning without touching it answers now and leaves the
   * run detached.
   *
   * It never rejects. Read `ending` to tell a result from a drop, a
   * deferral, a refusal or a failure, and return `undefined` for the ones
   * the framework should answer.
   */
  settled: Promise<RunSettlement>;
}

/**
 * Decides when the caller is answered, and with what.
 *
 * Called once per request, after every gate has passed (method and path
 * match, body limit, body parse, signature verification, and the mount's
 * credential check where it has one) and after the pipeline has been
 * started. Rejections are unaffected: a bad signature is still a 401 and the
 * responder never runs.
 *
 * The response is sent when the function returns, so the function decides
 * whether the caller waits:
 *
 * A descriptor is sent as soon as it is returned. Returning `undefined`
 * defers to the pipeline instead: the dispatcher waits for `settled` and
 * answers with its result, exactly as when the option is absent. So one
 * responder can decide per request.
 *
 * ```ts
 * // Acknowledge a webhook, then process. `settled` is never touched.
 * respond: () => ({ status: 202 })
 *
 * // Choose the answer of a result; the framework answers every other ending.
 * respond: async ({ settled }) => {
 *   const run = await settled;
 *   return run.ending === "completed"
 *     ? { status: 200, body: run.body }
 *     : undefined;
 * }
 *
 * // Answer a status ping at once; let a real delivery take the normal path.
 * respond: ({ request }) =>
 *   isPing(request.body) ? { status: 202 } : undefined
 * ```
 *
 * Omitting the option entirely keeps the framework's own behaviour, which is
 * to await the pipeline and serialise its result. That path also carries
 * streaming and the deferral acknowledgement; a responder carries neither,
 * so a route that streams does not configure one.
 */
export type HttpResponder = (
  ctx: HttpRespondContext,
) =>
  | HttpResponseDescriptor
  | undefined
  | Promise<HttpResponseDescriptor | undefined>;

/** Server-side options accepted by `http({...})` when used with `.from(...)`. */
export interface HttpServerOptions {
  /**
   * Path pattern with `:param` segments and, as the LAST segment only, one
   * `*name` rest segment that matches zero or more remaining segments:
   * `"/files/*rest"` matches `/files`, `/files/a`, `/files/a/b`. The rest
   * value reaches the route decoded, segments joined by `/`, on
   * `routecraft.http.params.<name>` (`params.rest` here). A `*` anywhere
   * else, inside a name, or two of them: `RC5003`. Trailing slashes are
   * normalised away.
   *
   * When several routes on a mount match a request, the most specific one
   * answers, whatever the registration order: segment by segment a literal
   * beats a `:param`, which beats a rest segment. Two routes with the same
   * method and the same shape (`/orders/:id` beside `/orders/:orderId`) are
   * refused with `RC5003`.
   */
  path: string;
  /** HTTP method to accept. Defaults to `"GET"`. */
  method?: HttpMethod;
  /**
   * Named mount under `http.mounts` this route belongs to. The mount, not
   * the route, decides authentication: a mount with an effective validator
   * is a wall (every route 401s without a valid token), a mount with
   * `auth: false` is public. The one route-level escalation is
   * `.authorize()`, which forces credential verification even on a public
   * mount; there is no route-level way to weaken a mount's posture.
   *
   * `path` is relative to the mount's prefix (a route `"/orders/:id"` on a
   * mount at `"/api"` serves `/api/orders/:id`).
   *
   * When omitted, the route resolves only to a mount literally named
   * `"default"`; if the plugin declares mounts and none is named
   * `default`, omitting `mount` fails loudly at subscribe rather than
   * silently landing a route on the wrong surface.
   */
  mount?: string;
  /**
   * Attach the exact wire bytes of the request body to the exchange as
   * `routecraft.http.rawBody` (a `Uint8Array`). Needed to verify webhook
   * signatures manually: providers sign the raw bytes, and re-serialising
   * the parsed body is not byte-faithful. Defaults to `false`.
   *
   * Opt-in because of retention and exposure, not cost: the bytes already
   * exist in memory during parsing, but attaching them pins a buffer of up
   * to `maxBodySize` for the exchange lifetime and surfaces raw payload
   * bytes to anything that logs or serialises the exchange headers.
   */
  rawBody?: boolean;
  /**
   * Hand the route its query string and path parameters as the body, so
   * one `.input({ body })` schema validates a `GET` the same way it
   * validates the arguments another source of the route delivers, such as
   * an MCP tool call. A key the query repeats arrives as an array of its
   * values, a key given once as its one value, and a path parameter wins
   * over a query key of the same name. Every value is a string: the schema
   * coerces what it needs as numbers or booleans.
   *
   * Only on a method without a body (`GET`, `HEAD`, `DELETE`, `OPTIONS`);
   * any other method throws `RC5003` at construction. The query and the
   * parameters stay on `routecraft.http.query` and `routecraft.http.params`
   * as well. Defaults to `false`.
   */
  queryAsBody?: boolean;
  /**
   * Answers to document in `/openapi.json`, by status (`"201"`) or status
   * class (`"4XX"`). The document already lists what the route's own
   * definition says it can answer; an `.error()` handler and a responder are
   * functions, so what they decide is written here. An entry replaces the
   * derived one with the same key. It documents only: nothing is enforced.
   *
   * @example
   * ```ts
   * http({
   *   path: "/orders",
   *   method: "POST",
   *   responses: { "409": { description: "The order already exists" } },
   * })
   * ```
   */
  responses?: HttpResponseDocs;
  /**
   * Declarative webhook-signature verification. When set, the plugin
   * verifies the raw request bytes against the configured header before
   * any route step runs; a missing, invalid, or expired signature returns
   * 401 and emits `auth:rejected` with `scheme: "signature"`. Independent
   * of the mount's bearer wall; place webhook routes whose only credential
   * is the signature itself on a public mount (`auth: false`).
   *
   * Only valid on body-bearing methods; configuring it on `GET`, `HEAD`,
   * `DELETE`, or `OPTIONS` throws RC5003 at construction. For providers
   * whose scheme is not built in, use `rawBody: true` and verify in a
   * route step instead. See {@link HttpWebhookSignatureOptions}.
   */
  signature?: HttpWebhookSignatureOptions;
  /**
   * Decide when the caller is answered, and with what. Omit it and the
   * framework awaits the pipeline and serialises its result, which is what
   * every route did before this option existed.
   *
   * The webhook form is the reason it exists:
   *
   * ```ts
   * respond: () => ({ status: 202 })
   * ```
   *
   * That answers `202` the moment the gates pass and leaves the pipeline
   * running detached. Bird, Stripe and Svix all treat a slow response as a
   * failed delivery and redeliver, and the Standard Webhooks specification
   * says to acknowledge before processing, so a webhook whose work takes tens
   * of seconds cannot answer with its result.
   *
   * What a responder costs, all of it load-bearing:
   *
   * - **A refusal only reaches the sender if it happens before the answer.**
   *   `.authorize()` runs inside the pipeline, so on a responder that answers
   *   early a denial stops the work without the caller being able to tell it
   *   from acceptance. A route that must be able to refuse its caller does
   *   not answer early.
   * - **A detached failure has nowhere to go but the error channel.** It
   *   reaches the route's `.error()` handler and the ordinary error events
   *   (`route:error`, `context:error`, `route:exchange:failed`), and nothing
   *   else, because the response has already gone. Give such a route an
   *   `.error()` handler.
   * - **Answering early removes the backpressure the caller's wait provided.**
   *   `.throttle()` and `.concurrency()` before `.from()` still apply, but
   *   their defaults (`mode: "queue"` with no `maxQueue`, `mode: "delay"`)
   *   cap how many run at once while the wait line grows without limit, and
   *   every queued exchange pins its parsed body. Under the redelivery burst
   *   this exists for, that is unbounded heap. Bound admission instead, with
   *   `.concurrency({ maxQueue })` or `mode: "reject"`.
   * - **A responder cannot stream and cannot carry a deferral.** Both live
   *   on the framework's own path, so a route that streams omits the option.
   *   An exchange body that turns out to be a stream is cancelled once the
   *   pipeline finishes, since nothing will read it and it may hold a socket
   *   or a file descriptor.
   * - **`/openapi.json` advertises only the rejection codes** for a route with
   *   a responder, because the document cannot know what a function returns.
   *   Name the others in `responses`.
   * - **Two combinations are refused outright** (`RC5003`, at subscribe): a
   *   responder alongside `.batch()`, because a buffered message is not
   *   in-flight work and an answer would outlive the delivery; and, at
   *   request time, a responder once shutdown has begun, which answers `503`
   *   with `retry-after` so the sender redelivers to the next instance.
   *   Both refuse a responder that would have awaited the pipeline too, since
   *   nothing can tell the two apart before calling it.
   *
   * A detached run is still the route's in-flight work, so a graceful
   * shutdown waits for it within the context's drain deadline.
   *
   * @see {@link HttpResponder}
   */
  respond?: HttpResponder;
}

/**
 * Inbound HTTP message produced by the http source. Reaches the route
 * handler as the `body`. The parsed shape depends on `Content-Type`:
 *
 * - `application/json` -> parsed object.
 * - `text/*` -> string.
 * - `application/x-www-form-urlencoded` -> object built from URLSearchParams.
 * - `multipart/form-data` -> `FormData` (with `File` entries for uploads).
 * - other / no body -> `Uint8Array` (possibly empty).
 *
 * The route is free to swap the body in a `.transform(...)` step; the
 * dispatcher only reads the post-pipeline body for the response.
 *
 * Typed as `unknown` on purpose: the concrete runtime shape is only known
 * from the request's `Content-Type` (parsed object for JSON, `string` for
 * text, plain object for url-encoded form, `FormData` for multipart, or
 * `Uint8Array` for anything else). Route steps narrow it, typically via an
 * `.input()` schema. A union including `unknown` would collapse to `unknown`
 * anyway, so the alias states the honest contract and keeps the per-type
 * mapping in this doc comment.
 */
export type HttpRequestBody = unknown;

/** Documented answers by status (`"201"`) or status class (`"4XX"`). */
export type HttpResponseDocs = Readonly<
  Record<string, { readonly description: string }>
>;

/**
 * Hint shape for influencing the response. Populated by writing the matching
 * headers on the exchange somewhere in the pipeline; the dispatcher reads
 * them when building the response object.
 */
export interface HttpResponseHint {
  status?: number;
  contentType?: string;
  headers?: HttpResponseHeaders;
}

// --------------------------------------------------------------------------
// Header keys registry augmentation
// --------------------------------------------------------------------------

// See .standards/type-safety-and-schemas.md#module-augmentation for why this
// targets the package specifier and not a relative path.
declare module "@routecraft/routecraft" {
  interface RoutecraftHeaders {
    /** Request method as received from the client. */
    "routecraft.http.method"?: HttpMethod;
    /** Matched route pattern (e.g. `/orders/:id`). */
    "routecraft.http.path"?: string;
    /** Raw URL the client sent (path + query). */
    "routecraft.http.url"?: string;
    /** Resolved path parameters keyed by name. */
    "routecraft.http.params"?: Readonly<Record<string, string>>;
    /** Query string parameters as a flat object. Repeated keys keep the last value. */
    "routecraft.http.query"?: Readonly<Record<string, string>>;
    /**
     * Raw request headers as a flat lower-cased map. This is the open-ended,
     * pass-through wire-header remainder (mirrors `routecraft.mail.rawHeaders`);
     * the parsed request envelope (method, path, query, params) is promoted to
     * its own keys above. On a mount whose auth reads a `session()` cookie,
     * that cookie is left out of the `cookie` entry.
     */
    "routecraft.http.rawHeaders"?: Readonly<Record<string, string>>;
    /**
     * The request's cookies by name, parsed from its `Cookie` header: each
     * pair split on its first `=`, names and values trimmed, values exactly
     * as sent (not percent-decoded or unquoted). A name sent twice keeps its
     * first value, which browsers order most specific path first. Empty when
     * the request carries no cookie. A name the request did not send reads
     * as `undefined`, never as an inherited property. On a mount whose auth
     * reads a `session()` cookie, that cookie is left out.
     */
    "routecraft.http.cookies"?: Readonly<Record<string, string>>;
    /**
     * The non-secret handle of the session that admitted the caller, when
     * the provider's `resolve` returned one. Absent otherwise.
     */
    "routecraft.http.session"?: string;
    /**
     * Exact wire bytes of the request body. Only present when the route
     * opted in via `http({ rawBody: true })`; empty-body requests carry an
     * empty array. Use for manual webhook-signature verification or any
     * consumer that needs byte-faithful input.
     */
    "routecraft.http.rawBody"?: Uint8Array;
    /** Override the response status code. */
    "routecraft.http.response.status"?: number;
    /** Override the response Content-Type. */
    "routecraft.http.response.contentType"?: string;
    /**
     * Extra response headers merged into the final Response; an array sends
     * one field per entry, as several `set-cookie` need. See
     * {@link HttpResponseHeaders}.
     */
    "routecraft.http.response.headers"?: HttpResponseHeaders;
  }
}
