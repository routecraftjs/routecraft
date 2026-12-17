import {
  port,
  rcError,
  type PathClaim,
  type Principal,
} from "@routecraft/routecraft";
import { McpToolRegistry } from "./tool-registry.ts";
import type {
  McpClientHttpConfig,
  McpClientStdioConfig,
  McpLocalToolEntry,
  McpProxyRegistration,
  McpStdioToolCaller,
} from "./types.ts";
import { proxyRegistrationKey } from "./proxy.ts";
import type { McpConnectAuth } from "./connect.ts";
import type { McpCaller, McpConnection } from "./consent.ts";
import {
  createMcpHttpConnections,
  type McpHttpConnections,
} from "./http-connections.ts";

/** A configured MCP client, by the shape the application gave it. */
export type McpClientConfig =
  McpClientHttpConfig | McpClientStdioConfig | string;

/**
 * What the MCP plugin provides: the tools this application serves and the
 * clients it calls. The `mcp()` source registers its routes here, and the
 * agent tool selection, the `mcp()` client and the proxy read the clients'
 * tools from here.
 *
 * `grants` and `discover` joined `routecraft.ai.mcp@1` before 0.8.0 as
 * optional members no provider has to set: a consumer reads each as
 * possibly absent.
 */
export interface McpService {
  /**
   * The `.from(mcp())` routes this application serves as tools, by tool
   * name, read by the MCP server for `tools/list` and `tools/call`. Written
   * through {@link registerLocal} alone.
   */
  readonly local: ReadonlyMap<string, McpLocalToolEntry>;
  /**
   * Serve a route as a tool, under its endpoint. Returns the function that
   * withdraws it.
   *
   * @throws RC5003 when another route already serves that endpoint
   */
  registerLocal(entry: McpLocalToolEntry): () => void;
  /**
   * The routes that proxy a client's tools (`.from(mcp({ proxy }))`), by
   * `server:tool` or `server:*`. The server resolves them against the
   * clients' live tool lists on every listing, and the agent tool resolver
   * sends an `MCP(server:tool)` reference through the covering route.
   * Written through {@link registerProxy} alone.
   */
  readonly proxies: ReadonlyMap<string, McpProxyRegistration>;
  /**
   * Bumped whenever {@link proxies} changes, or a route declaring an exact
   * proxy is added, so a consumer memoising the exposed tools recomputes
   * only when what covers a tool can have changed.
   */
  readonly proxiesVersion: number;
  /**
   * Register a route as the proxy of a client's tools. Returns the function
   * that withdraws it.
   *
   * @throws RC5003 when another route already proxies that tool, or that
   *   whole client
   */
  registerProxy(registration: McpProxyRegistration): () => void;
  /**
   * Whether a route declares an exact proxy over `serverId:tool`, live or
   * not. A declared route that is not live closes its tool: the client's
   * star route does not take it over.
   */
  isProxyDeclared(serverId: string, tool: string): boolean;
  /**
   * Run `listener` after every change to {@link local} or {@link proxies},
   * so a transport can tell its clients the advertised tools changed.
   * Returns the function that stops it.
   */
  onChange(listener: () => void): () => void;
  /** Every tool discovered from the configured clients. */
  readonly tools: McpToolRegistry;
  /** The managed stdio clients, by server id. */
  readonly stdio: ReadonlyMap<string, McpStdioToolCaller>;
  /** The configured clients, by server id. A disabled client is not among them. */
  readonly clients: ReadonlyMap<string, McpClientConfig>;
  /**
   * Clients declared in `mcpPlugin({ clients })` and switched off by their
   * `enabled`, by server id, mapped to the reason. Declared, so a reference
   * to one is not a typo; off, so it is never connected or called.
   */
  readonly disabledClients: ReadonlyMap<string, string>;
  /**
   * The connections to the configured HTTP clients, one per client id,
   * shared by the tool listing and every call.
   */
  readonly http: McpHttpConnections;
  /**
   * The per-caller credentials of the clients that call as their caller,
   * and the vendor sign-in that obtains them. Absent when no client does.
   */
  readonly grants?: McpCallerGrants | undefined;
  /**
   * List the tools of the per-caller clients without `pins` on this
   * caller's own credential, when their list is due: all of them, or only
   * `serverIds`. A caller who holds no credential lists nothing, and it is
   * a no-op when no client lists live. Resolves the owner each of those
   * clients reads for this caller, to pass to `tools.withOwners`.
   *
   * @internal
   */
  readonly discover?:
    | ((
        caller: McpCaller,
        serverIds?: readonly string[],
      ) => Promise<ReadonlyMap<string, string>>)
    | undefined;
}

/**
 * The grant one call to a per-caller client runs on.
 *
 * @internal
 */
export interface McpCallerGrant {
  /** The store owner of the credential. */
  readonly owner: string;
  /** Whose credential it is: the caller, or the hop the client's `owner` picked. */
  readonly holder: Principal;
}

/**
 * The per-caller credentials as the rest of the MCP plugin uses them: the
 * store owner a call runs on, and the vendor's redirect back.
 *
 * @internal
 */
export interface McpCallerGrants {
  /** The path and method {@link McpCallerGrants.handle} answers. */
  readonly claims: readonly PathClaim[];
  /**
   * The grant a call to a per-caller client uses: the store owner, and the
   * holder the client's `owner` picked for it.
   *
   * @throws AI2005 when the call has no admitted caller, or the caller
   *   holds no credential (with a sign-in link bound to the error)
   */
  grantFor(
    serverId: string,
    auth: McpConnectAuth,
    caller: McpCaller | undefined,
  ): Promise<McpCallerGrant>;
  /**
   * The store owner of the caller's own credential, or `undefined` when
   * they hold none.
   *
   * @internal
   */
  heldOwner(
    serverId: string,
    caller: McpCaller | undefined,
  ): Promise<string | undefined>;
  /**
   * After a failed call: the AI2006 to throw when the vendor refused it for
   * a scope the account lacks, or the AI2005 when the failure removed the
   * credential.
   */
  afterFailure(
    serverId: string,
    caller: McpCaller | undefined,
    grant: McpCallerGrant,
    cause: unknown,
  ): Promise<Error | undefined>;
  /** A caller's per-caller clients and the address of their connections screen. */
  connections(
    caller: McpCaller | undefined,
  ): Promise<{ url: string; clients: McpConnection[] } | undefined>;
  /** Answer the vendor's redirect back, or `undefined` when the path is not that one. */
  handle(request: Request): Promise<Response | undefined>;
}

/** The MCP plugin's id, which stamps the routes it registers. */
export const MCP_PLUGIN_ID = "routecraft.ai.mcp";

/** The MCP service the MCP plugin provides. */
export const MCP = port<McpService>("routecraft.ai.mcp@1");

/**
 * An MCP service over the given registries, empty where none is given: the
 * plugin fills it, and a test seeds it.
 *
 * @internal
 */
export function createMcpService(
  seed: {
    readonly tools?: McpToolRegistry;
    readonly stdio?: ReadonlyMap<string, McpStdioToolCaller>;
    readonly clients?: ReadonlyMap<string, McpClientConfig>;
    readonly disabledClients?: ReadonlyMap<string, string>;
    readonly local?: Iterable<McpLocalToolEntry>;
    readonly http?: McpHttpConnections;
    readonly grants?: McpCallerGrants | undefined;
    readonly discover?:
      | ((
          caller: McpCaller,
          serverIds?: readonly string[],
        ) => Promise<ReadonlyMap<string, string>>)
      | undefined;
    /**
     * The exact proxy declarations, as {@link proxyRegistrationKey} keys.
     * A function, because the routes are not all registered when the
     * plugin builds the service.
     */
    readonly declaredProxies?: () => ReadonlySet<string>;
  } = {},
): McpService {
  const local = new Map<string, McpLocalToolEntry>();
  for (const entry of seed.local ?? []) local.set(entry.endpoint, entry);
  const proxies = new Map<string, McpProxyRegistration>();
  let proxiesVersion = 0;
  let declaredSeen = 0;
  const listeners = new Set<() => void>();
  const changed = (): void => {
    for (const listener of listeners) listener();
  };
  return {
    local,
    proxies,
    get proxiesVersion() {
      // Routes are only ever added, so the count changes exactly when the
      // declared set does.
      const declared = seed.declaredProxies?.().size ?? 0;
      if (declared !== declaredSeen) {
        declaredSeen = declared;
        proxiesVersion++;
      }
      return proxiesVersion;
    },
    registerProxy(registration) {
      const key = proxyRegistrationKey(
        registration.serverId,
        registration.tool,
      );
      const existing = proxies.get(key);
      if (existing) {
        throw rcError("RC5003", undefined, {
          message:
            registration.tool === "*"
              ? `Route "${registration.routeId}" proxies every tool of client "${registration.serverId}", and so does route "${existing.routeId}"`
              : `Route "${registration.routeId}" proxies "${registration.serverId}:${registration.tool}", and so does route "${existing.routeId}"`,
          suggestion:
            "One route proxies a client's tools, and one route proxies a given tool with its own policy. Merge the two, or narrow one of them.",
        });
      }
      const registered: McpProxyRegistration = { ...registration };
      proxies.set(key, registered);
      proxiesVersion++;
      changed();
      return () => {
        if (proxies.get(key) === registered) {
          proxies.delete(key);
          proxiesVersion++;
          changed();
        }
      };
    },
    isProxyDeclared(serverId, tool) {
      return (
        seed.declaredProxies?.().has(proxyRegistrationKey(serverId, tool)) ??
        false
      );
    },
    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    registerLocal(entry) {
      if (local.has(entry.endpoint)) {
        throw rcError("RC5003", undefined, {
          message: `Duplicate MCP tool endpoint "${entry.endpoint}": another .from(mcp(...)) route already registered this endpoint in the same context`,
          suggestion:
            "Each MCP tool endpoint must be unique within a context. Rename one of the mcp() routes to a different route id.",
        });
      }
      // The registration is a copy, so a caller editing its entry afterwards
      // cannot move the advertised name away from the key it is served
      // under, and re-registering one object twice yields two withdrawals
      // that each know only their own registration.
      const registered: McpLocalToolEntry = { ...entry };
      local.set(registered.endpoint, registered);
      changed();
      return () => {
        if (local.get(registered.endpoint) === registered) {
          local.delete(registered.endpoint);
          changed();
        }
      };
    },
    tools: seed.tools ?? new McpToolRegistry(),
    stdio: seed.stdio ?? new Map(),
    clients: seed.clients ?? new Map(),
    disabledClients: seed.disabledClients ?? new Map(),
    http: seed.http ?? createMcpHttpConnections(),
    ...(seed.grants !== undefined ? { grants: seed.grants } : {}),
    ...(seed.discover !== undefined ? { discover: seed.discover } : {}),
  };
}
