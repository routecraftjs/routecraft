import { isRoutecraftError } from "../../brand";
import { rcError, type RCCode, type RoutecraftError } from "../../error";
import { isBun } from "../../shared/runtime-env.ts";
import { declaredLengthOver } from "./max-body-size.ts";
import type { RefusalStatus } from "./response.ts";
import {
  verifyWebhookSignature,
  type HttpWebhookSignatureOptions,
  type HttpWebhookSignatureRejection,
} from "./webhook-signature";

export interface ParsedRequestBody {
  /** The parsed body in its post-parse shape. `undefined` for methods without a body. */
  body: unknown;
  /**
   * The exact wire bytes of the request body (empty for bodyless methods).
   * This is the same buffer the content-type parsers read from, so
   * populating it costs nothing; the dispatcher only attaches it to the
   * exchange when the route opted in via `http({ rawBody: true })`. When
   * that opt-in is active and the body itself is the raw bytes (unknown
   * content-type), `rawBytes` is a defensive copy so in-place body
   * mutation cannot corrupt it.
   */
  rawBytes: Uint8Array;
}

/** Body-stage error carrying the HTTP status the dispatcher should return. */
export type HttpBodyError = RoutecraftError & { httpStatus: RefusalStatus };

/**
 * RC5039 signature rejection thrown by the pre-parse gate. Carries the
 * typed bounded reason so the dispatcher's 401 body and the auth:rejected
 * event never have to re-derive it from `err.message` free text (which the
 * security standard forbids).
 */
export type HttpSignatureRejectionError = HttpBodyError & {
  signatureRejection: HttpWebhookSignatureRejection;
};

/** Type guard for the RC5039 signature rejection thrown by {@link parseRequestBody}. */
export function isSignatureRejection(
  err: unknown,
): err is HttpSignatureRejectionError {
  return isRoutecraftError(err) && err.rc === "RC5039";
}

/**
 * Build a body-stage error tagged with the response status the dispatcher
 * should use. Carrying the status explicitly avoids the dispatcher having to
 * infer 413-vs-400 from the message text. Defaults to RC5018 (malformed or
 * oversized body); the signature gate passes RC5039.
 */
function bodyError(
  httpStatus: RefusalStatus,
  message: string,
  cause?: unknown,
  rc: RCCode = "RC5018",
): HttpBodyError {
  const err = rcError(rc, cause, { message }) as HttpBodyError;
  err.httpStatus = httpStatus;
  return err;
}

interface ParseOptions {
  maxBodySize: number;
  /**
   * When set, verify the raw body against the signature header before any
   * content-type parsing. Failures throw RC5039 tagged 401.
   */
  signature?: HttpWebhookSignatureOptions;
  /**
   * Whether the route opted in to raw-body exposure. Only consulted on the
   * unknown-content-type branch, where body and raw bytes would otherwise
   * alias the same buffer.
   */
  rawBody?: boolean;
}

/**
 * Methods whose requests carry no body. Exported because the http source's
 * construction-time signature guard must stay in lockstep with the skip
 * below: a method in this set never reaches the signature gate, so allowing
 * `signature` on it would silently disable verification.
 */
export const METHODS_WITHOUT_BODY: ReadonlySet<string> = new Set([
  "GET",
  "HEAD",
  "DELETE",
  "OPTIONS",
]);

const EMPTY_BODY = new Uint8Array(0);

/** What a body of unknown length is read into at first, in bytes. */
const FIRST_BUFFER = 64 * 1024;

/**
 * Read the body, giving up on it the moment it passes `max`.
 *
 * Copied into one buffer that doubles, never kept chunk by chunk: a body sent
 * a byte at a time costs about a hundred bytes per chunk held.
 *
 * @throws HttpBodyError RC5018 tagged with `httpStatus` 413 past the cap.
 */
async function readCapped(
  req: Request,
  max: number,
): Promise<Uint8Array<ArrayBuffer>> {
  if (req.body === null) return EMPTY_BODY;
  const reader = req.body.getReader();
  let held = new Uint8Array(Math.min(max, FIRST_BUFFER));
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return held.slice(0, total);
    const end = total + value.byteLength;
    if (end > max) {
      // Not awaited: the caller may never stop sending.
      void reader.cancel().catch(() => {});
      throw bodyError(
        413,
        `request body of at least ${end} bytes exceeds maxBodySize ${max}`,
      );
    }
    if (end > held.byteLength) {
      const grown = new Uint8Array(
        Math.min(max, Math.max(end, held.byteLength * 2)),
      );
      grown.set(held.subarray(0, total));
      held = grown;
    }
    held.set(value, total);
    total = end;
  }
}

/**
 * Read the body: in one go when the caller declared its length, which Bun's
 * server holds the caller to, and counted while it arrives when not. On Node
 * always counted: the request there is built over a stream, and reading that
 * in one go keeps every chunk until the end.
 *
 * @throws HttpBodyError RC5018 tagged with `httpStatus` 413 past the cap.
 */
async function readBody(
  req: Request,
  max: number,
): Promise<Uint8Array<ArrayBuffer>> {
  if (!isBun() || !declaresLength(req.headers)) return readCapped(req, max);
  const bytes = new Uint8Array(await req.arrayBuffer());
  if (bytes.byteLength > max) {
    throw bodyError(
      413,
      `request body of ${bytes.byteLength} bytes exceeds maxBodySize ${max}`,
    );
  }
  return bytes;
}

/**
 * Whether `content-length` alone frames the body. With `transfer-encoding`
 * the chunks frame it, and the declared number binds nobody.
 */
function declaresLength(headers: Headers): boolean {
  return (
    /^\d+$/.test(headers.get("content-length") ?? "") &&
    !headers.has("transfer-encoding")
  );
}

/**
 * Read and parse the request body using a `Content-Type`-driven strategy.
 *
 * The body is counted while it arrives, so a request that does not declare its
 * length is refused at `maxBodySize` instead of after it was held whole.
 *
 * Methods listed in {@link METHODS_WITHOUT_BODY} produce
 * `{ body: undefined, rawBytes: <empty> }` without touching the request
 * stream, matching what fetch clients usually send for those verbs.
 *
 * @throws HttpBodyError RC5018 tagged with `httpStatus` 413 when the body
 * exceeds `maxBodySize`, or 400 when a typed body cannot be parsed.
 * @throws HttpSignatureRejectionError RC5039 tagged with `httpStatus` 401
 * when `opts.signature` is set and verification fails; carries the bounded
 * rejection reason as `signatureRejection`.
 */
export async function parseRequestBody(
  req: Request,
  opts: ParseOptions,
): Promise<ParsedRequestBody> {
  const method = req.method.toUpperCase();
  if (METHODS_WITHOUT_BODY.has(method)) {
    // `signature` on a bodyless method is rejected at http({...}) construction
    // time, so skipping verification here cannot silently disable a gate.
    return { body: undefined, rawBytes: EMPTY_BODY };
  }

  // A declared length over the cap is refused before anything is read.
  const declaredLength = declaredLengthOver(
    req.headers.get("content-length"),
    opts.maxBodySize,
  );
  if (declaredLength !== undefined) {
    throw bodyError(
      413,
      `request body of ${declaredLength} bytes exceeds maxBodySize ${opts.maxBodySize}`,
    );
  }

  const bytes = await readBody(req, opts.maxBodySize);

  // Verify the signature before the zero-length shortcut and before any
  // content-type parsing: a signature-gated route must reject an empty or
  // malformed body that is not correctly signed, not admit it by accident.
  if (opts.signature) {
    const result = verifyWebhookSignature(bytes, req.headers, opts.signature);
    if (!result.ok) {
      const err = bodyError(
        401,
        result.reason,
        undefined,
        "RC5039",
      ) as HttpSignatureRejectionError;
      err.signatureRejection = result.reason;
      throw err;
    }
  }

  if (bytes.byteLength === 0) {
    return { body: undefined, rawBytes: bytes };
  }

  const contentType = (req.headers.get("content-type") ?? "").toLowerCase();

  if (contentType.includes("application/json")) {
    const text = new TextDecoder().decode(bytes);
    try {
      return { body: JSON.parse(text), rawBytes: bytes };
    } catch (err) {
      throw bodyError(400, "request body is not valid JSON", err);
    }
  }

  if (contentType.includes("application/x-www-form-urlencoded")) {
    const text = new TextDecoder().decode(bytes);
    const params = new URLSearchParams(text);
    const obj: Record<string, string> = {};
    for (const [k, v] of params) obj[k] = v;
    return { body: obj, rawBytes: bytes };
  }

  if (contentType.includes("multipart/form-data")) {
    // Rebuild a Request so the runtime's `formData()` parser sees both the
    // body and the boundary-bearing Content-Type. We cannot call
    // `req.formData()` directly because `req` is already consumed.
    const replay = new Request("http://internal.multipart.parser/", {
      method: "POST",
      headers: { "content-type": req.headers.get("content-type") ?? "" },
      body: bytes,
    });
    try {
      const formData = await replay.formData();
      return { body: formData, rawBytes: bytes };
    } catch (err) {
      throw bodyError(400, "multipart/form-data body could not be parsed", err);
    }
  }

  if (contentType.startsWith("text/")) {
    return { body: new TextDecoder().decode(bytes), rawBytes: bytes };
  }

  // Unknown content-type: the body IS the raw bytes. When the route wants
  // rawBody, hand it a defensive copy so an in-place body mutation cannot
  // corrupt the wire bytes the header promises; without the opt-in the
  // shared instance is never exposed twice, so no copy is needed.
  return {
    body: bytes,
    rawBytes: opts.rawBody === true ? bytes.slice() : bytes,
  };
}
