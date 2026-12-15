import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  type SqliteDriverLoaders,
  resolveSqliteDriver,
} from "../shared/sqlite/driver.ts";
import type { SqliteDatabase } from "../shared/sqlite/types.ts";
import { resolveDatabasePath } from "../shared/sqlite/database.ts";
import { ADDED_COLUMNS, ALL_DDL, POST_MIGRATION_DDL } from "./schema.ts";
import type { Logger } from "../logger.ts";

/**
 * Default path for the telemetry database, relative to cwd.
 */
export const DEFAULT_TELEMETRY_DB_PATH = ".routecraft/telemetry.db";

/**
 * Options accepted by {@link SqliteConnection.open}.
 */
export interface SqliteConnectionOptions {
  /** Path to the SQLite database file. */
  dbPath?: string;
  /** Enable WAL mode (defaults to `true`). */
  walMode?: boolean;
  /**
   * How long rows are kept, in milliseconds, per kind; absent or `0` keeps
   * that kind for good. Removing an exchange removes its events and
   * snapshot with it.
   */
  retention?: RetentionMs;
  /** The clock pruning measures age against; defaults to `Date.now`. */
  now?: () => number;
}

/** Row ages in milliseconds, per kind. */
export interface RetentionMs {
  readonly exchanges?: number;
  readonly events?: number;
  readonly snapshots?: number;
}

/**
 * Names this subsystem in the absent-peer error, so a Node deployment
 * missing `better-sqlite3` reads which feature asked for it.
 */
const SQLITE_CONSUMER = "telemetry (sqlite)";

/**
 * Default prune interval in milliseconds (60 seconds).
 */
const PRUNE_INTERVAL_MS = 60_000;

/**
 * Shared SQLite connection for telemetry.
 *
 * Encapsulates database opening, WAL mode, DDL execution, and data
 * retention pruning. Pruning is a storage-layer concern and is managed
 * entirely within this class.
 *
 * Used by both {@link SqliteSpanProcessor} and {@link SqliteEventWriter}.
 *
 * Backed by whichever synchronous driver the runtime provides:
 * `bun:sqlite` under Bun, `better-sqlite3` as an optional peer under Node.
 * When neither resolves, {@link open} returns `null` and the calling plugin
 * disables the SQLite path with a warn log, leaving an OTLP exporter
 * configured via `telemetry: { tracerProvider }` as the way to keep
 * telemetry flowing.
 */
export class SqliteConnection {
  readonly db: TelemetryDatabase;
  readonly logger: Pick<Logger, "warn"> | undefined;
  private pruneTimer: ReturnType<typeof setInterval> | undefined;

  private constructor(db: TelemetryDatabase, logger?: Pick<Logger, "warn">) {
    this.db = db;
    this.logger = logger;
  }

  /**
   * Open (or create) the telemetry database.
   *
   * When any retention age is set, the connection prunes on startup and
   * schedules periodic pruning automatically.
   * The timer is stopped when {@link close} is called.
   *
   * @param options - Database path and retention ages.
   * @param logger - Optional telemetry logger for the failure paths.
   * @param loaders - Driver loader injection point for tests.
   * @returns A connection, or `null` when no driver resolved or the
   *   database could not be opened.
   */
  static async open(
    options?: SqliteConnectionOptions,
    logger?: Pick<Logger, "warn">,
    loaders?: SqliteDriverLoaders,
  ): Promise<SqliteConnection | null> {
    const dbPathRaw = options?.dbPath ?? DEFAULT_TELEMETRY_DB_PATH;
    const dbPath = resolveDatabasePath(dbPathRaw);
    const walMode = options?.walMode !== false;

    let Database: TelemetryDatabaseConstructor;
    try {
      const driver = await resolveSqliteDriver(SQLITE_CONSUMER, loaders);
      Database = driver.Database as TelemetryDatabaseConstructor;
    } catch (err) {
      // Loud on both arms. Under Node the cause is a missing
      // `better-sqlite3` (RC5017 carries the install hint); under Bun a
      // throw means a broken install. Either way the user configured
      // `telemetry.sqlite` and is not getting it, which is not something to
      // swallow.
      logger?.warn(
        { err },
        "No SQLite driver available; the telemetry SQLite sink is disabled. Configure an OTLP exporter, or install the driver named in the error.",
      );
      return null;
    }

    let db: TelemetryDatabase | undefined;
    try {
      mkdirSync(dirname(dbPath), { recursive: true });

      db = new Database(dbPath);

      if (walMode) {
        db.exec("PRAGMA journal_mode = WAL");
      }

      for (const ddl of ALL_DDL) {
        db.exec(ddl);
      }
      addMissingColumns(db);
      for (const ddl of POST_MIGRATION_DDL) {
        db.exec(ddl);
      }

      const conn = new SqliteConnection(db, logger);
      conn.startPruning(options?.retention ?? {}, options?.now ?? Date.now);
      return conn;
    } catch (err) {
      logger?.warn({ err }, "Failed to open telemetry SQLite database");
      try {
        db?.close();
      } catch {
        // The open already failed and was reported; a close that fails too
        // has nothing to add.
      }
      return null;
    }
  }

  /**
   * Run an initial prune and schedule periodic pruning if any age is set.
   */
  private startPruning(retention: RetentionMs, now: () => number): void {
    if (!(retention.exchanges || retention.events || retention.snapshots)) {
      return;
    }
    this.prune(retention, now());
    this.pruneTimer = setInterval(
      () => this.prune(retention, now()),
      PRUNE_INTERVAL_MS,
    );
    this.pruneTimer.unref();
  }

  /**
   * Delete rows older than their kind's age. An exchange takes its events
   * and its snapshot with it; ages are compared with `julianday` where a
   * column may hold either the ISO form or SQLite's own `datetime()` form.
   *
   * @param retention - Ages in milliseconds; absent or `0` keeps that kind
   * @param nowMs - The moment ages are measured from
   *
   * @internal
   */
  prune(retention: RetentionMs, nowMs: number): void {
    const cutoff = (ms: number | undefined): string | undefined =>
      ms ? new Date(nowMs - ms).toISOString() : undefined;
    const exchanges = cutoff(retention.exchanges);
    const events = cutoff(retention.events);
    const snapshots = cutoff(retention.snapshots);
    try {
      this.db.exec("BEGIN IMMEDIATE");
      if (exchanges !== undefined) {
        this.db
          .prepare(
            `DELETE FROM events WHERE exchange_id IN (
               SELECT id FROM exchanges WHERE started_at < ?)`,
          )
          .run(exchanges);
        this.db
          .prepare(
            `DELETE FROM exchange_snapshots WHERE EXISTS (
               SELECT 1 FROM exchanges x
               WHERE x.id = exchange_snapshots.exchange_id
                 AND x.context_id = exchange_snapshots.context_id
                 AND x.started_at < ?)`,
          )
          .run(exchanges);
        this.db
          .prepare("DELETE FROM exchanges WHERE started_at < ?")
          .run(exchanges);
      }
      if (events !== undefined) {
        this.db.prepare("DELETE FROM events WHERE timestamp < ?").run(events);
      }
      if (snapshots !== undefined) {
        this.db
          .prepare(
            "DELETE FROM exchange_snapshots WHERE julianday(captured_at) < julianday(?)",
          )
          .run(snapshots);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Nothing open to roll back.
      }
      this.logger?.warn({ err }, "Telemetry retention prune failed");
    }
  }

  close(): void {
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = undefined;
    }
    try {
      this.db.close();
    } catch {
      // Ignore close errors during teardown
    }
  }
}

/**
 * The shared minimal surface plus the one member telemetry needs on top:
 * batched event inserts run inside a transaction. Both drivers expose it
 * with this shape.
 */
interface TelemetryDatabase extends SqliteDatabase {
  transaction<T>(fn: (...args: T[]) => void): (...args: T[]) => void;
}

type TelemetryDatabaseConstructor = new (
  filename: string,
  options?: { readonly?: boolean; create?: boolean },
) => TelemetryDatabase;

export type { TelemetryDatabase };

/**
 * Add every column in {@link ADDED_COLUMNS} a table is missing, so a
 * telemetry database an earlier version created keeps working. The table
 * and column names come from that constant, never from input.
 */
function addMissingColumns(db: TelemetryDatabase): void {
  // One write transaction around the check and the add: two processes
  // opening the same file would otherwise both see a column missing, and the
  // second ALTER would fail with a duplicate column and lose its sink.
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const { table, column, definition, backfill } of ADDED_COLUMNS) {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
        name?: unknown;
      }>;
      if (columns.some((c) => c.name === column)) continue;
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
      if (backfill) db.exec(backfill);
    }
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // The failed statement may have rolled the transaction back already;
      // the error worth reporting is the one that failed it.
    }
    throw err;
  }
}
