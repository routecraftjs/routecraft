import { randomBytes } from "node:crypto";
import {
  callerCredentialOwner,
  isLoopbackHostname,
  rcError,
  type CredentialLogin,
  type CredentialStore,
  type Principal,
  type StoredCredential,
} from "@routecraft/routecraft";
import type {
  AuthProvider,
  OAuthClientMetadata,
  OAuthClientProvider,
  OAuthDiscoveryState,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import { assertRemoteUrl, loadMcpClientSdk } from "./sdk.ts";
import { guardedOAuthFetch } from "./oauth-fetch.ts";
import {
  parseScope,
  requiredScopes,
  SCOPE_TOKEN,
  scopeNames,
  scopeOption,
  scopeParam,
} from "./scope-choice.ts";

/** Brands a {@link connect} declaration, so it is told apart from `{ token }`. */
const CONNECT = Symbol.for("routecraft.ai.mcp.connect");

/** The options of {@link connect} a vendor sign-in and a pasted key share. */
export interface McpConnectSharedOptions {
  /**
   * Whose credential a call uses. Default `"caller"`.
   *
   * - `"caller"`: each caller signs in once at the vendor, through a link the
   *   gateway hands them on their first call, and every call uses that
   *   caller's own credential. The key is the whole caller: an agent acting
   *   for a person holds a credential apart from the person's own.
   * - `"client"`: one credential for every caller, obtained with
   *   `craft connect <client>`. A shared account; say so on purpose.
   * - A function: picks whose credential a call uses from the caller, for
   *   example `(caller) => ({ ...caller, actor: undefined })` for the person
   *   an agent acts for, or `(caller) => caller.actor ?? caller` for the
   *   agent's own account. Whatever it returns is keyed as a caller, so it
   *   never reaches the shared credential: that is `"client"` alone.
   *
   * A call with no caller, or with one this application did not admit, is
   * refused on every setting but `"client"`, and never falls back to another
   * credential.
   */
  owner?: McpConnectOwner;
  /**
   * Whether the vendor account a caller signed in with is theirs, checked
   * once when the grant is stored. Refused, nothing is stored. Unset or
   * `false`, whichever account the caller signed in with is kept, and the
   * sign-in plugin's screens name it so the person can disconnect a wrong
   * one: a vendor's accounts are often unrelated to the gateway's logins.
   * {@link sameEmail} requires the ID token's verified email to be the
   * caller's. Only with a per-caller `owner`. A rule that runs longer than
   * 15 seconds counts as a refusal; it is not stopped, so it must settle on
   * its own.
   *
   * @example GitHub issues no ID token, so the rule reads the account
   * ```ts
   * account: async (caller, upstream) => {
   *   const me = await upstream.json("https://api.github.com/user");
   *   return (me as { login?: unknown }).login === githubLoginOf(caller);
   * }
   * ```
   */
  account?: McpAccountRule | false;
  /**
   * Who may connect a vendor account for a holder other than themselves,
   * for a client whose `owner` picks an agent: no browser is ever signed in
   * as the agent, so a named person signs in at the vendor on its behalf.
   * A person always connects for a holder whose own subject they are; this
   * rule adds to that and never takes it away. It is asked about every
   * holder that is not the person themselves, other people included, so name
   * the holders it admits by issuer and subject both: a subject alone can be
   * chosen by anyone at another identity provider, and a rule that reads
   * only `person` lets that person connect an account for anyone. A holder read back from the store carries
   * its issuer and subject only, and the person signed in at the gateway
   * when it is theirs. A rule that runs longer than 15 seconds counts as a
   * refusal; it is not stopped, so it must settle on its own. Only with a
   * per-caller `owner`.
   *
   * @example
   * ```ts
   * connect({
   *   clientId: env.GITHUB_CLIENT_ID,
   *   owner: (caller) => caller.actor ?? caller,
   *   mayConnect: (person, holder) =>
   *     holder.issuer === "https://agents.example.com" &&
   *     holder.subject === "release-bot" &&
   *     person.roles?.includes("admin") === true,
   * })
   * ```
   */
  mayConnect?: McpConnectApprover;
  /**
   * The name of the vendor account behind a new grant, kept beside it and
   * shown on the sign-in plugin's screens as "connected as". Default: the ID
   * token's `email`, `preferred_username` or `name`, in that order.
   *
   * @example GitHub issues no ID token, so the name is read from its API
   * ```ts
   * accountName: async (upstream) =>
   *   ((await upstream.json("https://api.github.com/user")) as { login?: string }).login
   * ```
   */
  accountName?: (
    upstream: McpUpstreamAccount,
  ) => string | undefined | Promise<string | undefined>;
}

/** One scope a client declares in {@link McpOAuthConnectOptions.scopes}. */
export interface McpScopeOption {
  /** The scope as the vendor names it. */
  readonly scope: string;
  /** What the confirm screen shows for it. The scope itself when unset. */
  readonly label?: string;
  /** Whether a person may leave it out of their sign-in. Default `false`. */
  readonly optional?: boolean;
}

/** {@link connect} for a vendor that people sign in to with OAuth. */
export interface McpOAuthConnectOptions extends McpConnectSharedOptions {
  /**
   * The OAuth client id registered by hand with the authorization server.
   * Always used when set. Left out, the gateway registers itself at the
   * first sign-in: by its client metadata document where the authorization
   * server accepts one (served at `{path}/connect/client.json`, so only
   * behind an https `resource.url`), by dynamic client registration
   * otherwise. A server that offers neither refuses the sign-in with an
   * error naming this option. `craft connect` and `craft mcp pin` have no
   * public address and register dynamically only. Each stored credential
   * names the client its tokens were issued to and refreshes with it.
   */
  clientId?: string;
  /**
   * The client secret, for an authorization server that issues one even to
   * an app that runs on the user's machine. Sent in the token request body,
   * and only to `authorizationServer`, which it requires.
   */
  clientSecret?: string;
  /**
   * Scopes to request at login. Ask for the narrowest the server allows:
   * every caller a route admits acts with this credential's authority.
   *
   * A plain string is always asked for. An entry marked `optional` is a
   * right each person switches on or off on the sign-in plugin's confirm
   * screen before leaving for the vendor, and its `label` is what that
   * screen shows. Optional scopes need a per-caller `owner`: `craft
   * connect` has no screen to choose on.
   *
   * @example
   * ```ts
   * scopes: [
   *   "openid",
   *   { scope: "insight:read", label: "Read insights" },
   *   { scope: "insight:write", label: "Change insights", optional: true },
   * ]
   * ```
   */
  scopes?: readonly (string | McpScopeOption)[];
  /**
   * The authorization server's issuer URL, for an MCP server that does not
   * advertise one (RFC 9728 protected resource metadata). Discovered from
   * the MCP server when unset.
   */
  authorizationServer?: string;
  /**
   * Whether to send the RFC 8707 `resource` parameter naming the MCP
   * server. Default `true`. Turn it off for an authorization server that
   * rejects the parameter and scopes its tokens by `scopes` alone.
   */
  resourceIndicator?: boolean;
  /**
   * Extra query parameters on the authorization request, for a server that
   * issues a refresh token only when asked in its own terms (for example
   * `{ access_type: "offline", prompt: "consent" }`). Without a refresh
   * token the credential lasts until the first access token expires.
   */
  authorizationParams?: Readonly<Record<string, string>>;
  /** Set it for a {@link McpKeyConnectOptions | pasted key} instead. */
  key?: undefined;
}

/**
 * {@link connect} for a vendor that takes a key or personal token each
 * person pastes. The OAuth options do not apply, nor does `owner: "client"`.
 */
export interface McpKeyConnectOptions extends Omit<
  McpConnectSharedOptions,
  "owner"
> {
  /**
   * Whose key a call uses, as for OAuth, except `"client"`: one shared key
   * is `auth: { token }`.
   */
  owner?: Exclude<McpConnectOwner, "client">;
  /**
   * Each person pastes a key or token of their own, such as a vendor API
   * key or a fine-grained personal access token, instead of signing in with
   * OAuth. `true` sends it as `Authorization: Bearer <key>`; `{ header }`
   * sends it as the value of that header. The sign-in plugin's confirm
   * screen takes the key, the gateway keeps it sealed under the same owner
   * key an OAuth grant would use, and no API, event or log line returns it.
   *
   * `owner`, `mayConnect`, `account` and `accountName` apply as for OAuth.
   * `account` and `accountName` read the vendor through `upstream.json()`
   * with the pasted key, so `account` is also the check that a key works: a
   * lookup the vendor answers 401 or 403 refuses the key, and nothing is
   * stored. With no `account` rule any key is kept until the vendor refuses
   * it on a call, which removes that person's key alone. The OAuth options
   * (`clientId`, `clientSecret`, `scopes`, `authorizationServer`,
   * `resourceIndicator`, `authorizationParams`) do not apply, and neither
   * does `owner: "client"`: one shared key is `auth: { token }`.
   *
   * @example
   * ```ts
   * auth: connect({
   *   key: { header: "x-api-key" },
   *   accountName: async (upstream) =>
   *     ((await upstream.json("https://api.vendor.example/me")) as { name?: string }).name,
   * })
   * ```
   */
  key: true | { readonly header: string };
  clientId?: never;
  clientSecret?: never;
  scopes?: never;
  authorizationServer?: never;
  resourceIndicator?: never;
  authorizationParams?: never;
}

/** How a named MCP client obtains its credential with {@link connect}. */
export type McpConnectOptions = McpOAuthConnectOptions | McpKeyConnectOptions;

/**
 * Whether `person`, signed in at the gateway in a browser, may connect a
 * vendor account for `holder`: see {@link McpConnectOptions.mayConnect}.
 */
export type McpConnectApprover = (
  person: Principal,
  holder: Principal,
) => boolean | Promise<boolean>;

/** Whose credential a {@link connect} client calls with: see {@link McpConnectOptions.owner}. */
export type McpConnectOwner =
  "client" | "caller" | ((caller: Principal) => Principal);

/**
 * The vendor account behind a grant that was just issued, before it is
 * stored: what an {@link McpAccountRule} decides on.
 */
export interface McpUpstreamAccount {
  /**
   * The claims of the ID token the token endpoint returned with the grant,
   * or `undefined` when it returned none (ask for the `openid` scope), and
   * always for a pasted `key`. Read from the token endpoint's own TLS
   * answer, with `aud` and `exp` checked.
   */
  readonly claims: Readonly<Record<string, unknown>> | undefined;
  /**
   * `GET` an https URL with the new access token, or the pasted `key` sent
   * as the client sends it, and return its JSON, for a vendor that names the
   * account only through its API.
   *
   * @throws when the URL is not https or the answer is not a 2xx JSON body
   */
  json(url: string): Promise<unknown>;
}

/**
 * Whether the account a caller signed in with at the vendor belongs to that
 * caller. Return `false` to refuse the grant.
 */
export type McpAccountRule = (
  caller: Principal,
  upstream: McpUpstreamAccount,
) => boolean | Promise<boolean>;

/**
 * An {@link McpConnectOptions.account} rule: the vendor's ID token
 * carries a verified email (`email_verified: true`) equal, ignoring case,
 * to the caller's `email`.
 *
 * The caller's own email is taken as the admitting authenticator gave it.
 * Without `strict`, a caller whose claims do not say `email_verified` is
 * accepted, because an access token often carries the email alone; with
 * `strict`, the caller's claims must say `email_verified: true` as well.
 * From a connections screen the caller is the person the sign-in plugin
 * proved, verified when the plugin says `emailVerified`.
 * A caller with no email is always refused.
 */
export function sameEmail(
  options: { readonly strict?: boolean } = {},
): McpAccountRule {
  const rule: McpAccountRule = (caller, upstream) => {
    const mine = typeof caller.email === "string" ? caller.email : undefined;
    const verified = caller.claims?.["email_verified"];
    if (mine === undefined || mine === "") return false;
    if (options.strict === true ? verified !== true : verified === false) {
      return false;
    }
    const theirs = upstream.claims?.["email"];
    return (
      upstream.claims?.["email_verified"] === true &&
      typeof theirs === "string" &&
      theirs.toLowerCase() === mine.toLowerCase()
    );
  };
  SAME_EMAIL.add(rule);
  return rule;
}

/** The rules {@link sameEmail} made, whose ID token needs `openid email`. */
const SAME_EMAIL = new WeakSet<McpAccountRule>();

/** A {@link connect} declaration, as `auth` on a named HTTP client. */
export interface McpConnectAuth {
  readonly [CONNECT]: true;
  readonly options: Readonly<McpConnectOptions>;
}

/**
 * Declare that a named MCP client logs in with OAuth (authorization code
 * with PKCE), or takes a key each caller pastes (`key`), and keeps its
 * credential in the credential store.
 *
 * By default each caller holds their own credential (`owner: "caller"`):
 * a call runs on the credential of whoever made it, a caller with none is
 * refused with `AI2005` and a link to the sign-in plugin's confirm screen,
 * and the vendor account they sign in with is kept under their name. This
 * needs the HTTP transport, `resource.url` (the redirect URI is its origin
 * followed by `{path}/connect/callback`), and a plugin that provides
 * `MCP_BROWSER_IDENTITY`: the gateway serves no page of its own, and without
 * one the client is disabled with the reason. No credential can list the
 * tools at start, so without `pins` each caller who holds a credential
 * sees the tools their own account lists, and a caller without one sees
 * none of them; with `pins` they come from the lockfile alone.
 *
 * With `owner: "client"` the client has one shared credential: a person
 * logs in once with `craft connect <client>`, and a server gets it from a
 * seed the login exported (`craft connect <client> --export`). A shared
 * client with no stored credential, or whose refresh is refused, is
 * disabled with the reason, and the rest of the application runs.
 *
 * Either way the application refreshes a credential when it expires and
 * writes the refreshed one back.
 *
 * Only on `mcpPlugin({ clients })`: an inline `mcp({ url })` has no name to
 * keep a credential under.
 *
 * @example
 * ```ts
 * mcpPlugin({
 *   transport: "http",
 *   resource: { url: "https://gateway.example.com/mcp" },
 *   clients: {
 *     mail: {
 *       url: env.MAIL_MCP_URL,
 *       auth: connect({
 *         clientId: env.MAIL_CLIENT_ID,
 *         scopes: ["mail.read", "openid", "email"],
 *       }),
 *     },
 *     billing: {
 *       url: env.BILLING_MCP_URL,
 *       auth: connect({ clientId: env.BILLING_CLIENT_ID, owner: "client" }),
 *     },
 *   },
 * });
 * ```
 */
export function connect(options: McpConnectOptions): McpConnectAuth {
  if (
    options?.clientId !== undefined &&
    (typeof options.clientId !== "string" || options.clientId.trim() === "")
  ) {
    throw rcError("RC5003", undefined, {
      message:
        "connect({ clientId }) must be the OAuth client id registered with the authorization server, or left out for the gateway to register itself.",
    });
  }
  if (options?.clientId === undefined && options?.clientSecret !== undefined) {
    throw rcError("RC5003", undefined, {
      message:
        "connect({ clientSecret }) belongs to a clientId registered by hand; set both, or neither for the gateway to register itself.",
    });
  }
  if (
    options?.clientSecret !== undefined &&
    options.authorizationServer === undefined
  ) {
    throw rcError("RC5003", undefined, {
      message:
        "connect({ clientSecret }) needs connect({ authorizationServer }): the secret goes only to the authorization server you name, never to one the MCP server advertises.",
    });
  }
  if (options.authorizationServer !== undefined) {
    assertUrl(options.authorizationServer, "connect({ authorizationServer })");
  }
  for (const name of Object.keys(options.authorizationParams ?? {})) {
    if (RESERVED_AUTHORIZATION_PARAMS.has(name)) {
      throw rcError("RC5003", undefined, {
        message: `connect({ authorizationParams }) cannot set "${name}": the login sets it. Use the matching connect() option where one exists.`,
      });
    }
  }
  const owner = options.owner ?? "caller";
  if (owner !== "client" && owner !== "caller" && typeof owner !== "function") {
    throw rcError("RC5003", undefined, {
      message: `connect({ owner }) must be "caller", "client" or a function from the caller to whose credential to use, got ${JSON.stringify(owner)}.`,
    });
  }
  if (owner === "client" && options.account !== undefined) {
    throw rcError("RC5003", undefined, {
      message:
        'connect({ account }) checks each caller\'s own vendor account, and owner: "client" has one shared account; set owner to "caller" or leave account out.',
    });
  }
  if (
    options.account !== undefined &&
    options.account !== false &&
    typeof options.account !== "function"
  ) {
    throw rcError("RC5003", undefined, {
      message:
        "connect({ account }) must be a function (caller, upstream) => boolean, or false to keep any account.",
    });
  }
  for (const name of ["mayConnect", "accountName"] as const) {
    if (options[name] === undefined) continue;
    if (owner === "client" || typeof options[name] !== "function") {
      throw rcError("RC5003", undefined, {
        message: `connect({ ${name} }) must be a function, on a client whose owner is "caller" or a function; owner: "client" has one shared account a person connects with craft connect.`,
      });
    }
  }
  if (options.key !== undefined) assertKeyOptions(options, owner);
  if (options.scopes !== undefined) assertScopes(options.scopes, owner);
  const { account: given, ...rest } = options;
  const account = given === false ? undefined : given;
  const scopes =
    typeof account === "function" && SAME_EMAIL.has(account) && options.scopes
      ? withScopes(options.scopes, ["openid", "email"])
      : options.scopes;
  // The checks above hold each variant to its own options.
  return Object.freeze({
    [CONNECT]: true as const,
    options: Object.freeze({
      ...rest,
      owner,
      ...(account !== undefined ? { account } : {}),
      ...(scopes
        ? {
            scopes: Object.freeze(
              scopes.map((entry) =>
                typeof entry === "string" ? entry : Object.freeze({ ...entry }),
              ),
            ),
          }
        : {}),
    }),
  }) as McpConnectAuth;
}

/** The OAuth options a pasted `key` leaves no use for. */
const OAUTH_ONLY = [
  "clientId",
  "clientSecret",
  "scopes",
  "authorizationServer",
  "resourceIndicator",
  "authorizationParams",
] as const;

/** An RFC 9110 field name. */
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** Headers the transport or the account lookup sets itself, which a key would collide with. */
const TRANSPORT_HEADERS = new Set([
  "authorization",
  "accept",
  "content-length",
  "content-type",
  "cookie",
  "host",
  "mcp-protocol-version",
  "mcp-session-id",
  "user-agent",
]);

/**
 * Refuse a `key` declaration that mixes in OAuth, shares one key, or names
 * a header no request can carry.
 */
function assertKeyOptions(
  options: McpConnectOptions,
  owner: McpConnectOwner,
): void {
  const key: unknown = options.key;
  const header: unknown =
    typeof key === "object" && key !== null
      ? (key as { header?: unknown }).header
      : undefined;
  if (
    key !== true &&
    (typeof header !== "string" ||
      !HEADER_NAME.test(header) ||
      TRANSPORT_HEADERS.has(header.toLowerCase()))
  ) {
    throw rcError("RC5003", undefined, {
      message:
        'connect({ key }) must be true, which sends "Authorization: Bearer <key>", or { header } naming another header to send the key in, one the transport does not set itself.',
    });
  }
  const oauth = OAUTH_ONLY.filter((name) => options[name] !== undefined);
  if (oauth.length > 0) {
    throw rcError("RC5003", undefined, {
      message: `connect({ key }) takes a key each person pastes, so ${oauth.join(", ")} (OAuth sign-in) does not apply; leave ${oauth.length === 1 ? "it" : "them"} out.`,
    });
  }
  if (owner === "client") {
    throw rcError("RC5003", undefined, {
      message:
        'connect({ key }) keeps one key per caller, and owner: "client" has one shared key; declare that as auth: { token }.',
    });
  }
  if (
    typeof options.account === "function" &&
    SAME_EMAIL.has(options.account)
  ) {
    throw rcError("RC5003", undefined, {
      message:
        "connect({ key }) has no ID token for sameEmail() to read; check the account through upstream.json() instead.",
    });
  }
}

/** `scopes` with each of `needed` it lacks appended, and those it holds made required. */
function withScopes(
  scopes: readonly (string | McpScopeOption)[],
  needed: readonly string[],
): (string | McpScopeOption)[] {
  const held = scopes.map((entry) =>
    needed.includes(scopeOption(entry).scope)
      ? { ...scopeOption(entry), optional: false }
      : entry,
  );
  const names = scopeNames(held);
  return [...held, ...needed.filter((scope) => !names.includes(scope))];
}

/**
 * Refuse a `scopes` entry the vendor could not be asked for, a scope named
 * twice, or an optional scope no screen could offer.
 */
function assertScopes(
  scopes: readonly (string | McpScopeOption)[],
  owner: McpConnectOwner,
): void {
  if (!Array.isArray(scopes)) {
    throw rcError("RC5003", undefined, {
      message: "connect({ scopes }) must be a list of scopes.",
    });
  }
  const seen = new Set<string>();
  for (const entry of scopes as readonly unknown[]) {
    const option: Partial<McpScopeOption> | undefined =
      typeof entry === "string"
        ? { scope: entry }
        : typeof entry === "object" && entry !== null
          ? (entry as Partial<McpScopeOption>)
          : undefined;
    const scope = option?.scope;
    if (
      typeof scope !== "string" ||
      !SCOPE_TOKEN.test(scope) ||
      (option!.label !== undefined &&
        (typeof option!.label !== "string" || option!.label.trim() === "")) ||
      (option!.optional !== undefined && typeof option!.optional !== "boolean")
    ) {
      throw rcError("RC5003", undefined, {
        message: `connect({ scopes }) takes a scope as the vendor names it, or { scope, label?, optional? }; got ${JSON.stringify(entry)}.`,
      });
    }
    if (seen.has(scope)) {
      throw rcError("RC5003", undefined, {
        message: `connect({ scopes }) names "${scope}" twice.`,
      });
    }
    seen.add(scope);
    if (option!.optional === true && owner === "client") {
      throw rcError("RC5003", undefined, {
        message: `connect({ scopes }) marks "${scope}" optional, and owner: "client" has one shared account with no confirm screen to choose on; make it a plain scope or use a per-caller owner.`,
      });
    }
  }
}

/**
 * Authorization request parameters the flow owns. Overriding one would
 * break PKCE, the state check or the redirect, or bypass `scopes` and
 * `resourceIndicator`.
 */
const RESERVED_AUTHORIZATION_PARAMS: ReadonlySet<string> = new Set([
  "client_id",
  "redirect_uri",
  "response_type",
  "scope",
  "state",
  "code_challenge",
  "code_challenge_method",
  "resource",
]);

/**
 * Whether a {@link connect} client calls with each caller's own credential
 * rather than one shared credential.
 */
export function callsAsCaller(auth: unknown): auth is McpConnectAuth {
  return isConnectAuth(auth) && auth.options.owner !== "client";
}

/**
 * Whose credential a call to a per-caller client uses: the caller, or the
 * hop the client's `owner` function picks.
 *
 * @throws RC5003 when the owner function does not return a principal
 * @internal
 */
export function chooseCaller(
  serverId: string,
  auth: McpConnectAuth,
  caller: Principal,
): Principal {
  const pick = auth.options.owner;
  const chosen: unknown = typeof pick === "function" ? pick(caller) : caller;
  if (
    typeof chosen !== "object" ||
    chosen === null ||
    typeof (chosen as { subject?: unknown }).subject !== "string"
  ) {
    throw rcError("RC5003", undefined, {
      message: `connect({ owner }) of MCP client "${serverId}" must return a principal, the caller or one of its hops.`,
    });
  }
  return chosen as Principal;
}

/**
 * The store owner a caller's credential for a client is kept under.
 *
 * @throws RC5003 when a hop of the caller has no issuer
 * @internal
 */
export function callerOwner(serverId: string, caller: Principal): string {
  return callerCredentialOwner(connectOwner(serverId), caller);
}

/** Whether `auth` is a {@link connect} declaration. */
export function isConnectAuth(auth: unknown): auth is McpConnectAuth {
  return (
    typeof auth === "object" &&
    auth !== null &&
    (auth as Record<symbol, unknown>)[CONNECT] === true
  );
}

/** Whether `auth` is a {@link connect} declaration whose callers paste a key. */
export function isKeyAuth(
  auth: unknown,
): auth is McpConnectAuth & { readonly options: McpKeyConnectOptions } {
  return isConnectAuth(auth) && auth.options.key !== undefined;
}

/**
 * The headers a pasted key travels in, as the client declares it.
 *
 * @internal
 */
export function keyHeaders(
  auth: McpConnectAuth & { readonly options: McpKeyConnectOptions },
  key: string,
): Record<string, string> {
  const declared = auth.options.key;
  return declared === true
    ? { authorization: `Bearer ${key}` }
    : { [declared.header]: key };
}

/** What a caller's pasted key record holds. */
export interface KeyCredential {
  readonly key: string;
  /** The vendor account the key belongs to, as the vendor names it. */
  readonly account?: string;
}

/**
 * The stored value as a {@link KeyCredential}, or `undefined` when it is
 * not one.
 *
 * @internal
 */
export function asKeyCredential(value: unknown): KeyCredential | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const key = (value as { key?: unknown }).key;
  return typeof key === "string" && key !== ""
    ? (value as KeyCredential)
    : undefined;
}

/**
 * The vendor account a stored grant or key names, for a screen.
 *
 * @internal
 */
export function storedAccount(value: unknown): string | undefined {
  const account = (asConnectCredential(value) ?? asKeyCredential(value))
    ?.account;
  return typeof account === "string" ? account : undefined;
}

/** The store owner a named client's credential is kept under. */
export function connectOwner(serverId: string): string {
  return `mcp:${serverId}`;
}

/**
 * The store owner the client a gateway registered for itself is kept under,
 * one per configured client: every caller's grant was issued to it.
 *
 * @internal
 */
export function connectRegistrationOwner(serverId: string): string {
  return `mcp-registration:${serverId}`;
}

/**
 * How the gateway describes itself to an authorization server it registers
 * at, by dynamic registration or by its client metadata document: a public
 * client, since a secret it registered for itself proves nothing PKCE does not.
 *
 * @internal
 */
export function publicClientMetadata(
  clientName: string,
  redirectUrl: string,
): OAuthClientMetadata {
  return {
    client_name: clientName,
    redirect_uris: [redirectUrl],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
}

/**
 * The name the gateway registers under at a vendor, which the vendor shows
 * the person at sign-in.
 *
 * @internal
 */
export function gatewayClientName(options: {
  readonly title?: string | undefined;
  readonly name?: string | undefined;
}): string {
  return options.title ?? options.name ?? "Routecraft";
}

/**
 * The redirect a registration names. A loopback address is named without
 * its port: an authorization server accepts any port on one (RFC 8252
 * section 7.3), so every `craft connect` run fits the one registration.
 */
function registrationRedirect(redirectUrl: string): string {
  const url = new URL(redirectUrl);
  if (url.protocol !== "http:" || !isLoopbackHostname(url.hostname)) {
    return redirectUrl;
  }
  url.port = "";
  return url.href;
}

/** A client the gateway registered for itself, and the redirect it named. */
interface ConnectRegistration {
  readonly client: StoredOAuthClientInformation;
  readonly redirectUrl: string;
}

function asConnectRegistration(
  value: unknown,
): ConnectRegistration | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { client, redirectUrl } = value as Partial<ConnectRegistration>;
  return typeof redirectUrl === "string" &&
    typeof client === "object" &&
    client !== null &&
    typeof client.client_id === "string"
    ? { client, redirectUrl }
    : undefined;
}

/** The command that obtains a client's credential, for messages. */
export function connectHint(serverId: string): string {
  return `run \`craft connect ${serverId}\``;
}

/** What a client's credential record holds. */
export interface ConnectCredential {
  readonly tokens: StoredOAuthTokens;
  /** Where the tokens came from, so a later refresh skips rediscovery. */
  readonly discovery?: OAuthDiscoveryState;
  /** The vendor account a caller connected, as the vendor names it. */
  readonly account?: string;
  /**
   * The scopes the sign-in asked for, the person's choice where there was
   * one. A refresh asks for these, never for more.
   */
  readonly scopes?: readonly string[];
  /**
   * The client the gateway registered for itself and these tokens were
   * issued to. A refresh presents this one, whatever was registered since.
   */
  readonly client?: StoredOAuthClientInformation;
}

/**
 * The scopes a stored sign-in holds: as the vendor granted them, or as the
 * sign-in asked for them when the token response named none.
 */
function grantedScopes(
  credential: ConnectCredential,
): readonly string[] | undefined {
  const granted = parseScope(credential.tokens.scope);
  return granted.length > 0 ? granted : credential.scopes;
}

/**
 * The scopes a stored value holds, or `undefined` when it is not a sign-in.
 *
 * @internal
 */
export function storedScopes(value: unknown): readonly string[] | undefined {
  const credential = asConnectCredential(value);
  return credential === undefined ? undefined : grantedScopes(credential);
}

/**
 * The stored value as a {@link ConnectCredential}, or `undefined` when it
 * is not one: a seed, a custom store or another build can hand back
 * anything, and only this module knows the shape.
 *
 * @internal
 */
export function asConnectCredential(
  value: unknown,
): ConnectCredential | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const tokens = (value as { tokens?: unknown }).tokens;
  if (typeof tokens !== "object" || tokens === null) return undefined;
  return typeof (tokens as { access_token?: unknown }).access_token === "string"
    ? (value as ConnectCredential)
    : undefined;
}

/**
 * The client a `connect()` declaration names by hand, which every request
 * to the authorization server presents ahead of one the gateway registered.
 *
 * @internal
 */
export function configuredClient(
  options: Readonly<McpConnectOptions>,
): StoredOAuthClientInformation | undefined {
  const { clientId, clientSecret } = options;
  return clientId === undefined
    ? undefined
    : {
        client_id: clientId,
        ...(clientSecret !== undefined ? { client_secret: clientSecret } : {}),
      };
}

/** Callbacks an {@link StoreOAuthProvider} reports through. */
export interface StoreOAuthProviderOptions {
  readonly serverId: string;
  /** Whose credential: a caller's owner key, the client's own when unset. */
  readonly owner?: string;
  readonly options: Readonly<McpConnectOptions>;
  readonly store: CredentialStore;
  /**
   * Where the client the gateway registered for itself is kept, when a
   * login writes its tokens somewhere else first. Default {@link store}.
   */
  readonly registrations?: CredentialStore;
  /** The name an authorization server shows the person. Default "Routecraft". */
  readonly clientName?: string;
  /**
   * Set for a login: where the authorization server redirects, and what to
   * do with the URL the person must open. Unset for an application, which
   * never opens a browser: a refresh that fails reports through
   * {@link onLoginRequired} instead.
   */
  readonly login?: {
    readonly redirectUrl: string;
    readonly onAuthorizationUrl: (url: URL) => void | Promise<void>;
    /** Where this gateway serves its client metadata document, when it has a public https address. */
    readonly clientMetadataUrl?: string;
    /** The scopes the sign-in asked for, kept beside the tokens. */
    readonly scopes?: readonly string[];
  };
  /** The stored credential is missing, revoked or refused a refresh. */
  readonly onLoginRequired?: (reason: string) => void;
}

/**
 * The MCP SDK's OAuth client hooks over the credential store.
 *
 * The SDK runs discovery, PKCE, the code exchange and refresh; this class
 * only says where things are kept. Tokens live in the store under the
 * client's owner. Every write is a compare-and-swap against the version the
 * tokens were read at, so two replicas refreshing at once cannot both spend
 * a refresh token that rotates: the loser's write is refused and its next
 * read finds the winner's.
 *
 * @internal
 */
export class StoreOAuthProvider implements OAuthClientProvider {
  readonly #config: StoreOAuthProviderOptions;
  readonly #owner: string;
  /** The store version the current tokens were read at. */
  #version: number | null = null;
  /**
   * The version the SDK's last auth run read, as opposed to a per-request
   * token read: a refused refresh deletes only that record.
   */
  #refreshFrom: number | null = null;
  #discovery: OAuthDiscoveryState | undefined;
  /** The vendor account name stored beside the tokens, carried across a refresh. */
  #account: string | undefined;
  /** The scopes the stored sign-in asked for, read with its tokens. */
  #asked: readonly string[] | undefined;
  #codeVerifier: string | undefined;
  #state: string | undefined;
  /**
   * The self-registered client in use: the one a login registered or
   * reused, or the one the stored tokens were issued to.
   */
  #client: StoredOAuthClientInformation | undefined;
  /** The record an auth run read its client from, for that run's token read. */
  #runRead: StoredCredential | undefined;

  constructor(config: StoreOAuthProviderOptions) {
    this.#config = config;
    this.#owner = config.owner ?? connectOwner(config.serverId);
    this.#discovery = this.#configuredDiscovery();
    if (config.options.clientId === undefined) {
      // Defined only without a configured client: the SDK registers through
      // this hook, and with it would re-stamp a configured one on every run.
      this.saveClientInformation = (client) => this.#saveRegistration(client);
      const document = config.login?.clientMetadataUrl;
      if (document !== undefined) this.clientMetadataUrl = document;
    }
    if (config.options.resourceIndicator === false) {
      // Defined only when off: the SDK treats the hook's presence as a
      // say over the parameter, and its absence as the default.
      this.validateResourceURL = async () => undefined;
    }
  }

  validateResourceURL?: (
    serverUrl: string | URL,
    resource?: string,
  ) => Promise<URL | undefined>;

  saveClientInformation?: (
    client: StoredOAuthClientInformation,
  ) => Promise<void>;

  /** Offered to an authorization server that takes a client by its metadata document. */
  clientMetadataUrl?: string;

  /**
   * A login's loopback address. An application has none, and still answers
   * one: without a redirect URL the SDK treats the client as a machine
   * client and tries a client-credentials grant, which no user-delegated
   * client is allowed. With one, a refused refresh ends in
   * {@link redirectToAuthorization}, which disables the client.
   */
  get redirectUrl(): string {
    return this.#config.login?.redirectUrl ?? "http://127.0.0.1/callback";
  }

  get clientMetadata(): OAuthClientMetadata {
    const { clientSecret } = this.#config.options;
    const scopes = scopeNames(this.#config.options.scopes);
    return {
      ...publicClientMetadata(
        this.#config.clientName ?? "Routecraft",
        registrationRedirect(this.redirectUrl),
      ),
      ...(clientSecret !== undefined
        ? { token_endpoint_auth_method: "client_secret_post" }
        : {}),
      ...scopeParam(scopes),
    };
  }

  state(): string {
    this.#state = randomBytes(16).toString("base64url");
    return this.#state;
  }

  /** The state the authorization request carried, for the callback to check. */
  get expectedState(): string | undefined {
    return this.#state;
  }

  /**
   * The scope a refresh asks for: what the login asked for, so a server
   * that wants the scope repeated on refresh gets it, plus `offline_access`
   * when the grant holds it, so the refresh still returns a refresh token.
   * A person who left optional scopes out is never asked for them here,
   * A sign-in that recorded nothing asks for what the vendor granted, else
   * for the required scopes. A scope the client no longer declares is
   * dropped.
   */
  scopeForRefresh(tokens: StoredOAuthTokens): string | undefined {
    const granted = parseScope(tokens.scope);
    const declared = scopeNames(this.#config.options.scopes);
    const held =
      this.#asked ??
      (granted.length > 0
        ? granted
        : requiredScopes(this.#config.options.scopes));
    const asked = held.filter((scope) => declared.includes(scope));
    if (asked.length === 0) return undefined;
    if (
      granted.includes("offline_access") &&
      !asked.includes("offline_access")
    ) {
      asked.push("offline_access");
    }
    return asked.join(" ");
  }

  /** The client id in use, once one is known: configured, registered or read with the tokens. */
  get clientId(): string | undefined {
    return this.#config.options.clientId ?? this.#client?.client_id;
  }

  /**
   * The SDK's hook, and its only caller: the configured client, or the one
   * the gateway registered for itself. An application answers the client
   * its stored tokens were issued to, and gives the credential up when it
   * names none. A login answers the stored registration for its redirect,
   * or `undefined`, which makes the SDK register.
   *
   * @throws RC5003 when an application's credential names no client, or the
   *   authorization server offers a login no way to register, or names a
   *   registration endpoint that is neither https nor loopback
   */
  async clientInformation(): Promise<StoredOAuthClientInformation | undefined> {
    const configured = configuredClient(this.#config.options);
    if (configured !== undefined) return configured;
    const login = this.#config.login;
    if (login === undefined) {
      const stored = await this.#config.store.get(this.#owner);
      this.#client = asConnectCredential(stored?.value)?.client;
      if (this.#client === undefined) {
        return this.#loginRequired(
          stored === undefined
            ? "it has no stored credential"
            : "its stored credential names no client the gateway registered for itself",
          stored,
        );
      }
      // The same run's token read takes this record, so the client and the
      // refresh token it presents come from one credential.
      this.#runRead = stored;
      return this.#client;
    }
    if (this.#client !== undefined) return this.#client;
    const stored = await this.#registrations.get(
      connectRegistrationOwner(this.#config.serverId),
    );
    const registration = asConnectRegistration(stored?.value);
    // Only for the redirect it named: the authorization server refuses any other.
    if (registration?.redirectUrl === registrationRedirect(login.redirectUrl)) {
      this.#client = registration.client;
      return registration.client;
    }
    const metadata = this.#discovery?.authorizationServerMetadata;
    if (
      metadata === undefined ||
      (metadata.client_id_metadata_document_supported === true &&
        login.clientMetadataUrl !== undefined)
    ) {
      return undefined;
    }
    if (metadata.registration_endpoint === undefined) {
      throw rcError("RC5003", undefined, {
        message: `MCP client "${this.#config.serverId}": its authorization server offers no way for the gateway to register itself here. Register an OAuth app with the vendor by hand and set connect({ clientId }).`,
      });
    }
    // The SDK holds the token endpoint to https and not this one. Plain
    // http only where the authorization server is itself on this machine.
    const field = `MCP client "${this.#config.serverId}": the registration endpoint its authorization server names`;
    assertUrl(metadata.registration_endpoint, field);
    if (
      new URL(metadata.registration_endpoint).protocol === "http:" &&
      !isLoopbackHostname(new URL(metadata.issuer).hostname)
    ) {
      throw rcError("RC5003", undefined, {
        message: `${field} must be an https URL, got "${metadata.registration_endpoint}": only an authorization server on this machine may name a loopback one.`,
      });
    }
    return undefined;
  }

  get #registrations(): CredentialStore {
    return this.#config.registrations ?? this.#config.store;
  }

  async #saveRegistration(client: StoredOAuthClientInformation): Promise<void> {
    const login = this.#config.login;
    if (login === undefined) return;
    this.#client = client;
    const owner = connectRegistrationOwner(this.#config.serverId);
    const current = await this.#registrations.get(owner);
    const registration: ConnectRegistration = {
      client,
      redirectUrl: registrationRedirect(login.redirectUrl),
    };
    // A write lost to a sign-in registering at the same moment is left lost:
    // each credential names the client its own tokens were issued to.
    await this.#registrations.put(owner, registration, {
      ifVersion: current?.version ?? null,
    });
  }

  /**
   * @param ctx - Present when the SDK reads for an auth run (a refresh),
   *   absent on the transport's per-request read
   */
  async tokens(ctx?: object): Promise<StoredOAuthTokens | undefined> {
    // A login starts from nothing: offered stored tokens, the SDK would
    // refresh them instead of asking the person to log in again.
    if (this.#config.login && this.#version === null) return undefined;
    const held = ctx !== undefined ? this.#runRead : undefined;
    this.#runRead = undefined;
    const stored = held ?? (await this.#config.store.get(this.#owner));
    const credential = asConnectCredential(stored?.value);
    if (stored === undefined || credential === undefined) {
      this.#version = null;
      if (ctx !== undefined) this.#refreshFrom = null;
      return undefined;
    }
    this.#version = stored.version;
    if (ctx !== undefined) this.#refreshFrom = stored.version;
    if (this.#discovery === undefined && credential.discovery !== undefined) {
      this.#discovery = credential.discovery;
    }
    this.#account = credential.account;
    this.#asked = credential.scopes;
    // Only a refresh run's own read: a per-request read that lands late
    // must not put another credential's client on the tokens this run saves.
    if (ctx !== undefined) this.#client = credential.client;
    return credential.tokens;
  }

  async saveTokens(tokens: StoredOAuthTokens): Promise<void> {
    const asked = this.#config.login?.scopes ?? this.#asked;
    const credential: ConnectCredential = {
      tokens,
      ...(this.#discovery !== undefined ? { discovery: this.#discovery } : {}),
      ...(this.#account !== undefined ? { account: this.#account } : {}),
      ...(asked !== undefined ? { scopes: asked } : {}),
      ...(this.#client !== undefined ? { client: this.#client } : {}),
    };
    if (this.#config.login) {
      // A login replaces whatever was there, and starts a new issue time.
      const current = await this.#config.store.get(this.#owner);
      const write = await this.#config.store.put(this.#owner, credential, {
        ifVersion: current?.version ?? null,
        issuedAt: Date.now(),
      });
      if (!write.written) {
        throw rcError("RC5070", undefined, {
          message: `The credential of MCP client "${this.#config.serverId}" changed while logging in; run the login again.`,
        });
      }
      this.#version = write.version;
      return;
    }
    // Only over the record this refresh read: a later per-request read must
    // not move the guard past a disconnect, or onto another account's record.
    const from = this.#refreshFrom;
    if (from === null) return;
    const write = await this.#config.store.put(this.#owner, credential, {
      ifVersion: from,
    });
    // Refused: the record was replaced or removed meanwhile. These tokens
    // serve this request; the next read takes what is stored.
    this.#refreshFrom = write.written ? write.version : null;
    this.#version = write.written
      ? write.version
      : (write.current?.version ?? null);
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    if (this.#config.login) {
      const extra = this.#config.options.authorizationParams ?? {};
      for (const [name, value] of Object.entries(extra)) {
        authorizationUrl.searchParams.set(name, value);
      }
      await this.#config.login.onAuthorizationUrl(authorizationUrl);
      return;
    }
    // Reached when the stored credential cannot be used, and also when the
    // authorization server could not be reached or answered a server error:
    // the SDK falls through to a new authorization either way. Only the
    // first disables; a credential still holding a refresh token is kept
    // for the next call to try again.
    const stored = await this.#config.store.get(this.#owner);
    const held = asConnectCredential(stored?.value);
    if (held?.tokens.refresh_token !== undefined) {
      throw rcError("RC5003", undefined, {
        message: `MCP client "${this.#config.serverId}" could not refresh its credential: the authorization server did not answer. The next call tries again.`,
      });
    }
    return this.#loginRequired(
      stored !== undefined && held === undefined
        ? "its stored credential is not one this build can read"
        : "its stored credential was refused or has no refresh token",
      stored,
    );
  }

  /**
   * Give up on the stored credential: the client is disabled, or the caller
   * offered a sign-in.
   *
   * @param judged - The record found unusable. A caller's is removed only
   *   at that version, so a sign-in that replaced it meanwhile is kept.
   */
  async #loginRequired(
    why: string,
    judged: StoredCredential | undefined,
  ): Promise<never> {
    const hint =
      this.#config.owner === undefined
        ? connectHint(this.#config.serverId)
        : "the caller is asked to sign in again on their next call";
    const reason = `${why}; ${hint}`;
    // A caller is offered a sign-in only while nothing is stored for them.
    if (this.#config.owner !== undefined && judged !== undefined) {
      const removed = await this.#config.store.delete(this.#owner, {
        ifVersion: judged.version,
      });
      this.#refreshFrom = null;
      this.#version = null;
      if (!removed) {
        throw rcError("RC5003", undefined, {
          message: `MCP client "${this.#config.serverId}": the caller's credential was replaced while it was being refreshed. The next call uses the new one.`,
        });
      }
    }
    this.#config.onLoginRequired?.(reason);
    throw rcError("RC5003", undefined, {
      message: `MCP client "${this.#config.serverId}" needs a login: ${reason}.`,
    });
  }

  saveCodeVerifier(codeVerifier: string): void {
    this.#codeVerifier = codeVerifier;
  }

  codeVerifier(): string {
    if (this.#codeVerifier === undefined) {
      throw rcError("RC5003", undefined, {
        message: `MCP client "${this.#config.serverId}": no login is in progress.`,
      });
    }
    return this.#codeVerifier;
  }

  async invalidateCredentials(
    scope: "all" | "client" | "tokens" | "verifier" | "discovery",
  ): Promise<void> {
    if (scope === "verifier" || scope === "all") this.#codeVerifier = undefined;
    if (scope === "discovery" || scope === "all") {
      this.#discovery = this.#configuredDiscovery();
    }
    if ((scope === "tokens" || scope === "all") && !this.#config.login) {
      // Only the record the refused refresh read: when another replica
      // refreshed meanwhile, its credential is newer than the one refused.
      if (this.#refreshFrom !== null) {
        await this.#config.store.delete(this.#owner, {
          ifVersion: this.#refreshFrom,
        });
      }
      this.#refreshFrom = null;
      this.#version = null;
    }
    // Only a self-registered client is forgotten; a configured clientId is configuration.
    if (
      (scope === "client" || scope === "all") &&
      this.#config.options.clientId === undefined
    ) {
      const refused = this.#client;
      this.#client = undefined;
      if (refused === undefined) return;
      // The stored registration goes only when it is the client just
      // refused: the next sign-in registers again, and nobody else's does.
      const owner = connectRegistrationOwner(this.#config.serverId);
      const stored = await this.#registrations.get(owner);
      if (
        stored !== undefined &&
        asConnectRegistration(stored.value)?.client.client_id ===
          refused.client_id
      ) {
        await this.#registrations.delete(owner, { ifVersion: stored.version });
      }
    }
  }

  saveDiscoveryState(state: OAuthDiscoveryState): void {
    this.#discovery = state;
  }

  discoveryState(): OAuthDiscoveryState | undefined {
    return this.#discovery;
  }

  /** The discovery state configuration pins, before any discovery runs. */
  #configuredDiscovery(): OAuthDiscoveryState | undefined {
    const server = this.#config.options.authorizationServer;
    return server === undefined
      ? undefined
      : { authorizationServerUrl: server };
  }
}

/**
 * The transport's view of a {@link StoreOAuthProvider}: the stored access
 * token on every request, and one refresh at a time on a 401.
 *
 * The SDK starts an auth run per 401, so calls sharing a connection that
 * meet an expired token together would each present the same refresh
 * token. Where the authorization server rotates refresh tokens, every run
 * after the first is refused, and one that detects reuse revokes the whole
 * grant. Concurrent 401s therefore wait on the run already in flight.
 *
 * @internal
 */
export function coalescedAuthProvider(
  provider: StoreOAuthProvider,
  network: { allowHttp: boolean },
): AuthProvider {
  let inFlight: Promise<void> | undefined;
  return {
    token: async () => (await provider.tokens())?.access_token,
    onUnauthorized(ctx) {
      inFlight ??= (async () => {
        const sdk = await loadMcpClientSdk("mcp (http client)");
        // The 401's `resource_metadata` is left unread: the remote writes it,
        // and it would choose where the refresh token is presented.
        const { scope } = sdk.extractWWWAuthenticateParams(ctx.response);
        const result = await sdk.auth(provider, {
          serverUrl: ctx.serverUrl,
          fetchFn: guardedOAuthFetch(new URL(ctx.serverUrl), network),
          ...(scope !== undefined ? { scope } : {}),
        });
        if (result !== "AUTHORIZED") throw new sdk.UnauthorizedError();
      })().finally(() => {
        inFlight = undefined;
      });
      return inFlight;
    },
  };
}

/**
 * The OAuth provider a client declared with {@link connect} authenticates
 * through, over its stored credential: what the application and
 * `craft mcp pin` both connect with.
 *
 * @internal
 */
export function storedAuthProvider(
  serverId: string,
  auth: McpConnectAuth,
  store: CredentialStore,
  onLoginRequired: (reason: string) => void,
  network: { allowHttp: boolean },
): AuthProvider {
  return coalescedAuthProvider(
    new StoreOAuthProvider({
      serverId,
      options: auth.options,
      store,
      onLoginRequired,
    }),
    network,
  );
}

/**
 * The login `craft connect <serverId>` runs for a client declared with
 * {@link connect}: the authorization code flow with PKCE, through the
 * person's browser, ending with the credential in the store.
 *
 * @internal
 */
export function connectLogin(
  serverId: string,
  url: string,
  auth: McpConnectAuth,
  options: {
    allowHttp?: boolean | undefined;
    /** The name a vendor shows for a client this login registers. */
    clientName?: string | undefined;
  } = {},
): CredentialLogin {
  return {
    id: serverId,
    owner: connectOwner(serverId),
    description: url,
    ...(callsAsCaller(auth) ? { callers: true as const } : {}),
    ...(auth.options.clientId === undefined
      ? { keeps: [connectRegistrationOwner(serverId)] }
      : {}),
    async login(store, io) {
      const sdk = await loadMcpClientSdk("craft connect");
      const provider = new StoreOAuthProvider({
        serverId,
        options: auth.options,
        store,
        ...(options.clientName !== undefined
          ? { clientName: options.clientName }
          : {}),
        login: {
          redirectUrl: io.redirectUrl,
          onAuthorizationUrl: (authorizationUrl) =>
            io.openUrl(authorizationUrl),
        },
      });
      // Before discovery: the login sends the code and the tokens here.
      const serverUrl = assertRemoteUrl(
        url,
        options.allowHttp === true,
        `mcpPlugin: clients.${serverId}.url`,
      );
      const scope = scopeParam(scopeNames(auth.options.scopes));
      const fetchFn = guardedOAuthFetch(serverUrl, {
        allowHttp: options.allowHttp === true,
      });
      if (
        (await sdk.auth(provider, { serverUrl, fetchFn, ...scope })) ===
        "AUTHORIZED"
      )
        return;
      const callback = await io.waitForCallback();
      const refused = callback.get("error");
      if (refused !== null) {
        const detail = callback.get("error_description");
        throw rcError("RC5003", undefined, {
          message: `The login to MCP client "${serverId}" was refused: ${refused}${detail ? ` (${detail})` : ""}.`,
        });
      }
      // The state ties the redirect to the request this process made, so
      // a redirect forged at the loopback port cannot plant its own code.
      if (callback.get("state") !== provider.expectedState) {
        throw rcError("RC5003", undefined, {
          message: `The login to MCP client "${serverId}" came back with a state this login did not send; run it again.`,
        });
      }
      const authorizationCode = callback.get("code");
      if (authorizationCode === null) {
        throw rcError("RC5003", undefined, {
          message: `The login to MCP client "${serverId}" came back without an authorization code.`,
        });
      }
      const iss = callback.get("iss");
      await sdk.auth(provider, {
        serverUrl,
        fetchFn,
        authorizationCode,
        ...(iss !== null ? { iss } : {}),
      });
    },
  };
}

/**
 * An absolute https URL. Plain http is accepted for a loopback host only,
 * because a client secret, tokens or the gateway's registration travel to it.
 */
function assertUrl(value: string, field: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw rcError("RC5003", undefined, {
      message: `${field} must be an absolute URL, got "${value}".`,
    });
  }
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && isLoopbackHostname(url.hostname))
  ) {
    throw rcError("RC5003", undefined, {
      message: `${field} must be an https URL, got "${value}": credentials pass through it.`,
    });
  }
}
