import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  isLoopbackHostname,
  MemoryCredentialStore,
  parseCallerCredentialOwner,
  rcError,
  type Authority,
  type CredentialStore,
  type Logger,
  type Principal,
} from "@routecraft/routecraft";
import "../errors.ts";
import type { McpGrantEvent } from "../errors.ts";
import {
  asConnectCredential,
  callerOwner,
  chooseCaller,
  connectOwner,
  StoreOAuthProvider,
  type ConnectCredential,
  type McpConnectAuth,
  type McpUpstreamAccount,
} from "./connect.ts";
import { assertRemoteUrl, loadMcpClientSdk } from "./sdk.ts";
import type { McpClientHttpConfig } from "./types.ts";

/** How long a sign-in link stays usable. */
const FLOW_TTL_MS = 10 * 60_000;

/** The most sign-ins pending at once; the oldest is dropped past it. */
const MAX_FLOWS = 1_000;

/** How long the account rule's `json()` waits for the vendor. */
const ACCOUNT_LOOKUP_TIMEOUT_MS = 10_000;

/** The most of the vendor's answer `json()` reads. */
const ACCOUNT_LOOKUP_MAX_BYTES = 1_000_000;

/**
 * The caller of a call to a per-caller client: who they are, and the
 * authority that admitted them, which alone can say they are live.
 *
 * @internal
 */
export interface McpCaller {
  readonly principal: Principal | undefined;
  readonly authority: Authority;
}

/** What a sign-in link is bound to on the AI2005 it rides on. */
interface ConsentBinding {
  readonly url: string;
  readonly flowId: string;
  /** Who the call was made for, so only that caller is shown the link. */
  readonly caller: string;
  readonly serverId: string;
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
export function consentOf(error: unknown): ConsentBinding | undefined {
  let current = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth++) {
    const found = CONSENT.get(current);
    if (found !== undefined) return found;
    current = current.cause;
  }
  return undefined;
}

/**
 * A stable identity for a principal and its actor chain, for telling
 * whether the caller of a tool call is the one a link was made for.
 *
 * @internal
 */
export function callerIdentity(principal: Principal | undefined): string {
  const chain: Array<[string | null, string]> = [];
  const seen = new Set<Principal>();
  for (let hop = principal; hop !== undefined && !seen.has(hop); hop = hop.actor) {
    seen.add(hop);
    chain.push([hop.issuer ?? null, hop.subject]);
  }
  return JSON.stringify(chain);
}

/** What the grants need from the plugin that owns them. */
export interface CallerGrantsHost {
  readonly logger: Pick<Logger, "info" | "warn">;
  emit(event: string, details: Record<string, unknown>): void;
  /** The credential store, or `undefined` when none is installed. */
  store(): CredentialStore | undefined;
  /** A configured HTTP client declared with `connect()`, by id. */
  client(
    serverId: string,
  ): (McpClientHttpConfig & { auth: McpConnectAuth }) | undefined;
  /** Drop the connection a caller's grant is open on, so the next call reads the store again. */
  evict(owner: string): void;
}

interface Flow {
  readonly id: string;
  readonly serverId: string;
  readonly owner: string;
  /** Whose grant it is: the caller, or the hop the client's `owner` picked. */
  readonly holder: Principal;
  readonly expires: number;
  started?: {
    readonly cookie: string;
    readonly state: string;
    readonly provider: StoreOAuthProvider;
    readonly memory: MemoryCredentialStore;
    readonly serverUrl: URL;
  };
}

/**
 * The per-caller credentials of the clients that call as their caller: the
 * owner key each call uses, and the sign-in pages a caller without one is
 * sent to.
 *
 * A call finds its caller's credential or fails with `AI2005` and a sign-in
 * link; it never falls back to another credential. The link opens a page on
 * the gateway (`{path}/connect`), which starts the vendor's own login; the
 * vendor redirects back to `{path}/connect/callback`, where the grant is
 * checked against the client's account rule and stored.
 *
 * Pending sign-ins live in this process's memory: an application run as
 * several replicas must route a caller's sign-in back to the replica that
 * started it.
 *
 * @internal
 */
export class CallerGrants {
  readonly #host: CallerGrantsHost;
  readonly #base: URL;
  readonly #flows = new Map<string, Flow>();
  readonly #byOwner = new Map<string, string>();
  readonly #byState = new Map<string, string>();

  /**
   * @param host - The plugin's side: events, the store, the clients
   * @param base - The absolute URL of the sign-in page, `{resource}{path}/connect`
   */
  constructor(host: CallerGrantsHost, base: URL) {
    this.#host = host;
    this.#base = base;
  }

  /** Where the vendor redirects once the caller signed in. */
  get redirectUrl(): string {
    return `${this.#base.href}/callback`;
  }

  /** The path of the sign-in page on the gateway. */
  get pagePath(): string {
    return this.#base.pathname;
  }

  /**
   * The store owner a call to a per-caller client uses.
   *
   * @throws AI2005 when the call has no admitted caller (with no link), or
   *   the caller holds no credential (with a sign-in link bound to it)
   * @throws RC5003 when a hop of the caller has no issuer, or no credential
   *   store is installed
   */
  async ownerFor(
    serverId: string,
    auth: McpConnectAuth,
    caller: McpCaller | undefined,
  ): Promise<string> {
    const principal = caller?.principal;
    if (principal === undefined || !caller!.authority.isAuthentic(principal)) {
      throw rcError("AI2005", undefined, {
        message: `MCP client "${serverId}" calls with each caller's own credential, and this call has no caller the application admitted, so there is no one to sign in.`,
      });
    }
    const holder = chooseCaller(serverId, auth, principal);
    const owner = callerOwner(serverId, holder);
    const store = this.#requireStore(serverId);
    if ((await store.get(owner)) !== undefined) return owner;
    throw this.signInRequired(serverId, owner, holder, principal);
  }

  /**
   * The AI2005 for a caller who holds no credential, with a fresh or
   * still-pending sign-in link bound to it. Drops the connection the caller
   * had, whose provider read a credential that is gone.
   *
   * @internal
   */
  signInRequired(
    serverId: string,
    owner: string,
    holder: Principal,
    caller: Principal,
  ): Error {
    this.#host.evict(owner);
    const flow = this.#pendingFlow(serverId, owner, holder);
    const url = new URL(this.#base.href);
    url.searchParams.set("flow", flow.id);
    this.#emit("plugin:mcp:grant:required", serverId, owner);
    const error = rcError("AI2005", undefined, {
      message: `MCP client "${serverId}" holds no credential for this caller; they are handed a link to sign in at the vendor.`,
    });
    CONSENT.set(error, {
      url: url.href,
      flowId: flow.id,
      caller: callerIdentity(caller),
      serverId,
    });
    return error;
  }

  /**
   * After a failed call on a caller's credential: the AI2005 to throw when
   * the failure removed the credential (the vendor refused its refresh),
   * so the caller is handed a link instead of a bare failure.
   */
  async lostDuring(
    serverId: string,
    auth: McpConnectAuth,
    caller: McpCaller | undefined,
    owner: string,
  ): Promise<Error | undefined> {
    const principal = caller?.principal;
    if (principal === undefined) return undefined;
    const store = this.#host.store();
    try {
      if (store === undefined || (await store.get(owner)) !== undefined) {
        return undefined;
      }
    } catch {
      return undefined;
    }
    return this.signInRequired(
      serverId,
      owner,
      chooseCaller(serverId, auth, principal),
      principal,
    );
  }

  /** A caller's credential stopped working: tell the operator, drop its connection. */
  lost(serverId: string, owner: string, reason: string): void {
    this.#host.evict(owner);
    this.#host.logger.info(
      { serverId, reason },
      "MCP caller credential is no longer usable; the caller signs in again on their next call",
    );
    this.#emit("plugin:mcp:grant:lost", serverId, owner, { reason });
  }

  /** Forget every pending sign-in. */
  clear(): void {
    this.#flows.clear();
    this.#byOwner.clear();
    this.#byState.clear();
  }

  /**
   * Answer a request to the sign-in page or its callback, or `undefined`
   * when the path is neither.
   */
  async handle(request: Request): Promise<Response | undefined> {
    const url = new URL(request.url);
    if (url.pathname === this.#base.pathname) {
      if (request.method === "GET") return this.#page(url);
      if (request.method === "POST") return this.#start(request, url);
      return page(405, "Method not allowed", "Open the link you were given.");
    }
    if (url.pathname === `${this.#base.pathname}/callback`) {
      if (request.method !== "GET") {
        return page(405, "Method not allowed", "Open the link you were given.");
      }
      return this.#callback(request, url);
    }
    return undefined;
  }

  #page(url: URL): Response {
    const flow = this.#live(url.searchParams.get("flow"));
    if (flow === undefined || flow.started !== undefined) return expired();
    const who = describe(flow.holder);
    const action = new URL(this.#base.href);
    action.searchParams.set("flow", flow.id);
    return html(
      200,
      `Sign in to ${flow.serverId}`,
      `<p>Your calls to <strong>${escape(flow.serverId)}</strong> run with your own account there. Sign in once, as <strong>${escape(who)}</strong>, and the gateway keeps the credential for you.</p>
<form method="post" action="${escape(action.pathname + action.search)}"><button type="submit">Continue to sign in</button></form>
<p class="small">Only continue if you asked for this. The link works once and expires in ten minutes.</p>`,
    );
  }

  async #start(request: Request, url: URL): Promise<Response> {
    const origin = request.headers.get("origin");
    if (origin !== null && origin !== this.#base.origin) {
      return page(403, "Refused", "This sign-in can only start from its own page.");
    }
    const flow = this.#live(url.searchParams.get("flow"));
    if (flow === undefined || flow.started !== undefined) return expired();
    const client = this.#host.client(flow.serverId);
    if (client === undefined) return expired();
    let redirect: URL | undefined;
    const memory = new MemoryCredentialStore();
    const provider = new StoreOAuthProvider({
      serverId: flow.serverId,
      options: client.auth.options,
      store: memory,
      login: {
        redirectUrl: this.redirectUrl,
        onAuthorizationUrl: (authorizationUrl) => {
          redirect = authorizationUrl;
        },
      },
    });
    try {
      const sdk = await loadMcpClientSdk("mcp (sign-in)");
      const serverUrl = assertRemoteUrl(
        client.url,
        client.allowHttp === true,
        `mcpPlugin: clients.${flow.serverId}.url`,
      );
      await sdk.auth(provider, { serverUrl });
      const state = provider.expectedState;
      if (redirect === undefined || state === undefined) {
        throw new Error("the authorization server asked for no sign-in");
      }
      const cookie = randomBytes(32).toString("base64url");
      flow.started = { cookie, state, provider, memory, serverUrl };
      this.#byState.set(state, flow.id);
      return new Response(null, {
        status: 303,
        headers: {
          ...SECURITY_HEADERS,
          location: redirect.href,
          "set-cookie": `${this.#cookieName}=${cookie}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${FLOW_TTL_MS / 1000}${this.#secure ? "; Secure" : ""}`,
        },
      });
    } catch (error) {
      this.#host.logger.warn(
        { err: error, serverId: flow.serverId },
        "Could not start an MCP caller sign-in",
      );
      this.#drop(flow);
      return page(
        502,
        "Sign-in could not start",
        "The vendor's sign-in could not be reached. Run your call again for a new link.",
      );
    }
  }

  async #callback(request: Request, url: URL): Promise<Response> {
    const id = this.#byState.get(url.searchParams.get("state") ?? "");
    const flow = this.#live(id ?? null);
    const started = flow?.started;
    if (flow === undefined || started === undefined) return expired();
    if (!sameSecret(cookieOf(request, this.#cookieName), started.cookie)) {
      return page(
        403,
        "Refused",
        "This sign-in was started in another browser. Open the link you were given in this one.",
      );
    }
    // One use: whatever happens next, this flow is spent.
    this.#drop(flow);
    const refused = url.searchParams.get("error");
    if (refused !== null) {
      this.#emit("plugin:mcp:grant:refused", flow.serverId, flow.owner, {
        reason: "denied",
      });
      return page(
        400,
        "Sign-in declined",
        "The vendor did not grant access. Run your call again for a new link.",
      );
    }
    const code = url.searchParams.get("code");
    const client = this.#host.client(flow.serverId);
    let credential: ConnectCredential | undefined;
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
    } catch (error) {
      this.#host.logger.warn(
        { err: error, serverId: flow.serverId },
        "MCP caller sign-in failed at the code exchange",
      );
      this.#emit("plugin:mcp:grant:refused", flow.serverId, flow.owner, {
        reason: "exchange",
      });
      return page(
        502,
        "Sign-in failed",
        "The vendor did not complete the sign-in. Run your call again for a new link.",
      );
    }
    const rule = client!.auth.options.account;
    const upstream = upstreamAccount(
      credential,
      client!.auth.options.clientId,
      started.provider.discoveryState()?.authorizationServerMetadata?.issuer,
      client!.allowHttp === true,
    );
    let accepted = false;
    try {
      accepted = rule === undefined ? false : (await rule(flow.holder, upstream)) === true;
    } catch (error) {
      this.#host.logger.warn(
        { err: error, serverId: flow.serverId },
        "MCP account rule threw; the grant is refused",
      );
    }
    if (!accepted) {
      this.#emit("plugin:mcp:grant:refused", flow.serverId, flow.owner, {
        reason: "account",
      });
      return page(
        403,
        "Wrong account",
        `The account you signed in with at ${flow.serverId} is not yours by this gateway's rule, so it was not kept. Sign out there, run your call again, and sign in with your own account.`,
      );
    }
    try {
      await this.#store(flow, credential);
    } catch (error) {
      this.#host.logger.warn(
        { err: error, serverId: flow.serverId },
        "Could not store an MCP caller credential",
      );
      return page(
        500,
        "Sign-in not saved",
        "The credential could not be saved. Run your call again for a new link.",
      );
    }
    this.#host.evict(flow.owner);
    this.#emit("plugin:mcp:grant:stored", flow.serverId, flow.owner);
    return page(
      200,
      "Signed in",
      `Your account at ${flow.serverId} is connected. Return to your client and run the call again.`,
    );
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

  #pendingFlow(serverId: string, owner: string, holder: Principal): Flow {
    this.#sweep();
    const existing = this.#live(this.#byOwner.get(owner) ?? null);
    if (existing !== undefined && existing.started === undefined) {
      return existing;
    }
    if (existing !== undefined) this.#drop(existing);
    while (this.#flows.size >= MAX_FLOWS) {
      const oldest = this.#flows.values().next().value;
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
    if (this.#byOwner.get(flow.owner) === flow.id) this.#byOwner.delete(flow.owner);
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

  #emit(
    event: string,
    serverId: string,
    owner: string,
    extra: Record<string, unknown> = {},
  ): void {
    const holder = parseCallerCredentialOwner(owner)?.chain ?? [];
    const details: McpGrantEvent = { serverId, holder };
    this.#host.emit(event, { ...details, ...extra });
  }

  get #secure(): boolean {
    return this.#base.protocol === "https:";
  }

  /** `__Host-` binds the cookie to this origin, and needs https to be set at all. */
  get #cookieName(): string {
    return this.#secure ? "__Host-rc-connect" : "rc-connect";
  }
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
      const url = new URL(target);
      const plain = url.protocol === "http:" && (allowHttp || isLoopbackHostname(url.hostname));
      if (url.protocol !== "https:" && !plain) {
        throw rcError("RC5003", undefined, {
          message: `The account rule asked for "${url.origin}", and the new access token is sent only to an https URL.`,
        });
      }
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
        throw rcError("RC5003", undefined, {
          message: `The account rule's lookup at "${url.origin}" answered ${response.status}.`,
        });
      }
      const text = await response.text();
      if (text.length > ACCOUNT_LOOKUP_MAX_BYTES) {
        throw rcError("RC5003", undefined, {
          message: `The account rule's lookup at "${url.origin}" answered more than the rule reads.`,
        });
      }
      return JSON.parse(text) as unknown;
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
  if (typeof exp === "number" && exp * 1000 < Date.now()) return undefined;
  if (issuer !== undefined && record["iss"] !== issuer) return undefined;
  return Object.freeze({ ...record });
}

function cookieOf(request: Request, name: string): string | undefined {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return undefined;
}

function sameSecret(a: string | undefined, b: string): boolean {
  if (a === undefined) return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function describe(principal: Principal): string {
  return typeof principal.email === "string" && principal.email !== ""
    ? principal.email
    : principal.subject;
}

const SECURITY_HEADERS: Record<string, string> = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https:; frame-ancestors 'none'; base-uri 'none'",
};

function expired(): Response {
  return page(
    410,
    "Link expired",
    "This sign-in link was used or has expired. Run your call again for a new one.",
  );
}

function page(status: number, title: string, text: string): Response {
  return html(status, title, `<p>${escape(text)}</p>`);
}

function html(status: number, title: string, body: string): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#1a1a1a}button{font:inherit;padding:.6rem 1.2rem;border-radius:.4rem;border:0;background:#1a1a1a;color:#fff;cursor:pointer}.small{font-size:.85rem;color:#555}</style></head><body><h1>${escape(title)}</h1>${body}</body></html>`,
    {
      status,
      headers: { ...SECURITY_HEADERS, "content-type": "text/html; charset=utf-8" },
    },
  );
}

function escape(text: string): string {
  return text.replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        char
      ]!,
  );
}
