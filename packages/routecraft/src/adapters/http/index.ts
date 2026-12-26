import type { Enricher } from "../../operations/enrich.ts";
import type { Source } from "../../operations/from";
import { tagAdapter, factoryArgs } from "../shared/factory-tag";
import { rejectStaleOptions } from "../../shared/stale-options.ts";
import { rcError } from "../../error.ts";
import { compilePathMatcher } from "../../plugins/http/path-matcher.ts";
import { HttpEnricherAdapter } from "./enricher";
import { HttpSourceAdapter } from "./source";
import type {
  HttpClientOptions,
  HttpRequestBody,
  HttpResult,
  HttpServerOptions,
} from "./types";

/**
 * Discriminator for the overloaded factory: a source uses `path` while the
 * destination uses `url`. Internal helper kept private so callers always go
 * through the typed overloads.
 */
function isSourceOptions(
  options: HttpServerOptions | HttpClientOptions<unknown>,
): options is HttpServerOptions {
  return (
    typeof (options as HttpServerOptions).path === "string" &&
    (options as HttpClientOptions<unknown>).url === undefined
  );
}

/**
 * Create an HTTP source. Use with `.from(...)`. Requires `http: {...}` to be
 * configured on the context (typically via `defineProject({ http: {...} })`)
 * so the plugin owns the port and the global auth check.
 *
 * @example
 * ```typescript
 * .from(http({ path: "/orders/:id", method: "GET" }))
 * .from(http({ path: "/health", method: "GET", auth: "skip" }))
 * ```
 *
 * @experimental
 */
export function http(options: HttpServerOptions): Source<HttpRequestBody>;
/**
 * Create an HTTP client enricher (a pull-in). Use with `.enrich()`, `.to()`
 * (the result replaces the body), or `.tap()` (fire-and-forget). Supports
 * dynamic url, headers, query, and body from the exchange.
 *
 * The client shape is selected by key presence (`url`), and the operation
 * keyword enforces the category: `.from(http({ url }))` fails to compile
 * because the client has no `subscribe`.
 *
 * `responseBody: "bytes"` does NOT change this signature's result type. Name
 * the body yourself: `http<In, Uint8Array>({ url, responseBody: "bytes" })`.
 * An option value that selects the adapter's type is what Option Law 2
 * forbids, and the two ways of getting it here both fail: a bytes overload
 * with one type parameter is skipped by the two-argument form the examples
 * and templates use, which is then told its body is `Out` while the runtime
 * hands back bytes, and overloads narrow enough to refuse that also refuse
 * any options object whose mode is not a literal.
 *
 * @param options - method, url (string or (exchange) => string), optional headers, query, body, timeout, throwOnHttpError, traceContext, maxBodySize, redirect, responseBody
 * @returns An Enricher whose fetch returns { status, headers, body, url }
 *
 * @example
 * ```typescript
 * .to(http({ url: 'https://api.example.com/ingest', method: 'POST', body: (ex) => ex.body }))
 * .enrich(http({ url: (ex) => `https://api.example.com/users/${ex.body.userId}` }), only((r) => r.body, 'user'))
 * .enrich(http({ url: (ex) => ex.body.mediaUrl, responseBody: 'bytes' }), only((r) => r.body, 'media'))
 * ```
 */
export function http<T = unknown, R = unknown>(
  options: HttpClientOptions<T>,
): Enricher<T, HttpResult<R>>;
export function http(
  options: HttpServerOptions | HttpClientOptions<unknown>,
): Source<HttpRequestBody> | Enricher<unknown, HttpResult<unknown>> {
  rejectStaleOptions(options, "http");
  if (isSourceOptions(options)) {
    const adapter = new HttpSourceAdapter(options);
    return tagAdapter(adapter, http, factoryArgs(options));
  }
  const adapter = new HttpEnricherAdapter<unknown, unknown>(options);
  return tagAdapter(adapter, http, factoryArgs(options));
}

/**
 * An `http()` source whose route runs another route on the caller's behalf,
 * named by the path parameter `answersFor`: the door answers that route's
 * caller refusals as this route's own. Only the ops dispatch route uses it.
 *
 * @internal
 */
export function dispatchingHttpSource(
  options: HttpServerOptions,
  answersFor: string,
): Source<HttpRequestBody> {
  rejectStaleOptions(options, "http");
  if (!compilePathMatcher(options.path).paramNames.includes(answersFor)) {
    throw rcError("RC5003", undefined, {
      message: `http() source: answersFor "${answersFor}" names no :${answersFor} segment of "${options.path}".`,
    });
  }
  const adapter = new HttpSourceAdapter(options, answersFor);
  return tagAdapter(adapter, http, factoryArgs(options));
}

// Re-export adapter classes and types for the public API surface.
export { isRedirect, HTTP_REDIRECT_STATUSES } from "./redirect";
export { HttpEnricherAdapter } from "./enricher";
export { HttpSourceAdapter } from "./source";
export type {
  HttpMethod,
  HttpRedirectMode,
  HttpRequestPayload,
  HttpResponder,
  HttpRespondContext,
  HttpRespondRequest,
  HttpResponseBodyMode,
  HttpResponseDescriptor,
  HttpResponseDocs,
  HttpResponseHeaders,
  QueryParams,
  HttpClientOptions,
  HttpResult,
  HttpServerOptions,
  HttpPluginOptions,
  HttpRequestBody,
  HttpResponseHint,
  HttpAuth,
  HttpConfig,
  ApiKeyAuthOptions,
  HttpBuiltinsOptions,
  HttpBuiltinOptions,
  HttpOpenApiBuiltinOptions,
  HttpOpenApiInfo,
  HttpWebhookSignatureOptions,
  HttpWebhookSignatureScheme,
} from "./types";
