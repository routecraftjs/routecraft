import { isAbsolute, resolve } from "node:path";
import type { SqliteDatabase } from "./types.ts";

/**
 * A database file path as the drivers want it: absolute, or the
 * `":memory:"` sentinel untouched.
 *
 * Shared because a store that resolves the path differently in two places
 * (an existence probe and the open beside it) reports an empty store while
 * a database sits on disk holding its records.
 */
export function resolveDatabasePath(path: string): string {
  if (path === ":memory:") return path;
  return isAbsolute(path) ? path : resolve(process.cwd(), path);
}

/**
 * Whether a driver error is SQLite reporting lock contention rather than a
 * permanent fault. Both drivers surface it in the message; better-sqlite3
 * additionally sets a `code`.
 *
 * Shared because this is knowledge about the drivers rather than about any
 * one store, and a store that answers a transient lock as a permanent
 * failure sends its caller to the wrong remedy.
 */
export function isSqliteBusy(cause: unknown): boolean {
  const code = (cause as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^SQLITE_BUSY|^SQLITE_LOCKED/.test(code)) {
    return true;
  }
  const message = cause instanceof Error ? cause.message : String(cause);
  return /database is locked|database table is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(
    message,
  );
}

/**
 * Rows changed by the most recent INSERT, UPDATE or DELETE on this
 * connection. A SELECT or DDL leaves the count as it was, so read it
 * straight after the write.
 *
 * Read back with `changes()` rather than from what `run()` returns, which
 * bun:sqlite only reports from partway through 1.1, so a store deciding a
 * compare-and-swap on it would read a write that landed as one that lost.
 */
export function sqliteChanges(db: SqliteDatabase): number {
  const row = db.prepare("SELECT changes() AS changed").get() as {
    changed: number;
  };
  return row.changed;
}

/** Run `work` as one write transaction, so no other writer lands inside it. */
export function sqliteWriteTransaction<T>(
  db: SqliteDatabase,
  work: () => T,
): T {
  let open = false;
  try {
    db.exec("BEGIN IMMEDIATE");
    open = true;
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (open) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // The failed statement already ended the transaction.
      }
    }
    throw error;
  }
}

/**
 * Which store a database file belongs to, stamped into
 * `PRAGMA application_id` so a store can tell its own file from another's.
 *
 * Every store in the repository writes into `.routecraft/` and versions
 * itself through `PRAGMA user_version`, which is one integer per file. Two
 * stores pointed at one path therefore cannot both be satisfied, and
 * without an identity the loser can only report the version it found,
 * which reads as "upgrade your build" for a file no build will ever
 * understand.
 *
 * The values are the ASCII of a four-letter tag, which is what
 * `application_id` is conventionally used for and what `file` and
 * `sqlite3` will show an operator.
 */
export const SQLITE_APPLICATION_IDS = {
  /** "RCDE", the deferral store. */
  deferral: 0x5243_4445,
  /** "RCSE", the agent session store. */
  session: 0x5243_5345,
  /** "RCCR", the credential store. */
  credentials: 0x5243_4352,
  /** "RCTM", the telemetry store. */
  telemetry: 0x5243_544d,
} as const;

/** A stamped identity, or 0 for a file no build has claimed. */
export type SqliteApplicationId =
  (typeof SQLITE_APPLICATION_IDS)[keyof typeof SQLITE_APPLICATION_IDS] | 0;

/** The tag a stamped file carries, for naming it in a refusal. */
export function sqliteApplicationName(id: number): string | undefined {
  for (const [name, value] of Object.entries(SQLITE_APPLICATION_IDS)) {
    if (value === id) return name;
  }
  return undefined;
}

/** What went wrong in {@link migrateSqlite}, for the consumer's own error. */
export interface SqliteMigrationFailure {
  /**
   * `foreign` is a file belonging to a different store, which is a
   * configuration mistake rather than a version problem; `downgrade` is a
   * file written by a newer build of THIS store, which no migration can
   * repair; `rewrite` is an older file that could not be rewritten, for
   * want of disk space or of a moment without other connections;
   * `migrate` is a statement that failed.
   */
  readonly kind: "foreign" | "downgrade" | "rewrite" | "migrate";
  readonly cause: unknown;
  /** The version the file is on. */
  readonly current: number;
  /**
   * The file's own tables, so a refusal can say what the file actually is
   * rather than only what it is not. Empty for a file with no schema.
   */
  readonly tables: readonly string[];
  /**
   * The identity stamped on the file: another store's id, or 0 when the
   * file predates stamping and was identified by its tables instead.
   */
  readonly applicationId: number;
}

/** What an operator does about a file that could not be rewritten. */
export const REWRITE_ADVICE =
  "It needs free space of the size of the file beside it, and as much again in the temporary directory (SQLITE_TMPDIR names another one), and no other process that holds the file locked. The file is unchanged; start again once that is so.";

/** The versioned schema of one store. */
export interface SqliteSchema {
  /** The version this build understands. */
  readonly schemaVersion: number;
  /**
   * Forward-only statements; index `n` migrates version `n` to `n + 1`, so
   * a fresh file runs them all.
   */
  readonly migrations: ReadonlyArray<string>;
  /** This store's identity, stamped into `PRAGMA application_id` on adoption. */
  readonly applicationId: SqliteApplicationId;
  /**
   * A table this store's schema always has, used to adopt files written
   * before stamping existed.
   */
  readonly identityTable: string;
  /**
   * The first version whose deletes were always overwritten. A file below
   * it is rewritten before it is migrated, since it can still hold the text
   * of rows deleted long ago. Absent, no file ever needs it.
   */
  readonly erasesFrom?: number;
  /**
   * Builds the store's own error for a failure. The returned error is
   * thrown as it is, so each store keeps its code.
   */
  readonly onFailure: (failure: SqliteMigrationFailure) => Error;
}

/** What a file says about itself, and why this store may not have it. */
interface SqliteFileState {
  readonly current: number;
  readonly stamped: number;
  readonly refused: SqliteMigrationFailure | undefined;
}

/**
 * Check that the file is this store's own. A store adopts a file only when
 * the file is empty, or already carries this store's identity, or predates
 * stamping and holds this store's own table. Anything else is refused as
 * `foreign`, because two stores sharing one path is a configuration mistake
 * that no migration can resolve.
 */
function inspectFile(
  db: SqliteDatabase,
  {
    schemaVersion,
    applicationId,
    identityTable,
  }: Pick<SqliteSchema, "schemaVersion" | "applicationId" | "identityTable">,
): SqliteFileState {
  const pragma = (name: string): number =>
    (
      db.prepare(`PRAGMA ${name}`).get() as Record<string, number> | undefined
    )?.[name] ?? 0;
  const current = pragma("user_version");
  const stamped = pragma("application_id");
  const tables = tablesIn(db);
  const refuse = (kind: "foreign" | "downgrade"): SqliteFileState => ({
    current,
    stamped,
    refused: {
      kind,
      cause: undefined,
      current,
      tables,
      applicationId: stamped,
    },
  });
  // Ownership is settled before the version is looked at. A file
  // belonging to another store is on ITS version line, so reporting that
  // number as a downgrade tells the reader to find a newer build of a
  // store that will never open this file.
  if (stamped !== 0 && stamped !== applicationId) return refuse("foreign");
  // An unstamped file predates stamping, so its schema is the only
  // evidence. A file with none at all is ours to claim; one already
  // carrying our table is ours to adopt; anything else is not.
  //
  // Emptiness is decided over every schema object rather than over
  // tables, because a file holding only views, indexes or triggers has no
  // tables and still belongs to somebody. The table subset stays the
  // evidence for ownership, since identityTable is a table.
  if (stamped === 0 && !schemaIsEmpty(db) && !tables.includes(identityTable)) {
    return refuse("foreign");
  }
  if (current > schemaVersion) return refuse("downgrade");
  return { current, stamped, refused: undefined };
}

/**
 * Whether the file is this store's own and from before its deletes were
 * overwritten. False for one that {@link migrateSqlite} refuses.
 */
export function needsRewrite(
  db: SqliteDatabase,
  schema: SqliteSchema,
): boolean {
  const { current, refused } = inspectFile(db, schema);
  return (
    refused === undefined && current > 0 && current < (schema.erasesFrom ?? 0)
  );
}

/** Throw the store's own error when the file is another store's, or a later version's. */
export function refuseForeignFile(
  db: SqliteDatabase,
  schema: SqliteSchema,
): void {
  const { refused } = inspectFile(db, schema);
  if (refused !== undefined) throw schema.onFailure(refused);
}

/**
 * Bring a database's schema up to date from `PRAGMA user_version`, inside
 * one transaction so an interrupted upgrade leaves the file on its previous
 * version rather than half way between two.
 *
 * The version is read INSIDE the write transaction. Two processes starting
 * against one file would otherwise both read version 0, both try to create
 * the tables, and the loser fail its start on an existing table.
 *
 * Before any of that, the file is checked to be this store's own; one that
 * is not, or that a newer build wrote, is refused.
 *
 * A lock is thrown as the driver reports it, so the caller can try again.
 */
export function migrateSqlite(db: SqliteDatabase, schema: SqliteSchema): void {
  const { schemaVersion, migrations, applicationId, onFailure } = schema;
  let current = 0;
  // Built inside the transaction and rethrown unwrapped by the catch below,
  // which cannot otherwise tell it from a statement that failed.
  let refusal: Error | undefined;
  try {
    db.exec("BEGIN IMMEDIATE");
    const file = inspectFile(db, schema);
    current = file.current;
    if (file.refused !== undefined) {
      refusal = onFailure(file.refused);
      throw refusal;
    }
    if (file.stamped !== applicationId) {
      // Interpolated rather than bound: PRAGMA takes no parameters. The
      // value is a module constant, never user input.
      db.exec(`PRAGMA application_id = ${applicationId}`);
    }
    if (current === schemaVersion) {
      db.exec("COMMIT");
      return;
    }
    for (let version = current; version < schemaVersion; version++) {
      db.exec(migrations[version] as string);
    }
    // Interpolated rather than bound: PRAGMA does not accept parameters.
    // The value is the caller's module constant, never user input.
    db.exec(`PRAGMA user_version = ${schemaVersion}`);
    db.exec("COMMIT");
  } catch (cause) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // BEGIN itself failed; there is no transaction to roll back.
    }
    if (refusal !== undefined && cause === refusal) throw refusal;
    if (isSqliteBusy(cause)) throw cause;
    throw onFailure({
      kind: "migrate",
      cause,
      current,
      tables: [],
      applicationId: 0,
    });
  }
}

/**
 * Whether the file carries no schema of its own, which is what makes it
 * safe to claim. Counted over every object type, so a file holding only a
 * view, an index or a trigger is not mistaken for an unused one.
 */
function schemaIsEmpty(db: SqliteDatabase): boolean {
  const row = db
    .prepare(
      "SELECT count(*) AS objects FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'",
    )
    .get() as { objects: number };
  return row.objects === 0;
}

/**
 * The file's own table names, the evidence for ownership and for naming
 * what a foreign file actually holds.
 */
export function tablesIn(db: SqliteDatabase): string[] {
  const rows = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all() as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

/**
 * Say what a foreign file actually is, for the refusal that names it.
 *
 * A stamped file names itself. One that predates stamping is described by
 * its tables, which is the only evidence there is, and is worth printing
 * because it is what an operator sees running `sqlite3` against the file.
 */
export function describeSqliteFile(failure: SqliteMigrationFailure): string {
  const name = sqliteApplicationName(failure.applicationId);
  if (name !== undefined) return `it belongs to the ${name} store`;
  if (failure.tables.length === 0) return "it holds an unrecognised schema";
  return `it holds ${failure.tables.join(", ")}`;
}
