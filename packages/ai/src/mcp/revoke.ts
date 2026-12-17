import {
  isLoopbackHostname,
  type CredentialRevocation,
} from "@routecraft/routecraft";
import type { StoredOAuthClientInformation } from "@modelcontextprotocol/client";
import { asConnectCredential, type McpConnectOptions } from "./connect.ts";
import { loadMcpClientSdk } from "./sdk.ts";

/** How long a disconnect waits on the vendor before it gives the revocation up. */
const REVOKE_TIMEOUT_MS = 5_000;

/**
 * Ask the vendor to end the grant behind a stored sign-in (RFC 7009): the
 * refresh token when the grant holds one, since revoking it ends the whole
 * grant at most vendors, otherwise the access token. The client presents
 * itself as at the token endpoint: the configured `clientId` (and secret),
 * else the client the tokens were issued to. Never throws, and never
 * carries a token in what it returns.
 *
 * @internal
 */
export async function revokeAtVendor(
  value: unknown,
  options: Readonly<McpConnectOptions>,
): Promise<CredentialRevocation> {
  const credential = asConnectCredential(value);
  // OpenID provider metadata has no revocation field in its type, yet
  // providers that support RFC 7009 publish it there too.
  const metadata = credential?.discovery?.authorizationServerMetadata as
    | {
        readonly revocation_endpoint?: unknown;
        readonly revocation_endpoint_auth_methods_supported?: unknown;
      }
    | undefined;
  const endpoint =
    typeof metadata?.revocation_endpoint === "string"
      ? metadata.revocation_endpoint
      : undefined;
  const methods = Array.isArray(
    metadata?.revocation_endpoint_auth_methods_supported,
  )
    ? metadata.revocation_endpoint_auth_methods_supported.filter(
        (method): method is string => typeof method === "string",
      )
    : [];
  if (credential === undefined || endpoint === undefined) {
    return { status: "unsupported" };
  }
  const client: StoredOAuthClientInformation | undefined =
    options.clientId !== undefined
      ? {
          client_id: options.clientId,
          ...(options.clientSecret !== undefined
            ? { client_secret: options.clientSecret }
            : {}),
        }
      : credential.client;
  if (client === undefined) return { status: "unsupported" };
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return { status: "failed", reason: "endpoint" };
  }
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && isLoopbackHostname(url.hostname))
  ) {
    return { status: "failed", reason: "endpoint" };
  }
  const { refresh_token: refresh, access_token: access } = credential.tokens;
  const body = new URLSearchParams(
    refresh !== undefined
      ? { token: refresh, token_type_hint: "refresh_token" }
      : { token: access, token_type_hint: "access_token" },
  );
  const headers = new Headers({
    "content-type": "application/x-www-form-urlencoded",
    accept: "application/json",
  });
  try {
    const sdk = await loadMcpClientSdk("revoking a grant on disconnect");
    const method = sdk.selectClientAuthMethod(client, methods);
    if (
      method === "client_secret_basic" &&
      client.client_secret !== undefined
    ) {
      const basic = `${encodeURIComponent(client.client_id)}:${encodeURIComponent(client.client_secret)}`;
      headers.set(
        "authorization",
        `Basic ${Buffer.from(basic).toString("base64")}`,
      );
    } else {
      body.set("client_id", client.client_id);
      if (
        method === "client_secret_post" &&
        client.client_secret !== undefined
      ) {
        body.set("client_secret", client.client_secret);
      }
    }
    const response = await fetch(url, {
      method: "POST",
      headers,
      body,
      redirect: "error",
      signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
    });
    await response.body?.cancel();
    return response.ok
      ? { status: "revoked" }
      : { status: "failed", reason: String(response.status) };
  } catch (error) {
    return {
      status: "failed",
      reason:
        error instanceof DOMException && error.name === "TimeoutError"
          ? "timeout"
          : "unreachable",
    };
  }
}
