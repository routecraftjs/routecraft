import { rcError, type Principal } from "@routecraft/routecraft";
import "../errors.ts";
import { bindConsent, callerIdentity, type McpCaller } from "./consent.ts";

const CALLER_TOKEN = Symbol.for("routecraft.ai.mcp.callerToken");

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
 * finds for each caller, such as the access token of the sign-in that
 * admitted them when the gateway's own sign-in provider is also the
 * vendor's API provider.
 *
 * The source runs for every call with the caller's principal, and its
 * token is used for that caller alone: each caller has their own
 * connection, and no token is kept beyond it. A call with no admitted
 * caller fails closed with `AI2005` before the source runs. The source
 * answers `{ signIn }` or `{ moreAccess }` to hand the caller a link, which
 * reaches them as `AI2005` or `AI2006` does for {@link connect}. A source
 * that throws, or a vendor that refuses one caller's token, fails that
 * call only.
 *
 * The gateway keeps no credential for these clients, so they need no
 * credential store and no sign-in plugin, and show no row on the
 * connections page. Without `pins`, the tools are listed on the token of a
 * caller who lists tools; `craft mcp pin` has no caller and refuses them.
 *
 * Only on `mcpPlugin({ clients })`.
 *
 * @example
 * ```ts
 * mcpPlugin({
 *   clients: {
 *     drive: {
 *       url: "https://drive.example.com/mcp",
 *       auth: callerToken(async (caller) => {
 *         const token = await tokens.accessTokenOf(caller);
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
 * One caller's token for a {@link callerToken} client, and the key of the
 * connection it travels on.
 *
 * @internal
 */
export interface McpCallerTokenGrant {
  readonly owner: string;
  readonly token: string;
}

/**
 * Run a client's token source for the caller of one call.
 *
 * @throws AI2005 when the call has no admitted caller (with no link), or the
 *   source answers `{ signIn }` (with that link, bound to the caller)
 * @throws AI2006 when the source answers `{ moreAccess }`
 * @throws RC5003 when the source answers anything else
 * @internal
 */
export async function callerTokenFor(
  serverId: string,
  auth: McpCallerTokenAuth,
  caller: McpCaller | undefined,
): Promise<McpCallerTokenGrant> {
  const principal = admitted(caller);
  if (principal === undefined) {
    throw rcError("AI2005", undefined, {
      message: `MCP client "${serverId}" calls with each caller's own token, and this call has no caller the application admitted.`,
    });
  }
  const answer = await auth.source(principal);
  if (typeof answer === "string" && answer.trim() !== "") {
    return { owner: callerTokenOwner(serverId, principal), token: answer };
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
 * The connection key of one caller's token for a {@link callerToken}
 * client, or `undefined` when the caller is not admitted or the source
 * answers no token. Never hands out a link: the tool listing asks, and a
 * listing is no call.
 *
 * @internal
 */
export async function heldCallerToken(
  serverId: string,
  auth: McpCallerTokenAuth,
  caller: McpCaller | undefined,
): Promise<McpCallerTokenGrant | undefined> {
  if (admitted(caller) === undefined) return undefined;
  try {
    return await callerTokenFor(serverId, auth, caller);
  } catch {
    return undefined;
  }
}

function admitted(caller: McpCaller | undefined): Principal | undefined {
  const principal = caller?.principal;
  return principal !== undefined && caller!.authority.isAuthentic(principal)
    ? principal
    : undefined;
}

/** Apart from the shared connection, keyed by client id, and from the credential store's owners. */
function callerTokenOwner(serverId: string, principal: Principal): string {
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
