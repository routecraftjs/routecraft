import {
  AUTHORITY,
  CREDENTIALS,
  ENFORCEMENT,
  evaluateEnablementOnce,
  METER,
  type Plugin,
  type PluginContext,
  type EventName,
  parseDuration,
  rcError,
  WEB_INGRESS,
  CREDENTIALS_KEY_ENV,
  TOOL_SOURCE,
} from "@routecraft/routecraft";
import {
  isDevelopmentRuntime,
  rejectStaleOptions,
  storesUnsealed,
} from "@routecraft/routecraft/internal";
import { isMcpAdapter } from "../brand.ts";
import { McpServer } from "./server.ts";
import { meterRemoteCalls } from "./usage-meter.ts";
import { mcpToolSources } from "./adapters/mcp/source.ts";
import {
  MCP,
  MCP_PLUGIN_ID,
  createMcpService,
  type McpClientConfig,
  type McpService,
} from "./port.ts";
import type {
  McpClientHttpConfig,
  McpClientStdioConfig,
  McpPluginOptions,
  McpTool,
} from "./types.ts";
import {
  normalizeMcpPath,
  validateMcpPluginOptions,
} from "./validate-options.ts";
import { StdioClientManager } from "./stdio-client-manager.ts";
import type { AuthProvider } from "@modelcontextprotocol/client";
import {
  asKeyCredential,
  callsAsCaller,
  coalescedAuthProvider,
  connectHint,
  connectOwner,
  gatewayClientName,
  isConnectAuth,
  isKeyAuth,
  keyHeaders,
  storedAuthProvider,
  StoreOAuthProvider,
  type McpConnectAuth,
} from "./connect.ts";
import { CallerGrants, type McpCaller } from "./consent.ts";
import { connectionsRoute } from "./connections-route.ts";
import { MCP_BROWSER_IDENTITY } from "./browser-identity.ts";
import { MCP_STEP_UP } from "./step-up.ts";
import { assertRemoteUrl } from "./sdk.ts";
import {
  createMcpHttpConnections,
  type CallerConnectionAuth,
  type McpCallerConnection,
} from "./http-connections.ts";
import { declaredExactProxies, proxyCoverage } from "./proxy.ts";
import { mcpRuntime, mcpRuntimeFor } from "./runtime.ts";
import { McpToolRegistry } from "./tool-registry.ts";
import { LiveToolLists, ownerOf } from "./live-tools.ts";
import { callerTokenOf, heldCallerToken } from "./caller-token.ts";
import { mcpTooling } from "./tooling.ts";
import { isStdioConfig, stdioManagerOptions } from "./client-config.ts";
import {
  readLockfile,
  type McpLockfile,
  type McpPinTransition,
} from "./pins.ts";

/**
 * MCP plugin: one plugin per adapter. Exposes mcp() routes to external MCP clients.
 * bind() validates options, registers clients, and mounts the HTTP transport on its named server, so misconfiguration fails context build; the server itself starts in the start() hook, after routes are up, and a failure there fails context.start().
 * Optional clients: register named remote MCP servers so routes can use .to(mcp("name:tool")) without passing url.
 * Stdio clients are spawned as subprocesses with auto-restart; each HTTP client keeps one connection, shared by its tool listing and its calls.
 * All discovered external tools (stdio, HTTP) are stored in a unified McpToolRegistry for agent adapter discovery.
 * Required when any route uses mcp(...), as a source or as a call to a remote tool; either fails with RC5003 if this plugin is not applied.
 * An application that only calls remote tools serves nothing: with no `transport` set and no route exposed as a tool when the plugin starts, the server is left stopped, so its stdio transport never takes over the process's standard streams. A route exposed as a tool after start starts the server then.
 *
 * Everything bind acquires (subprocesses, HTTP clients, refresh timers, the
 * server) belongs to the application that bound it and is released through
 * `c.onDispose` as soon as it exists, so a bind that throws partway releases
 * it too, and two applications built from one descriptor never share it.
 */
export function mcpPlugin(options: McpPluginOptions = {}): Plugin {
  rejectStaleOptions(options, "mcpPlugin");
  validateMcpPluginOptions(options);

  const servers = new WeakMap<PluginContext, McpServer>();
  const services = new WeakMap<PluginContext, McpService>();
  /** A server start still in flight for a tool exposed after the application started. */
  const lateStarts = new WeakMap<PluginContext, Promise<void>>();

  return {
    id: MCP_PLUGIN_ID,
    tooling: mcpTooling(options),
    provides: [MCP, TOOL_SOURCE],
    requires: [AUTHORITY],
    optional: [
      WEB_INGRESS,
      ENFORCEMENT,
      CREDENTIALS,
      MCP_BROWSER_IDENTITY,
      MCP_STEP_UP,
      METER,
    ],
    async bind(c: PluginContext) {
      const meter = c.lookup(METER);
      if (meter !== undefined) meterRemoteCalls(c, meter);
      const stdio = new Map<string, StdioClientManager>();
      const clients = new Map<string, McpClientConfig>();
      const disabledClients = new Map<string, string>();
      const authProviders = new Map<string, AuthProvider>();
      const lockfile = await pinnedLockfile();
      const grants = callerGrants(c, () => service);
      const tokenClients = Object.values(options.clients ?? {}).some(
        (client) => callerTokenOf(client) !== undefined,
      );
      const live =
        grants === undefined && !tokenClients
          ? undefined
          : new LiveToolLists({
              held: (serverId, caller) => {
                const token = callerTokenOf(service.clients.get(serverId));
                if (token === undefined) {
                  return (
                    grants?.heldOwner(serverId, caller) ??
                    Promise.resolve(undefined)
                  );
                }
                return heldCallerToken(serverId, token, caller, (error) =>
                  c.logger.warn(
                    { err: error, serverId, operation: "listTools" },
                    "callerToken() source failed while listing tools",
                  ),
                );
              },
              interval: refreshInterval(),
              list: (serverId, config, caller) =>
                listHttpClientTools(c, service, serverId, config, caller),
              kept: (serverId, owner) =>
                service.tools.hasOwnerListing(serverId, owner),
            });
      // The maps are shared, so the disposer that removes a manager removes what dispatch sees.
      const service: McpService = createMcpService({
        tools: new McpToolRegistry({
          of: (serverId) => {
            const pins = options.clients?.[serverId]?.pins;
            return pins === undefined || lockfile === undefined
              ? undefined
              : { pins, locked: lockfile.clients[serverId]?.tools ?? {} };
          },
          report: (transition) => reportPin(c, transition),
        }),
        stdio,
        clients,
        disabledClients,
        http: createMcpHttpConnections({
          authProviders,
          disabledClients,
          ...(grants !== undefined
            ? {
                callerAuth: (serverId: string, owner: string) =>
                  callerAuth(c, grants, serverId, owner),
              }
            : {}),
        }),
        declaredProxies: declaredExactProxies(c),
        grants,
        ...(live !== undefined
          ? {
              discover: (caller: McpCaller, serverIds?: readonly string[]) =>
                live.size === 0
                  ? Promise.resolve(new Map<string, string>())
                  : live.discover(caller, serverIds),
            }
          : {}),
      });
      if (grants !== undefined) {
        c.onDispose(() => grants.clear());
        c.onDispose(c.require(MCP_BROWSER_IDENTITY).addSource(grants));
        c.routes.register(connectionsRoute(grants, c.require(AUTHORITY)));
        if (storesUnsealed(c.require(CREDENTIALS))) {
          if (!isDevelopmentRuntime()) {
            throw rcError("RC5003", undefined, {
              message: `MCP clients keep one credential per caller, and ${CREDENTIALS_KEY_ENV} is not set: the credential store would hold every caller's tokens and keys unsealed in its file.`,
              suggestion: `Set ${CREDENTIALS_KEY_ENV}, or configure credentials: { store } with a store that protects them itself. For local work, run with NODE_ENV=development.`,
            });
          }
          c.logger.warn(
            `MCP clients keep one credential per caller, and ${CREDENTIALS_KEY_ENV} is not set: the credential store holds every caller's tokens unsealed in its file. Only development allows this.`,
          );
        }
      }
      mcpRuntime.set(c.application, mcpRuntimeFor(c));

      // A client that logs in and has lost its credential is switched off
      // where it stands, as `enabled` would have, so the rest runs on.
      const disable = (serverId: string, reason: string): void => {
        if (disabledClients.has(serverId)) return;
        clients.delete(serverId);
        authProviders.delete(serverId);
        disabledClients.set(serverId, reason);
        service.tools.removeSource(serverId);
        c.logger.warn(
          { serverId, reason },
          "MCP client is disabled; not connecting",
        );
        c.emit(
          `plugin:mcp:client:${serverId}:disabled` as EventName,
          { serverId, reason } as Record<string, unknown>,
        );
      };
      // No credential lists a per-caller client's tools at start: a caller
      // lists them, or the lockfile holds them.
      const publishCallerTools = (
        serverId: string,
        config: McpClientHttpConfig,
      ): void => {
        if (config.pins === undefined) {
          live?.add(serverId, config);
          service.tools.listsPerOwner(serverId);
        } else {
          service.tools.setToolsForSource(
            serverId,
            "http",
            // A locked definition was pinned from the tool its server listed.
            Object.values(lockfile?.clients[serverId]?.tools ?? {}).map(
              (locked) => locked.definition as McpTool,
            ),
          );
        }
        c.emit(
          `plugin:mcp:client:${serverId}:registered` as EventName,
          { serverId, transport: "http" } as Record<string, unknown>,
        );
      };
      c.provide(MCP, service);
      c.provide(TOOL_SOURCE, mcpToolSources);
      services.set(c, service);

      // Registered ahead of every refresh timer: disposers run in reverse, so
      // no refresh can reopen a client once the connections are closed.
      c.onDispose(() =>
        service.http.disposeAll((error, serverId) => {
          c.logger.error(
            { err: error, serverId, operation: "close" },
            "Failed to close HTTP client",
          );
        }),
      );

      for (const [serverId, config] of Object.entries(options.clients ?? {})) {
        if (config.enabled !== undefined) {
          const state = await evaluateEnablementOnce(
            config.enabled,
            `MCP client "${serverId}" enabled`,
            (err) => {
              c.logger.warn(
                { err, serverId },
                "MCP client enabled predicate threw; the client stays disabled",
              );
            },
          );
          if (!state.enabled) {
            // Declared, so a reference to it is not a typo; off, so nothing
            // is spawned, connected or listed for it.
            disabledClients.set(serverId, state.reason);
            c.logger.info(
              { serverId, reason: state.reason },
              "MCP client is disabled by its enabled declaration; not connecting",
            );
            continue;
          }
        }
        // After the enablement verdict: a disabled client may leave its url unset.
        if (!isStdioConfig(config)) {
          assertRemoteUrl(
            config.url,
            config.allowHttp === true,
            `mcpPlugin: clients.${serverId}.url`,
          );
        }
        if (!isStdioConfig(config) && callerTokenOf(config) !== undefined) {
          clients.set(serverId, config);
          publishCallerTools(serverId, config);
          continue;
        }
        if (!isStdioConfig(config) && callsAsCaller(config.auth)) {
          if (c.lookup(CREDENTIALS) === undefined) {
            disable(serverId, "no credential store is installed");
            continue;
          }
          if (grants === undefined) {
            disable(
              serverId,
              `it keeps one vendor account per caller, and no plugin provides ${MCP_BROWSER_IDENTITY.name} to say who is signing in`,
            );
            continue;
          }
          clients.set(serverId, config);
          publishCallerTools(serverId, config);
          continue;
        }
        if (!isStdioConfig(config) && isConnectAuth(config.auth)) {
          const reason = await loginCredential(c, serverId);
          if (reason !== undefined) {
            disable(serverId, reason);
            continue;
          }
          authProviders.set(
            serverId,
            storedAuthProvider(
              serverId,
              config.auth,
              c.require(CREDENTIALS),
              (why) => disable(serverId, why),
              { allowHttp: config.allowHttp === true },
            ),
          );
        }
        clients.set(serverId, config);
        if (isStdioConfig(config)) {
          await startStdioClient(c, stdio, serverId, config, service.tools);
        } else {
          await listHttpClientTools(c, service, serverId, config);
          setupHttpToolRefresh(c, service, serverId, config);
        }

        const transport = isStdioConfig(config) ? "stdio" : "http";
        c.emit(
          `plugin:mcp:client:${serverId}:registered` as EventName,
          { serverId, transport } as Record<string, unknown>,
        );
      }

      const server = new McpServer(
        {
          logger: c.logger,
          emit: (event, details) => c.emit(event, details),
          observe: (event, handler) => c.observe(event, handler),
          service,
          ingress: c,
          authority: c.require(AUTHORITY),
          enforcement: () => c.lookup(ENFORCEMENT),
          stepUp: () => c.lookup(MCP_STEP_UP),
        },
        options,
      );
      servers.set(c, server);
      c.onDispose(async () => {
        servers.delete(c);
        try {
          // A start that settles after the stop would leave the transport open.
          await lateStarts.get(c);
          await server.stop();
        } catch (error) {
          c.logger.error(
            { err: error, operation: "stop" },
            "Failed to stop MCP server plugin",
          );
        }
      });
      await server.prepare();
    },
    async start(c: PluginContext) {
      const server = servers.get(c);
      const service = services.get(c);
      if (options.transport !== undefined || servesTool(c)) {
        await server?.start();
      } else if (server !== undefined && service !== undefined) {
        c.logger.info(
          {},
          "MCP server not started: no transport is set and no route is exposed as a tool",
        );
        // A route registered after start is still served: the first tool it
        // exposes starts the server it was skipped for.
        const stopWaiting = service.onChange(() => {
          if (service.local.size === 0 && service.proxies.size === 0) return;
          stopWaiting();
          lateStarts.set(
            c,
            server.start().catch((error: unknown) => {
              c.logger.error(
                { err: error, operation: "start" },
                "Failed to start the MCP server for a tool exposed after start",
              );
            }),
          );
        });
        c.onDispose(stopWaiting);
      }
      reportProxyCoverage(c);
    },
  };

  /**
   * The lockfile, when a client is pinned. Read once, as the plugin binds:
   * approval is a commit, so a running application holds to the file it
   * started with.
   *
   * @throws RC5003 when a client sets `pins` and the lockfile is missing,
   *   unreadable or not a version this build reads
   */
  async function pinnedLockfile(): Promise<McpLockfile | undefined> {
    const pinned = Object.values(options.clients ?? {}).some(
      (client) => client.pins !== undefined,
    );
    return pinned ? readLockfile(options.lockfile) : undefined;
  }

  /**
   * The per-caller grants, when a client calls as its caller: the vendor
   * redirects back under the MCP path at the public resource URL, and a
   * sign-in plugin says who is in the browser. Without either there are
   * none, and each such client is disabled with the reason.
   */
  function callerGrants(
    c: PluginContext,
    service: () => McpService,
  ): CallerGrants | undefined {
    const perCaller = Object.values(options.clients ?? {}).some(
      (client) => !isStdioConfig(client) && callsAsCaller(client.auth),
    );
    const resource = options.resource?.url;
    const identity = c.lookup(MCP_BROWSER_IDENTITY);
    if (!perCaller || resource === undefined || identity === undefined) {
      return undefined;
    }
    const base = new URL(
      `${normalizeMcpPath(options.path ?? "/mcp")}/connect`,
      resource.toString(),
    );
    return new CallerGrants(
      {
        logger: c.logger,
        authority: c.require(AUTHORITY),
        clientName: gatewayClientName(options),
        emit: (event, details) => c.emit(event, details),
        store: () => c.lookup(CREDENTIALS),
        client: (serverId) => {
          const client = service().clients.get(serverId);
          return typeof client === "object" &&
            !isStdioConfig(client) &&
            isConnectAuth(client.auth)
            ? (client as McpClientHttpConfig & { auth: McpConnectAuth })
            : undefined;
        },
        callerClients: () =>
          [...service().clients].flatMap(([serverId, client]) =>
            typeof client === "object" &&
            !isStdioConfig(client) &&
            callsAsCaller(client.auth)
              ? [serverId]
              : [],
          ),
        evict: (owner) => service().http.evictOwner(owner),
      },
      base,
      identity,
    );
  }

  /**
   * How one caller's stored credential authenticates, for one connection:
   * the OAuth provider over their grant, or the headers of their pasted key.
   */
  async function callerAuth(
    c: PluginContext,
    grants: CallerGrants,
    serverId: string,
    owner: string,
  ): Promise<CallerConnectionAuth> {
    const client = options.clients?.[serverId];
    if (
      client === undefined ||
      isStdioConfig(client) ||
      !isConnectAuth(client.auth)
    ) {
      throw new Error(
        `MCP client "${serverId}" does not log in with connect()`,
      );
    }
    const store = c.require(CREDENTIALS);
    if (isKeyAuth(client.auth)) {
      const stored = await store.get(owner);
      const key = asKeyCredential(stored?.value)?.key;
      if (stored === undefined || key === undefined) {
        // A record that is no key (the client took OAuth sign-ins before) is
        // removed, so the caller is handed a link to paste one.
        if (stored !== undefined) {
          await grants.keyRefused(serverId, owner, stored.version);
        }
        throw rcError("AI2005", undefined, {
          message: `MCP client "${serverId}" holds no key for this caller.`,
        });
      }
      return {
        headers: keyHeaders(client.auth, key),
        refused: () => grants.keyRefused(serverId, owner, stored.version),
      };
    }
    return {
      authProvider: coalescedAuthProvider(
        new StoreOAuthProvider({
          serverId,
          owner,
          options: client.auth.options,
          store,
          onLoginRequired: (reason) => grants.lost(serverId, owner, reason),
        }),
        { allowHttp: client.allowHttp === true },
      ),
    };
  }

  /** Say that a pinned tool left the state the lockfile approved. */
  function reportPin(c: PluginContext, transition: McpPinTransition): void {
    const { serverId, name: tool } = transition;
    switch (transition.kind) {
      case "held": {
        const { reason, approved, live } = transition;
        const hashes = approved === undefined ? { live } : { approved, live };
        c.logger.warn(
          { serverId, tool, ...hashes },
          reason === "added"
            ? "MCP tool is withheld: the lockfile has never seen it. Review it with craft mcp pin and commit the lockfile to approve"
            : "MCP tool is withheld: its definition is not the one approved in the lockfile. Review it with craft mcp pin and commit the lockfile to approve",
        );
        c.emit("plugin:mcp:pin:held", { serverId, tool, reason, ...hashes });
        return;
      }
      case "changed": {
        if (!transition.warn) return;
        const { approved, live } = transition;
        c.logger.warn(
          { serverId, tool, approved, live },
          "MCP tool is served on a definition the lockfile does not vouch for, classed destructive until it is approved",
        );
        c.emit("plugin:mcp:pin:changed", { serverId, tool, approved, live });
        return;
      }
      case "removed": {
        const { approved } = transition;
        c.logger.warn(
          { serverId, tool, approved },
          "MCP tool in the lockfile is no longer listed by its server",
        );
        c.emit("plugin:mcp:pin:removed", { serverId, tool, approved });
      }
    }
  }

  /**
   * Say, once per client at start, whether a route stands in front of its
   * tools. A proxy route that was removed, or one that names a few tools
   * and leaves the rest, changes nothing an operator would otherwise see:
   * the calls still succeed, on the client's credential, with no policy in
   * front of them. Routes added after start are not reported.
   */
  function reportProxyCoverage(c: PluginContext): void {
    const service = services.get(c);
    if (service === undefined) return;
    const coverage = proxyCoverage(c);
    for (const client of service.clients.keys()) {
      const declared = coverage.get(client);
      const tools = declared?.exact.map(({ tool }) => tool) ?? [];
      if (declared?.star !== undefined) {
        c.logger.info(
          {
            client,
            route: declared.star.routeId,
            ownRoute: tools,
            excluded:
              typeof declared.star.exclude === "function"
                ? "decided per tool by a function"
                : declared.star.exclude.filter((tool) => !tools.includes(tool)),
          },
          "MCP client is proxied: an MCP caller or an agent reaches its tools through a route, and an excluded tool not at all",
        );
      } else if (declared !== undefined) {
        c.logger.info(
          { client, proxied: tools },
          "MCP client is partly proxied: the tools its routes name run through them, and an agent calls every other tool directly",
        );
      } else {
        c.logger.info(
          { client },
          "MCP client is not proxied: routes and agents call its tools directly",
        );
      }
    }
  }

  /**
   * Why a client that logs in cannot connect, or `undefined` when its
   * credential is in the store or the store could not be read. Read once
   * at bind: a credential that goes missing later is found by the refresh
   * that fails. A read that fails (a lock, a mount not up yet) leaves the
   * client enabled, as the same failure on a request does, so a passing
   * fault does not switch it off until a restart.
   */
  async function loginCredential(
    c: PluginContext,
    serverId: string,
  ): Promise<string | undefined> {
    const store = c.lookup(CREDENTIALS);
    if (store === undefined) {
      return "no credential store is installed";
    }
    try {
      const stored = await store.get(connectOwner(serverId));
      if (stored === undefined) {
        return `no stored credential; ${connectHint(serverId)}`;
      }
      return undefined;
    } catch (err) {
      c.logger.warn(
        { err, serverId },
        "Could not read the credential of an MCP client at bind; keeping it enabled",
      );
      return undefined;
    }
  }

  async function startStdioClient(
    c: PluginContext,
    managers: Map<string, StdioClientManager>,
    serverId: string,
    config: McpClientStdioConfig,
    registry: McpToolRegistry,
  ): Promise<void> {
    const managerOpts = stdioManagerOptions(serverId, config, {
      maxRestarts: options.maxRestarts ?? 5,
      restartDelayMs:
        options.restartDelay === undefined
          ? 1000
          : parseDuration(options.restartDelay, "mcpPlugin.restartDelay"),
      restartBackoffMultiplier: options.restartBackoffMultiplier ?? 2,
    });

    const manager = new StdioClientManager(
      managerOpts,
      c.logger,
      (event, details) => {
        c.emit(event as EventName, details as Record<string, unknown>);
      },
      (_serverId, tools) => {
        registry.setToolsForSource(_serverId, "stdio", tools);
      },
    );

    managers.set(serverId, manager);
    // Before start: a start that fails can still have armed a restart timer.
    c.onDispose(async () => {
      managers.delete(serverId);
      try {
        await manager.stop();
      } catch (error) {
        c.logger.error(
          { err: error, serverId, operation: "stop" },
          "Failed to stop stdio client",
        );
      }
    });

    try {
      await manager.start();
    } catch (error) {
      c.logger.error(
        { err: error, serverId, operation: "start" },
        "Failed to start stdio client",
      );
      c.emit(
        `plugin:mcp:client:${serverId}:error` as EventName,
        {
          serverId,
          error,
        } as Record<string, unknown>,
      );
    }
  }

  /**
   * List a client's tools and publish them: on its own connection, or with
   * `caller` on that caller's. Resolves whether the listing succeeded.
   */
  async function listHttpClientTools(
    c: PluginContext,
    service: McpService,
    serverId: string,
    config: McpClientHttpConfig,
    caller?: McpCallerConnection,
  ): Promise<boolean> {
    // Switched off since the last listing: its login was refused.
    if (!service.clients.has(serverId)) return false;
    try {
      // A failure the remote did not answer evicts the connection, so the
      // next refresh reconnects.
      const result = await service.http.listTools(serverId, config, caller);
      // Disabled while the listing was in flight.
      if (!service.clients.has(serverId)) return false;
      const tools = result.tools ?? [];
      if (caller === undefined) {
        service.tools.setToolsForSource(serverId, "http", tools);
      } else {
        service.tools.setToolsForOwner(serverId, ownerOf(caller), tools);
      }

      c.emit(
        `plugin:mcp:client:${serverId}:tools:listed` as EventName,
        {
          serverId,
          toolCount: tools.length,
        } as Record<string, unknown>,
      );
      return true;
    } catch (error) {
      c.logger.warn(
        {
          err: error,
          serverId,
          url: config.url,
          operation: "listTools",
          ...(caller !== undefined ? { onCaller: true } : {}),
        },
        "Failed to list tools from HTTP client",
      );
      return false;
    }
  }

  /** How often a client's tools are listed again; 0 or less never. */
  function refreshInterval(): number {
    return options.toolRefreshInterval === undefined
      ? 60_000
      : parseDuration(
          options.toolRefreshInterval,
          "mcpPlugin.toolRefreshInterval",
          0,
        );
  }

  function setupHttpToolRefresh(
    c: PluginContext,
    service: McpService,
    serverId: string,
    config: McpClientHttpConfig,
  ): void {
    const interval = refreshInterval();
    if (interval <= 0) return;

    const timer = setInterval(() => {
      void listHttpClientTools(c, service, serverId, config);
    }, interval);
    c.onDispose(() => clearInterval(timer));
  }
}

/** Whether any route, enabled or not, is exposed as a tool through `.from(mcp())`. */
function servesTool(c: PluginContext): boolean {
  return c.routes
    .list()
    .some((route) => route.definition.sources.some(isMcpAdapter));
}
