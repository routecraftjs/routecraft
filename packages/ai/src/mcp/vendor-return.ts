import { createHash } from "node:crypto";
import { timingSafeStringEqual, type PathClaim } from "@routecraft/routecraft";
import { parseCookies } from "@routecraft/routecraft/internal";
import type {
  McpBrowserIdentity,
  McpConnectStatus,
} from "./browser-identity.ts";
import {
  asConnectCredential,
  connectOwner,
  publicClientMetadata,
  type ConnectCredential,
  type McpConnectAuth,
  type McpUpstreamAccount,
} from "./connect.ts";
import { grantOf, reasonOf, type CallerGrantsHost } from "./grant-support.ts";
import {
  FLOW_TTL_MS,
  type Flow,
  type PendingSignIns,
} from "./pending-sign-ins.ts";
import { loadMcpClientSdk } from "./sdk.ts";
import { upstreamAccount } from "./upstream-account.ts";

const CALLBACK = "/callback";
const CLIENT_METADATA = "/client.json";

function getOnly(): Response {
  return new Response(null, { status: 405, headers: { allow: "GET" } });
}

/** What the vendor's return asks of the grants it serves. */
export interface ReturnRules {
  readonly pending: PendingSignIns;
  /** Check a new grant with the client's rules and store it; the status the screen shows. */
  keep(
    flow: Flow,
    auth: McpConnectAuth,
    upstream: McpUpstreamAccount,
    credential: ConnectCredential,
  ): Promise<McpConnectStatus>;
  /** Report a ticket used by someone other than the holder's person. */
  refusedPerson(flow: Flow): void;
}

/**
 * The one address a browser is answered at: `{path}/connect/callback`,
 * where the vendor returns a begun sign-in. A return is accepted only in
 * the browser that began it, bound by a cookie, and never while the
 * sign-in plugin says another person is in that browser. It always answers
 * with a redirect to the sign-in plugin's result screen. A vendor that
 * takes a client by its metadata document fetches `{path}/connect/client.json`.
 *
 * @internal
 */
export class VendorReturn {
  readonly #host: CallerGrantsHost;
  readonly #base: URL;
  readonly #identity: McpBrowserIdentity;
  readonly #rules: ReturnRules;

  /**
   * @param base - `{resource}{path}/connect`, whose `/callback` the vendor redirects to
   */
  constructor(
    host: CallerGrantsHost,
    base: URL,
    identity: McpBrowserIdentity,
    rules: ReturnRules,
  ) {
    this.#host = host;
    this.#base = base;
    this.#identity = identity;
    this.#rules = rules;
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

  /** The `Set-Cookie` that binds a begun sign-in to the browser that began it. */
  setCookie(flow: Flow, value: string): string {
    return `${this.#cookieName(flow)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${FLOW_TTL_MS / 1000}${this.#secure ? "; Secure" : ""}`;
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
    const flow = this.#rules.pending.returning(url.searchParams.get("state"));
    const started = flow?.started;
    if (flow === undefined || started === undefined) {
      return this.#result(undefined, "expired");
    }
    const presented = parseCookies(request.headers.get("cookie"))[
      this.#cookieName(flow)
    ];
    if (
      presented === undefined ||
      !timingSafeStringEqual(presented, started.cookie)
    ) {
      // Another browser than the one that began: the flow stays for its own.
      return this.#result(flow, "not-you");
    }
    return this.#rules.pending.spend(flow, () =>
      this.#finish(request, url, flow, started),
    );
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
      this.#rules.refusedPerson(flow);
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
        fetchFn: started.fetchFn,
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
    const upstream = upstreamAccount(
      credential,
      clientId,
      started.provider.discoveryState()?.authorizationServerMetadata?.issuer,
      client!.allowHttp === true,
    );
    return this.#result(
      flow,
      await this.#rules.keep(flow, client!.auth, upstream, credential),
    );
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
}
