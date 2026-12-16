import type {
  CredentialRecord,
  CredentialStore,
  CredentialWrite,
  StoredCredential,
} from "./types.ts";

/**
 * A credential store in process memory. Credentials die with the process,
 * so a login has to be repeated after every restart; it exists for tests
 * and for runtimes with no SQLite driver.
 */
export class MemoryCredentialStore implements CredentialStore {
  readonly #records = new Map<string, StoredCredential>();
  /** The last version issued to any owner; every write takes the next. */
  #issued = 0;

  async get(owner: string): Promise<StoredCredential | undefined> {
    const record = this.#records.get(owner);
    return record === undefined ? undefined : structuredClone(record);
  }

  async put(
    owner: string,
    value: unknown,
    options: { readonly ifVersion: number | null; readonly issuedAt?: number },
  ): Promise<CredentialWrite> {
    const current = this.#records.get(owner);
    if ((current?.version ?? null) !== options.ifVersion) {
      return {
        written: false,
        current: current === undefined ? undefined : structuredClone(current),
      };
    }
    const now = Date.now();
    const version = ++this.#issued;
    // A structured clone, so a caller editing what it wrote cannot change
    // what the store holds, which a persistent store never allows either.
    this.#records.set(owner, {
      value: structuredClone(value),
      version,
      issuedAt: options.issuedAt ?? current?.issuedAt ?? now,
      updatedAt: now,
    });
    return { written: true, version };
  }

  async delete(
    owner: string,
    options: { readonly ifVersion?: number } = {},
  ): Promise<boolean> {
    const current = this.#records.get(owner);
    if (current === undefined) return false;
    if (
      options.ifVersion !== undefined &&
      current.version !== options.ifVersion
    ) {
      return false;
    }
    return this.#records.delete(owner);
  }

  async list(
    options: { readonly prefix?: string } = {},
  ): Promise<readonly CredentialRecord[]> {
    const prefix = options.prefix ?? "";
    return [...this.#records]
      .filter(([owner]) => owner.startsWith(prefix))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([owner, { version, issuedAt, updatedAt }]) => ({
        owner,
        version,
        issuedAt,
        updatedAt,
      }));
  }

  async close(): Promise<void> {
    this.#records.clear();
  }
}
