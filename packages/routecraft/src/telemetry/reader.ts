import { existsSync } from "node:fs";
import { rcError } from "../error.ts";
import { port } from "../kernel/port.ts";
import { resolveDatabasePath } from "../shared/sqlite/database.ts";
import {
  type SqliteDriverLoaders,
  resolveSqliteDriver,
} from "../shared/sqlite/driver.ts";
import type {
  SqliteDatabase,
  SqliteStatement,
} from "../shared/sqlite/types.ts";
import { DEFAULT_TELEMETRY_DB_PATH } from "./sqlite-connection.ts";
import {
  type CursorScope,
  cursorScope,
  decodeCursor,
  encodeCursor,
  malformedCursor,
} from "../plugins/ops/pagination.ts";

/** One route as the store has seen it, across every run of the application. */
export interface TelemetryRouteSummary {
  readonly id: string;
  /** The status of the most recent registration: registered, started or stopped. */
  readonly status: string;
  readonly totalExchanges: number;
  readonly completedExchanges: number;
  readonly failedExchanges: number;
  readonly droppedExchanges: number;
  /** Mean duration over the recent window, null when nothing ran in it. */
  readonly avgDurationMs: number | null;
}

/** One exchange row. */
export interface TelemetryExchangeRecord {
  readonly id: string;
  readonly routeId: string;
  readonly contextId: string;
  readonly correlationId: string;
  readonly causationId: string | null;
  /** started, completed, failed or dropped. */
  readonly status: string;
  readonly startedAt: string;
  readonly completedAt: string | null;
  readonly durationMs: number | null;
  readonly error: string | null;
}

/** One event row; `details` is the JSON text the sink stored. */
export interface TelemetryEventRecord {
  readonly id: number;
  readonly timestamp: string;
  readonly contextId: string;
  readonly eventName: string;
  readonly details: string;
  readonly exchangeId: string | null;
  readonly correlationId: string | null;
}

/** The headers and body stored for an exchange, when capture was on. */
export interface TelemetrySnapshotRecord {
  readonly headers: string;
  readonly body: string | null;
  readonly truncated: boolean;
}

/** Store-wide counts plus duration percentiles over the recent window. */
export interface TelemetryMetrics {
  readonly totalRoutes: number;
  readonly totalExchanges: number;
  readonly completedExchanges: number;
  readonly failedExchanges: number;
  readonly droppedExchanges: number;
  readonly avgDurationMs: number | null;
  readonly errorRate: number;
  readonly p90DurationMs: number | null;
  readonly p95DurationMs: number | null;
  readonly p99DurationMs: number | null;
}

/**
 * One page of a list. `next` is present when more rows follow; pass it back
 * as `cursor` to read them. A cursor belongs to the query that produced it.
 */
export interface TelemetryPage<T> {
  readonly items: T[];
  readonly next?: string;
}

/** Filters and paging for {@link TelemetryReader.exchanges}, newest first. */
export interface TelemetryExchangeQuery {
  readonly routeId?: string;
  readonly status?: "started" | "completed" | "failed" | "dropped";
  /** Only these exchanges. */
  readonly ids?: readonly string[];
  /** Rows per page; defaults to 100, at most 1000. */
  readonly limit?: number;
  readonly cursor?: string;
}

/**
 * Filters and paging for {@link TelemetryReader.events}. Filters combine
 * with AND. Event ids only grow, so `after` is how a tail polls for new
 * rows.
 */
export interface TelemetryEventQuery {
  /** Only events with an id above this one. */
  readonly after?: number;
  /** Order by id; defaults to `"desc"`, newest first. */
  readonly order?: "asc" | "desc";
  /** Only events of these exchanges. */
  readonly exchangeId?: string | readonly string[];
  /**
   * Only events of one journey: every exchange carrying this correlation
   * id, and the root exchange whose own id it is.
   */
  readonly correlationId?: string;
  /** Only events with exactly one of these names. */
  readonly names?: readonly string[];
  /** Only events whose name starts with this text. */
  readonly namePrefix?: string;
  /** Only events whose name contains this text. */
  readonly nameContains?: string;
  /** Only events whose name or stored details contain this text. */
  readonly text?: string;
  /**
   * Only events whose details carry these top-level fields with these
   * values; null matches a field that is absent or null. Keys are plain
   * identifiers.
   */
  readonly details?: Readonly<Record<string, string | null>>;
  /** Rows per page; defaults to 100, at most 1000. */
  readonly limit?: number;
  readonly cursor?: string;
}

/** Window for {@link TelemetryReader.traffic}. */
export interface TelemetryTrafficQuery {
  /** Number of buckets, oldest first; defaults to 60, at most 10,000. */
  readonly buckets?: number;
  /** Width of one bucket in seconds; defaults to 5, at most 31 days. */
  readonly bucketSeconds?: number;
  /** Only this route's exchanges. */
  readonly routeId?: string;
}

/** Exchange counts per bucket over the window, oldest first. */
export interface TelemetryTraffic {
  readonly counts: number[];
  /** Failed exchanges that started inside the window. */
  readonly failed: number;
}

/**
 * Read-only access to the telemetry store the telemetry plugin writes.
 *
 * Every method answers from what is stored and nothing more: an exchange
 * snapshot exists only when the sink captured it, and an exchange the sink
 * excluded is not there. The reader never writes; it opens the file
 * read-only and works on a store an older version created, answering
 * empty where that store lacks a table or a column.
 */
export interface TelemetryReader {
  /** Every route the store has seen, most recently registered first; `avgDurationMs` over the last `windowSeconds` (default 300). */
  routes(windowSeconds?: number): TelemetryRouteSummary[];
  /** Exchanges, newest first. */
  exchanges(
    query?: TelemetryExchangeQuery,
  ): TelemetryPage<TelemetryExchangeRecord>;
  /** One exchange, or null when it is not recorded; the latest run when several contexts recorded the same id. */
  exchange(id: string): TelemetryExchangeRecord | null;
  /** Events, by id. */
  events(query?: TelemetryEventQuery): TelemetryPage<TelemetryEventRecord>;
  /** The highest event id stored, 0 when there are none. */
  lastEventId(): number;
  /** The stored snapshot of an exchange, or null when none was captured; the latest when several contexts captured one. */
  snapshot(exchangeId: string): TelemetrySnapshotRecord | null;
  /** Counts over the whole store; averages and percentiles over the last `windowSeconds` (default 300). */
  metrics(windowSeconds?: number): TelemetryMetrics;
  /** Exchange counts in fixed buckets ending now. */
  traffic(query?: TelemetryTrafficQuery): TelemetryTraffic;
  /** Close the underlying connection. */
  close(): void;
}

/** The reader's queries, without `close`: what code sharing the plugin's reader may call. */
export type TelemetryQueries = Omit<TelemetryReader, "close">;

/** What the telemetry plugin provides through {@link TELEMETRY}. */
export interface TelemetryStore {
  /**
   * The store, read-only, or undefined when the SQLite sink is off: switched
   * off, no driver on this runtime, or an in-memory store private to the
   * writer. The plugin owns the connection and closes it on stop.
   */
  readonly reader: TelemetryQueries | undefined;
}

/**
 * A view of a reader that offers its queries and not `close`, so a consumer
 * of the shared reader cannot end it for everyone.
 *
 * @internal
 */
export function queriesOf(reader: TelemetryReader): TelemetryQueries {
  return {
    routes: (windowSeconds) => reader.routes(windowSeconds),
    exchanges: (query) => reader.exchanges(query),
    exchange: (id) => reader.exchange(id),
    events: (query) => reader.events(query),
    lastEventId: () => reader.lastEventId(),
    snapshot: (exchangeId) => reader.snapshot(exchangeId),
    metrics: (windowSeconds) => reader.metrics(windowSeconds),
    traffic: (query) => reader.traffic(query),
  };
}

/** The telemetry store for code running in the application, provided by the telemetry plugin. */
export const TELEMETRY = port<TelemetryStore>("routecraft.telemetry@1");

/** Options for {@link openTelemetryReader}. */
export interface TelemetryReaderOptions {
  /** The store to read; defaults to `.routecraft/telemetry.db` under the working directory. */
  readonly dbPath?: string;
  /** Driver loader injection point for tests. */
  readonly loaders?: SqliteDriverLoaders;
}

/** The recent window averages and percentiles cover when the caller names none. */
const RECENT_WINDOW_SECONDS = 300;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;
const DETAIL_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Open the telemetry store read-only.
 *
 * @param options - Where the store is
 * @returns A reader over it
 * @throws RC5014 when the file does not exist; a reader never creates one
 */
export async function openTelemetryReader(
  options: TelemetryReaderOptions = {},
): Promise<TelemetryReader> {
  const dbPath = resolveDatabasePath(
    options.dbPath ?? DEFAULT_TELEMETRY_DB_PATH,
  );
  if (!existsSync(dbPath)) {
    throw rcError("RC5014", undefined, {
      message: `No telemetry store at ${dbPath}. Start the application with the telemetry plugin first.`,
    });
  }
  const { Database } = await resolveSqliteDriver(
    "telemetry reader (sqlite)",
    options.loaders,
  );
  return new SqliteTelemetryReader(new Database(dbPath, { readonly: true }));
}

/**
 * The reader over a SQLite connection opened read-only.
 *
 * @internal
 */
export class SqliteTelemetryReader implements TelemetryReader {
  private readonly statements = new Map<string, SqliteStatement>();
  private readonly shape: StoreShape;

  constructor(private readonly db: SqliteDatabase) {
    this.shape = readShape(db);
  }

  routes(windowSeconds = RECENT_WINDOW_SECONDS): TelemetryRouteSummary[] {
    if (!this.shape.routes) return [];
    if (!this.shape.exchanges) {
      return this.statement(
        "routesOnly",
        `SELECT id,
           (SELECT r2.status FROM routes r2 WHERE r2.id = r.id
            ORDER BY r2.registered_at DESC LIMIT 1) AS status,
           0 AS totalExchanges, 0 AS completedExchanges, 0 AS failedExchanges,
           0 AS droppedExchanges, NULL AS avgDurationMs
         FROM routes r GROUP BY id ORDER BY MAX(registered_at) DESC`,
      ).all() as TelemetryRouteSummary[];
    }
    return this.statement(
      "routes",
      `WITH unique_routes AS (
        SELECT id, MAX(registered_at) AS registered_at,
          (SELECT r2.status FROM routes r2 WHERE r2.id = r.id
           ORDER BY r2.registered_at DESC LIMIT 1) AS status
        FROM routes r GROUP BY id
      ),
      exchange_counts AS (
        SELECT route_id, COUNT(*) AS total,
          SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
          SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
          SUM(CASE WHEN status = 'dropped' THEN 1 ELSE 0 END) AS dropped
        FROM exchanges GROUP BY route_id
      ),
      recent_avg AS (
        SELECT route_id, AVG(duration_ms) AS avgDur FROM exchanges
        WHERE started_at >= ? GROUP BY route_id
      )
      SELECT ur.id, ur.status,
        COALESCE(ec.total, 0) AS totalExchanges,
        COALESCE(ec.completed, 0) AS completedExchanges,
        COALESCE(ec.failed, 0) AS failedExchanges,
        COALESCE(ec.dropped, 0) AS droppedExchanges,
        ra.avgDur AS avgDurationMs
      FROM unique_routes ur
      LEFT JOIN exchange_counts ec ON ur.id = ec.route_id
      LEFT JOIN recent_avg ra ON ur.id = ra.route_id
      ORDER BY ur.registered_at DESC`,
    ).all(isoSecondsAgo(windowSeconds)) as TelemetryRouteSummary[];
  }

  exchanges(
    query: TelemetryExchangeQuery = {},
  ): TelemetryPage<TelemetryExchangeRecord> {
    if (!this.shape.exchanges) return { items: [] };
    const limit = pageLimit(query.limit);
    const where: string[] = [];
    const params: unknown[] = [];
    if (query.routeId !== undefined) {
      where.push("route_id = ?");
      params.push(query.routeId);
    }
    if (query.status !== undefined) {
      where.push("status = ?");
      params.push(query.status);
    }
    if (query.ids !== undefined) {
      if (query.ids.length === 0) return { items: [] };
      // One bound parameter however many ids, so a long list cannot reach
      // SQLite's limit on host parameters.
      where.push("id IN (SELECT value FROM json_each(?))");
      params.push(JSON.stringify(query.ids));
    }
    const scope = exchangeScope(query);
    if (query.cursor !== undefined) {
      // (id, context_id) is the row key: one exchange id can recur in a
      // second context after a restart, at the same instant.
      const [startedAt, id, contextId] = decodeExchangeCursor(
        query.cursor,
        scope,
      );
      where.push("(started_at, id, context_id) < (?, ?, ?)");
      params.push(startedAt, id, contextId);
    }
    const rows = this.db
      .prepare(
        `SELECT ${this.exchangeColumns()} FROM exchanges
         ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
         ORDER BY started_at DESC, id DESC, context_id DESC LIMIT ?`,
      )
      .all(...params, limit + 1) as TelemetryExchangeRecord[];
    const items = rows.slice(0, limit);
    const last = items[items.length - 1];
    return rows.length > limit && last
      ? {
          items,
          next: encodeCursor(
            JSON.stringify([last.startedAt, last.id, last.contextId]),
            scope,
          ),
        }
      : { items };
  }

  exchange(id: string): TelemetryExchangeRecord | null {
    if (!this.shape.exchanges) return null;
    const row = this.statement(
      "exchange",
      `SELECT ${this.exchangeColumns()} FROM exchanges WHERE id = ?
       ORDER BY started_at DESC LIMIT 1`,
    ).get(id) as TelemetryExchangeRecord | undefined;
    return row ?? null;
  }

  events(query: TelemetryEventQuery = {}): TelemetryPage<TelemetryEventRecord> {
    if (!this.shape.events) return { items: [] };
    const limit = pageLimit(query.limit);
    const order = query.order ?? "desc";
    const where: string[] = [];
    const params: unknown[] = [];
    if (query.after !== undefined) {
      where.push("id > ?");
      params.push(query.after);
    }
    const scope = eventScope(query);
    if (query.cursor !== undefined) {
      where.push(order === "desc" ? "id < ?" : "id > ?");
      params.push(decodeEventCursor(query.cursor, scope));
    }
    if (query.exchangeId !== undefined) {
      const ids =
        typeof query.exchangeId === "string"
          ? [query.exchangeId]
          : [...query.exchangeId];
      if (ids.length === 0) return { items: [] };
      where.push(
        `${this.idColumn("exchange")} IN (SELECT value FROM json_each(?))`,
      );
      params.push(JSON.stringify(ids));
    }
    if (query.correlationId !== undefined) {
      where.push(
        `(${this.idColumn("exchange")} = ? OR ${this.idColumn("correlation")} = ?)`,
      );
      params.push(query.correlationId, query.correlationId);
    }
    if (query.names !== undefined) {
      if (query.names.length === 0) return { items: [] };
      where.push("event_name IN (SELECT value FROM json_each(?))");
      params.push(JSON.stringify(query.names));
    }
    if (query.namePrefix !== undefined) {
      where.push("event_name LIKE ? ESCAPE '\\'");
      params.push(`${escapeLike(query.namePrefix)}%`);
    }
    if (query.nameContains !== undefined) {
      where.push("event_name LIKE ? ESCAPE '\\'");
      params.push(`%${escapeLike(query.nameContains)}%`);
    }
    if (query.text !== undefined) {
      const pattern = `%${escapeLike(query.text)}%`;
      where.push(
        "(event_name LIKE ? ESCAPE '\\' OR details LIKE ? ESCAPE '\\')",
      );
      params.push(pattern, pattern);
    }
    for (const [key, value] of Object.entries(query.details ?? {})) {
      if (!DETAIL_KEY.test(key)) {
        throw rcError("RC5003", undefined, {
          message: `Telemetry event filter: "${key}" is not a plain field name.`,
        });
      }
      if (value === null) {
        where.push(`json_extract(details, '$.${key}') IS NULL`);
      } else {
        where.push(`json_extract(details, '$.${key}') = ?`);
        params.push(value);
      }
    }
    const rows = this.db
      .prepare(
        `SELECT ${this.eventColumns()} FROM events
         ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
         ORDER BY id ${order === "desc" ? "DESC" : "ASC"} LIMIT ?`,
      )
      .all(...params, limit + 1) as TelemetryEventRecord[];
    const items = rows.slice(0, limit);
    const last = items[items.length - 1];
    return rows.length > limit && last
      ? { items, next: encodeCursor(String(last.id), scope) }
      : { items };
  }

  lastEventId(): number {
    if (!this.shape.events) return 0;
    const row = this.statement(
      "lastEventId",
      "SELECT COALESCE(MAX(id), 0) AS id FROM events",
    ).get() as { id: number };
    return row.id;
  }

  snapshot(exchangeId: string): TelemetrySnapshotRecord | null {
    if (!this.shape.snapshots) return null;
    const row = this.statement(
      "snapshot",
      `SELECT headers, body, truncated FROM exchange_snapshots
       WHERE exchange_id = ? ORDER BY captured_at DESC LIMIT 1`,
    ).get(exchangeId) as
      { headers: string; body: string | null; truncated: number } | undefined;
    if (!row) return null;
    return {
      headers: row.headers,
      body: row.body,
      truncated: row.truncated !== 0,
    };
  }

  metrics(windowSeconds = RECENT_WINDOW_SECONDS): TelemetryMetrics {
    const since = isoSecondsAgo(windowSeconds);
    const totalRoutes = this.shape.routes
      ? (
          this.statement(
            "routeCount",
            "SELECT COUNT(DISTINCT id) AS n FROM routes",
          ).get() as { n: number }
        ).n
      : 0;
    const exchangeCounts = this.shape.exchanges
      ? (this.statement(
          "metrics",
          `SELECT
              (SELECT COUNT(*) FROM exchanges) AS totalExchanges,
              (SELECT COUNT(*) FROM exchanges WHERE status = 'completed') AS completedExchanges,
              (SELECT COUNT(*) FROM exchanges WHERE status = 'failed') AS failedExchanges,
              (SELECT COUNT(*) FROM exchanges WHERE status = 'dropped') AS droppedExchanges,
              (SELECT AVG(duration_ms) FROM exchanges WHERE started_at >= ?) AS avgDurationMs`,
        ).get(since) as Omit<
          TelemetryMetrics,
          | "totalRoutes"
          | "errorRate"
          | "p90DurationMs"
          | "p95DurationMs"
          | "p99DurationMs"
        >)
      : {
          totalExchanges: 0,
          completedExchanges: 0,
          failedExchanges: 0,
          droppedExchanges: 0,
          avgDurationMs: null,
        };
    const durations = this.shape.exchanges
      ? (
          this.statement(
            "durations",
            `SELECT duration_ms AS d FROM exchanges
             WHERE duration_ms IS NOT NULL AND started_at >= ?
             ORDER BY duration_ms ASC`,
          ).all(since) as Array<{ d: number }>
        ).map((r) => r.d)
      : [];
    const counts = { totalRoutes, ...exchangeCounts };
    return {
      ...counts,
      errorRate:
        counts.totalExchanges > 0
          ? counts.failedExchanges / counts.totalExchanges
          : 0,
      p90DurationMs: percentile(durations, 0.9),
      p95DurationMs: percentile(durations, 0.95),
      p99DurationMs: percentile(durations, 0.99),
    };
  }

  traffic(query: TelemetryTrafficQuery = {}): TelemetryTraffic {
    const buckets = Math.min(
      positiveInt(query.buckets, 60),
      MAX_TRAFFIC_BUCKETS,
    );
    const width = Math.min(
      positiveInt(query.bucketSeconds, 5),
      MAX_TRAFFIC_BUCKET_SECONDS,
    );
    const counts = new Array<number>(buckets).fill(0);
    if (!this.shape.exchanges) return { counts, failed: 0 };
    const nowSec = Math.floor(Date.now() / 1000);
    const windowStart =
      Math.floor(nowSec / width) * width - (buckets - 1) * width;
    const from = new Date(windowStart * 1000).toISOString();
    const route = query.routeId !== undefined ? "AND route_id = ?" : "";
    const routeParams = query.routeId !== undefined ? [query.routeId] : [];
    const rows = this.db
      .prepare(
        `SELECT CAST((CAST(strftime('%s', started_at) AS INTEGER) - ?) / ? AS INTEGER) AS bucket,
                COUNT(*) AS cnt,
                SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
         FROM exchanges WHERE started_at >= ? ${route}
         GROUP BY bucket`,
      )
      .all(windowStart, width, from, ...routeParams) as Array<{
      bucket: number;
      cnt: number;
      failed: number;
    }>;
    let failed = 0;
    for (const row of rows) {
      if (row.bucket >= 0 && row.bucket < buckets) {
        counts[row.bucket] = (counts[row.bucket] ?? 0) + row.cnt;
        failed += row.failed;
      }
    }
    return { counts, failed };
  }

  close(): void {
    this.statements.clear();
    this.db.close();
  }

  private statement(key: string, sql: string): SqliteStatement {
    let s = this.statements.get(key);
    if (!s) {
      s = this.db.prepare(sql);
      this.statements.set(key, s);
    }
    return s;
  }

  private exchangeColumns(): string {
    return `id, route_id AS routeId, context_id AS contextId,
      correlation_id AS correlationId,
      ${this.shape.exchangeCausation ? "causation_id" : "NULL"} AS causationId,
      status, started_at AS startedAt, completed_at AS completedAt,
      duration_ms AS durationMs, error`;
  }

  private eventColumns(): string {
    return this.shape.eventIds
      ? `id, timestamp, context_id AS contextId, event_name AS eventName,
         details, exchange_id AS exchangeId, correlation_id AS correlationId`
      : `id, timestamp, context_id AS contextId, event_name AS eventName,
         details, NULL AS exchangeId, NULL AS correlationId`;
  }

  /** The event's exchange or correlation id: its column, or read from `details` on a store that predates the columns. */
  private idColumn(kind: "exchange" | "correlation"): string {
    if (this.shape.eventIds) return `${kind}_id`;
    return `(CASE WHEN json_valid(details) THEN json_extract(details, '$.${kind}Id') END)`;
  }
}

/** Which tables and later columns the store has; an older store lacks some. */
interface StoreShape {
  readonly events: boolean;
  readonly routes: boolean;
  readonly exchanges: boolean;
  readonly snapshots: boolean;
  /** events.exchange_id and events.correlation_id. */
  readonly eventIds: boolean;
  readonly exchangeCausation: boolean;
}

function readShape(db: SqliteDatabase): StoreShape {
  const tables = new Set(
    (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as Array<{ name: string }>
    ).map((t) => t.name),
  );
  const columns = (table: string): Set<string> =>
    tables.has(table)
      ? new Set(
          (
            db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
              name: string;
            }>
          ).map((c) => c.name),
        )
      : new Set();
  const eventColumns = columns("events");
  return {
    events: tables.has("events"),
    routes: tables.has("routes"),
    exchanges: tables.has("exchanges"),
    snapshots: tables.has("exchange_snapshots"),
    eventIds:
      eventColumns.has("exchange_id") && eventColumns.has("correlation_id"),
    exchangeCausation: columns("exchanges").has("causation_id"),
  };
}

function pageLimit(limit: number | undefined): number {
  return Math.min(positiveInt(limit, DEFAULT_LIMIT), MAX_LIMIT);
}

/** Upper bounds that keep a traffic window allocatable and inside the dates `toISOString` accepts. */
const MAX_TRAFFIC_BUCKETS = 10_000;
const MAX_TRAFFIC_BUCKET_SECONDS = 31 * 24 * 60 * 60;

function positiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const n = Math.trunc(value);
  return n > 0 ? n : fallback;
}

/** `started_at` is ISO 8601 with a Z, so text comparison orders it correctly. */
function isoSecondsAgo(seconds: number): string {
  return new Date(Date.now() - seconds * 1000).toISOString();
}

function escapeLike(s: string): string {
  return s.replace(/[%_\\]/g, "\\$&");
}

/**
 * The result set an exchange cursor pages: every filter but the cursor and
 * the page size, so a cursor replayed under another filter is refused.
 */
function exchangeScope(query: TelemetryExchangeQuery): CursorScope {
  return cursorScope(
    "telemetry.exchanges",
    query.routeId,
    query.status,
    query.ids === undefined ? undefined : JSON.stringify(query.ids),
  );
}

/** The result set an event cursor pages; see {@link exchangeScope}. */
function eventScope(query: TelemetryEventQuery): CursorScope {
  const filter = query;
  const details = filter.details
    ? Object.entries(filter.details).sort(([a], [b]) => (a < b ? -1 : 1))
    : undefined;
  return cursorScope(
    "telemetry.events",
    filter.order ?? "desc",
    filter.after,
    filter.exchangeId === undefined
      ? undefined
      : JSON.stringify(filter.exchangeId),
    filter.correlationId,
    filter.names === undefined ? undefined : JSON.stringify(filter.names),
    filter.namePrefix,
    filter.nameContains,
    filter.text,
    details === undefined ? undefined : JSON.stringify(details),
  );
}

/** @throws RC5059 when the cursor is malformed or from another query */
function decodeExchangeCursor(
  cursor: string,
  scope: CursorScope,
): [string, string, string] {
  const key = decodeCursor(cursor, scope);
  let parts: unknown;
  try {
    parts = JSON.parse(key);
  } catch {
    malformedCursor();
  }
  if (
    Array.isArray(parts) &&
    parts.length === 3 &&
    typeof parts[0] === "string" &&
    typeof parts[1] === "string" &&
    typeof parts[2] === "string"
  ) {
    return [parts[0], parts[1], parts[2]];
  }
  return malformedCursor();
}

/** @throws RC5059 when the cursor is malformed or from another query */
function decodeEventCursor(cursor: string, scope: CursorScope): number {
  const id = Number(decodeCursor(cursor, scope));
  return Number.isInteger(id) ? id : malformedCursor();
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = p * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const low = sorted[lo]!;
  return lo === hi ? low : low + (sorted[hi]! - low) * (idx - lo);
}
