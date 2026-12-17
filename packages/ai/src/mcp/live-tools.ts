import type { McpCaller } from "./consent.ts";
import type { McpCallerConnection } from "./http-connections.ts";
import type { McpClientHttpConfig } from "./types.ts";

interface LiveClient {
  readonly config: McpClientHttpConfig;
  /** When a listing last succeeded; 0 before the first. */
  listedAt: number;
  /** When a listing last ended, success or not; paces retries after a failure. */
  attemptedAt: number;
  listing?: Promise<void> | undefined;
}

/**
 * The tool lists of per-caller clients without `pins`. No credential lists
 * them at start, so a caller who holds a credential or token lists them on their own
 * connection when they list tools, and again once `interval` has passed
 * since the last attempt. A first listing is awaited, so that caller sees
 * the tools; a later one runs in the background, so a slow vendor never
 * slows the listing. One listing per client is in flight at a time.
 *
 * @internal
 */
export class LiveToolLists {
  readonly #clients = new Map<string, LiveClient>();
  readonly #held: (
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

  /**
   * @param options.held The connection a caller's credential or token opens for a client, or `undefined` when they hold none.
   * @param options.interval How long a list stays fresh; 0 or less lists once.
   * @param options.retryFloor How long a failed listing waits before the next try when `interval` does not pace it.
   * @param options.list Lists one client on a caller's connection and publishes the tools; resolves whether it succeeded.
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
  }) {
    this.#held = options.held;
    this.#interval = options.interval;
    this.#retryFloor = options.retryFloor ?? 60_000;
    this.#list = options.list;
  }

  add(serverId: string, config: McpClientHttpConfig): void {
    this.#clients.set(serverId, { config, listedAt: 0, attemptedAt: 0 });
  }

  get size(): number {
    return this.#clients.size;
  }

  /** List the clients whose list is due on this caller's credential; all of them, or only `serverIds`. */
  async discover(
    caller: McpCaller,
    serverIds?: readonly string[],
  ): Promise<void> {
    const due = [...this.#clients].filter(
      ([serverId]) => serverIds === undefined || serverIds.includes(serverId),
    );
    await Promise.all(due.map(([id, state]) => this.#one(id, state, caller)));
  }

  async #one(
    serverId: string,
    state: LiveClient,
    caller: McpCaller,
  ): Promise<void> {
    if (state.listing !== undefined) {
      if (state.listedAt === 0) await state.listing;
      return;
    }
    if (!this.#due(state)) return;
    const held = await this.#held(serverId, caller);
    if (held === undefined) return;
    // Another caller may have started it while the owner was read.
    if (state.listing === undefined) {
      state.listing = this.#list(serverId, state.config, held)
        .then((listed) => {
          if (listed) state.listedAt = Date.now();
        })
        .finally(() => {
          state.attemptedAt = Date.now();
          state.listing = undefined;
        });
    }
    if (state.listedAt === 0) await state.listing;
  }

  #due(state: LiveClient): boolean {
    if (state.attemptedAt === 0) return true;
    const since = Date.now() - state.attemptedAt;
    if (state.listedAt === 0) {
      return since >= (this.#interval > 0 ? this.#interval : this.#retryFloor);
    }
    return this.#interval > 0 && since >= this.#interval;
  }
}
