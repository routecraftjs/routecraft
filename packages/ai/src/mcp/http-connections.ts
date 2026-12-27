import { rcError } from "@routecraft/routecraft";
import {
  createConnectionCache,
  type DisposableEntry,
} from "./http-client-cache.ts";
import type { AuthProvider } from "@modelcontextprotocol/client";
import { isCallerTokenAuth, type McpCallerTokenGrant } from "./caller-token.ts";
import { connectHint, isConnectAuth } from "./connect.ts";
import { connectMcpHttpClient } from "./sdk.ts";
import { httpStatusOf, isJsonRpcError } from "./transport-failure.ts";
import type {
  McpClientAuthOptions,
  McpClientHttpConfig,
  McpRawToolResult,
  McpRemoteResource,
  McpTool,
} from "./types.ts";

/**
 * How a connection on one caller's credential authenticates: the OAuth
 * provider over their grant, or the headers their pasted key travels in.
 * `refused` is told when the vendor answers that key with 401, and settles
 * before the failure is thrown, so the call that failed already finds the
 * key gone.
 *
 * @internal
 */
export type CallerConnectionAuth =
  | { readonly authProvider: AuthProvider }
  | {
      readonly headers: Readonly<Record<string, string>>;
      readonly refused: () => Promise<void>;
    };

/**
 * Whose connection a request uses: the store owner of a caller's
 * credential, or one caller's `callerToken()` grant.
 *
 * @internal
 */
export type McpCallerConnection = string | McpCallerTokenGrant;

/** What one cached connection can do: the two requests the plugin makes. */
interface HttpConnection extends DisposableEntry {
  listTools(): Promise<{ tools: McpTool[] }>;
  callTool(params: {
    name: string;
    arguments: Record<string, unknown>;
    _meta?: Record<string, string>;
  }): Promise<McpRawToolResult>;
  readResource(params: { uri: string }): Promise<McpRemoteResource>;
  /** The session the remote assigned at the handshake, when it is stateful. */
  readonly sessionId: string | undefined;
}

/**
 * The long-lived connections to the registered HTTP clients, one per client
 * id, shared by the tool listing and every call. Opening a connection is a
 * handshake, and a stateful remote ties its session to it, so a call that
 * opened its own connection paid the handshake every time and never saw the
 * session the listing had.
 *
 * @internal
 */
export interface McpHttpConnections {
  /**
   * List a registered client's tools on its connection: the client's own,
   * or with `caller` the connection on that caller's credential.
   */
  listTools(
    serverId: string,
    config: McpClientHttpConfig,
    caller?: McpCallerConnection,
  ): Promise<{ tools: McpTool[] }>;
  /**
   * Call a registered client's tool on its connection: the client's own,
   * or with `caller` the connection on that caller's credential.
   */
  callTool(
    serverId: string,
    config: McpClientHttpConfig,
    toolName: string,
    args: Record<string, unknown>,
    meta?: Record<string, string>,
    caller?: McpCallerConnection,
  ): Promise<McpRawToolResult>;
  /**
   * Read a registered client's resource, such as a tool's view, on the
   * connection a call by the same caller would use.
   */
  readResource(
    serverId: string,
    config: McpClientHttpConfig,
    uri: string,
    caller?: McpCallerConnection,
  ): Promise<McpRemoteResource>;
  /** Drop the connection on one caller's credential, when one is open. */
  evictOwner(owner: string): void;
  /**
   * Close every connection, and refuse to open another, so a call that
   * arrives during teardown cannot leave a socket nobody closes.
   */
  disposeAll(
    onError: (error: unknown, serverId: string) => void,
  ): Promise<void>;
}

/**
 * The connections over a connection cache keyed by client id.
 *
 * A failure the remote did not answer (a refused socket, a dropped stream,
 * a timeout) evicts the connection, so the next call reconnects. An answer
 * keeps it: a JSON-RPC error or an HTTP error status is the remote speaking
 * over a session that still holds, and Streamable HTTP requests are
 * independent, so one refused request says nothing about the next. Either
 * way the failed request is reported, never resent, because it may have
 * reached the remote.
 *
 * A stale session is the one exception: a remote that answers 404 to a
 * request carrying its `Mcp-Session-Id` has dropped the session and never
 * processed the request, so the connection is replaced and the request sent
 * once more. A second 404 is a failure.
 *
 * An evicted connection leaves the cache at once and closes once the
 * requests already on it have settled. Closing it under them would fail
 * calls the remote may already be running, and a caller that retries such
 * a failure would run them twice.
 *
 * @internal
 */
export function createMcpHttpConnections(
  options: {
    /**
     * The OAuth providers of the clients that log in with `connect()`, by
     * client id. Read at each connect, so the plugin fills it during bind.
     */
    readonly authProviders?: ReadonlyMap<string, AuthProvider>;
    /**
     * Why a client was switched off, by client id, so a call that raced
     * the switch is refused with the recorded reason.
     */
    readonly disabledClients?: ReadonlyMap<string, string>;
    /**
     * How one caller's credential for a per-caller client authenticates,
     * read for each connection opened on it.
     */
    readonly callerAuth?: (
      serverId: string,
      owner: string,
    ) => Promise<CallerConnectionAuth>;
  } = {},
): McpHttpConnections {
  const cache = createConnectionCache<HttpConnection>();
  // Connections on callers' credentials, by owner, in least recently used
  // order: one per caller would otherwise grow with every caller ever seen.
  const callers = new Map<string, { serverId: string; used: number }>();
  // The token each callerToken() connection sends, read per request.
  const tokens = new Map<string, TokenHolder>();

  /**
   * Hold `token` as its connection's token until the request settles. A
   * request carrying another token of the same caller waits for those in
   * flight, so no request is sent with a token another call put there.
   */
  async function holdToken(key: string, token: string): Promise<() => void> {
    const deadline = performance.now() + TOKEN_WAIT_MS;
    for (;;) {
      let holder = tokens.get(key);
      if (holder === undefined) {
        holder = { current: token, active: 0, waiting: [], connections: 0 };
        tokens.set(key, holder);
      }
      const held = holder;
      // Once a new token waits, requests on the old one queue behind it, so it cannot starve.
      if (
        held.active === 0 ||
        (held.current === token && held.waiting.length === 0)
      ) {
        held.current = token;
        held.active++;
        return () => {
          held.active--;
          if (held.active > 0) return;
          forget(key, held);
          for (const wake of held.waiting.splice(0)) wake();
        };
      }
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => {
            const at = held.waiting.indexOf(wake);
            if (at !== -1) held.waiting.splice(at, 1);
            reject(
              rcError("RC5003", undefined, {
                message: `A request on a caller's new token waited ${TOKEN_WAIT_MS / 1000} s for requests on their previous token, and gave up.`,
              }),
            );
          },
          Math.max(0, deadline - performance.now()),
        );
        timer.unref?.();
        const wake = (): void => {
          clearTimeout(timer);
          resolve();
        };
        held.waiting.push(wake);
      });
    }
  }

  /** Drop a holder no request and no open connection reads any more. */
  function forget(key: string, holder: TokenHolder): void {
    if (
      holder.active === 0 &&
      holder.connections === 0 &&
      tokens.get(key) === holder
    ) {
      tokens.delete(key);
    }
  }

  let sweeper: ReturnType<typeof setInterval> | undefined;

  function touch(serverId: string, owner: string): void {
    callers.delete(owner);
    callers.set(owner, { serverId, used: performance.now() });
    let held = 0;
    for (const each of callers.values()) if (each.serverId === serverId) held++;
    for (const [key, each] of callers) {
      if (held <= MAX_CALLER_CONNECTIONS) break;
      if (each.serverId !== serverId) continue;
      dropOwner(key);
      held--;
    }
    sweeper ??= setInterval(sweep, CALLER_IDLE_MS / 10);
    sweeper.unref?.();
  }

  function sweep(): void {
    const idle = performance.now() - CALLER_IDLE_MS;
    for (const [key, each] of callers) {
      if (each.used < idle) dropOwner(key);
    }
    if (callers.size === 0 && sweeper !== undefined) {
      clearInterval(sweeper);
      sweeper = undefined;
    }
  }

  function dropOwner(owner: string): void {
    callers.delete(owner);
    void cache.drop(owner).catch(() => undefined);
  }
  // Every connection not yet closed, draining ones included, so stopping
  // the plugin closes them all whatever is still in flight.
  const open = new Set<() => Promise<void>>();
  let disposed = false;

  function connect(
    serverId: string,
    config: McpClientHttpConfig,
    caller: McpCallerConnection | undefined,
  ): Promise<HttpConnection> {
    if (disposed) {
      return Promise.reject(
        rcError("RC5003", undefined, {
          message: `mcp dispatch: client "${serverId}" was called after the MCP plugin stopped.`,
        }),
      );
    }
    const login = isConnectAuth(config.auth);
    if (typeof caller === "object") {
      if (!isCallerTokenAuth(config.auth)) {
        return Promise.reject(
          rcError("RC5003", undefined, {
            message: `mcp dispatch: client "${serverId}" does not call with a token of its caller.`,
          }),
        );
      }
      const { key } = caller;
      touch(serverId, key);
      return cache.getOrCreate(key, async () => {
        // Kept by the connection, so a retired one still closes its
        // session with the last token it sent.
        const holder = tokens.get(key)!;
        holder.connections++;
        let released = false;
        const release = (): void => {
          if (released) return;
          released = true;
          holder.connections--;
          forget(key, holder);
        };
        try {
          return await openConnection(
            config,
            { token: () => holder.current },
            release,
          );
        } catch (error) {
          release();
          throw error;
        }
      });
    }
    if (isCallerTokenAuth(config.auth)) {
      return Promise.reject(
        rcError("RC5003", undefined, {
          message: `mcp dispatch: client "${serverId}" calls with each caller's own token, and this request has no caller.`,
        }),
      );
    }
    const owner = caller;
    if (owner !== undefined) {
      const callerAuth = options.callerAuth;
      if (!login || callerAuth === undefined) {
        return Promise.reject(
          rcError("RC5003", undefined, {
            message: `mcp dispatch: client "${serverId}" does not call with its callers' credentials.`,
          }),
        );
      }
      touch(serverId, owner);
      return cache.getOrCreate(owner, async () =>
        openConnection(config, await callerAuth(serverId, owner)),
      );
    }
    const authProvider = options.authProviders?.get(serverId);
    if (login && authProvider === undefined) {
      const disabled = options.disabledClients?.get(serverId);
      return Promise.reject(
        rcError("RC5003", undefined, {
          message:
            disabled === undefined
              ? `mcp dispatch: client "${serverId}" has no stored credential; ${connectHint(serverId)}.`
              : `mcp dispatch: client "${serverId}" is disabled (${disabled}), so it is not called.`,
        }),
      );
    }
    return cache.getOrCreate(serverId, () =>
      openConnection(
        config,
        login
          ? { authProvider: authProvider! }
          : (config.auth as McpClientAuthOptions | undefined),
      ),
    );
  }

  async function openConnection(
    config: McpClientHttpConfig,
    auth: CallerConnectionAuth | McpClientAuthOptions | undefined,
    onClosed?: () => void,
  ): Promise<HttpConnection> {
    const refused =
      auth !== undefined && "refused" in auth ? auth.refused : undefined;
    // A pasted key the vendor refuses is that caller's alone to replace.
    const watch = <T>(request: Promise<T>): Promise<T> =>
      refused === undefined
        ? request
        : request.catch(async (error: unknown) => {
            if (httpStatusOf(error) === 401) await refused();
            throw error;
          });
    const { client, transport } = await watch(
      connectMcpHttpClient(new URL(config.url), {
        auth:
          auth === undefined || "authProvider" in auth
            ? undefined
            : "refused" in auth
              ? { headers: { ...auth.headers } }
              : auth,
        authProvider:
          auth !== undefined && "authProvider" in auth
            ? auth.authProvider
            : undefined,
        allowHttp: config.allowHttp,
      }),
    );
    let inFlight = 0;
    let retired = false;
    let closed: Promise<void> | undefined;
    // Ends the session on the remote before closing, so a stateful remote
    // is not left holding one per eviction. Bounded, because an
    // unreachable remote must not hold up the plugin's stop. Closing the
    // client closes its transport.
    const close = (): Promise<void> => {
      closed ??= (async () => {
        open.delete(close);
        await bounded(transport.terminateSession(), TERMINATE_TIMEOUT_MS);
        await client.close().catch(() => undefined);
        onClosed?.();
      })();
      return closed;
    };
    open.add(close);
    const tracked = async <T>(request: () => Promise<T>): Promise<T> => {
      inFlight++;
      try {
        return await request();
      } finally {
        inFlight--;
        if (retired && inFlight === 0) void close();
      }
    };
    return {
      listTools: () =>
        tracked(() =>
          watch(client.listTools() as Promise<{ tools: McpTool[] }>),
        ),
      callTool: (params) =>
        tracked(() =>
          watch(client.callTool(params) as Promise<McpRawToolResult>),
        ),
      readResource: (params) =>
        tracked(() =>
          watch(client.readResource(params) as Promise<McpRemoteResource>),
        ),
      get sessionId() {
        return transport.sessionId;
      },
      // The cache's eviction: retire, and close once drained.
      dispose: async () => {
        retired = true;
        if (inFlight === 0) await close();
      },
    };
  }

  async function use<T>(
    serverId: string,
    config: McpClientHttpConfig,
    request: (connection: HttpConnection) => Promise<T>,
    caller?: McpCallerConnection,
    resent = false,
  ): Promise<T> {
    const pending = connect(serverId, config, caller);
    // A failed handshake evicts itself inside the cache.
    const connection = await pending;
    const sessionId = connection.sessionId;
    try {
      return await request(connection);
    } catch (error) {
      const status = httpStatusOf(error);
      const stale = status === 404 && sessionId !== undefined;
      if (stale || (status === undefined && !isJsonRpcError(error))) {
        // The entry leaves the cache at once; closing it, which may wait on
        // the remote for the session DELETE, happens off this call's path.
        void cache
          .evict(keyOf(caller) ?? serverId, pending)
          .catch(() => undefined);
      }
      if (stale && !resent) return use(serverId, config, request, caller, true);
      throw error;
    }
  }

  async function useAs<T>(
    serverId: string,
    config: McpClientHttpConfig,
    request: (connection: HttpConnection) => Promise<T>,
    caller?: McpCallerConnection,
  ): Promise<T> {
    if (typeof caller !== "object") {
      return use(serverId, config, request, caller);
    }
    const release = await holdToken(caller.key, caller.token);
    try {
      return await use(serverId, config, request, caller);
    } finally {
      release();
    }
  }

  return {
    listTools: (serverId, config, caller) =>
      useAs(serverId, config, (connection) => connection.listTools(), caller),
    callTool: (serverId, config, toolName, args, meta, caller) =>
      useAs(
        serverId,
        config,
        (connection) =>
          connection.callTool({
            name: toolName,
            arguments: args,
            ...(meta !== undefined ? { _meta: meta } : {}),
          }),
        caller,
      ),
    readResource: (serverId, config, uri, caller) =>
      useAs(
        serverId,
        config,
        (connection) => connection.readResource({ uri }),
        caller,
      ),
    evictOwner: dropOwner,
    async disposeAll(onError) {
      disposed = true;
      if (sweeper !== undefined) clearInterval(sweeper);
      sweeper = undefined;
      callers.clear();
      tokens.clear();
      await cache.disposeAll(onError);
      await Promise.all([...open].map((close) => close()));
    },
  };
}

interface TokenHolder {
  current: string;
  /** Requests in flight on `current`. */
  active: number;
  /** Requests with another token, waiting for `active` to reach 0. */
  readonly waiting: Array<() => void>;
  /**
   * Connections reading this holder, a retiring one that still closes its
   * session included; the holder goes once none does and no request needs it.
   */
  connections: number;
}

function keyOf(caller: McpCallerConnection | undefined): string | undefined {
  return typeof caller === "object" ? caller.key : caller;
}

/** How long a connection on a caller's credential stays open unused. */
const CALLER_IDLE_MS = 10 * 60_000;

/** The most connections on callers' credentials one client keeps open. */
const MAX_CALLER_CONNECTIONS = 256;

/** How long closing a connection waits for the remote to end its session. */
const TERMINATE_TIMEOUT_MS = 2_000;

/** How long a request on a caller's new token waits for requests on their previous one. */
const TOKEN_WAIT_MS = 30_000;

/** Settle when `work` settles or `ms` passes, whichever is first, never rejecting. */
async function bounded(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    work.catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]);
  clearTimeout(timer);
}
