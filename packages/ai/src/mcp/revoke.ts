import {
  callerCredentialPrefix,
  isLoopbackHostname,
  type CredentialRevocation,
  type CredentialStore,
} from "@routecraft/routecraft";
import {
  asConnectCredential,
  configuredClient,
  connectOwner,
  type ConnectCredential,
  type McpConnectOptions,
} from "./connect.ts";
import type { StoredOAuthClientInformation } from "@modelcontextprotocol/client";
import { loadMcpClientSdk } from "./sdk.ts";

/** How long a disconnect waits on the vendor before it gives the revocation up. */
const REVOKE_TIMEOUT_MS = 5_000;

/**
 * Ask the vendor to end the grant behind a stored sign-in (RFC 7009): the
 * refresh token when the grant holds one, since revoking it ends the whole
 * grant at most vendors, otherwise the access token. The client presents
 * itself as at the token endpoint: the configured `clientId` (and secret)
 * where the tokens were issued to that client by that authorization server,
 * else the client the tokens were issued to. A grant whose vendor account
 * another credential in `remaining` still holds with the same client is
 * left alone: many vendors end every token of an account and client
 * together. Never throws, and never carries a token in what it returns.
 *
 * @param remaining - The values still stored for the client, read only
 *   when the grant names its vendor account
 * @internal
 */
export async function revokeAtVendor(
  value: unknown,
  options: Readonly<McpConnectOptions>,
  remaining: () => Promise<readonly unknown[]> = async () => [],
): Promise<CredentialRevocation> {
  const credential = asConnectCredential(value);
  // OpenID provider metadata has no revocation field in its type, yet
  // providers that support RFC 7009 publish it there too.
  const metadata = credential?.discovery?.authorizationServerMetadata as
    | {
        readonly revocation_endpoint?: unknown;
        readonly revocation_endpoint_auth_methods_supported?: unknown;
        readonly [field: string]: unknown;
      }
    | undefined;
  const endpoint =
    typeof metadata?.revocation_endpoint === "string"
      ? metadata.revocation_endpoint
      : undefined;
  if (credential === undefined || endpoint === undefined) {
    return { status: "unsupported" };
  }
  const client = presentedClient(credential, options);
  if (client === undefined) return { status: "unsupported" };
  const url = revocationUrl(endpoint, [
    credential.discovery?.authorizationServerUrl,
    typeof metadata?.["issuer"] === "string" ? metadata["issuer"] : undefined,
    typeof metadata?.["token_endpoint"] === "string"
      ? metadata["token_endpoint"]
      : undefined,
  ]);
  if (url === undefined) return { status: "failed", reason: "endpoint" };
  if (await sharesAccount(credential, client.client_id, remaining)) {
    return { status: "shared" };
  }
  const methods = Array.isArray(
    metadata?.revocation_endpoint_auth_methods_supported,
  )
    ? metadata.revocation_endpoint_auth_methods_supported.filter(
        (method): method is string => typeof method === "string",
      )
    : [];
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
      // Unencoded, as the SDK sends it to the token endpoint, so a vendor
      // that accepted the client there accepts it here.
      const basic = `${client.client_id}:${client.client_secret}`;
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

/**
 * The client to present: the configured one only where the tokens were
 * issued to it, by the authorization server it names, so its secret never
 * goes to a server the client has since moved away from.
 */
function presentedClient(
  credential: ConnectCredential,
  options: Readonly<McpConnectOptions>,
): StoredOAuthClientInformation | undefined {
  const configured = configuredClient(options);
  const issuedTo = credential.client;
  if (configured === undefined) return issuedTo;
  const sameClient =
    issuedTo === undefined || issuedTo.client_id === configured.client_id;
  const sameServer =
    options.authorizationServer === undefined ||
    sameOrigin(
      options.authorizationServer,
      credential.discovery?.authorizationServerUrl,
    );
  return sameClient && sameServer ? configured : issuedTo;
}

/** Whether another stored grant holds the same vendor account for the same client. */
async function sharesAccount(
  credential: ConnectCredential,
  clientId: string,
  remaining: () => Promise<readonly unknown[]>,
): Promise<boolean> {
  if (credential.account === undefined) return false;
  for (const value of await remaining()) {
    const other = asConnectCredential(value);
    if (
      other?.account === credential.account &&
      (other.client?.client_id ?? clientId) === clientId
    ) {
      return true;
    }
  }
  return false;
}

/**
 * The values still stored for a per-caller client, for
 * {@link revokeAtVendor}. A value that cannot be read is skipped.
 *
 * @internal
 */
export function remainingGrants(
  store: CredentialStore,
  serverId: string,
): () => Promise<readonly unknown[]> {
  return async () => {
    const records = await store.list({
      prefix: callerCredentialPrefix(connectOwner(serverId)),
    });
    const values = await Promise.all(
      records.map((record) =>
        store.get(record.owner).then(
          (held) => held?.value,
          () => undefined,
        ),
      ),
    );
    return values.filter((value) => value !== undefined);
  };
}

function sameOrigin(a: string, b: string | undefined): boolean {
  return (
    b !== undefined &&
    URL.canParse(a) &&
    URL.canParse(b) &&
    new URL(a).origin === new URL(b).origin
  );
}

/**
 * Where a token may be sent for revocation: on the origin of the
 * authorization server, its issuer or its token endpoint, so a vendor's
 * metadata cannot aim a person's refresh token and the client's secret at
 * another host. Over https, or plain http only to a loopback host under an
 * authorization server that is itself loopback.
 */
function revocationUrl(
  endpoint: string,
  origins: readonly (string | undefined)[],
): URL | undefined {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return undefined;
  }
  if (!origins.some((origin) => sameOrigin(endpoint, origin))) {
    return undefined;
  }
  if (url.protocol === "https:") return url;
  if (url.protocol !== "http:" || !isLoopbackHostname(url.hostname)) {
    return undefined;
  }
  return url;
}
