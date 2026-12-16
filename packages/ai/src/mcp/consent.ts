import { createHash, randomBytes } from "node:crypto";
import {
  isRoutecraftError,
  callerCredentialPrefix,
  MemoryCredentialStore,
  parseCallerCredentialOwner,
  rcError,
  timingSafeStringEqual,
  type Authority,
  type CredentialStore,
  type EventDetailsMap,
  type Logger,
  type PathClaim,
  type Principal,
} from "@routecraft/routecraft";
import {
  parseCookies,
  principalIdentity,
} from "@routecraft/routecraft/internal";
import "../errors.ts";
import type { McpGrantEvent } from "../errors.ts";
import type {
  McpBrowserIdentity,
  McpBrowserPerson,
  McpConnectionParty,
  McpConnectionRow,
  McpConnectionSource,
  McpConnectStatus,
  McpConnectView,
} from "./browser-identity.ts";
import {
  asConnectCredential,
  callerOwner,
  chooseCaller,
  connectOwner,
  publicClientMetadata,
  StoreOAuthProvider,
  type ConnectCredential,
  type McpConnectAuth,
  type McpUpstreamAccount,
} from "./connect.ts";
import { assertRemoteUrl, loadMcpClientSdk } from "./sdk.ts";
import type { McpCallerGrant, McpCallerGrants } from "./port.ts";
import type { McpClientHttpConfig } from "./types.ts";

const CALLBACK = "/callback";
const CLIENT_METADATA = "/client.json";

function getOnly(): Response {
  return new Response(null, { status: 405, headers: { allow: "GET" } });
}

/** How long a ticket stays usable. */
const FLOW_TTL_MS = 10 * 60_000;

/** The most sign-ins pending at once; the oldest is dropped past it. */
const MAX_FLOWS = 1_000;
/** Sign-ins one holder can have open at once: the pending ticket and the ones already at the vendor. */
const MAX_FLOWS_PER_OWNER = 4;

/** How long the account rule's `json()` waits for the vendor. */
const ACCOUNT_LOOKUP_TIMEOUT_MS = 10_000;

/** The most of the vendor's answer `json()` reads. */
const ACCOUNT_LOOKUP_MAX_BYTES = 1_000_000;

/** The longest vendor account name kept beside a grant. */
const ACCOUNT_NAME_MAX = 200;

/**
 * How long an application rule (`mayConnect`, `account`, `accountName`)
 * may run before it counts as a refusal: longer than the account lookup it
 * may make, so a slow vendor fails that lookup first.
 */
const RULE_TIMEOUT_MS = ACCOUNT_LOOKUP_TIMEOUT_MS + 5_000;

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

/** A vendor account a person holds or may connect, with the store owner behind it. */
interface Held {
  readonly serverId: string;
  readonly owner: string;
  readonly holder: Principal;
  readonly connected: boolean | undefined;
  readonly account?: string;
}

/** A ticket: one pending vendor sign-in for one holder. */
interface Flow {
  readonly id: string;
  readonly serverId: string;
  readonly owner: string;
  /** Whose grant it is: the caller, or the hop the client's `owner` picked. */
  readonly holder: Principal;
  readonly expires: number;
  /** Set before the first wait of a start, so a second one cannot run beside it. */
  starting?: true;
  /** Set by a disconnect of this owner, so a return already under way stores nothing. */
  cancelled?: true;
  started?: {
    /** The person the sign-in plugin proved when the sign-in began. */
    readonly by: readonly [string, string];
    readonly cookie: string;
    readonly state: string;
    readonly provider: StoreOAuthProvider;
    readonly memory: MemoryCredentialStore;
    readonly serverUrl: URL;
  };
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
  readonly #base: URL;
  readonly #identity: McpBrowserIdentity;
  readonly #flows = new Map<string, Flow>();
  /** Flows whose vendor return is being answered: spent, and not yet stored. */
  readonly #returning = new Set<Flow>();
  readonly #byOwner = new Map<string, string>();
  readonly #byState = new Map<string, string>();

  /**
   * @param host - The plugin's side: events, the store, the clients
   * @param base - `{resource}{path}/connect`, whose `/callback` the vendor redirects to
   * @param identity - The sign-in plugin: who a browser is, and its screens
   */
  constructor(host: CallerGrantsHost, base: URL, identity: McpBrowserIdentity) {
    this.#host = host;
    this.#base = base;
    this.#identity = identity;
  }

  /** Where the vendor redirects once the caller signed in. */
  get redirectUrl(): string {
    return `${this.#base.href}${CALLBACK}`;
  }

  /**
   * Where the gateway's client metadata document is served, for a vendor
   * that takes a client by one; `undefined` off https, where no vendor
   * would fetch it.
   */
  get clientMetadataUrl(): string | undefined {
    return this.#secure ? `${this.#base.href}${CLIENT_METADATA}` : undefined;
  }

  /** The paths {@link handle} answers, for the ingress to route. */
  get claims(): readonly PathClaim[] {
    return [CALLBACK, CLIENT_METADATA].map((path) => ({
      kind: "exact" as const,
      path: `${this.#base.pathname}${path}`,
      methods: ["GET"],
    }));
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
    const held = await this.#own(serverId, principal);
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
    const flow = this.#pendingFlow(serverId, owner, holder);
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
      const held = await this.#own(serverId, principal);
      clients.push({ serverId, connected: held?.connected });
    }
    return { url: this.#identity.connectionsUrl.href, clients };
  }

  /** Forget every pending sign-in. */
  clear(): void {
    this.#flows.clear();
    this.#byOwner.clear();
    this.#byState.clear();
  }

  async list(person: McpBrowserPerson): Promise<readonly McpConnectionRow[]> {
    const rows: McpConnectionRow[] = [];
    for (const held of await this.#heldBy(person)) {
      rows.push(
        rowOf(
          held.connected === true && held.account === undefined
            ? await this.#withAccount(held)
            : held,
        ),
      );
    }
    return rows;
  }

  async ticket(
    person: McpBrowserPerson,
    rowId: string,
  ): Promise<string | undefined> {
    const held = (await this.#heldBy(person)).find(
      (candidate) => rowId === rowIdOf(candidate.owner),
    );
    return held === undefined
      ? undefined
      : this.#pendingFlow(held.serverId, held.owner, held.holder).id;
  }

  async describe(
    person: McpBrowserPerson,
    ticket: string,
  ): Promise<McpConnectView | { readonly status: McpConnectStatus }> {
    const flow = this.#live(ticket);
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
    const flow = this.#live(ticket);
    if (flow === undefined || flow.starting === true) {
      return { status: "expired" };
    }
    const client = this.#host.client(flow.serverId);
    if (client === undefined) return { status: "expired" };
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
      if (this.#flows.get(flow.id) !== flow) return { status: "expired" };
      const state = provider.expectedState;
      if (redirect === undefined || state === undefined) {
        throw new Error("the authorization server asked for no sign-in");
      }
      const cookie = randomBytes(32).toString("base64url");
      flow.started = {
        by: [person.issuer, person.subject],
        cookie,
        state,
        provider,
        memory,
        serverUrl,
      };
      this.#byState.set(state, flow.id);
      return {
        location: redirect,
        setCookie: `${this.#cookieName(flow)}=${cookie}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${FLOW_TTL_MS / 1000}${this.#secure ? "; Secure" : ""}`,
      };
    } catch (error) {
      this.#host.logger.warn(
        { err: error, serverId: flow.serverId, phase: "start" },
        reasonOf(error),
      );
      this.#drop(flow);
      return { status: "failed" };
    }
  }

  async disconnect(person: McpBrowserPerson, rowId: string): Promise<boolean> {
    const held = (await this.#heldBy(person)).find(
      (candidate) => rowId === rowIdOf(candidate.owner),
    );
    if (held === undefined) return false;
    for (const flow of [...this.#flows.values(), ...this.#returning]) {
      if (flow.owner !== held.owner) continue;
      flow.cancelled = true;
      this.#drop(flow);
    }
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
   * Answer the vendor's redirect back, always with a redirect to the
   * sign-in plugin's result screen, or serve the client metadata document.
   * `undefined` when the path is neither.
   */
  async handle(request: Request): Promise<Response | undefined> {
    const url = new URL(request.url);
    if (url.pathname === `${this.#base.pathname}${CLIENT_METADATA}`) {
      return this.#clientMetadata(request);
    }
    if (url.pathname !== `${this.#base.pathname}${CALLBACK}`) return undefined;
    if (request.method !== "GET") return getOnly();
    try {
      return await this.#callback(request, url);
    } catch (error) {
      this.#host.logger.warn({ err: error, phase: "return" }, reasonOf(error));
      try {
        return this.#result(undefined, "failed");
      } catch {
        return new Response(null, {
          status: 500,
          headers: { "cache-control": "no-store" },
        });
      }
    }
  }

  /**
   * The client metadata document a vendor fetches to learn who is asking:
   * one for every client the gateway registers by it, so it names no scope.
   */
  #clientMetadata(request: Request): Response {
    if (request.method !== "GET") return getOnly();
    if (this.clientMetadataUrl === undefined) {
      return new Response(null, { status: 404 });
    }
    return Response.json(
      {
        client_id: this.clientMetadataUrl,
        ...publicClientMetadata(this.#host.clientName, this.redirectUrl),
      },
      { headers: { "cache-control": "public, max-age=3600" } },
    );
  }

  async #callback(request: Request, url: URL): Promise<Response> {
    const id = this.#byState.get(url.searchParams.get("state") ?? "");
    const flow = this.#live(id ?? null);
    const started = flow?.started;
    if (flow === undefined || started === undefined) {
      return this.#result(undefined, "expired");
    }
    const presented = cookieOf(request, this.#cookieName(flow));
    if (
      presented === undefined ||
      !timingSafeStringEqual(presented, started.cookie)
    ) {
      // Another browser than the one that began: the flow stays for its own.
      return this.#result(flow, "not-you");
    }
    // One use: whatever happens next, this flow is spent.
    this.#drop(flow);
    this.#returning.add(flow);
    try {
      return await this.#finish(request, url, flow, started);
    } finally {
      this.#returning.delete(flow);
    }
  }

  async #finish(
    request: Request,
    url: URL,
    flow: Flow,
    started: NonNullable<Flow["started"]>,
  ): Promise<Response> {
    // The cookie is the binding. A sign-in that lapsed while the person was
    // at the vendor is no reason to throw the grant away; another person in
    // this browser is.
    const now = await this.#identity.identify(request).catch((error) => {
      this.#host.logger.warn(
        { err: error, serverId: flow.serverId, phase: "identify" },
        reasonOf(error),
      );
      return undefined;
    });
    if (
      now !== undefined &&
      (now.issuer !== started.by[0] || now.subject !== started.by[1])
    ) {
      this.#refusedPerson(flow);
      return this.#result(flow, "not-you");
    }
    if (url.searchParams.get("error") !== null) {
      this.#host.emit("plugin:mcp:grant:refused", {
        ...grantOf(flow.serverId, flow.owner),
        reason: "denied",
      });
      return this.#result(flow, "declined");
    }
    const code = url.searchParams.get("code");
    const client = this.#host.client(flow.serverId);
    let credential: ConnectCredential | undefined;
    let clientId: string | undefined;
    try {
      if (code === null || client === undefined) {
        throw new Error("no authorization code came back");
      }
      const sdk = await loadMcpClientSdk("mcp (sign-in)");
      const iss = url.searchParams.get("iss");
      await sdk.auth(started.provider, {
        serverUrl: started.serverUrl,
        authorizationCode: code,
        ...(iss !== null ? { iss } : {}),
      });
      const held = await started.memory.get(connectOwner(flow.serverId));
      credential = asConnectCredential(held?.value);
      if (credential === undefined) throw new Error("no tokens came back");
      clientId = started.provider.clientId;
      if (clientId === undefined) throw new Error("no client was in use");
    } catch (error) {
      this.#host.logger.warn(
        { err: error, serverId: flow.serverId, phase: "exchange" },
        reasonOf(error),
      );
      this.#host.emit("plugin:mcp:grant:refused", {
        ...grantOf(flow.serverId, flow.owner),
        reason: "exchange",
      });
      return this.#result(flow, "failed");
    }
    const { account: rule, accountName } = client!.auth.options;
    const upstream = upstreamAccount(
      credential,
      clientId!,
      started.provider.discoveryState()?.authorizationServerMetadata?.issuer,
      client!.allowHttp === true,
    );
    if (typeof rule === "function") {
      let accepted = false;
      try {
        accepted =
          (await withinRuleTime(
            rule(flow.holder, upstream),
            "connect({ account })",
          )) === true;
      } catch (error) {
        this.#host.logger.warn(
          { err: error, serverId: flow.serverId, phase: "account-rule" },
          reasonOf(error),
        );
      }
      if (!accepted) {
        if (upstream.claims === undefined) {
          this.#host.logger.warn(
            { serverId: flow.serverId, phase: "account-rule" },
            "The vendor returned no usable ID token, so an account rule that reads its claims refuses every sign-in; ask for the openid and email scopes, or read the account with upstream.json()",
          );
        }
        this.#host.emit("plugin:mcp:grant:refused", {
          ...grantOf(flow.serverId, flow.owner),
          reason: "account",
        });
        return this.#result(flow, "wrong-account");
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
    if (flow.cancelled === true) return this.#result(flow, "expired");
    try {
      await this.#store(flow, {
        ...credential,
        ...(typeof name === "string" && name !== ""
          ? { account: name.slice(0, ACCOUNT_NAME_MAX) }
          : {}),
      });
    } catch (error) {
      this.#host.logger.warn(
        { err: error, serverId: flow.serverId, phase: "store" },
        reasonOf(error),
      );
      return this.#result(flow, "failed");
    }
    this.#host.evict(flow.owner);
    this.#host.emit(
      "plugin:mcp:grant:stored",
      grantOf(flow.serverId, flow.owner),
    );
    return this.#result(flow, "connected");
  }

  /** Send the browser to the sign-in plugin's result screen. */
  #result(flow: Flow | undefined, status: McpConnectStatus): Response {
    const target = this.#identity.resultUrl({
      ...(flow !== undefined ? { serverId: flow.serverId } : {}),
      status,
    });
    return new Response(null, {
      status: 303,
      headers: { location: target.href, "cache-control": "no-store" },
    });
  }

  #refusedPerson(flow: Flow): void {
    this.#host.emit("plugin:mcp:grant:refused", {
      ...grantOf(flow.serverId, flow.owner),
      reason: "other-person",
    });
  }

  async #store(flow: Flow, credential: ConnectCredential): Promise<void> {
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

  /**
   * Everything `person` holds or may connect: their own account at each
   * client, the accounts agents hold for them, and the accounts and pending
   * sign-ins of holders the client's `mayConnect` admits them for.
   *
   * Only the person's own records are listed, and a client's other holders
   * only when it has a `mayConnect` rule. No value is read here: the
   * account a row names is read by {@link list}, for the rows it shows.
   */
  async #heldBy(person: McpBrowserPerson): Promise<Held[]> {
    const found = new Map<string, Held>();
    const principal = this.#principalOf(person);
    for (const serverId of this.#host.callerClients()) {
      const own = await this.#own(serverId, principal);
      if (
        own !== undefined &&
        (await this.#mayConnect(
          person,
          own.holder,
          this.#host.client(serverId)!.auth,
        ))
      ) {
        found.set(own.owner, own);
      }
    }
    const candidates = await this.#storedFor(person);
    for (const flow of this.#flows.values()) {
      if (flow.expires > Date.now()) {
        candidates.push({
          serverId: flow.serverId,
          owner: flow.owner,
          holder: flow.holder,
          connected: false,
        });
      }
    }
    // Asked at once, so a slow rule holds the screen for one rule time, not one per row.
    const admitted = await Promise.all(
      candidates.map(async (candidate) => {
        if (found.get(candidate.owner)?.connected === true) return false;
        const client = this.#host.client(candidate.serverId);
        return (
          client !== undefined &&
          this.#host.callerClients().includes(candidate.serverId) &&
          (await this.#mayConnect(person, candidate.holder, client.auth))
        );
      }),
    );
    candidates.forEach((candidate, index) => {
      if (admitted[index] === true) found.set(candidate.owner, candidate);
    });
    return [...found.values()];
  }

  /**
   * The stored grants `person` could be shown, by owner key alone: their
   * own at each client, and every holder's at a client with a `mayConnect`
   * rule, the one way another holder could be admitted.
   */
  async #storedFor(person: McpBrowserPerson): Promise<Held[]> {
    const store = this.#host.store();
    if (store === undefined) return [];
    const principal = this.#principalOf(person);
    const stored: Held[] = [];
    try {
      for (const serverId of this.#host.callerClients()) {
        const others =
          this.#host.client(serverId)?.auth.options.mayConnect !== undefined;
        const prefix = callerCredentialPrefix(
          connectOwner(serverId),
          others ? undefined : person,
        );
        for (const { owner } of await store.list({ prefix })) {
          const parsed = parseCallerCredentialOwner(owner);
          if (parsed === undefined) continue;
          stored.push({
            serverId,
            owner,
            holder: asPerson(principalOfChain(parsed.chain), principal),
            connected: true,
          });
        }
      }
    } catch (error) {
      this.#host.logger.warn({ err: error, phase: "read" }, reasonOf(error));
    }
    return stored;
  }

  /** A stored row with the vendor account kept beside its credential. */
  async #withAccount(held: Held): Promise<Held> {
    try {
      const stored = await this.#requireStore(held.serverId).get(held.owner);
      if (stored === undefined) return held;
      const account = asConnectCredential(stored.value)?.account;
      return account === undefined ? held : { ...held, account };
    } catch (error) {
      this.#host.logger.warn(
        { err: error, serverId: held.serverId, phase: "read" },
        reasonOf(error),
      );
      return held;
    }
  }

  /**
   * A caller's own account at one client. A client whose `owner` cannot be
   * worked out for this caller yields nothing; a store that cannot be read
   * leaves `connected` unknown.
   */
  async #own(serverId: string, caller: Principal): Promise<Held | undefined> {
    const client = this.#host.client(serverId);
    if (client === undefined) return undefined;
    let holder: Principal;
    let owner: string;
    try {
      holder = chooseCaller(serverId, client.auth, caller);
      owner = callerOwner(serverId, holder);
    } catch (error) {
      this.#host.logger.warn(
        { err: error, serverId, phase: "owner" },
        reasonOf(error),
      );
      return undefined;
    }
    try {
      const stored = await this.#requireStore(serverId).get(owner);
      const account = asConnectCredential(stored?.value)?.account;
      return {
        serverId,
        owner,
        holder,
        connected: stored !== undefined,
        ...(account !== undefined ? { account } : {}),
      };
    } catch (error) {
      this.#host.logger.warn(
        { err: error, serverId, phase: "read" },
        reasonOf(error),
      );
      return { serverId, owner, holder, connected: undefined };
    }
  }

  #pendingFlow(serverId: string, owner: string, holder: Principal): Flow {
    this.#sweep();
    const existing = this.#live(this.#byOwner.get(owner) ?? null);
    // A started flow has a person at the vendor: it stays, and a new ticket goes beside it.
    if (existing !== undefined && existing.starting !== true) {
      return existing;
    }
    // One holder's repeats push out only that holder's own sign-ins.
    const own = [...this.#flows.values()].filter(
      (each) => each.owner === owner,
    );
    for (const each of own.slice(0, -(MAX_FLOWS_PER_OWNER - 1))) {
      this.#drop(each);
    }
    while (this.#flows.size >= MAX_FLOWS) {
      const all = [...this.#flows.values()];
      const oldest = all.find((each) => each.starting !== true) ?? all[0];
      if (oldest === undefined) break;
      this.#drop(oldest);
    }
    const flow: Flow = {
      id: randomBytes(32).toString("base64url"),
      serverId,
      owner,
      holder,
      expires: Date.now() + FLOW_TTL_MS,
    };
    this.#flows.set(flow.id, flow);
    this.#byOwner.set(owner, flow.id);
    return flow;
  }

  #live(id: string | null): Flow | undefined {
    if (id === null) return undefined;
    const flow = this.#flows.get(id);
    if (flow === undefined) return undefined;
    if (flow.expires > Date.now()) return flow;
    this.#drop(flow);
    return undefined;
  }

  #sweep(): void {
    const now = Date.now();
    for (const flow of this.#flows.values()) {
      if (flow.expires <= now) this.#drop(flow);
    }
  }

  #drop(flow: Flow): void {
    this.#flows.delete(flow.id);
    if (this.#byOwner.get(flow.owner) === flow.id)
      this.#byOwner.delete(flow.owner);
    if (flow.started !== undefined) this.#byState.delete(flow.started.state);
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

  get #secure(): boolean {
    return this.#base.protocol === "https:";
  }

  /**
   * One cookie per sign-in, so two sign-ins open in one browser do not
   * overwrite each other. `__Host-` binds it to this origin, and needs
   * https to be set at all.
   */
  #cookieName(flow: Flow): string {
    const tag = createHash("sha256")
      .update(flow.id)
      .digest("base64url")
      .slice(0, 16);
    return `${this.#secure ? "__Host-" : ""}rc-connect-${tag}`;
  }
}

/** A row's id: the store owner behind it, unreadable and of fixed length. */
function rowIdOf(owner: string): string {
  return createHash("sha256").update(owner).digest("base64url");
}

function rowOf(held: Held): McpConnectionRow {
  const [holder, ...via] = partiesOf(held.holder);
  return {
    id: rowIdOf(held.owner),
    serverId: held.serverId,
    method: "oauth",
    connected: held.connected,
    holder: holder!,
    via,
    ...(held.account !== undefined ? { account: held.account } : {}),
  };
}

/** A holder and each of its actor hops, as a screen names them. */
function partiesOf(holder: Principal): McpConnectionParty[] {
  const parties: McpConnectionParty[] = [];
  const seen = new Set<Principal>();
  for (let hop: Principal | undefined = holder; hop; hop = hop.actor) {
    if (seen.has(hop)) break;
    seen.add(hop);
    parties.push({
      issuer: hop.issuer ?? "",
      subject: hop.subject,
      ...(typeof hop.email === "string" && hop.email !== ""
        ? { email: hop.email }
        : {}),
    });
  }
  return parties;
}

/** The holder an owner key was built from, with nothing but its identity. */
function principalOfChain(
  chain: ReadonlyArray<readonly [string, string]>,
): Principal {
  let actor: Principal | undefined;
  for (let index = chain.length - 1; index >= 0; index--) {
    const [issuer, subject] = chain[index]!;
    actor = {
      kind: "custom",
      scheme: "bearer",
      issuer,
      subject,
      ...(actor !== undefined ? { actor } : {}),
    };
  }
  return actor!;
}

/**
 * An owner key keeps an issuer and subject only, and an account rule reads
 * the person's email. So a holder whose first hop is `person` is returned
 * as `person` (who has no actor of their own), keeping its actor; another
 * holder keeps its bare identity.
 */
function asPerson(holder: Principal, person: Principal): Principal {
  if (holder.issuer !== person.issuer || holder.subject !== person.subject) {
    return holder;
  }
  return holder.actor === undefined
    ? person
    : { ...person, actor: holder.actor };
}

/** The account name a vendor's ID token gives, when it gives one. */
function claimedName(upstream: McpUpstreamAccount): string | undefined {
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
function upstreamAccount(
  credential: ConnectCredential,
  clientId: string,
  issuer: string | undefined,
  allowHttp: boolean,
): McpUpstreamAccount {
  return {
    claims: idTokenClaims(credential.tokens.id_token, clientId, issuer),
    async json(target) {
      const url = assertRemoteUrl(
        target,
        allowHttp,
        "connect({ account }): the URL given to upstream.json()",
      );
      const response = await fetch(url, {
        headers: {
          accept: "application/json",
          authorization: `Bearer ${credential.tokens.access_token}`,
          "user-agent": "Routecraft",
        },
        redirect: "error",
        signal: AbortSignal.timeout(ACCOUNT_LOOKUP_TIMEOUT_MS),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        const refused = response.status === 401 || response.status === 403;
        throw rcError(refused ? "RC5012" : "RC5001", undefined, {
          message: `The account rule's lookup at "${url.origin}" answered ${response.status}.`,
        });
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      const reader = response.body?.getReader();
      for (;;) {
        const { done, value: chunk } = (await reader?.read()) ?? { done: true };
        if (done || chunk === undefined) break;
        size += chunk.byteLength;
        if (size > ACCOUNT_LOOKUP_MAX_BYTES) {
          await reader?.cancel().catch(() => undefined);
          throw rcError("RC5001", undefined, {
            message: `The account rule's lookup at "${url.origin}" answered more than the rule reads.`,
          });
        }
        chunks.push(chunk);
      }
      return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    },
  };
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

function grantOf(serverId: string, owner: string): McpGrantEvent {
  return { serverId, holder: parseCallerCredentialOwner(owner)?.chain ?? [] };
}

function cookieOf(request: Request, name: string): string | undefined {
  return parseCookies(request.headers.get("cookie"))[name];
}

/** What went wrong, as the boundary's log line. */
function reasonOf(error: unknown): string {
  if (isRoutecraftError(error)) return error.meta.message;
  return error instanceof Error ? error.message : String(error);
}

/**
 * `result` of an application rule, or a rejection once it has run longer
 * than {@link RULE_TIMEOUT_MS}: a rule that never settles must not hold a
 * screen or a vendor's return open. The rule itself is not stopped.
 */
async function withinRuleTime<T>(
  result: T | Promise<T>,
  rule: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      result,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `${rule} did not answer within ${RULE_TIMEOUT_MS / 1000}s.`,
              ),
            ),
          RULE_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
