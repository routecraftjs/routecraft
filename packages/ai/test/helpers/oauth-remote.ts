import { createHash } from "node:crypto";
import { statefulRemote } from "./stateful-remote.ts";

/** Who signed in at the authorization server, for a consent that names them. */
export interface RemoteAccount {
  /** Put in the ID token, with `email_verified`. No ID token without it. */
  readonly email?: string;
  /** `email_verified` in the ID token; `true` when left out. */
  readonly verified?: boolean;
  /** What `GET {issuer}/user` answers as `login`, as GitHub's API does. */
  readonly login?: string;
}

/**
 * A remote MCP server behind an OAuth login, with its authorization server,
 * reached through a stubbed `fetch`.
 *
 * The MCP server answers 401 without a bearer token it issued, and
 * advertises the authorization server through RFC 9728 metadata. The
 * authorization server issues codes for any client, checks the PKCE
 * verifier against the challenge, exchanges each code once for an
 * access token and a refresh token, and rotates the refresh token on every
 * refresh: a refresh token works once.
 *
 * With `registration`, it also takes a client that registers itself:
 * `"dynamic"` offers a registration endpoint, `"document"` accepts a client
 * metadata document URL as the client id, and `"both"` offers the two. The
 * token endpoint then answers `invalid_client` to a client it never
 * registered.
 *
 * A token is granted the `scope` its authorization request asked for, and
 * the token response names it. With {@link requireScope}, the MCP server
 * answers 403 `insufficient_scope` to a token granted without that scope.
 */
export function oauthRemote(
  mcpUrl: string,
  issuer = "https://as.test",
  registration?: "dynamic" | "document" | "both",
  vendor: {
    /** `false` issues access tokens only. */
    readonly refreshTokens?: boolean;
    /** Advertised in place of the issuer's own registration endpoint. */
    readonly registrationEndpoint?: string;
    /** Advertise an RFC 7009 revocation endpoint, answering with this status. */
    readonly revocation?: number;
  } = {},
) {
  const remote = statefulRemote(mcpUrl);
  const inner = globalThis.fetch;
  const resource = new URL(mcpUrl);
  const metadataUrl = `${resource.origin}/.well-known/oauth-protected-resource${resource.pathname}`;
  const validAccess = new Set<string>();
  const validRefresh = new Set<string>();
  const codes = new Map<
    string,
    {
      challenge: string;
      redirectUri: string;
      account?: RemoteAccount;
      scope?: string;
    }
  >();
  /** The scope each issued access and refresh token was granted. */
  const grantedScope = new Map<string, string>();
  let neededScope: string | undefined;
  /** Whose account each issued access and refresh token is. */
  const owners = new Map<string, RemoteAccount>();
  /** The bearer of every MCP request that carried a valid one. */
  const bearers: string[] = [];
  let issued = 0;
  let tokenOutage = false;
  const tokenRequests: URLSearchParams[] = [];
  const counts = { authorized: 0, refreshed: 0, refused: 0 };
  let advertisedMetadataUrl = metadataUrl;
  const requested: string[] = [];
  /** The metadata each dynamically registered client submitted, by client id. */
  const registered = new Map<string, Record<string, unknown>>();
  let registrations = 0;
  let revocationStatus = vendor.revocation;
  /** Every revocation request: its form and its Authorization header. */
  const revocations: Array<{
    form: URLSearchParams;
    authorization: string | null;
  }> = [];
  const dynamic = registration === "dynamic" || registration === "both";
  const documents = registration === "document" || registration === "both";

  function knownClient(clientId: string | null): boolean {
    if (registration === undefined) return true;
    if (clientId === null) return false;
    return (
      registered.has(clientId) || (documents && clientId.startsWith("https://"))
    );
  }

  function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  function issue(
    account?: RemoteAccount,
    clientId?: string,
    scope?: string,
  ): Record<string, unknown> {
    issued += 1;
    const access = `access-${issued}`;
    const refresh = `refresh-${issued}`;
    if (scope !== undefined) {
      grantedScope.set(access, scope);
      grantedScope.set(refresh, scope);
    }
    validAccess.add(access);
    validRefresh.add(refresh);
    if (account !== undefined) {
      owners.set(access, account);
      owners.set(refresh, account);
    }
    return {
      access_token: access,
      ...(vendor.refreshTokens === false ? {} : { refresh_token: refresh }),
      token_type: "Bearer",
      expires_in: 3600,
      ...(scope !== undefined ? { scope } : {}),
      ...(account?.email !== undefined && clientId !== undefined
        ? { id_token: idToken(account, clientId) }
        : {}),
    };
  }

  /** An unsigned ID token, as the token endpoint's own TLS answer carries it. */
  function idToken(account: RemoteAccount, clientId: string): string {
    const part = (value: unknown) =>
      Buffer.from(JSON.stringify(value)).toString("base64url");
    return `${part({ alg: "none" })}.${part({
      iss: issuer,
      aud: clientId,
      sub: account.login ?? account.email,
      exp: Math.floor(Date.now() / 1000) + 3600,
      email: account.email,
      email_verified: account.verified ?? true,
    })}.`;
  }

  async function handle(request: Request): Promise<Response | undefined> {
    const url = new URL(request.url);
    requested.push(url.href);
    if (
      advertisedMetadataUrl !== metadataUrl &&
      url.href === advertisedMetadataUrl
    ) {
      return new Response("Not Found", { status: 404 });
    }
    if (url.href === metadataUrl) {
      return json({ resource: mcpUrl, authorization_servers: [issuer] });
    }
    if (url.origin === issuer) {
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
          ...(dynamic
            ? {
                registration_endpoint:
                  vendor.registrationEndpoint ?? `${issuer}/register`,
              }
            : {}),
          ...(documents ? { client_id_metadata_document_supported: true } : {}),
          ...(revocationStatus !== undefined
            ? { revocation_endpoint: `${issuer}/revoke` }
            : {}),
        });
      }
      if (
        revocationStatus !== undefined &&
        url.pathname === "/revoke" &&
        request.method === "POST"
      ) {
        const form = new URLSearchParams(await request.text());
        revocations.push({
          form,
          authorization: request.headers.get("authorization"),
        });
        if (revocationStatus === 200) {
          const token = form.get("token") ?? "";
          validAccess.delete(token);
          validRefresh.delete(token);
        }
        return new Response(null, { status: revocationStatus });
      }
      if (
        dynamic &&
        url.pathname === "/register" &&
        request.method === "POST"
      ) {
        const submitted = (await request.json()) as Record<string, unknown>;
        const clientId = `registered-${++registrations}`;
        registered.set(clientId, submitted);
        return json({ ...submitted, client_id: clientId }, 201);
      }
      if (url.pathname === "/token" && request.method === "POST") {
        if (tokenOutage) {
          tokenOutage = false;
          return new Response("Service Unavailable", { status: 503 });
        }
        const form = new URLSearchParams(await request.text());
        tokenRequests.push(form);
        if (!knownClient(form.get("client_id"))) {
          return json({ error: "invalid_client" }, 401);
        }
        if (form.get("grant_type") === "authorization_code") {
          const code = codes.get(form.get("code") ?? "");
          const verifier = form.get("code_verifier") ?? "";
          const challenge = createHash("sha256")
            .update(verifier)
            .digest("base64url");
          if (
            !code ||
            form.get("redirect_uri") !== code.redirectUri ||
            challenge !== code.challenge
          ) {
            return json({ error: "invalid_grant" }, 400);
          }
          codes.delete(form.get("code") ?? "");
          counts.authorized++;
          return json(
            issue(code.account, form.get("client_id") ?? undefined, code.scope),
          );
        }
        if (form.get("grant_type") === "refresh_token") {
          const token = form.get("refresh_token") ?? "";
          if (!validRefresh.delete(token)) {
            counts.refused++;
            return json({ error: "invalid_grant" }, 400);
          }
          counts.refreshed++;
          return json(
            issue(
              owners.get(token),
              undefined,
              form.get("scope") ?? grantedScope.get(token),
            ),
          );
        }
        return json({ error: "unsupported_grant_type" }, 400);
      }
      if (url.pathname === "/user" && request.method === "GET") {
        const bearer = request.headers
          .get("authorization")
          ?.replace(/^Bearer /, "");
        const account = bearer === undefined ? undefined : owners.get(bearer);
        if (account === undefined || !validAccess.has(bearer!)) {
          return json({ message: "Bad credentials" }, 401);
        }
        return json({ login: account.login ?? null });
      }
      return new Response("Not Found", { status: 404 });
    }
    if (request.url.startsWith(mcpUrl)) {
      const bearer = request.headers
        .get("authorization")
        ?.replace(/^Bearer /, "");
      if (bearer === undefined || !validAccess.has(bearer)) {
        return new Response("Unauthorized", {
          status: 401,
          headers: {
            "www-authenticate": `Bearer resource_metadata="${advertisedMetadataUrl}"`,
          },
        });
      }
      if (
        neededScope !== undefined &&
        !(grantedScope.get(bearer)?.split(" ") ?? []).includes(neededScope)
      ) {
        return new Response("Forbidden", {
          status: 403,
          headers: {
            "www-authenticate": `Bearer error="insufficient_scope", scope="${neededScope}"`,
          },
        });
      }
      bearers.push(bearer);
    }
    return undefined;
  }

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const answered = await handle(request.clone());
    return answered ?? inner(input, init);
  }) as typeof fetch;

  return {
    remote,
    counts,
    tokenRequests,
    revocations,
    /** Answer later revocation requests with `status`. */
    revocationAnswers(status: number): void {
      revocationStatus = status;
    },
    /** The bearer of every MCP request that carried a valid one, in order. */
    bearers,
    /** Whose account an issued token is, when the consent named one. */
    accountOf(token: string): RemoteAccount | undefined {
      return owners.get(token);
    },
    /** The metadata each dynamically registered client submitted, by client id. */
    registered,
    /** Forget every registered client, as an authorization server that expires registrations does. */
    forgetClients(): void {
      registered.clear();
    },
    /** Every URL requested, in order. */
    requested,
    /** Make the MCP server's 401 name another `resource_metadata` URL. */
    advertiseMetadataAt(url: string): void {
      advertisedMetadataUrl = url;
    },
    /**
     * Play the person's browser: consent at the authorization URL and
     * return the redirect's query, as the loopback listener would see it.
     */
    consent(authorizationUrl: URL, account?: RemoteAccount): URLSearchParams {
      const redirectUri = authorizationUrl.searchParams.get("redirect_uri")!;
      const code = `code-${codes.size + 1}-${issued}`;
      const scope = authorizationUrl.searchParams.get("scope");
      codes.set(code, {
        challenge: authorizationUrl.searchParams.get("code_challenge")!,
        redirectUri,
        ...(account !== undefined ? { account } : {}),
        ...(scope !== null ? { scope } : {}),
      });
      const back = new URLSearchParams({ code, iss: issuer });
      const state = authorizationUrl.searchParams.get("state");
      if (state !== null) back.set("state", state);
      return back;
    },
    /** Answer 403 insufficient_scope to an MCP request whose token lacks `scope`. */
    requireScope(scope: string): void {
      neededScope = scope;
    },
    /** Expire every access token, as time passing does. */
    expireAccess(): void {
      validAccess.clear();
    },
    /** Answer the next token request with 503, as an outage does. */
    tokenEndpointDown(): void {
      tokenOutage = true;
    },
    /** Revoke every refresh token, as a password change does. */
    revokeRefresh(): void {
      validRefresh.clear();
    },
    restore(): void {
      globalThis.fetch = inner;
      remote.restore();
    },
  };
}
