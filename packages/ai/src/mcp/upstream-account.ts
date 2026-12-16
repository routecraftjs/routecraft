import { rcError } from "@routecraft/routecraft";
import {
  keyHeaders,
  type ConnectCredential,
  type McpConnectAuth,
  type McpKeyConnectOptions,
  type McpUpstreamAccount,
} from "./connect.ts";
import { assertRemoteUrl } from "./sdk.ts";

/** How long the account rule's `json()` waits for the vendor. */
export const ACCOUNT_LOOKUP_TIMEOUT_MS = 10_000;

/** The most of the vendor's answer `json()` reads. */
const ACCOUNT_LOOKUP_MAX_BYTES = 1_000_000;

/** The account name a vendor's ID token gives, when it gives one. */
export function claimedName(upstream: McpUpstreamAccount): string | undefined {
  for (const claim of ["email", "preferred_username", "name"]) {
    const value = upstream.claims?.[claim];
    if (typeof value === "string" && value !== "") return value;
  }
  return undefined;
}

/**
 * The vendor account behind tokens that were just issued: the ID token's
 * claims when they hold up, and a lookup on the vendor's API.
 */
export function upstreamAccount(
  credential: ConnectCredential,
  clientId: string,
  issuer: string | undefined,
  allowHttp: boolean,
): McpUpstreamAccount {
  return {
    claims: idTokenClaims(credential.tokens.id_token, clientId, issuer),
    json: lookup(
      { authorization: `Bearer ${credential.tokens.access_token}` },
      allowHttp,
    ),
  };
}

/** `upstream.json()`: GET an https URL with the credential's headers, bounded in time and size. */
function lookup(
  credentialHeaders: Readonly<Record<string, string>>,
  allowHttp: boolean,
): McpUpstreamAccount["json"] {
  return async (target) => {
    const url = assertRemoteUrl(
      target,
      allowHttp,
      "connect({ account }): the URL given to upstream.json()",
    );
    let response: Response;
    try {
      response = await fetch(url, {
        headers: {
          accept: "application/json",
          ...credentialHeaders,
          "user-agent": "Routecraft",
        },
        redirect: "error",
        signal: AbortSignal.timeout(ACCOUNT_LOOKUP_TIMEOUT_MS),
      });
    } catch (error) {
      throw failed(
        "unavailable",
        rcError("RC5001", error, {
          message: `The account rule's lookup at "${url.origin}" did not answer.`,
        }),
      );
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      const refused = response.status === 401 || response.status === 403;
      throw failed(
        refused ? "refused" : "unavailable",
        rcError(refused ? "RC5012" : "RC5001", undefined, {
          message: `The account rule's lookup at "${url.origin}" answered ${response.status}.`,
        }),
      );
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = response.body?.getReader();
    try {
      for (;;) {
        const { done, value: chunk } = (await reader?.read()) ?? {
          done: true,
        };
        if (done || chunk === undefined) break;
        size += chunk.byteLength;
        if (size > ACCOUNT_LOOKUP_MAX_BYTES) {
          await reader?.cancel().catch(() => undefined);
          break;
        }
        chunks.push(chunk);
      }
      if (size <= ACCOUNT_LOOKUP_MAX_BYTES) {
        return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
      }
    } catch {
      // No cause: a parse error can quote the body, and a vendor may echo the key.
    }
    throw failed(
      "unavailable",
      rcError("RC5001", undefined, {
        message: `The account rule's lookup at "${url.origin}" answered no JSON the rule reads.`,
      }),
    );
  };
}

/** Why a lookup failed: the vendor refused the credential, or did not answer usefully. */
export type LookupFailure = "refused" | "unavailable";

const FAILURES = new WeakMap<Error, LookupFailure>();

function failed(kind: LookupFailure, error: Error): Error {
  FAILURES.set(error, kind);
  return error;
}

/**
 * How `upstream.json()` failed, when `error` is, or wraps, its failure; an
 * account rule that threw its own error has none.
 */
export function lookupFailureOf(error: unknown): LookupFailure | undefined {
  let current = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth++) {
    const found = FAILURES.get(current);
    if (found !== undefined) return found;
    current = current.cause;
  }
  return undefined;
}

/**
 * The vendor account behind a key a person pasted: no claims, and a lookup
 * on the vendor's API with the key sent as the client sends it.
 */
export function keyAccount(
  key: string,
  auth: McpConnectAuth & { readonly options: McpKeyConnectOptions },
  allowHttp: boolean,
): McpUpstreamAccount {
  return { claims: undefined, json: lookup(keyHeaders(auth, key), allowHttp) };
}

/**
 * The claims of an ID token from the token endpoint's own answer, or
 * `undefined` when there is none or it is not for this client. Its
 * signature is not checked: it came over TLS straight from the token
 * endpoint this client called (OpenID Connect Core 3.1.3.7).
 */
function idTokenClaims(
  token: unknown,
  clientId: string,
  issuer: string | undefined,
): Readonly<Record<string, unknown>> | undefined {
  if (typeof token !== "string") return undefined;
  const payload = token.split(".")[1];
  if (payload === undefined) return undefined;
  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  if (typeof claims !== "object" || claims === null) return undefined;
  const record = claims as Record<string, unknown>;
  const aud = record["aud"];
  const audiences = Array.isArray(aud) ? aud : [aud];
  if (!audiences.includes(clientId)) return undefined;
  const exp = record["exp"];
  if (typeof exp !== "number" || !Number.isFinite(exp)) return undefined;
  if (exp < Date.now() / 1000) return undefined;
  if (issuer !== undefined && record["iss"] !== issuer) return undefined;
  return Object.freeze({ ...record });
}
