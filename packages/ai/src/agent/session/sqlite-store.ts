import {
  isRoutecraftError,
  describeSqliteFile,
  isSqliteBusy,
  openSqliteStore,
  REWRITE_ADVICE,
  SQLITE_APPLICATION_IDS,
  rcError,
  resolveDatabasePath,
  resolveSqliteDriver,
  type ResolvedSqliteDriver,
  type SqliteDatabase,
  type Logger,
  type SqliteDriverLoaders,
  type SqliteMigrationFailure,
  type SqliteStore,
} from "@routecraft/routecraft";
import { sqliteWriteTransaction } from "@routecraft/routecraft/internal";
import type { AgentSessionKey } from "./types.ts";
import type { SessionCasResult, SessionStore, StoredSession } from "./port.ts";
// Registers AI1012, thrown from the store failures below.
import "../../errors.ts";

/**
 * Default location of the session database, relative to the working
 * directory and beside the deferral database. A container deployment
 * points it at a mounted volume through `sessions: { store: { path } }` or
 * `ROUTECRAFT_SESSION_STORE`.
 */
export const DEFAULT_SESSION_DB_PATH = ".routecraft/sessions.db";

/** Names this subsystem in the absent-peer error under Node. */
export const SESSION_SQLITE_CONSUMER = "agent session store (sqlite)";

const SCHEMA_VERSION = 4;

/**
 * Forward-only migrations from `PRAGMA user_version`; index `n` migrates
 * version `n` to `n + 1`, so a fresh file runs them all and an up-to-date
 * one runs none. Opening the store is the migrate step, and the shared
 * runner applies them inside one transaction, so two instances opening one
 * fresh file on a shared volume both come up.
 *
 * Append only. An entry that has been published is the definition of the
 * schema a file at that version physically has, so editing one in place
 * leaves two different tables answering to one number and the runner with
 * no way to tell them apart.
 */
const MIGRATIONS: ReadonlyArray<string> = [
  // Version 1 keyed a session by (agent, session). It reached exactly one
  // published canary and no stable release, which is why version 2 rebuilds
  // rather than converts.
  `CREATE TABLE IF NOT EXISTS agent_sessions (
     agent      TEXT    NOT NULL,
     session    TEXT    NOT NULL,
     version    INTEGER NOT NULL,
     record     TEXT    NOT NULL,
     updated_at INTEGER NOT NULL,
     PRIMARY KEY (agent, session)
   );`,
  // A session id is the identity now, so the old key cannot be carried
  // across: two agents could hold the same id and neither has a claim on
  // it. Dropped rather than migrated, and the changeset says so.
  `DROP TABLE IF EXISTS agent_sessions;
   CREATE TABLE agent_sessions (
     session    TEXT    NOT NULL PRIMARY KEY,
     version    INTEGER NOT NULL,
     record     TEXT    NOT NULL,
     updated_at INTEGER NOT NULL
   );`,
  // Version 3: no change to the schema. It marks a file whose deletes were
  // always overwritten; see `erasesFrom`.
  `SELECT 1;`,
  // One counter for the file, so a session that is removed and created again
  // never comes back at a version somebody still holds.
  `CREATE TABLE issued_version (
     id   INTEGER NOT NULL PRIMARY KEY CHECK (id = 1),
     last INTEGER NOT NULL
   );
   INSERT INTO issued_version (id, last)
     SELECT 1, COALESCE(MAX(version), 0) FROM agent_sessions;`,
];

/**
 * Durable session store on SQLite: `bun:sqlite` under Bun and
 * `better-sqlite3` under Node, one implementation over both. The drivers
 * are synchronous and every write runs in one write transaction, which is
 * what makes the compare-and-swap atomic here, across processes too.
 *
 * Open it with {@link SqliteSessionStore.open}; the constructor is private
 * because a store is only usable once its schema has been migrated.
 */
export class SqliteSessionStore implements SessionStore {
  readonly #store: SqliteStore;
  readonly #db: SqliteDatabase;

  /** Which driver backs this store, for the startup log line and tests. */
  readonly driver: ResolvedSqliteDriver["name"];

  #closed = false;

  private constructor(
    store: SqliteStore,
    driver: ResolvedSqliteDriver["name"],
  ) {
    this.#store = store;
    this.#db = store.db;
    this.driver = driver;
  }

  /**
   * Open (creating if absent) the session database and bring its schema
   * up to date.
   *
   * @param options.path - Database file, absolute or relative to the
   *   working directory. `":memory:"` opens a private in-process database
   *   for exercising the sqlite paths in tests without touching disk.
   * @param options.loaders - Driver loader injection point for tests.
   * @param options.logger - Told when a lock keeps the store waiting.
   * @throws RC5017 under Node when `better-sqlite3` is not installed.
   * @throws AI1012 when the file cannot be opened or migrated.
   */
  static async open(options: {
    path: string;
    loaders?: SqliteDriverLoaders;
    logger?: Pick<Logger, "warn">;
  }): Promise<SqliteSessionStore> {
    const driver = await resolveSqliteDriver(
      SESSION_SQLITE_CONSUMER,
      options.loaders,
    );
    const path = resolveDatabasePath(options.path);
    try {
      const store = await openSqliteStore({
        driver,
        path,
        schema: {
          schemaVersion: SCHEMA_VERSION,
          migrations: MIGRATIONS,
          applicationId: SQLITE_APPLICATION_IDS.session,
          identityTable: "agent_sessions",
          erasesFrom: 3,
          onFailure: (failure) => refusalOf(failure, path),
        },
        logger: options.logger,
      });
      return new SqliteSessionStore(store, driver.name);
    } catch (cause) {
      if (isRoutecraftError(cause)) throw cause;
      throw rcError("AI1012", cause, {
        message: `The agent session store at "${path}" could not be opened.`,
      });
    }
  }

  async get(key: AgentSessionKey): Promise<StoredSession | undefined> {
    // Parsed inside the guard: a row whose JSON is unreadable is a store
    // failure to the caller, not a SyntaxError.
    return this.guard("read", () => {
      const row = this.#db
        .prepare("SELECT version, record FROM agent_sessions WHERE session = ?")
        .get(key) as { version: number; record: string } | undefined | null;
      if (!row) return undefined;
      return { value: JSON.parse(row.record) as unknown, version: row.version };
    });
  }

  async create(
    key: AgentSessionKey,
    value: unknown,
  ): Promise<SessionCasResult> {
    const record = JSON.stringify(value);
    return this.guard("write", () => {
      let won = false;
      sqliteWriteTransaction(this.#db, () => {
        if (this.#versionOf(key) !== undefined) return;
        this.#db
          .prepare(
            `INSERT INTO agent_sessions (session, version, record, updated_at)
             VALUES (?, ?, ?, ?)`,
          )
          .run(key, this.#nextVersion(), record, Date.now());
        won = true;
      });
      return { won };
    });
  }

  async replace(
    key: AgentSessionKey,
    expectedVersion: number,
    value: unknown,
  ): Promise<SessionCasResult> {
    const record = JSON.stringify(value);
    return this.guard("write", () => {
      let won = false;
      sqliteWriteTransaction(this.#db, () => {
        if (this.#versionOf(key) !== expectedVersion) return;
        this.#db
          .prepare(
            `UPDATE agent_sessions
               SET version = ?, record = ?, updated_at = ?
             WHERE session = ?`,
          )
          .run(this.#nextVersion(), record, Date.now(), key);
        won = true;
      });
      return { won };
    });
  }

  async keys(): Promise<AgentSessionKey[]> {
    const rows = this.guard("read", () =>
      this.#db
        .prepare("SELECT session FROM agent_sessions ORDER BY session")
        .all(),
    ) as Array<{ session: string }>;
    return rows.map((row) => row.session);
  }

  async remove(
    key: AgentSessionKey,
    options: { readonly ifVersion?: number } = {},
  ): Promise<boolean> {
    const removed = this.guard("write", () => {
      let won = false;
      sqliteWriteTransaction(this.#db, () => {
        const version = this.#versionOf(key);
        if (version === undefined) return;
        if (options.ifVersion !== undefined && version !== options.ifVersion) {
          return;
        }
        this.#db
          .prepare("DELETE FROM agent_sessions WHERE session = ?")
          .run(key);
        won = true;
      });
      return won;
    });
    if (removed) await this.#store.erase();
    return removed;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#store.close();
  }

  /** The version a key is stored at. Read inside the transaction that acts on it. */
  #versionOf(key: AgentSessionKey): number | undefined {
    const row = this.#db
      .prepare("SELECT version FROM agent_sessions WHERE session = ?")
      .get(key) as { version: number } | undefined | null;
    return row?.version;
  }

  /** Issue the next version. Only inside a write transaction. */
  #nextVersion(): number {
    this.#db
      .prepare("UPDATE issued_version SET last = last + 1 WHERE id = 1")
      .run();
    const row = this.#db
      .prepare("SELECT last FROM issued_version WHERE id = 1")
      .get() as { last: number };
    return row.last;
  }

  /**
   * Run one operation, turning a driver failure into AI1012 naming the
   * operation. A `won: false` is an outcome and passes through untouched.
   */
  private guard<T>(operation: "read" | "write", run: () => T): T {
    if (this.#closed) {
      throw rcError("AI1012", undefined, {
        message: `The agent session store is closed; a ${operation} arrived after teardown.`,
      });
    }
    try {
      return run();
    } catch (cause) {
      throw rcError("AI1012", cause, {
        message: isSqliteBusy(cause)
          ? `The agent session store was busy during a ${operation}.`
          : `The agent session store failed a ${operation}.`,
      });
    }
  }
}

function refusalOf(failure: SqliteMigrationFailure, path: string): Error {
  switch (failure.kind) {
    case "foreign":
      return rcError("AI1012", undefined, {
        message: `The file at "${path}" is not an agent session store; ${describeSqliteFile(failure)}. Point sessions.store at its own file: every store keeps one, and they cannot share.`,
      });
    case "downgrade":
      return rcError("AI1012", undefined, {
        message: `The agent session store at "${path}" is on schema version ${failure.current}, newer than this build understands (${SCHEMA_VERSION}). Run the newer Routecraft build, or point sessions.store at a fresh file.`,
      });
    case "rewrite":
      return rcError("AI1012", failure.cause, {
        message: `The agent session store at "${path}" is from an earlier version and could not be rewritten. ${REWRITE_ADVICE}`,
      });
    case "migrate":
      return rcError("AI1012", failure.cause, {
        message: `The agent session store at "${path}" could not be migrated to schema version ${SCHEMA_VERSION}.`,
      });
  }
}
