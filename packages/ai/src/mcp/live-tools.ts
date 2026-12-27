import type { McpCaller } from "./consent.ts";
import type { McpCallerConnection } from "./http-connections.ts";
import type { McpClientHttpConfig } from "./types.ts";

interface LiveList {
  /** When a listing last succeeded; 0 before the first. */
  listedAt: number;
  /** When a listing last ended, success or not; paces retries after a failure. */
  attemptedAt: number;
  listing?: Promise<void> | undefined;
}

/**
 * The tool lists of per-caller clients without `pins`, one per owner: a
 * vendor can let an account shape its tools and their descriptions, so
 * one account's list is never shown to another caller. Nothing lists them
 * at start; a caller who holds a credential or token lists them on their
 * own connection when they list tools, and again once `interval` has
 * passed since that owner's last attempt. A first listing is awaited, so
 * that caller sees the tools; a later one runs in the background, so a
 * slow vendor never slows the listing. One listing per owner and client is
 * in flight at a time.
 *
 * @internal
 */
export class LiveToolLists {
  readonly #clients = new Map<string, McpClientHttpConfig>();
  /** Per client and owner, least recently used first. */
  readonly #lists = new Map<string, LiveList>();
  readonly #connection: (
    serverId: string,
    caller: McpCaller,
  ) => Promise<McpCallerConnection | undefined>;
  readonly #interval: number;
  readonly #retryFloor: number;
  readonly #list: (
    serverId: string,
    config: McpClientHttpConfig,
    caller: McpCallerConnection,
  ) => Promise<boolean>;
  readonly #kept: (serverId: string, owner: string) => boolean;

  /**
   * @param options.held The connection a caller's credential or token opens for a client, or `undefined` when they hold none.
   * @param options.interval How long a list stays fresh; 0 or less lists once.
   * @param options.retryFloor How long a failed listing waits before the next try when `interval` does not pace it.
   * @param options.list Lists one client on a caller's connection and publishes the tools; resolves whether it succeeded.
   * @param options.kept Whether the registry still holds an owner's listing; one it dropped is listed again.
   */
  constructor(options: {
    held: (
      serverId: string,
      caller: McpCaller,
    ) => Promise<McpCallerConnection | undefined>;
    interval: number;
    retryFloor?: number;
    list: (
      serverId: string,
      config: McpClientHttpConfig,
      caller: McpCallerConnection,
    ) => Promise<boolean>;
    kept: (serverId: string, owner: string) => boolean;
  }) {
    this.#connection = options.held;
    this.#interval = options.interval;
    this.#retryFloor = options.retryFloor ?? 60_000;
    this.#list = options.list;
    this.#kept = options.kept;
  }

  add(serverId: string, config: McpClientHttpConfig): void {
    this.#clients.set(serverId, config);
  }

  get size(): number {
    return this.#clients.size;
  }

  /**
   * List the clients whose list is due on this caller's credential or
   * token; all of them, or only `serverIds`. Resolves the owner each client
   * reads for this caller, for the tool registry's `withOwners`.
   */
  async discover(
    caller: McpCaller,
    serverIds?: readonly string[],
  ): Promise<ReadonlyMap<string, string>> {
    const due = [...this.#clients].filter(
      ([serverId]) => serverIds === undefined || serverIds.includes(serverId),
    );
    const owners = new Map<string, string>();
    await Promise.all(
      due.map(async ([serverId, config]) => {
        const connection = await this.#connection(serverId, caller);
        if (connection === undefined) return;
        const owner = ownerOf(connection);
        owners.set(serverId, owner);
        await this.#one(serverId, config, connection, owner);
      }),
    );
    return owners;
  }

  async #one(
    serverId: string,
    config: McpClientHttpConfig,
    connection: McpCallerConnection,
    owner: string,
  ): Promise<void> {
    const key = JSON.stringify([serverId, owner]);
    let state = this.#lists.get(key);
    if (
      state === undefined ||
      (state.listing === undefined &&
        state.listedAt !== 0 &&
        !this.#kept(serverId, owner))
    ) {
      state = { listedAt: 0, attemptedAt: 0 };
    }
    this.#lists.delete(key);
    this.#lists.set(key, state);
    while (this.#lists.size > MAX_LISTS) {
      const [oldest] = this.#lists.keys();
      this.#lists.delete(oldest!);
    }
    if (state.listing !== undefined) {
      if (state.listedAt === 0) await state.listing;
      return;
    }
    if (!this.#due(state)) return;
    const listed = state;
    listed.listing = this.#list(serverId, config, connection)
      .then((ok) => {
        if (ok) listed.listedAt = performance.now();
      })
      .finally(() => {
        listed.attemptedAt = performance.now();
        listed.listing = undefined;
      });
    if (listed.listedAt === 0) await listed.listing;
  }

  #due(state: LiveList): boolean {
    if (state.attemptedAt === 0) return true;
    const since = performance.now() - state.attemptedAt;
    if (state.listedAt === 0) {
      return since >= (this.#interval > 0 ? this.#interval : this.#retryFloor);
    }
    return this.#interval > 0 && since >= this.#interval;
  }
}

/**
 * The owner a caller's tool list is kept under: the credential owner, or a
 * callerToken connection's key.
 *
 * @internal
 */
export function ownerOf(connection: McpCallerConnection): string {
  return typeof connection === "string" ? connection : connection.key;
}

/** The most owner pacing records kept, across all clients. */
const MAX_LISTS = 1024;
