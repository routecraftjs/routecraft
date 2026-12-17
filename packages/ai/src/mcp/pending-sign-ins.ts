import { randomBytes } from "node:crypto";
import type { MemoryCredentialStore, Principal } from "@routecraft/routecraft";
import type { StoreOAuthProvider } from "./connect.ts";

/** How long a ticket stays usable. */
export const FLOW_TTL_MS = 10 * 60_000;

/** The most sign-ins pending at once; the oldest is dropped past it. */
const MAX_FLOWS = 1_000;
/** Sign-ins one holder can have open at once: the pending ticket and the ones already at the vendor. */
const MAX_FLOWS_PER_OWNER = 4;

/** A ticket: one pending vendor sign-in, or key to paste, for one holder. */
export interface Flow {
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
  /** Scopes a call was refused for want of, for the confirm screen to offer switched on. */
  needed?: readonly string[];
  started?: {
    /** The person the sign-in plugin proved when the sign-in began. */
    readonly by: readonly [string, string];
    readonly cookie: string;
    readonly state: string;
    readonly provider: StoreOAuthProvider;
    readonly memory: MemoryCredentialStore;
    readonly serverUrl: URL;
    readonly fetchFn: typeof fetch;
  };
}

/**
 * The tickets of this process: each pending sign-in by its id, its holder's
 * owner key and, once begun, the OAuth `state` the vendor returns with. A
 * ticket is spent once it is used, and stays tracked until that use
 * settles, so a disconnect can still cancel it.
 *
 * They live in this process's memory: an application run as several
 * replicas must route a caller's sign-in back to the replica that started it.
 *
 * @internal
 */
export class PendingSignIns {
  readonly #flows = new Map<string, Flow>();
  /** Flows being used: spent, and not yet settled. */
  readonly #spent = new Set<Flow>();
  readonly #byOwner = new Map<string, string>();
  readonly #byState = new Map<string, string>();

  /**
   * The holder's pending ticket, or a new one. A ticket already at the
   * vendor stays, and the new one goes beside it. `needed` adds to the
   * scopes the ticket offers switched on.
   */
  open(
    serverId: string,
    owner: string,
    holder: Principal,
    needed?: readonly string[],
  ): Flow {
    this.#sweep();
    const existing = this.live(this.#byOwner.get(owner) ?? null);
    if (existing !== undefined && existing.starting !== true) {
      if (needed !== undefined && needed.length > 0) {
        existing.needed = [...new Set([...(existing.needed ?? []), ...needed])];
      }
      return existing;
    }
    // One holder's repeats push out only that holder's own sign-ins.
    const own = [...this.#flows.values()].filter(
      (each) => each.owner === owner,
    );
    for (const each of own.slice(0, -(MAX_FLOWS_PER_OWNER - 1))) {
      this.drop(each);
    }
    while (this.#flows.size >= MAX_FLOWS) {
      const all = [...this.#flows.values()];
      const oldest = all.find((each) => each.starting !== true) ?? all[0];
      if (oldest === undefined) break;
      this.drop(oldest);
    }
    const flow: Flow = {
      id: randomBytes(32).toString("base64url"),
      serverId,
      owner,
      holder,
      expires: Date.now() + FLOW_TTL_MS,
      ...(needed !== undefined && needed.length > 0 ? { needed } : {}),
    };
    this.#flows.set(flow.id, flow);
    this.#byOwner.set(owner, flow.id);
    return flow;
  }

  /** A ticket by its id, while it is unexpired and unspent. */
  live(id: string | null): Flow | undefined {
    if (id === null) return undefined;
    const flow = this.#flows.get(id);
    if (flow === undefined) return undefined;
    if (flow.expires > Date.now()) return flow;
    this.drop(flow);
    return undefined;
  }

  /** Whether `flow` is still the pending ticket under its id. */
  holds(flow: Flow): boolean {
    return this.#flows.get(flow.id) === flow;
  }

  /** Mark a ticket as at the vendor, found again by the `state` it returns with. */
  begun(flow: Flow, started: NonNullable<Flow["started"]>): void {
    flow.started = started;
    this.#byState.set(started.state, flow.id);
  }

  /** The begun ticket the vendor returned `state` for. */
  returning(state: string | null): Flow | undefined {
    return this.live(this.#byState.get(state ?? "") ?? null);
  }

  /**
   * Every unexpired pending ticket, and every ticket being used, so a
   * person can still disconnect a row whose key or sign-in is being kept.
   */
  waiting(): Flow[] {
    const now = Date.now();
    return [
      ...[...this.#flows.values()].filter((flow) => flow.expires > now),
      ...this.#spent,
    ];
  }

  /**
   * Spend a ticket and run its one use; whatever happens in it, the ticket
   * is gone, and a {@link cancel} reaches it until `use` settles.
   */
  async spend<T>(flow: Flow, use: () => Promise<T>): Promise<T> {
    this.drop(flow);
    this.#spent.add(flow);
    try {
      return await use();
    } finally {
      this.#spent.delete(flow);
    }
  }

  /** Cancel every ticket of `owner`, pending or being used, so none of them stores anything. */
  cancel(owner: string): void {
    for (const flow of [...this.#flows.values(), ...this.#spent]) {
      if (flow.owner !== owner) continue;
      flow.cancelled = true;
      this.drop(flow);
    }
  }

  drop(flow: Flow): void {
    this.#flows.delete(flow.id);
    if (this.#byOwner.get(flow.owner) === flow.id) {
      this.#byOwner.delete(flow.owner);
    }
    if (flow.started !== undefined) this.#byState.delete(flow.started.state);
  }

  /** Forget every pending ticket. */
  clear(): void {
    this.#flows.clear();
    this.#byOwner.clear();
    this.#byState.clear();
  }

  #sweep(): void {
    const now = Date.now();
    for (const flow of this.#flows.values()) {
      if (flow.expires <= now) this.drop(flow);
    }
  }
}
