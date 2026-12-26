import type { AgentSessionKey } from "./types.ts";
import type { SessionCasResult, SessionStore, StoredSession } from "./port.ts";

/**
 * In-process session store: the `"memory"` backend, and what tests use.
 * Everything it holds dies with the process, so a conversation kept here
 * does not survive a restart, which is the one promise sessions make;
 * the store factory warns whenever it falls back to this backend.
 *
 * Values round-trip through JSON on the way in and out, so a caller never
 * shares a reference with the store and the backend behaves like one that
 * actually persisted.
 */
export class MemorySessionStore implements SessionStore {
  readonly #records = new Map<string, StoredSession>();
  #issued = 0;

  async get(key: AgentSessionKey): Promise<StoredSession | undefined> {
    const stored = this.#records.get(key);
    return stored
      ? { value: clone(stored.value), version: stored.version }
      : undefined;
  }

  async create(
    key: AgentSessionKey,
    value: unknown,
  ): Promise<SessionCasResult> {
    const id = key;
    if (this.#records.has(id)) return { won: false };
    this.#records.set(id, { value: clone(value), version: ++this.#issued });
    return { won: true };
  }

  async replace(
    key: AgentSessionKey,
    expectedVersion: number,
    value: unknown,
  ): Promise<SessionCasResult> {
    const id = key;
    const current = this.#records.get(id);
    if (!current || current.version !== expectedVersion) return { won: false };
    this.#records.set(id, {
      value: clone(value),
      version: ++this.#issued,
    });
    return { won: true };
  }

  async keys(): Promise<AgentSessionKey[]> {
    return [...this.#records.keys()].sort(compareCodePoints);
  }

  async remove(
    key: AgentSessionKey,
    options: { readonly ifVersion?: number } = {},
  ): Promise<boolean> {
    const current = this.#records.get(key);
    if (!current) return false;
    if (
      options.ifVersion !== undefined &&
      current.version !== options.ifVersion
    ) {
      return false;
    }
    return this.#records.delete(key);
  }

  async close(): Promise<void> {
    // Nothing held open; the records stay until the store is collected, so
    // a second context in the same process reads what the first wrote.
  }
}

/**
 * Code point order, which is the order SQLite's binary collation gives
 * UTF-8 text, so the two backends enumerate identically. The `<` operator
 * compares UTF-16 code units and puts a character outside the Basic
 * Multilingual Plane before one in its upper range, which SQLite does not.
 */
function compareCodePoints(a: string, b: string): number {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const x = a.codePointAt(i) as number;
    const y = b.codePointAt(j) as number;
    if (x !== y) return x < y ? -1 : 1;
    i += x > 0xffff ? 2 : 1;
    j += y > 0xffff ? 2 : 1;
  }
  if (i >= a.length && j >= b.length) return 0;
  return i >= a.length ? -1 : 1;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
