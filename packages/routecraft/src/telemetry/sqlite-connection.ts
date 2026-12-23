import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  type SqliteDriverLoaders,
  resolveSqliteDriver,
} from "../shared/sqlite/driver.ts";
import type { SqliteDatabase } from "../shared/sqlite/types.ts";
import { resolveDatabasePath } from "../shared/sqlite/database.ts";
import {
  ADDED_COLUMNS,
  ALL_DDL,
  POST_MIGRATION_DDL,
  SETTLE_PARKED,
} from "./schema.ts";
import type { Logger } from "../logger.ts";
import { parseWithoutSnapshots } from "./query-values.ts";
import { ROLLUP_RESOLUTIONS, type RollupResolution } from "./meter.ts";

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
}

/** Row ages in milliseconds, per kind. */
export interface RetentionMs {
  readonly exchanges?: number;
  readonly events?: number;
  readonly snapshots?: number;
  /** The `_snapshot` part of event rows; absent or `0` keeps it with its event. */
  readonly eventSnapshots?: number;
  /** Day rollups; minute and hour rollups are kept shorter still (see {@link ROLLUP_RESOLUTIONS}). */
  readonly rollups?: number;
  readonly logs?: number;
}

/**
 * Names this subsystem in the absent-peer error, so a Node deployment
 * missing `better-sqlite3` reads which feature asked for it.
 */
const SQLITE_CONSUMER = "telemetry (sqlite)";

/** How long a write waits on another connection's lock. */
const BUSY_TIMEOUT_MS = 5_000;

/**
 * Rows, exchanges or traces one prune statement takes before it yields the
 * write lock.
 */
const PRUNE_BATCH = 200;

/** How long a prune holds the thread before it pauses, give or take one batch. */
const PRUNE_SLICE_MS = 20;

/**
 * How far ahead of this clock an event may be and still count as fresh.
 * Further ahead is a clock that jumped, and one such row must not stop the
 * payload walk for good.
 */
const CLOCK_SKEW_MS = 3_600_000;

/** How many rows a batch picked, and the latest time it reached. */
interface PickedBatch {
  readonly n: number;
  readonly reached: string | null;
}

/**
 * Default prune interval in milliseconds (60 seconds).
 */
const PRUNE_INTERVAL_MS = 60_000;

/**
 * Contexts running in this process, per database file. Shared across
 * connections so one connection's prune never takes a row another
 * connection to the same file is still writing.
 */
const LIVE_CONTEXTS = new Map<
  string,
  { readonly contexts: Set<string>; connections: number }
>();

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
  /** The rest of a pass that ran out of its slice. */
  private pruneRest: ReturnType<typeof setTimeout> | undefined;
  /** Contexts in this process writing to the same file, whose unfinished rows stay. */
  private readonly live: Set<string>;
  private readonly dbPath: string;
  /** The contexts this connection marked, released from {@link live} on close. */
  private readonly marked = new Set<string>();

  private constructor(
    db: TelemetryDatabase,
    dbPath: string,
    logger?: Pick<Logger, "warn">,
  ) {
    this.db = db;
    this.logger = logger;
    this.dbPath = dbPath;
    let shared = LIVE_CONTEXTS.get(dbPath);
    if (shared === undefined) {
      shared = { contexts: new Set(), connections: 0 };
      LIVE_CONTEXTS.set(dbPath, shared);
    }
    shared.connections++;
    this.live = shared.contexts;
  }

  /**
   * Open (or create) the telemetry database.
   *
   * The connection prunes on startup and every minute after: the rows
   * past their age, and rollups past their resolution's span.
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
      // A second process migrating or pruning the same file waits for the
      // lock instead of losing its sink.
      db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);

      for (const ddl of ALL_DDL) {
        db.exec(ddl);
      }
      addMissingColumns(db);
      for (const ddl of POST_MIGRATION_DDL) {
        db.exec(ddl);
      }

      const conn = new SqliteConnection(db, dbPath, logger);
      conn.startPruning(options?.retention ?? {});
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
   * Note a context this process runs. Its unfinished exchanges are still
   * being written, so pruning by any connection in this process to the same
   * file leaves them however long ago they started. Another process's
   * contexts are not known here.
   *
   * @internal
   */
  markLive(contextId: string): void {
    this.live.add(contextId);
    this.marked.add(contextId);
  }

  /**
   * Whether a context runs in this process, on any connection to the file.
   *
   * @internal
   */
  isLive(contextId: string): boolean {
    return this.live.has(contextId);
  }

  /**
   * Run an initial prune and schedule periodic pruning. Always on: minute
   * and hour rollups have a span even when every age is off.
   */
  private startPruning(retention: RetentionMs): void {
    const pass = (): void => {
      if (this.pruneRest === undefined) {
        this.pruneFor(this.pruneBatches(retention, Date.now()));
      }
    };
    pass();
    this.pruneTimer = setInterval(pass, PRUNE_INTERVAL_MS);
    this.pruneTimer.unref();
  }

  /**
   * Run a pass for {@link PRUNE_SLICE_MS} and leave the rest for after a
   * pause as long, so a large backlog shares the thread with the exchanges in
   * flight. A pass ends before the next one starts.
   */
  private pruneFor(pass: Iterator<void>): void {
    const until = performance.now() + PRUNE_SLICE_MS;
    this.pruneRest = undefined;
    while (!pass.next().done) {
      if (performance.now() < until) continue;
      this.pruneRest = setTimeout(() => this.pruneFor(pass), PRUNE_SLICE_MS);
      this.pruneRest.unref();
      return;
    }
  }

  /**
   * Run a whole retention pass at once, however long it takes. For tests:
   * the application prunes in slices, see {@link pruneFor}.
   *
   * @param retention - Ages in milliseconds; absent or `0` keeps that kind
   * @param nowMs - The moment ages are measured from
   *
   * @internal
   */
  prune(retention: RetentionMs, nowMs: number): void {
    const batches = this.pruneBatches(retention, nowMs);
    while (!batches.next().done);
  }

  /**
   * Delete rows older than their kind's age, in batches of
   * {@link PRUNE_BATCH} so the writer never waits on one long transaction.
   * Yields after each batch, with no transaction open. Each batch starts at
   * the time the last one reached, so rows the pass must keep (parked runs,
   * runs still going) are stepped over once and not once per batch.
   *
   * An exchange's age runs from when it ended, so a long run is not dropped
   * while it still writes, and a parked (`deferred`) exchange stays until it
   * settles. One that never ended is counted from its start unless its
   * context is running in this process (on any connection to the file): a crash leaves such rows behind,
   * and nothing else would ever remove them.
   *
   * An exchange's events go together, once its newest is past the age, and
   * stay while it is parked or still running here: a trace with its first
   * steps cut would renumber the rest and break the row's step reference. It takes its events and snapshot with it, matched on the
   * context too because exchange ids repeat across contexts. Capture times
   * are compared with `julianday` since the column holds either the ISO form
   * or SQLite's own `datetime()` form.
   *
   * @param retention - Ages in milliseconds; absent or `0` keeps that kind
   * @param nowMs - The moment ages are measured from
   */
  private *pruneBatches(
    retention: RetentionMs,
    nowMs: number,
  ): Generator<void, void> {
    const cutoff = (ms: number | undefined): string | undefined =>
      ms ? new Date(nowMs - ms).toISOString() : undefined;
    const exchanges = cutoff(retention.exchanges);
    const events = cutoff(retention.events);
    const snapshots = cutoff(retention.snapshots);
    const logs = cutoff(retention.logs);
    try {
      for (const resolution of Object.keys(
        ROLLUP_RESOLUTIONS,
      ) as RollupResolution[]) {
        const kept = ROLLUP_RESOLUTIONS[resolution].keptMs;
        const ms =
          kept === undefined
            ? retention.rollups
            : retention.rollups
              ? Math.min(kept, retention.rollups)
              : kept;
        if (!ms) continue;
        yield* this.deleteBatches(
          `DELETE FROM rollups WHERE rowid IN (
             SELECT rowid FROM rollups WHERE resolution = ? AND bucket_start < ?
             LIMIT ${PRUNE_BATCH})`,
          [resolution, Math.floor((nowMs - ms) / 1000)],
        );
      }
      if (logs !== undefined) {
        yield* this.deleteBatches(
          `DELETE FROM logs WHERE id IN (
             SELECT id FROM logs WHERE timestamp < ? LIMIT ${PRUNE_BATCH})`,
          [logs],
        );
      }
      if (exchanges !== undefined) yield* this.pruneExchanges(exchanges);
      if (events !== undefined) {
        yield* this.pruneTraces(events);
        yield* this.pruneLooseEvents(events);
      }
      if (snapshots !== undefined) {
        yield* this.deleteBatches(
          `DELETE FROM exchange_snapshots WHERE rowid IN (
             SELECT rowid FROM exchange_snapshots
             WHERE julianday(captured_at) < julianday(?) LIMIT ${PRUNE_BATCH})`,
          [snapshots],
        );
      }
      if (retention.eventSnapshots) {
        yield* this.stripPayloads(cutoff(retention.eventSnapshots)!);
      }
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Nothing open to roll back.
      }
      this.logger?.warn({ err }, "Telemetry retention prune failed");
    }
  }

  private *pruneExchanges(cutoff: string): Generator<void, void> {
    this.db.exec(
      "CREATE TEMP TABLE IF NOT EXISTS prune_exchanges (id TEXT NOT NULL, context_id TEXT NOT NULL, started_at TEXT NOT NULL)",
    );
    const pick = this.db.prepare(
      `INSERT INTO prune_exchanges (id, context_id, started_at)
       SELECT id, context_id, started_at FROM exchanges
       WHERE started_at >= ? AND started_at < ? AND status != 'deferred'
         AND (completed_at < ? OR (completed_at IS NULL
           AND context_id NOT IN (SELECT value FROM json_each(?))))
       ORDER BY started_at LIMIT ${PRUNE_BATCH}`,
    );
    const picked = this.db.prepare(
      "SELECT COUNT(*) AS n, MAX(started_at) AS reached FROM prune_exchanges",
    );
    const batch = "SELECT id, context_id FROM prune_exchanges";
    let start = "";
    for (;;) {
      this.db.exec("BEGIN IMMEDIATE");
      this.db.exec("DELETE FROM prune_exchanges");
      pick.run(start, cutoff, cutoff, JSON.stringify([...this.live]));
      const { n, reached } = picked.get() as PickedBatch;
      this.db.exec(
        `DELETE FROM events WHERE (exchange_id, context_id) IN (${batch});
         DELETE FROM exchange_snapshots WHERE (exchange_id, context_id) IN (${batch});
         DELETE FROM exchange_tags WHERE (exchange_id, context_id) IN (${batch});
         DELETE FROM exchanges WHERE (id, context_id) IN (${batch});`,
      );
      this.db.exec("COMMIT");
      if (n < PRUNE_BATCH || reached === null) return;
      start = reached;
      yield;
    }
  }

  /**
   * Remove whole traces: each batch picks exchanges whose newest event is
   * past the cutoff and deletes all their events in one statement, so no
   * reader or crash ever sees a trace with its front cut off.
   *
   * The unary `+` keeps `DISTINCT` off the trace index: SQLite would read
   * all of it to get the pairs in order, instead of the few events past the
   * cutoff. So the pick reads events in time order and stops at the first
   * event of its last trace, which is where the next batch starts.
   */
  private *pruneTraces(cutoff: string): Generator<void, void> {
    this.db.exec(
      "CREATE TEMP TABLE IF NOT EXISTS prune_traces (exchange_id TEXT NOT NULL, context_id TEXT NOT NULL)",
    );
    const pick = this.db.prepare(
      `INSERT INTO prune_traces (exchange_id, context_id)
       SELECT DISTINCT +e.exchange_id, +e.context_id FROM events e
       WHERE +e.exchange_id IS NOT NULL AND e.timestamp >= ? AND e.timestamp < ?
         AND NOT EXISTS (SELECT 1 FROM events n
           WHERE n.exchange_id = e.exchange_id
             AND n.context_id = e.context_id AND n.timestamp >= ?)
         AND NOT EXISTS (SELECT 1 FROM exchanges x
           WHERE x.id = e.exchange_id AND x.context_id = e.context_id
             AND (x.status = 'deferred' OR (x.completed_at IS NULL
               AND x.context_id IN (SELECT value FROM json_each(?)))))
       LIMIT ${PRUNE_BATCH}`,
    );
    const picked = this.db.prepare(
      `SELECT COUNT(*) AS n, MAX(first) AS reached FROM (
         SELECT (SELECT MIN(e.timestamp) FROM events e
           WHERE e.exchange_id = p.exchange_id
             AND e.context_id = p.context_id) AS first
         FROM prune_traces p)`,
    );
    let start = "";
    for (;;) {
      this.db.exec("BEGIN IMMEDIATE");
      this.db.exec("DELETE FROM prune_traces");
      pick.run(start, cutoff, cutoff, JSON.stringify([...this.live]));
      const { n, reached } = picked.get() as PickedBatch;
      this.db.exec(
        `DELETE FROM events WHERE (exchange_id, context_id) IN (
           SELECT exchange_id, context_id FROM prune_traces)`,
      );
      this.db.exec("COMMIT");
      if (n < PRUNE_BATCH || reached === null) return;
      start = reached;
      yield;
    }
  }

  /**
   * Remove the events that belong to no exchange. The unary `+` keeps the
   * read on the time index: the trace index would walk every such event.
   */
  private *pruneLooseEvents(cutoff: string): Generator<void, void> {
    const pick = this.db.prepare(
      `SELECT id, timestamp FROM events
       WHERE +exchange_id IS NULL AND timestamp >= ? AND timestamp < ?
       ORDER BY timestamp LIMIT ${PRUNE_BATCH}`,
    );
    const remove = this.db.prepare(
      "DELETE FROM events WHERE id IN (SELECT value FROM json_each(?))",
    );
    let start = "";
    for (;;) {
      const rows = pick.all(start, cutoff) as Array<{
        id: number;
        timestamp: string;
      }>;
      const last = rows.at(-1);
      if (last === undefined) return;
      remove.run(JSON.stringify(rows.map(({ id }) => id)));
      if (rows.length < PRUNE_BATCH) return;
      start = last.timestamp;
      yield;
    }
  }

  /** The last event {@link stripPayloads} is done with. */
  private stripped = 0;

  /**
   * Take the `_snapshot` payloads out of the events past their age, leaving
   * the rows. It walks the events by id and remembers how far it came, so a
   * later pass reads only the rows that aged since, and the first one after
   * a start walks them all once. Ids only grow, so an event written late
   * still has a higher id than everything handled; it waits for the rows
   * before it to age.
   *
   * No row goes, so a parked or running exchange needs no exception.
   */
  private *stripPayloads(cutoff: string): Generator<void, void> {
    const pick = this.db.prepare(
      `SELECT id, timestamp FROM events
       WHERE id > ? ORDER BY id LIMIT ${PRUNE_BATCH}`,
    );
    // One row at a time, inside the time check: a payload has no size limit.
    const read = this.db.prepare(
      `SELECT details FROM events
       WHERE id = ? AND instr(details, '"_snapshot"') > 0`,
    );
    const write = this.db.prepare("UPDATE events SET details = ? WHERE id = ?");
    for (;;) {
      const until = performance.now() + PRUNE_SLICE_MS / 2;
      // Read per batch: a pass runs in slices, and events written meanwhile
      // are not from the future.
      const ahead = new Date(Date.now() + CLOCK_SKEW_MS).toISOString();
      const rows = pick.all(this.stripped) as Array<{
        id: number;
        timestamp: string;
      }>;
      if (rows.length === 0) return;
      let reached = this.stripped;
      let writing = false;
      let fresh = false;
      for (const { id, timestamp } of rows) {
        fresh = timestamp >= cutoff && timestamp <= ahead;
        if (fresh) break;
        const row = read.get(id) as { details: string } | null | undefined;
        if (row) {
          if (!writing) this.db.exec("BEGIN IMMEDIATE");
          writing = true;
          const kept = withoutPayloads(row.details);
          if (kept !== row.details) write.run(kept, id);
        }
        reached = id;
        if (performance.now() >= until) break;
      }
      if (writing) this.db.exec("COMMIT");
      this.stripped = reached;
      if (fresh) return;
      yield;
    }
  }

  private *deleteBatches(
    sql: string,
    params: ReadonlyArray<string | number>,
  ): Generator<void, void> {
    const remove = this.db.prepare(sql);
    const changed = this.db.prepare("SELECT changes() AS n");
    for (;;) {
      this.db.exec("BEGIN IMMEDIATE");
      remove.run(...params);
      const { n } = changed.get() as { n: number };
      this.db.exec("COMMIT");
      if (n < PRUNE_BATCH) return;
      yield;
    }
  }

  private released = false;

  /** Give back this connection's contexts, and the file's entry with the last connection. */
  private release(): void {
    if (this.released) return;
    this.released = true;
    for (const contextId of this.marked) this.live.delete(contextId);
    this.marked.clear();
    const shared = LIVE_CONTEXTS.get(this.dbPath);
    if (shared !== undefined && --shared.connections === 0) {
      LIVE_CONTEXTS.delete(this.dbPath);
    }
  }

  close(): void {
    this.release();
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = undefined;
    }
    clearTimeout(this.pruneRest);
    try {
      this.db.close();
    } catch {
      // Ignore close errors during teardown
    }
  }
}

/** Stored details without payloads; `{}` when the text cannot be read. */
function withoutPayloads(details: string): string {
  try {
    return JSON.stringify(parseWithoutSnapshots(details));
  } catch {
    return "{}";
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
    const backfills: string[] = [];
    for (const { table, column, definition, backfill } of ADDED_COLUMNS) {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
        name?: unknown;
      }>;
      if (columns.some((c) => c.name === column)) continue;
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
      if (backfill) backfills.push(backfill);
    }
    for (const backfill of backfills) db.exec(backfill);
    db.exec(SETTLE_PARKED);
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
