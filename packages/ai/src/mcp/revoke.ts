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
 * else the client the tokens were issued to. Many vendors end every token
 * of an account and client together, so a grant whose vendor account
 * another credential in `remaining` still holds with the same client is
 * left alone, and one whose sharing cannot be ruled out (no account name
 * beside another grant of the client, or a value that cannot be read) is
 * not sent and reported as `unconfirmed`. The whole phase, reading
 * `remaining` included, ends after five seconds. Never throws, and never
 * carries a token in what it returns.
 *
 * @param remaining - The values still stored for the client; rejects when
 *   any of them cannot be read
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
  const url = revocationUrl(
    endpoint,
    credential.discovery?.authorizationServerUrl,
  );
  if (url === undefined) return { status: "failed", reason: "endpoint" };
  const deadline = AbortSignal.timeout(REVOKE_TIMEOUT_MS);
  try {
    const sharing = await beforeDeadline(
      sharingOf(credential, client.client_id, remaining),
      deadline,
    );
    if (sharing === "shared") return { status: "shared" };
    if (sharing === "unconfirmed") {
      return { status: "failed", reason: "unconfirmed" };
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
      signal: deadline,
    });
    await response.body?.cancel();
    return response.ok
      ? { status: "revoked" }
      : { status: "failed", reason: String(response.status) };
  } catch (error) {
    const timedOut =
      deadline.aborted ||
      (error instanceof DOMException && error.name === "TimeoutError");
    return { status: "failed", reason: timedOut ? "timeout" : "unreachable" };
  }
}

/** Settles as `work` does, or rejects once `deadline` aborts, whichever is first. */
function beforeDeadline<T>(
  work: Promise<T>,
  deadline: AbortSignal,
): Promise<T> {
  if (deadline.aborted) return Promise.reject(deadline.reason);
  return new Promise((resolve, reject) => {
    const abort = (): void => reject(deadline.reason);
    deadline.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => {
      deadline.removeEventListener("abort", abort);
    });
  });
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

/**
 * Whether another stored grant of the same client holds the same vendor
 * account. Without an account name the answer is `unconfirmed` as soon as
 * any other grant of the client is stored, since it may be the same account.
 * A `remaining` that rejects answers `unconfirmed` too.
 */
async function sharingOf(
  credential: ConnectCredential,
  clientId: string,
  remaining: () => Promise<readonly unknown[]>,
): Promise<"shared" | "unconfirmed" | "alone"> {
  let others: readonly unknown[];
  try {
    others = await remaining();
  } catch {
    return "unconfirmed";
  }
  let unknown = false;
  for (const value of others) {
    const other = asConnectCredential(value);
    if ((other?.client?.client_id ?? clientId) !== clientId) continue;
    if (credential.account === undefined || other?.account === undefined) {
      unknown = true;
    } else if (other.account === credential.account) {
      return "shared";
    }
  }
  return unknown ? "unconfirmed" : "alone";
}

/**
 * The values still stored for a per-caller client, for
 * {@link revokeAtVendor}. Rejects when any of them cannot be read, so an
 * unread grant is never taken for an absent one.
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
        store.get(record.owner).then((held) => held?.value),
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
 * Where a token may be sent for revocation: only on the origin of the
 * authorization server the grant came from, so a vendor's metadata cannot
 * aim a person's refresh token and the client's secret at another host.
 * Over https, or plain http only when that authorization server is itself
 * on a loopback host.
 */
function revocationUrl(
  endpoint: string,
  authorizationServer: string | undefined,
): URL | undefined {
  if (authorizationServer === undefined) return undefined;
  if (!sameOrigin(endpoint, authorizationServer)) return undefined;
  const url = new URL(endpoint);
  if (url.protocol === "https:") return url;
  if (url.protocol !== "http:" || !isLoopbackHostname(url.hostname)) {
    return undefined;
  }
  return url;
}
