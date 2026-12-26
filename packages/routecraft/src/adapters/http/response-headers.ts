import type { ExchangeHeaders } from "../../exchange.ts";
import { rcError } from "../../error.ts";
import type { HttpResponseHeaders } from "./types.ts";

/** What {@link httpResponse} sets on an HTTP answer. */
export interface HttpResponseOptions {
  /** An integer between 200 and 599. */
  readonly status?: number;
  /** Extra response headers; an array sends one field per entry. */
  readonly headers?: HttpResponseHeaders;
  readonly contentType?: string;
}

/**
 * The exchange headers an `http()` route answers with. They fit wherever
 * headers do: `.header()` for a route's result, and the `headers` of any
 * `outcome` ending. Another door ignores them.
 *
 * @example
 * ```ts
 * .header(httpResponse({ status: 201 }))
 *
 * .error(() =>
 *   outcome.refuse("The store is closed.", {
 *     kind: "unavailable",
 *     headers: httpResponse({ headers: { "retry-after": "60" } }),
 *   }),
 * )
 * ```
 *
 * @throws RC5003 when `status` is not an integer between 200 and 599
 */
export function httpResponse(options: HttpResponseOptions): ExchangeHeaders {
  const { status, headers, contentType } = options;
  if (
    status !== undefined &&
    (!Number.isInteger(status) || status < 200 || status > 599)
  ) {
    throw rcError("RC5003", undefined, {
      message: `httpResponse() was given status ${String(status)}; it must be an integer between 200 and 599, e.g. httpResponse({ status: 201 }).`,
    });
  }
  return {
    ...(status !== undefined
      ? { "routecraft.http.response.status": status }
      : {}),
    ...(headers !== undefined
      ? { "routecraft.http.response.headers": headers }
      : {}),
    ...(contentType !== undefined
      ? { "routecraft.http.response.contentType": contentType }
      : {}),
  };
}
