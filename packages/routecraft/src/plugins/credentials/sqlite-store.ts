import { closeSync, fchmodSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { isRoutecraftError } from "../../brand.ts";
import { rcError } from "../../error.ts";
import {
  resolveSqliteDriver,
  type SqliteDatabase,
  type SqliteDriverLoaders,
  type SqliteDriverName,
} from "../../shared/sqlite/driver.ts";
import {
  describeSqliteFile,
  isSqliteBusy,
  migrateSqlite,
  resolveDatabasePath,
  sqliteChanges,
  sqliteWriteTransaction,
  SQLITE_APPLICATION_IDS,
} from "../../shared/sqlite/database.ts";
import { CREDENTIALS_KEY_ENV, type CredentialSealer } from "./seal.ts";
import type {
  CredentialRecord,
  CredentialStore,
  CredentialWrite,
  StoredCredential,
} from "./types.ts";

/** Where credentials are kept when nothing else is configured. */
export const DEFAULT_CREDENTIALS_DB_PATH = ".routecraft/credentials.db";

const SQLITE_CONSUMER = "credential store (sqlite)";
const SCHEMA_VERSION = 3;
const BUSY_TIMEOUT_MS = 5_000;

/** Index `n` migrates version `n` to `n + 1`. */
const MIGRATIONS: ReadonlyArray<string> = [
  `CREATE TABLE credentials (
     owner TEXT PRIMARY KEY,
     value TEXT NOT NULL,
     version INTEGER NOT NULL,
     issued_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   )`,
  `CREATE TABLE retired_versions (
     owner TEXT PRIMARY KEY,
     version INTEGER NOT NULL
   )`,
  `CREATE TABLE issued_version (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     last INTEGER NOT NULL
   );
   INSERT INTO issued_version (id, last) VALUES (1, MAX(
     COALESCE((SELECT MAX(version) FROM credentials), 0),
     COALESCE((SELECT MAX(version) FROM retired_versions), 0)
   ));
   DROP TABLE retired_versions;`,
];

/** A stored value is plain JSON, or sealed and marked so. */
const SEALED_PREFIX = "sealed:v1:";

interface Row {
  owner: string;
  value: string;
  version: number;
  issued_at: number;
  updated_at: number;
}

/**
 * Credentials in a SQLite file readable only by its owner (mode 0600), and
 * sealed with AES-256-GCM when a key is configured. Every version comes
 * from one counter for the file, so nothing is kept about a removed owner.
 *
 * The rollback journal is used rather than WAL: credentials are written a
 * few times an hour, and WAL leaves two more files beside the database that
 * hold recent writes and would need the same permissions.
 */
export class SqliteCredentialStore implements CredentialStore {
  readonly #db: SqliteDatabase;
  readonly #sealer: CredentialSealer | undefined;
  readonly driver: SqliteDriverName;

  private constructor(
    db: SqliteDatabase,
    driver: SqliteDriverName,
    sealer: CredentialSealer | undefined,
  ) {
    this.#db = db;
    this.driver = driver;
    this.#sealer = sealer;
  }

  /**
   * Open (creating when absent) the store at `path`.
   *
   * @throws RC5017 under Node without `better-sqlite3`
   * @throws RC5070 when the file cannot be created, opened or made
   *   owner-only, belongs to another store, or cannot be migrated
   */
  static async open(options: {
    path: string;
    sealer?: CredentialSealer | undefined;
    loaders?: SqliteDriverLoaders;
  }): Promise<SqliteCredentialStore> {
    const driver = await resolveSqliteDriver(SQLITE_CONSUMER, options.loaders);
    const path = resolveDatabasePath(options.path);
    let db: SqliteDatabase;
    try {
      if (path !== ":memory:") prepareFile(path, options.sealer !== undefined);
      db = new driver.Database(path);
    } catch (cause) {
      if (isRoutecraftError(cause)) throw cause;
      throw rcError("RC5070", cause, {
        message: `The credential store at ${path} could not be created or opened.`,
      });
    }
    try {
      db.exec("PRAGMA journal_mode = DELETE");
      // Without it a replaced or deleted token stays readable in freed pages.
      db.exec("PRAGMA secure_delete = ON");
      db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
      migrateSqlite(db, {
        schemaVersion: SCHEMA_VERSION,
        migrations: MIGRATIONS,
        applicationId: SQLITE_APPLICATION_IDS.credentials,
        identityTable: "credentials",
        onFailure: (failure) => {
          if (failure.kind === "foreign") {
            return rcError("RC5070", undefined, {
              message: `This file is not a credential store; ${describeSqliteFile(failure)}. Point credentials.store at its own file: every store keeps one, and they cannot share.`,
            });
          }
          if (failure.kind === "downgrade") {
            return rcError("RC5070", undefined, {
              message: `Credential store schema version ${failure.current} is newer than this build understands (${SCHEMA_VERSION}). Run the newer Routecraft build.`,
            });
          }
          return rcError("RC5070", failure.cause, {
            message: isSqliteBusy(failure.cause)
              ? `The credential store at ${path} is locked by another process.`
              : "Failed to migrate the credential store schema.",
          });
        },
      });
    } catch (cause) {
      try {
        db.close();
      } catch {
        // Already unusable; the original cause is what matters.
      }
      if (isRoutecraftError(cause)) throw cause;
      throw rcError("RC5070", cause, {
        message: isSqliteBusy(cause)
          ? `The credential store at ${path} is locked by another process.`
          : `The credential store at ${path} could not be opened.`,
      });
    }
    const store = new SqliteCredentialStore(db, driver.name, options.sealer);
    try {
      store.#sealWhatIsPlain();
    } catch (cause) {
      db.close();
      throw cause;
    }
    return store;
  }

  /** Seal the rows written before the key was set, so no token stays readable in the file. */
  #sealWhatIsPlain(): void {
    if (!this.#sealer) return;
    let sealed = 0;
    this.#guard("seal the credentials stored before the key was set", () =>
      sqliteWriteTransaction(this.#db, () => {
        const plain = this.#db
          .prepare(
            `SELECT owner, value FROM credentials WHERE substr(value, 1, ?) <> ?`,
          )
          .all(SEALED_PREFIX.length, SEALED_PREFIX) as {
          owner: string;
          value: string;
        }[];
        const update = this.#db.prepare(
          `UPDATE credentials SET value = ? WHERE owner = ?`,
        );
        for (const row of plain) {
          update.run(this.#encode(row.owner, JSON.parse(row.value)), row.owner);
        }
        sealed = plain.length;
      }),
    );
    if (sealed > 0) {
      this.#guard("rewrite the store without the plain values", () =>
        this.#db.exec("VACUUM"),
      );
    }
  }

  async get(owner: string): Promise<StoredCredential | undefined> {
    const row = this.#guard(`read the credential of "${owner}"`, () =>
      this.#db.prepare(`SELECT * FROM credentials WHERE owner = ?`).get(owner),
    ) as Row | undefined | null;
    return row ? this.#decode(row) : undefined;
  }

  async put(
    owner: string,
    value: unknown,
    options: { readonly ifVersion: number | null; readonly issuedAt?: number },
  ): Promise<CredentialWrite> {
    const encoded = this.#encode(owner, value);
    const now = Date.now();
    const version = this.#guard(`write the credential of "${owner}"`, () =>
      sqliteWriteTransaction(this.#db, () => {
        const held = this.#db
          .prepare(`SELECT version FROM credentials WHERE owner = ?`)
          .get(owner) as { version: number } | undefined | null;
        if ((held?.version ?? null) !== options.ifVersion) return undefined;
        const { last } = this.#db
          .prepare(
            `UPDATE issued_version SET last = last + 1 WHERE id = 1 RETURNING last`,
          )
          .all()[0] as { last: number };
        if (held == null) {
          this.#db
            .prepare(
              `INSERT INTO credentials (owner, value, version, issued_at, updated_at)
               VALUES (?, ?, ?, ?, ?)`,
            )
            .run(owner, encoded, last, options.issuedAt ?? now, now);
        } else {
          this.#db
            .prepare(
              `UPDATE credentials
                 SET value = ?, version = ?,
                     issued_at = COALESCE(?, issued_at), updated_at = ?
               WHERE owner = ?`,
            )
            .run(encoded, last, options.issuedAt ?? null, now, owner);
        }
        return last;
      }),
    );
    if (version !== undefined) return { written: true, version };
    return { written: false, current: await this.get(owner) };
  }

  async delete(
    owner: string,
    options: { readonly ifVersion?: number } = {},
  ): Promise<boolean> {
    return this.#guard(`delete the credential of "${owner}"`, () => {
      if (options.ifVersion === undefined) {
        this.#db.prepare(`DELETE FROM credentials WHERE owner = ?`).run(owner);
      } else {
        this.#db
          .prepare(`DELETE FROM credentials WHERE owner = ? AND version = ?`)
          .run(owner, options.ifVersion);
      }
      return sqliteChanges(this.#db) === 1;
    });
  }

  async list(
    options: { readonly prefix?: string } = {},
  ): Promise<readonly CredentialRecord[]> {
    const prefix = options.prefix ?? "";
    const below = upperBound(prefix);
    // instr(), not LIKE: % and _ in an owner would read as wildcards.
    const rows = this.#guard("list credentials", () =>
      this.#db
        .prepare(
          `SELECT owner, version, issued_at, updated_at FROM credentials
            WHERE owner >= ? AND (? IS NULL OR owner < ?) AND instr(owner, ?) = 1
            ORDER BY owner`,
        )
        .all(prefix, below, below, prefix),
    ) as Array<Omit<Row, "value">>;
    return rows.map((row) => ({
      owner: row.owner,
      version: row.version,
      issuedAt: row.issued_at,
      updatedAt: row.updated_at,
    }));
  }

  async close(): Promise<void> {
    this.#db.close();
  }

  #encode(owner: string, value: unknown): string {
    const json = JSON.stringify(value);
    return this.#sealer
      ? `${SEALED_PREFIX}${this.#sealer.seal(json, `credential:${owner}`)}`
      : json;
  }

  #decode(row: Row): StoredCredential {
    let json = row.value;
    if (json.startsWith(SEALED_PREFIX)) {
      if (!this.#sealer) {
        throw rcError("RC5070", undefined, {
          message: `The credential of "${row.owner}" is sealed, and ROUTECRAFT_CREDENTIALS_KEY is not set. Set the key it was sealed under.`,
        });
      }
      json = this.#sealer.open(
        json.slice(SEALED_PREFIX.length),
        `credential:${row.owner}`,
      );
    }
    let value: unknown;
    try {
      value = JSON.parse(json);
    } catch (cause) {
      throw rcError("RC5070", cause, {
        message: `The credential of "${row.owner}" is not valid JSON; the store is damaged. Run craft disconnect and craft connect for that client.`,
      });
    }
    return {
      value,
      version: row.version,
      issuedAt: row.issued_at,
      updatedAt: row.updated_at,
    };
  }

  #guard<T>(what: string, work: () => T): T {
    try {
      return work();
    } catch (cause) {
      throw rcError("RC5070", cause, {
        message: isSqliteBusy(cause)
          ? `The credential store was busy and could not ${what}.`
          : `The credential store could not ${what}.`,
      });
    }
  }
}

/**
 * The first key past every key that starts with `prefix`, so the primary
 * key stops the scan there; `null` when there is no such bound to write.
 */
function upperBound(prefix: string): string | null {
  const last = prefix.charCodeAt(prefix.length - 1);
  // No bound for an empty prefix, or where the next unit would be a surrogate
  // or past the last code unit.
  if (prefix === "" || (last >= 0xd7ff && last <= 0xdfff) || last === 0xffff) {
    return null;
  }
  return prefix.slice(0, -1) + String.fromCharCode(last + 1);
}

/**
 * Create the file owner-only before the driver opens it, so it never exists
 * with the default umask's permissions. One descriptor for the create and
 * the chmod, so nothing can swap the path between them.
 *
 * @throws RC5070 when the file cannot be made owner-only and its contents
 *   are not sealed, because the refresh tokens would then be readable by
 *   whoever the file's mode admits
 */
function prepareFile(path: string, sealed: boolean): void {
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, "a", 0o600);
  try {
    fchmodSync(fd, 0o600);
  } catch (cause) {
    // Sealed values are unreadable without the key, so a mode this process
    // cannot change (another owner, a read-only mount's metadata) is safe.
    if (!sealed) {
      throw rcError("RC5070", cause, {
        message: `The credential store at ${path} cannot be made readable by its owner only. Fix its ownership, or set ${CREDENTIALS_KEY_ENV} so its contents are sealed.`,
      });
    }
  } finally {
    closeSync(fd);
  }
}
