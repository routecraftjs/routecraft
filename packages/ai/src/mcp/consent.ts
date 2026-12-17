import { randomBytes } from "node:crypto";
import {
  MemoryCredentialStore,
  rcError,
  takeCredential,
  type Authority,
  type CredentialRevocation,
  type PathClaim,
  type Principal,
} from "@routecraft/routecraft";
import { principalIdentity } from "@routecraft/routecraft/internal";
import "../errors.ts";
import type {
  McpBrowserIdentity,
  McpBrowserPerson,
  McpConnectionRow,
  McpConnectionSource,
  McpConnectStatus,
  McpConnectView,
  McpSignInChoice,
} from "./browser-identity.ts";
import {
  callerOwner,
  chooseCaller,
  isKeyAuth,
  StoreOAuthProvider,
  storedScopes,
  type ConnectCredential,
  type KeyCredential,
  type McpConnectAuth,
  type McpUpstreamAccount,
} from "./connect.ts";
import {
  ConnectionListing,
  methodOf,
  partiesOf,
} from "./connection-listing.ts";
import {
  grantOf,
  mayConnect,
  reasonOf,
  requireStore,
  withinRuleTime,
  type CallerClient,
  type CallerGrantsHost,
} from "./grant-support.ts";
import { PendingSignIns, type Flow } from "./pending-sign-ins.ts";
import { guardedOAuthFetch } from "./oauth-fetch.ts";
import {
  chosenScopes,
  parseScope,
  SCOPE_TOKEN,
  scopeChoices,
  scopeNames,
  scopeParam,
} from "./scope-choice.ts";
import { assertRemoteUrl, loadMcpClientSdk } from "./sdk.ts";
import type { McpCallerGrant, McpCallerGrants } from "./port.ts";
import {
  claimedName,
  keyAccount,
  lookupFailureOf,
  type LookupFailure,
} from "./upstream-account.ts";
import { VendorReturn } from "./vendor-return.ts";
import { firstInCauses } from "./cause-chain.ts";
import { remainingGrants, revokeAtVendor } from "./revoke.ts";

/** The longest vendor account name kept beside a grant. */
const ACCOUNT_NAME_MAX = 200;

/** The longest key a person may paste: longer is no vendor's key. */
const KEY_MAX = 4_096;

/**
 * The caller of a call to a per-caller client: who they are, and the
 * authority that admitted them, which alone can say they are live.
 */
export interface McpCaller {
  readonly principal: Principal | undefined;
  readonly authority: Authority;
  /** The correlation id of the call, carried onto the grant events it causes. */
  readonly correlationId?: string | undefined;
}

/**
 * What a sign-in link asks for: `"more-access"` asks to grant scopes a
 * connected account lacks.
 *
 * @internal
 */
export type ConsentKind = "sign-in" | "more-access";

/** What a sign-in link is bound to on the AI2005 or AI2006 it rides on. */
interface ConsentBinding {
  readonly url: string;
  readonly kind: ConsentKind;
  /** Who the call was made for, so only that caller is shown the link. */
  readonly caller: string;
}

/** The sign-in link of each AI2005 and AI2006, beside the error and never in its message. */
const CONSENT = new WeakMap<Error, ConsentBinding>();

/**
 * The sign-in link an `AI2005` or `AI2006` carries: where the caller signs
 * in at the vendor, or grants the access a call lacked, so the call works
 * when it runs again. The link stays off the error's message, which
 * reaches logs and events.
 *
 * @param error - What the call threw, or an error wrapping it
 * @returns The link, or `undefined` when the error carries none
 *
 * @example
 * ```ts
 * craft()
 *   .id("summarise-drive")
 *   .error((error) => {
 *     const link = consentUrlOf(error);
 *     if (link !== undefined) return { signIn: link };
 *     throw error;
 *   })
 *   .from(direct())
 *   .to(mcp("drive:search"));
 * ```
 */
export function consentUrlOf(error: unknown): string | undefined {
  return consentOf(error)?.url;
}

/**
 * The binding {@link consentUrlOf} reads, walked through causes.
 *
 * @internal
 */
function consentOf(error: unknown): ConsentBinding | undefined {
  return firstInCauses(error, (link) => CONSENT.get(link));
}

/**
 * The binding on `error`, only when its link was made for `caller`: a
 * route that called on someone else's behalf must not hand that person's
 * sign-in to this caller.
 *
 * @internal
 */
export function consentFor(
  error: unknown,
  caller: Principal | undefined,
): ConsentBinding | undefined {
  const consent = consentOf(error);
  return consent !== undefined && consent.caller === callerIdentity(caller)
    ? consent
    : undefined;
}

/**
 * The caller's principal when the application admitted it, else `undefined`:
 * the one gate every per-caller credential path passes.
 *
 * @internal
 */
export function admittedPrincipal(
  caller: McpCaller | undefined,
): Principal | undefined {
  const principal = caller?.principal;
  return principal !== undefined && caller!.authority.isAuthentic(principal)
    ? principal
    : undefined;
}

/**
 * Who a sign-in link was made for, as {@link consentFor} compares it.
 *
 * @internal
 */
export function callerIdentity(principal: Principal | undefined): string {
  return JSON.stringify(principalIdentity(principal));
}

/**
 * Bind a sign-in link to the `AI2005` or `AI2006` it rides on, for `caller`
 * alone.
 *
 * @internal
 */
export function bindConsent(
  error: Error,
  url: string,
  kind: ConsentKind,
  caller: Principal,
): void {
  CONSENT.set(error, { url, kind, caller: callerIdentity(caller) });
}

/** One per-caller client as its caller sees it. */
export interface McpConnection {
  readonly serverId: string;
  /** `undefined` when the gateway could not work out whose credential applies. */
  readonly connected: boolean | undefined;
}

/**
 * The per-caller credentials of the clients that call as their caller: the
 * owner key each call uses, and the vendor sign-in a caller without one is
 * sent through.
 *
 * A call finds its caller's credential or fails with `AI2005` and a link to
 * the sign-in plugin's confirm screen; it never falls back to another
 * credential. The gateway serves no page. The plugin proves who is in the
 * browser, shows what is about to be connected and for whom, and asks this
 * class to begin; the vendor then redirects back to
 * `{path}/connect/callback`, the one address a browser is answered at
 * here, where the grant is checked and stored. A vendor that takes a client
 * by its metadata document fetches `{path}/connect/client.json`.
 *
 * A ticket is not a capability: only the holder's own person, or one the
 * client's `mayConnect` admits, can describe or begin it, so a forwarded
 * link connects nothing.
 *
 * Pending sign-ins live in this process's memory: an application run as
 * several replicas must route a caller's sign-in back to the replica that
 * started it.
 *
 * @internal
 */
export class CallerGrants implements McpCallerGrants, McpConnectionSource {
  readonly #host: CallerGrantsHost;
  readonly #identity: McpBrowserIdentity;
  readonly #pending = new PendingSignIns();
  readonly #listing: ConnectionListing;
  readonly #return: VendorReturn;

  /**
   * @param host - The plugin's side: events, the store, the clients
   * @param base - `{resource}{path}/connect`, whose `/callback` the vendor redirects to
   * @param identity - The sign-in plugin: who a browser is, and its screens
   */
  constructor(host: CallerGrantsHost, base: URL, identity: McpBrowserIdentity) {
    this.#host = host;
    this.#identity = identity;
    this.#listing = new ConnectionListing(host, this.#pending);
    this.#return = new VendorReturn(host, base, identity, {
      pending: this.#pending,
      keep: (flow, auth, upstream, credential) =>
        this.#keep(flow, auth, upstream, credential),
      refusedPerson: (flow) => this.#refusedPerson(flow),
    });
  }

  /** Where the vendor redirects once the caller signed in. */
  get redirectUrl(): string {
    return this.#return.redirectUrl;
  }

  /** Where the gateway's client metadata document is served; `undefined` off https. */
  get clientMetadataUrl(): string | undefined {
    return this.#return.clientMetadataUrl;
  }

  /** The paths {@link handle} answers, for the ingress to route. */
  get claims(): readonly PathClaim[] {
    return this.#return.claims;
  }

  /**
   * Answer the vendor's redirect back, or serve the client metadata
   * document. `undefined` when the path is neither.
   */
  handle(request: Request): Promise<Response | undefined> {
    return this.#return.handle(request);
  }

  /**
   * The store owner a call to a per-caller client uses.
   *
   * @throws AI2005 when the call has no admitted caller (with no link), or
   *   the caller holds no credential (with a link bound to it)
   * @throws RC5003 when a hop of the caller has no issuer, or no credential
   *   store is installed
   */
  async grantFor(
    serverId: string,
    auth: McpConnectAuth,
    caller: McpCaller | undefined,
  ): Promise<McpCallerGrant> {
    const principal = admittedPrincipal(caller);
    if (principal === undefined) {
      throw rcError("AI2005", undefined, {
        message: `MCP client "${serverId}" calls with each caller's own credential, and this call has no caller the application admitted, so there is no one to sign in.`,
      });
    }
    const holder = chooseCaller(serverId, auth, principal);
    const owner = callerOwner(serverId, holder);
    const store = requireStore(this.#host, serverId);
    if ((await store.get(owner)) !== undefined) return { owner, holder };
    throw this.#signInRequired(
      serverId,
      owner,
      holder,
      principal,
      caller!.correlationId,
    );
  }

  /**
   * The store owner of a caller's credential for a per-caller client, or
   * `undefined` when the caller is not admitted or holds none. Never hands
   * out a sign-in link: the tool listing asks, and a listing is no call.
   */
  async heldOwner(
    serverId: string,
    caller: McpCaller | undefined,
  ): Promise<string | undefined> {
    const principal = admittedPrincipal(caller);
    if (principal === undefined) {
      return undefined;
    }
    const held = await this.#listing.own(serverId, principal);
    return held?.connected === true ? held.owner : undefined;
  }

  /**
   * The AI2005 for a caller who holds no credential, with a link to the
   * confirm screen of a fresh or still-pending ticket bound to it. Drops the
   * connection the caller had, whose provider read a credential that is gone.
   *
   * @internal
   */
  #signInRequired(
    serverId: string,
    owner: string,
    holder: Principal,
    caller: Principal,
    correlationId?: string,
  ): Error {
    this.#host.evict(owner);
    const flow = this.#pending.open(serverId, owner, holder);
    this.#host.emit("plugin:mcp:grant:required", {
      ...grantOf(serverId, owner),
      ...(correlationId !== undefined ? { correlationId } : {}),
    });
    const error = rcError("AI2005", undefined, {
      message: `MCP client "${serverId}" holds no credential for this caller; they are handed a link to sign in at the vendor.`,
    });
    bindConsent(
      error,
      this.#identity.connectUrl(flow.id).href,
      "sign-in",
      caller,
    );
    return error;
  }

  /**
   * The AI2006 for a caller whose vendor account lacks a scope a call
   * needs, with a link to a ticket that offers those scopes switched on.
   * The connection stays until a new sign-in replaces it.
   */
  #moreAccessRequired(
    serverId: string,
    grant: McpCallerGrant,
    caller: Principal,
    grantable: readonly string[],
    correlationId?: string,
  ): Error {
    const flow = this.#pending.open(
      serverId,
      grant.owner,
      grant.holder,
      grantable,
    );
    this.#host.emit("plugin:mcp:grant:required", {
      ...grantOf(serverId, grant.owner),
      reason: "scope",
      ...(correlationId !== undefined ? { correlationId } : {}),
    });
    const error = rcError("AI2006", undefined, {
      message: `MCP client "${serverId}" was refused for want of access this caller's vendor account does not grant; they are handed a link to grant it.`,
    });
    bindConsent(
      error,
      this.#identity.connectUrl(flow.id).href,
      "more-access",
      caller,
    );
    return error;
  }

  /**
   * The scopes a person could grant to clear a vendor's 403
   * `insufficient_scope`: those it named that the client declares and the
   * stored connection does not hold. `undefined` for any other failure, or
   * when a new sign-in could not clear the refusal: it names a scope the
   * client does not declare, or the connection holds every one it names.
   */
  async #grantable(
    serverId: string,
    owner: string,
    cause: unknown,
  ): Promise<readonly string[] | undefined> {
    const sdk = await loadMcpClientSdk("mcpPlugin");
    const needed = firstInCauses(cause, (link) =>
      sdk.InsufficientScopeError.isInstance(link)
        ? parseScope(link.requiredScope)
        : undefined,
    );
    if (needed === undefined) return undefined;
    const auth = this.#host.client(serverId)?.auth;
    const declared =
      auth === undefined || isKeyAuth(auth)
        ? []
        : scopeNames(auth.options.scopes);
    const undeclared = needed.filter((scope) => !declared.includes(scope));
    if (undeclared.length > 0 && auth !== undefined && !isKeyAuth(auth)) {
      this.#host.logger.warn(
        {
          serverId,
          scopes: undeclared
            .filter((scope) => scope.length <= 128 && SCOPE_TOKEN.test(scope))
            .slice(0, 8),
        },
        "The vendor refused a call for want of scopes the client does not declare in connect({ scopes }); a person can grant only declared ones",
      );
    }
    if (undeclared.length > 0) return undefined;
    const held = await this.#held(serverId, owner);
    const grantable = needed.filter((scope) => !held?.includes(scope));
    return grantable.length > 0 ? grantable : undefined;
  }

  /**
   * After a failed call on a caller's credential: the AI2006 to throw when
   * the vendor refused it for a scope the account lacks, or the AI2005
   * when the failure removed the credential (the vendor refused its
   * refresh), so the caller is handed a link instead of a bare failure.
   * The holder is the one the call ran for: the client's `owner` is not
   * asked again.
   */
  async afterFailure(
    serverId: string,
    caller: McpCaller | undefined,
    grant: McpCallerGrant,
    cause: unknown,
  ): Promise<Error | undefined> {
    const principal = caller?.principal;
    if (principal === undefined) return undefined;
    const grantable = await this.#grantable(serverId, grant.owner, cause);
    if (grantable !== undefined) {
      return this.#moreAccessRequired(
        serverId,
        grant,
        principal,
        grantable,
        caller!.correlationId,
      );
    }
    const store = this.#host.store();
    try {
      if (store === undefined || (await store.get(grant.owner)) !== undefined) {
        return undefined;
      }
    } catch {
      return undefined;
    }
    return this.#signInRequired(
      serverId,
      grant.owner,
      grant.holder,
      principal,
      caller!.correlationId,
    );
  }

  /** A caller's credential stopped working: tell the operator, drop its connection. */
  lost(serverId: string, owner: string, reason: string): void {
    this.#host.evict(owner);
    this.#host.logger.info(
      { serverId, reason },
      "MCP caller credential is no longer usable; the caller signs in again on their next call",
    );
    this.#host.emit("plugin:mcp:grant:lost", {
      ...grantOf(serverId, owner),
      reason,
    });
  }

  /**
   * The vendor answered a caller's pasted key with 401: remove that key, so
   * their next call hands them a link to paste a new one. A key replaced
   * since the connection read it is left alone.
   */
  async keyRefused(
    serverId: string,
    owner: string,
    version: number,
  ): Promise<void> {
    this.#host.evict(owner);
    try {
      const removed = await requireStore(this.#host, serverId).delete(owner, {
        ifVersion: version,
      });
      if (!removed) return;
    } catch (error) {
      this.#host.logger.warn(
        { err: error, serverId, phase: "store" },
        reasonOf(error),
      );
      return;
    }
    this.#host.logger.info(
      { serverId },
      "The vendor refused a caller's key; they paste a new one on their next call",
    );
    this.#host.emit("plugin:mcp:grant:lost", {
      ...grantOf(serverId, owner),
      reason: "key-refused",
    });
  }

  /**
   * A caller's per-caller clients, whether they are signed in to each, and
   * the address of the sign-in plugin's connections screen.
   *
   * @returns `undefined` when the call has no caller the application admitted
   */
  async connections(
    caller: McpCaller | undefined,
  ): Promise<{ url: string; clients: McpConnection[] } | undefined> {
    const principal = admittedPrincipal(caller);
    if (principal === undefined) {
      return undefined;
    }
    const clients: McpConnection[] = [];
    for (const serverId of this.#host.callerClients()) {
      const held = await this.#listing.own(serverId, principal);
      clients.push({ serverId, connected: held?.connected });
    }
    return { url: this.#identity.connectionsUrl.href, clients };
  }

  /** Forget every pending sign-in. */
  clear(): void {
    this.#pending.clear();
  }

  async list(person: McpBrowserPerson): Promise<readonly McpConnectionRow[]> {
    return this.#listing.rows(person);
  }

  async ticket(
    person: McpBrowserPerson,
    rowId: string,
  ): Promise<string | undefined> {
    const held = await this.#listing.find(person, rowId);
    return held === undefined
      ? undefined
      : this.#pending.open(held.serverId, held.owner, held.holder).id;
  }

  async describe(
    person: McpBrowserPerson,
    ticket: string,
  ): Promise<McpConnectView | { readonly status: McpConnectStatus }> {
    const flow = this.#pending.live(ticket);
    if (flow === undefined || flow.starting === true) {
      return { status: "expired" };
    }
    const client = this.#host.client(flow.serverId);
    if (client === undefined) return { status: "expired" };
    if (!(await mayConnect(this.#host, person, flow.holder, client.auth))) {
      return { status: "not-you" };
    }
    const [holder, ...via] = partiesOf(flow.holder);
    const scopes = isKeyAuth(client.auth)
      ? undefined
      : scopeChoices(
          client.auth.options.scopes,
          await this.#held(flow.serverId, flow.owner),
          flow.needed,
        );
    return {
      serverId: flow.serverId,
      method: methodOf(client.auth),
      holder: holder!,
      via,
      anyAccount: client.auth.options.account === undefined,
      ...(scopes !== undefined ? { scopes } : {}),
    };
  }

  /** The scopes the stored connection of `owner` holds, when one is stored and readable. */
  async #held(
    serverId: string,
    owner: string,
  ): Promise<readonly string[] | undefined> {
    try {
      const stored = await requireStore(this.#host, serverId).get(owner);
      return storedScopes(stored?.value);
    } catch (error) {
      this.#host.logger.warn(
        { err: error, serverId, phase: "read" },
        "MCP caller credential could not be read to tell which scopes it holds",
      );
      return undefined;
    }
  }

  async begin(
    person: McpBrowserPerson,
    ticket: string,
    choice?: McpSignInChoice,
  ): Promise<
    | { readonly location: URL; readonly setCookie: string }
    | { readonly status: McpConnectStatus }
  > {
    const confirmed = await this.#confirmed(person, ticket, "oauth");
    if ("status" in confirmed) return confirmed;
    const { flow, client } = confirmed;
    const declared = client.auth.options.scopes;
    const asked = chosenScopes(declared, choice?.scopes);
    if (asked === undefined) {
      delete flow.starting;
      this.#host.logger.warn(
        { serverId: flow.serverId, phase: "start" },
        "The scopes chosen on the confirm screen leave out a required scope, name one the client does not declare, or are none at all",
      );
      return { status: "failed" };
    }
    let redirect: URL | undefined;
    const memory = new MemoryCredentialStore();
    const provider = new StoreOAuthProvider({
      serverId: flow.serverId,
      options: client.auth.options,
      store: memory,
      registrations: requireStore(this.#host, flow.serverId),
      clientName: this.#host.clientName,
      login: {
        redirectUrl: this.redirectUrl,
        onAuthorizationUrl: (authorizationUrl) => {
          redirect = authorizationUrl;
        },
        ...(this.clientMetadataUrl !== undefined
          ? { clientMetadataUrl: this.clientMetadataUrl }
          : {}),
        ...(asked.length > 0 ? { scopes: asked } : {}),
      },
    });
    try {
      const sdk = await loadMcpClientSdk("mcp (sign-in)");
      const serverUrl = assertRemoteUrl(
        client.url,
        client.allowHttp === true,
        `mcpPlugin: clients.${flow.serverId}.url`,
      );
      const fetchFn = guardedOAuthFetch(serverUrl, {
        allowHttp: client.allowHttp === true,
      });
      await sdk.auth(provider, {
        serverUrl,
        fetchFn,
        ...scopeParam(asked),
      });
      if (!this.#pending.holds(flow)) return { status: "expired" };
      const state = provider.expectedState;
      if (redirect === undefined || state === undefined) {
        throw new Error("the authorization server asked for no sign-in");
      }
      const cookie = randomBytes(32).toString("base64url");
      this.#pending.begun(flow, {
        by: [person.issuer, person.subject],
        cookie,
        state,
        provider,
        memory,
        serverUrl,
        fetchFn,
      });
      return {
        location: redirect,
        setCookie: this.#return.setCookie(flow, cookie),
      };
    } catch (error) {
      this.#host.logger.warn(
        { err: error, serverId: flow.serverId, phase: "start" },
        reasonOf(error),
      );
      this.#pending.drop(flow);
      return { status: "failed" };
    }
  }

  async enter(
    person: McpBrowserPerson,
    ticket: string,
    key: string,
  ): Promise<{ readonly status: McpConnectStatus }> {
    const confirmed = await this.#confirmed(person, ticket, "secret");
    if ("status" in confirmed) return confirmed;
    const { flow, client } = confirmed;
    const auth = client.auth;
    if (!isKeyAuth(auth)) return { status: "failed" };
    if (!usableKey(key)) {
      delete flow.starting;
      this.#host.emit("plugin:mcp:grant:refused", {
        ...grantOf(flow.serverId, flow.owner),
        reason: "key",
      });
      return { status: "invalid" };
    }
    return {
      status: await this.#pending.spend(flow, () =>
        this.#keep(
          flow,
          auth,
          keyAccount(key, auth, client.allowHttp === true),
          { key },
        ),
      ),
    };
  }

  async disconnect(person: McpBrowserPerson, rowId: string): Promise<boolean> {
    const held = await this.#listing.find(person, rowId);
    if (held === undefined) return false;
    this.#pending.cancel(held.owner);
    const { removed, value } = await takeCredential(
      requireStore(this.#host, held.serverId),
      held.owner,
    );
    this.#host.evict(held.owner);
    if (!removed) return false;
    this.#host.logger.info(
      { serverId: held.serverId },
      "MCP caller signed out of a client",
    );
    this.#host.emit("plugin:mcp:grant:lost", {
      ...grantOf(held.serverId, held.owner),
      reason: "signed-out",
    });
    await this.#revoke(held.serverId, held.owner, value);
    return true;
  }

  /**
   * End a removed grant at the vendor, where the vendor offers that. The
   * local delete has already happened, so a failure here is only reported.
   */
  async #revoke(
    serverId: string,
    owner: string,
    value: unknown,
  ): Promise<void> {
    const auth = this.#host.client(serverId)?.auth;
    if (auth === undefined || isKeyAuth(auth)) return;
    // takeCredential falls back to a delete without the value when it cannot
    // read it, which leaves nothing to send to the vendor.
    const revocation: CredentialRevocation =
      value === undefined
        ? { status: "failed", reason: "unread" }
        : await revokeAtVendor(
            value,
            auth.options,
            remainingGrants(requireStore(this.#host, serverId), serverId),
          );
    if (revocation.status !== "failed") return;
    this.#host.logger.warn(
      { serverId, phase: "revoke", reason: revocation.reason },
      "The vendor did not confirm it ended a disconnected grant; it stays listed there until the person removes it or it expires",
    );
    this.#host.emit("plugin:mcp:grant:unrevoked", {
      ...grantOf(serverId, owner),
      reason: revocation.reason,
    });
  }

  /**
   * The live ticket a person confirmed on the screen for `method`, and its
   * client, once the person may connect for its holder; otherwise the
   * status the screen shows. The ticket must still be pending after the
   * rule, and is claimed before this returns, so of two uses at once only
   * the first goes on.
   */
  async #confirmed(
    person: McpBrowserPerson,
    ticket: string,
    method: "oauth" | "secret",
  ): Promise<
    | { readonly flow: Flow; readonly client: CallerClient }
    | { readonly status: McpConnectStatus }
  > {
    const flow = this.#pending.live(ticket);
    if (flow === undefined || flow.starting === true) {
      return { status: "expired" };
    }
    const client = this.#host.client(flow.serverId);
    if (client === undefined) return { status: "expired" };
    if (methodOf(client.auth) !== method) {
      this.#host.logger.warn(
        { serverId: flow.serverId, phase: "start" },
        method === "oauth"
          ? "A client whose callers paste a key has no vendor sign-in to begin; the screen takes the key with enter()"
          : "A client whose callers sign in at the vendor takes no pasted key; the screen begins the sign-in with begin()",
      );
      return { status: "failed" };
    }
    if (!(await mayConnect(this.#host, person, flow.holder, client.auth))) {
      this.#refusedPerson(flow);
      return { status: "not-you" };
    }
    if (flow.starting === true || !this.#pending.holds(flow)) {
      return { status: "expired" };
    }
    flow.starting = true;
    return { flow, client };
  }

  /**
   * Keep a new grant or key once the client's `account` rule admits it, and
   * say how it ended. A disconnect while the rule ran keeps nothing.
   */
  async #keep(
    flow: Flow,
    auth: McpConnectAuth,
    upstream: McpUpstreamAccount,
    credential: ConnectCredential | KeyCredential,
  ): Promise<McpConnectStatus> {
    const vetted = await this.#vetted(flow, auth, upstream);
    if (vetted.status !== undefined) return vetted.status;
    if (flow.cancelled === true) return "expired";
    try {
      await this.#store(flow, {
        ...credential,
        ...(vetted.account !== undefined ? { account: vetted.account } : {}),
      });
    } catch (error) {
      this.#host.logger.warn(
        { err: error, serverId: flow.serverId, phase: "store" },
        reasonOf(error),
      );
      return "failed";
    }
    this.#host.evict(flow.owner);
    this.#host.emit(
      "plugin:mcp:grant:stored",
      grantOf(flow.serverId, flow.owner),
    );
    return "connected";
  }

  /**
   * The client's `account` rule on a new grant or key, and the account name
   * to keep beside it. A refusal is reported and comes back as the status
   * the screen shows: the vendor refusing a pasted key's lookup is
   * `invalid`, any other refusal `wrong-account`.
   */
  async #vetted(
    flow: Flow,
    auth: McpConnectAuth,
    upstream: McpUpstreamAccount,
  ): Promise<
    | { readonly status: McpConnectStatus; readonly account?: undefined }
    | { readonly status?: undefined; readonly account: string | undefined }
  > {
    const { account: rule, accountName } = auth.options;
    const keyed = isKeyAuth(auth);
    if (typeof rule === "function") {
      let accepted = false;
      let failure: LookupFailure | undefined;
      try {
        accepted =
          (await withinRuleTime(
            rule(flow.holder, upstream),
            "connect({ account })",
          )) === true;
      } catch (error) {
        if (keyed) failure = lookupFailureOf(error);
        this.#host.logger.warn(
          { err: error, serverId: flow.serverId, phase: "account-rule" },
          reasonOf(error),
        );
      }
      if (!accepted) {
        if (failure === "unavailable") return { status: "failed" };
        if (upstream.claims === undefined && !keyed) {
          this.#host.logger.warn(
            { serverId: flow.serverId, phase: "account-rule" },
            "The vendor returned no usable ID token, so an account rule that reads its claims refuses every sign-in; ask for the openid and email scopes, or read the account with upstream.json()",
          );
        }
        this.#host.emit("plugin:mcp:grant:refused", {
          ...grantOf(flow.serverId, flow.owner),
          reason: failure === "refused" ? "key" : "account",
        });
        return { status: failure === "refused" ? "invalid" : "wrong-account" };
      }
    }
    let name: string | undefined;
    try {
      name = await withinRuleTime(
        (accountName ?? claimedName)(upstream),
        "connect({ accountName })",
      );
    } catch (error) {
      // The name is for the person's screen; the grant does not depend on it.
      this.#host.logger.warn(
        { err: error, serverId: flow.serverId, phase: "account-name" },
        reasonOf(error),
      );
    }
    return {
      account:
        typeof name === "string" && name !== ""
          ? name.slice(0, ACCOUNT_NAME_MAX)
          : undefined,
    };
  }

  #refusedPerson(flow: Flow): void {
    this.#host.emit("plugin:mcp:grant:refused", {
      ...grantOf(flow.serverId, flow.owner),
      reason: "other-person",
    });
  }

  async #store(
    flow: Flow,
    credential: ConnectCredential | KeyCredential,
  ): Promise<void> {
    const store = requireStore(this.#host, flow.serverId);
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = await store.get(flow.owner);
      const write = await store.put(flow.owner, credential, {
        ifVersion: current?.version ?? null,
        issuedAt: Date.now(),
      });
      if (write.written) return;
    }
    throw rcError("RC5070", undefined, {
      message: `The credential of a caller of MCP client "${flow.serverId}" kept changing while it was stored.`,
    });
  }
}

/**
 * A key one header value can carry: not blank, no longer than any vendor's,
 * and printable ASCII only, since a header value is bytes and a control
 * character would end it early.
 */
function usableKey(key: unknown): key is string {
  return (
    typeof key === "string" &&
    key.trim() === key &&
    key !== "" &&
    key.length <= KEY_MAX &&
    /^[\x20-\x7e]+$/.test(key)
  );
}
