import { randomBytes } from "node:crypto";
import {
  isRoutecraftError,
  MemoryCredentialStore,
  rcError,
  type Authority,
  type CredentialStore,
  type EventDetailsMap,
  type Logger,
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
} from "./browser-identity.ts";
import {
  callerOwner,
  chooseCaller,
  isKeyAuth,
  StoreOAuthProvider,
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
import { grantOf, reasonOf, withinRuleTime } from "./grant-support.ts";
import { FLOW_TTL_MS, PendingSignIns, type Flow } from "./pending-sign-ins.ts";
import { assertRemoteUrl, loadMcpClientSdk } from "./sdk.ts";
import type { McpCallerGrant, McpCallerGrants } from "./port.ts";
import type { McpClientHttpConfig } from "./types.ts";
import { claimedName, keyAccount } from "./upstream-account.ts";
import { VendorReturn } from "./vendor-return.ts";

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

/** What a sign-in link is bound to on the AI2005 it rides on. */
interface ConsentBinding {
  readonly url: string;
  /** Who the call was made for, so only that caller is shown the link. */
  readonly caller: string;
}

/** The sign-in link of each AI2005, beside the error and never in its message. */
const CONSENT = new WeakMap<Error, ConsentBinding>();

/**
 * The sign-in link an `AI2005` carries: where the caller signs in at the
 * vendor so the call works when it runs again. The link stays off the
 * error's message, which reaches logs and events.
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
  let current = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth++) {
    const found = CONSENT.get(current);
    if (found !== undefined) return found;
    current = current.cause;
  }
  return undefined;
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

function callerIdentity(principal: Principal | undefined): string {
  return JSON.stringify(principalIdentity(principal));
}

/** The grant events the sign-in emits. */
type GrantEvent =
  | "plugin:mcp:grant:required"
  | "plugin:mcp:grant:stored"
  | "plugin:mcp:grant:refused"
  | "plugin:mcp:grant:lost";

/** What the grants need from the plugin that owns them. */
export interface CallerGrantsHost {
  readonly logger: Pick<Logger, "info" | "warn">;
  /** Brands the person a sign-in plugin proved, for the application's own rules. */
  readonly authority: Authority;
  emit<K extends GrantEvent>(event: K, details: EventDetailsMap[K]): void;
  /** The credential store, or `undefined` when none is installed. */
  store(): CredentialStore | undefined;
  /** A configured HTTP client declared with `connect()`, by id. */
  client(
    serverId: string,
  ): (McpClientHttpConfig & { auth: McpConnectAuth }) | undefined;
  /** The name a vendor shows a person signing in to a client the gateway registered for itself. */
  readonly clientName: string;
  /** The ids of the clients that call as their caller, in declaration order. */
  callerClients(): readonly string[];
  /** Drop the connection a caller's grant is open on, so the next call reads the store again. */
  evict(owner: string): void;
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
    this.#listing = new ConnectionListing(host, {
      pending: this.#pending,
      mayConnect: (person, holder, auth) =>
        this.#mayConnect(person, holder, auth),
      principalOf: (person) => this.#principalOf(person),
    });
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
    const principal = caller?.principal;
    if (principal === undefined || !caller!.authority.isAuthentic(principal)) {
      throw rcError("AI2005", undefined, {
        message: `MCP client "${serverId}" calls with each caller's own credential, and this call has no caller the application admitted, so there is no one to sign in.`,
      });
    }
    const holder = chooseCaller(serverId, auth, principal);
    const owner = callerOwner(serverId, holder);
    const store = this.#requireStore(serverId);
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
    const principal = caller?.principal;
    if (principal === undefined || !caller!.authority.isAuthentic(principal)) {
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
    CONSENT.set(error, {
      url: this.#identity.connectUrl(flow.id).href,
      caller: callerIdentity(caller),
    });
    return error;
  }

  /**
   * After a failed call on a caller's credential: the AI2005 to throw when
   * the failure removed the credential (the vendor refused its refresh),
   * so the caller is handed a link instead of a bare failure. The holder
   * is the one the call ran for: the client's `owner` is not asked again.
   */
  async lostDuring(
    serverId: string,
    caller: McpCaller | undefined,
    grant: McpCallerGrant,
  ): Promise<Error | undefined> {
    const principal = caller?.principal;
    if (principal === undefined) return undefined;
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
      const removed = await this.#requireStore(serverId).delete(owner, {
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
    const principal = caller?.principal;
    if (principal === undefined || !caller!.authority.isAuthentic(principal)) {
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
    if (!(await this.#mayConnect(person, flow.holder, client.auth))) {
      return { status: "not-you" };
    }
    const [holder, ...via] = partiesOf(flow.holder);
    return {
      serverId: flow.serverId,
      method: methodOf(client.auth),
      holder: holder!,
      via,
      anyAccount: client.auth.options.account === undefined,
    };
  }

  async begin(
    person: McpBrowserPerson,
    ticket: string,
  ): Promise<
    | { readonly location: URL; readonly setCookie: string }
    | { readonly status: McpConnectStatus }
  > {
    const flow = this.#pending.live(ticket);
    if (flow === undefined || flow.starting === true) {
      return { status: "expired" };
    }
    const client = this.#host.client(flow.serverId);
    if (client === undefined) return { status: "expired" };
    if (isKeyAuth(client.auth)) {
      this.#host.logger.warn(
        { serverId: flow.serverId, phase: "start" },
        "A client whose callers paste a key has no vendor sign-in to begin; the screen takes the key with enter()",
      );
      return { status: "failed" };
    }
    if (!(await this.#mayConnect(person, flow.holder, client.auth))) {
      this.#refusedPerson(flow);
      return { status: "not-you" };
    }
    // The rule above may have waited: a second begin can have won meanwhile.
    if (flow.starting === true) return { status: "expired" };
    flow.starting = true;
    let redirect: URL | undefined;
    const memory = new MemoryCredentialStore();
    const provider = new StoreOAuthProvider({
      serverId: flow.serverId,
      options: client.auth.options,
      store: memory,
      registrations: this.#requireStore(flow.serverId),
      clientName: this.#host.clientName,
      login: {
        redirectUrl: this.redirectUrl,
        onAuthorizationUrl: (authorizationUrl) => {
          redirect = authorizationUrl;
        },
        ...(this.clientMetadataUrl !== undefined
          ? { clientMetadataUrl: this.clientMetadataUrl }
          : {}),
      },
    });
    try {
      const sdk = await loadMcpClientSdk("mcp (sign-in)");
      const serverUrl = assertRemoteUrl(
        client.url,
        client.allowHttp === true,
        `mcpPlugin: clients.${flow.serverId}.url`,
      );
      const asked = client.auth.options.scopes;
      await sdk.auth(provider, {
        serverUrl,
        ...(asked && asked.length > 0 ? { scope: asked.join(" ") } : {}),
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
      });
      return {
        location: redirect,
        setCookie: `${this.#return.cookieName(flow)}=${cookie}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${FLOW_TTL_MS / 1000}${this.#return.secure ? "; Secure" : ""}`,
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
    const flow = this.#pending.live(ticket);
    if (flow === undefined || flow.starting === true) {
      return { status: "expired" };
    }
    const client = this.#host.client(flow.serverId);
    if (client === undefined) return { status: "expired" };
    if (!isKeyAuth(client.auth)) return { status: "failed" };
    if (!(await this.#mayConnect(person, flow.holder, client.auth))) {
      this.#refusedPerson(flow);
      return { status: "not-you" };
    }
    if (flow.starting === true) return { status: "expired" };
    if (!usableKey(key)) {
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
          client.auth,
          keyAccount(key, client.auth, client.allowHttp === true),
          { key },
        ),
      ),
    };
  }

  async disconnect(person: McpBrowserPerson, rowId: string): Promise<boolean> {
    const held = await this.#listing.find(person, rowId);
    if (held === undefined) return false;
    this.#pending.cancel(held.owner);
    const removed = await this.#requireStore(held.serverId).delete(held.owner);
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
    return true;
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
    if (typeof rule === "function") {
      let accepted = false;
      let refusedKey = false;
      try {
        accepted =
          (await withinRuleTime(
            rule(flow.holder, upstream),
            "connect({ account })",
          )) === true;
      } catch (error) {
        refusedKey =
          isKeyAuth(auth) && isRoutecraftError(error) && error.rc === "RC5012";
        this.#host.logger.warn(
          { err: error, serverId: flow.serverId, phase: "account-rule" },
          reasonOf(error),
        );
      }
      if (!accepted) {
        if (upstream.claims === undefined && !isKeyAuth(auth)) {
          this.#host.logger.warn(
            { serverId: flow.serverId, phase: "account-rule" },
            "The vendor returned no usable ID token, so an account rule that reads its claims refuses every sign-in; ask for the openid and email scopes, or read the account with upstream.json()",
          );
        }
        this.#host.emit("plugin:mcp:grant:refused", {
          ...grantOf(flow.serverId, flow.owner),
          reason: refusedKey ? "key" : "account",
        });
        return { status: refusedKey ? "invalid" : "wrong-account" };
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
    const store = this.#requireStore(flow.serverId);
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

  /**
   * Whether `person` connects for `holder`: always for a holder whose own
   * subject they are, and for another only by the client's `mayConnect`.
   */
  async #mayConnect(
    person: McpBrowserPerson,
    holder: Principal,
    auth: McpConnectAuth,
  ): Promise<boolean> {
    if (holder.issuer === person.issuer && holder.subject === person.subject) {
      return true;
    }
    const rule = auth.options.mayConnect;
    if (rule === undefined) return false;
    try {
      return (
        (await withinRuleTime(
          rule(this.#principalOf(person), holder),
          "connect({ mayConnect })",
        )) === true
      );
    } catch (error) {
      this.#host.logger.warn(
        { err: error, phase: "may-connect" },
        reasonOf(error),
      );
      return false;
    }
  }

  /** The person as the principal the application's own rules read. */
  #principalOf(person: McpBrowserPerson): Principal {
    return this.#host.authority.brand({
      kind: "custom",
      scheme: "browser",
      issuer: person.issuer,
      subject: person.subject,
      ...(person.email !== undefined ? { email: person.email } : {}),
      ...(person.emailVerified !== undefined
        ? { claims: { email_verified: person.emailVerified } }
        : {}),
      ...(person.name !== undefined ? { name: person.name } : {}),
      ...(person.roles !== undefined ? { roles: [...person.roles] } : {}),
    });
  }

  #requireStore(serverId: string): CredentialStore {
    const store = this.#host.store();
    if (store === undefined) {
      throw rcError("RC5003", undefined, {
        message: `MCP client "${serverId}" keeps each caller's credential in the credential store, and none is installed.`,
      });
    }
    return store;
  }
}

/**
 * A key one header value can carry: not blank, no longer than any vendor's,
 * and no control character that would end the header early.
 */
function usableKey(key: unknown): key is string {
  return (
    typeof key === "string" &&
    key.trim() === key &&
    key !== "" &&
    key.length <= KEY_MAX &&
    ![...key].some((char) => char < " " || char === "\u007f")
  );
}
