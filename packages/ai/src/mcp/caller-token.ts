import {
  isRoutecraftError,
  rcError,
  type Principal,
} from "@routecraft/routecraft";
import "../errors.ts";
import { isStdioConfig } from "./client-config.ts";
import {
  admittedPrincipal,
  bindConsent,
  callerIdentity,
  type McpCaller,
} from "./consent.ts";
import type { McpClientConfig } from "./port.ts";

const CALLER_TOKEN = Symbol.for("routecraft.ai.mcp.callerToken");

/**
 * Whether `token` is a JWT whose audience is one the caller was admitted
 * under: the bearer that reached this gateway, not one issued for a vendor.
 * An opaque token cannot be read, and is left to the application.
 */
function issuedForGateway(token: string, caller: Principal): boolean {
  const admittedFor = caller.audience;
  if (admittedFor === undefined || admittedFor.length === 0) return false;
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
  } catch {
    return false;
  }
  if (typeof claims !== "object" || claims === null) return false;
  const aud = (claims as { aud?: unknown }).aud;
  const audiences = Array.isArray(aud) ? aud : [aud];
  return audiences.some(
    (entry) => typeof entry === "string" && admittedFor.includes(entry),
  );
}

/**
 * What a {@link callerToken} source answers for one caller: the bearer
 * token to call with, or the link that caller must open first.
 *
 * - `string`: the token, sent as `Authorization: Bearer <token>`.
 * - `{ signIn }`: the caller holds no usable token; the call fails with
 *   `AI2005` carrying the link.
 * - `{ moreAccess }`: the caller's token lacks rights the call needs; the
 *   call fails with `AI2006` carrying the link.
 */
export type McpCallerTokenAnswer =
  string | { readonly signIn: string } | { readonly moreAccess: string };

/**
 * Finds the bearer token one caller's calls to a client use. Runs once per
 * call, with the principal the application admitted for that call.
 */
export type McpCallerTokenSource = (
  caller: Principal,
) => McpCallerTokenAnswer | Promise<McpCallerTokenAnswer>;

/** A {@link callerToken} declaration, as `auth` on a named HTTP client. */
export interface McpCallerTokenAuth {
  readonly [CALLER_TOKEN]: true;
  readonly source: McpCallerTokenSource;
}

/**
 * Declare that a named MCP client calls with a bearer token the application
 * finds for each caller, issued by the vendor for its MCP server, such as
 * a token the application obtained for that caller at the vendor itself.
 *
 * The source runs for every call with the caller's principal, and its
 * token is used for that caller alone: each caller has their own
 * connection, and no token is kept beyond it. A call with no admitted
 * caller fails closed with `AI2005` before the source runs, and so does a
 * call by an agent acting for someone: it is never handed the token of the
 * person it acts for. The source
 * answers `{ signIn }` or `{ moreAccess }` to hand the caller a link, which
 * reaches them as `AI2005` or `AI2006` does for {@link connect}. A source
 * that throws, or a vendor that refuses one caller's token, fails that
 * call only.
 *
 * The token must be one the vendor issued for its MCP server: a vendor
 * that accepts a token issued for someone else accepts a stolen one too.
 * A JWT whose audience is one the caller was admitted under is the bearer
 * that reached this gateway, and is refused with `RC5003` rather than
 * forwarded; an opaque token cannot be checked, so the source must never
 * return the caller's own bearer. Look the token up by issuer and subject,
 * as a subject alone can name different people at two issuers.
 *
 * The gateway stores no credential for these clients (an open
 * connection holds its caller's latest token in memory only), so they need no
 * credential store and no sign-in plugin, show no row on the connections
 * page, and emit no `plugin:mcp:grant:*` events. Without `pins`, the tools
 * are listed on the token of a caller who lists tools; `craft mcp pin` has
 * no caller and refuses them.
 *
 * Only on `mcpPlugin({ clients })`.
 *
 * @param source - Finds the token of one caller, or the link they must open
 * @returns The declaration to set as the client's `auth`
 * @throws RC5003 when `source` is not a function
 *
 * @example
 * ```ts
 * // `sessions` stands in for wherever your sign-in keeps each person's token.
 * mcpPlugin({
 *   clients: {
 *     drive: {
 *       url: "https://drive.example.com/mcp",
 *       auth: callerToken(async (caller) => {
 *         const token = await sessions.accessTokenOf(caller.issuer, caller.subject);
 *         return token ?? { signIn: "https://app.example.com/sign-in" };
 *       }),
 *     },
 *   },
 * });
 * ```
 */
export function callerToken(source: McpCallerTokenSource): McpCallerTokenAuth {
  if (typeof source !== "function") {
    throw rcError("RC5003", undefined, {
      message: "callerToken(): the token source must be a function",
      suggestion:
        "Pass a function of the caller, such as callerToken(async (caller) => tokenOf(caller)).",
    });
  }
  return Object.freeze({ [CALLER_TOKEN]: true as const, source });
}

/**
 * Whether `auth` is a {@link callerToken} declaration.
 *
 * @internal
 */
export function isCallerTokenAuth(auth: unknown): auth is McpCallerTokenAuth {
  return (
    typeof auth === "object" &&
    auth !== null &&
    (auth as Record<symbol, unknown>)[CALLER_TOKEN] === true
  );
}

/**
 * The {@link callerToken} declaration of a client config, if it has one.
 *
 * @internal
 */
export function callerTokenOf(
  config: McpClientConfig | undefined,
): McpCallerTokenAuth | undefined {
  return typeof config === "object" &&
    !isStdioConfig(config) &&
    isCallerTokenAuth(config.auth)
    ? config.auth
    : undefined;
}

/**
 * One caller's token for a {@link callerToken} client, and the key of the
 * connection it travels on.
 *
 * @internal
 */
export interface McpCallerTokenGrant {
  readonly key: string;
  readonly token: string;
}

/**
 * Run a client's token source for the caller of one call.
 *
 * @throws AI2005 when the call has no admitted caller or one acting for
 *   someone (with no link), or the source answers `{ signIn }` (with that
 *   link, bound to the caller)
 * @throws AI2006 when the source answers `{ moreAccess }`
 * @throws RC5003 when the source fails, answers a token issued for this
 *   gateway, or answers anything else
 * @internal
 */
export async function callerTokenFor(
  serverId: string,
  auth: McpCallerTokenAuth,
  caller: McpCaller | undefined,
): Promise<McpCallerTokenGrant> {
  const principal = admittedPrincipal(caller);
  if (principal === undefined) {
    throw rcError("AI2005", undefined, {
      message: `MCP client "${serverId}" calls with each caller's own token, and this call has no caller the application admitted.`,
    });
  }
  if (principal.actor !== undefined) {
    throw rcError("AI2005", undefined, {
      message: `MCP client "${serverId}" calls with each caller's own token, and this caller acts for someone else: an agent is never handed the token of the person it acts for.`,
    });
  }
  let answer: McpCallerTokenAnswer;
  try {
    answer = await auth.source(principal);
  } catch (cause) {
    // Its text is the application's, branded or not, and may hold a token; logs carry a cause's text too.
    const kind = isRoutecraftError(cause)
      ? cause.rc
      : cause instanceof Error
        ? "an Error"
        : typeof cause;
    throw rcError("RC5003", undefined, {
      message: `MCP client "${serverId}": the callerToken() source threw (${kind}).`,
      suggestion:
        "Catch and log inside the source what you need to see; its error text is not carried, as it may hold a token.",
    });
  }
  if (typeof answer === "string" && answer.trim() !== "") {
    if (issuedForGateway(answer, principal)) {
      throw rcError("RC5003", undefined, {
        message: `MCP client "${serverId}": the callerToken() source answered a token issued for this gateway. A token is sent only to the server it was issued for; forwarding the caller's own bearer is token passthrough.`,
        suggestion:
          "Return a token the vendor issued for its MCP server, or declare the client with connect() so the gateway signs each caller in at the vendor.",
      });
    }
    return { key: callerTokenKey(serverId, principal), token: answer };
  }
  const link = linkOf(answer);
  if (link === undefined) {
    throw rcError("RC5003", undefined, {
      message: `MCP client "${serverId}": the callerToken() source answered neither a token nor a sign-in link.`,
      suggestion:
        "Return a non-empty token, { signIn: url } or { moreAccess: url }, with an absolute http(s) url.",
    });
  }
  const error =
    link.kind === "sign-in"
      ? rcError("AI2005", undefined, {
          message: `MCP client "${serverId}" has no token for this caller; they are handed the link its token source gave.`,
        })
      : rcError("AI2006", undefined, {
          message: `MCP client "${serverId}" needs more access than this caller's token grants; they are handed the link its token source gave.`,
        });
  bindConsent(error, link.url, link.kind, principal);
  throw error;
}

/**
 * One caller's token for a {@link callerToken} client, or `undefined` when
 * the caller is not admitted or the source answers a link. Never hands out
 * the link: the tool listing asks, and a listing is no call. Any other
 * failure is the source's fault and goes to `failed`, so a broken source
 * is not mistaken for a caller without a token.
 *
 * @internal
 */
export async function heldCallerToken(
  serverId: string,
  auth: McpCallerTokenAuth,
  caller: McpCaller | undefined,
  failed: (error: unknown) => void,
): Promise<McpCallerTokenGrant | undefined> {
  try {
    return await callerTokenFor(serverId, auth, caller);
  } catch (error) {
    if (
      !isRoutecraftError(error) ||
      (error.rc !== "AI2005" && error.rc !== "AI2006")
    ) {
      failed(error);
    }
    return undefined;
  }
}

/** Apart from the shared connection, keyed by client id, and from the credential store's owners. */
/**
 * The connection key of one caller of a callerToken client.
 *
 * @internal
 */
export function callerTokenKey(serverId: string, principal: Principal): string {
  return `callerToken\u0000${serverId}\u0000${callerIdentity(principal)}`;
}

function linkOf(
  answer: unknown,
): { url: string; kind: "sign-in" | "more-access" } | undefined {
  if (typeof answer !== "object" || answer === null) return undefined;
  const { signIn, moreAccess } = answer as {
    signIn?: unknown;
    moreAccess?: unknown;
  };
  if ((signIn === undefined) === (moreAccess === undefined)) return undefined;
  const url = signIn ?? moreAccess;
  if (typeof url !== "string" || !URL.canParse(url)) return undefined;
  const protocol = new URL(url).protocol;
  if (protocol !== "https:" && protocol !== "http:") return undefined;
  return { url, kind: signIn !== undefined ? "sign-in" : "more-access" };
}
