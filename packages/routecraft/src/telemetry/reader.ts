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
import { isoTime, pageLimit, positiveInt, zonedMs } from "./query-values.ts";
import type { TelemetryRecord, TelemetryRecordQuery } from "./record-types.ts";
import { readRecords } from "./records.ts";
import { DEFAULT_TELEMETRY_DB_PATH } from "./sqlite-connection.ts";
import {
  mergeInto,
  ROLLUP_RESOLUTIONS,
  type MeterLabels,
  type RollupResolution,
  type RollupStats,
} from "./meter.ts";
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

/**
 * Where an exchange's run stands or how it ended.
 *
 * - `started`: running, or the process ended before it did.
 * - `completed`, `failed`, `dropped`: how the run ended.
 * - `deferred`: parked at a `.defer()`, waiting to be resumed.
 * - `resumed`, `expired`, `denied`: how a parked run's deferral settled;
 *   a denial carries its reason in `error`. A run resumed in the same
 *   context reads its continuation's outcome instead.
 * - `refused`: the route's own `authorize()` gate refused the caller. A
 *   refusal deeper down, by a route it called, fails this one as `failed`.
 */
export type TelemetryExchangeStatus =
  (typeof TELEMETRY_EXCHANGE_STATUSES)[number];

/** Every {@link TelemetryExchangeStatus}, for validating a filter read from outside. */
export const TELEMETRY_EXCHANGE_STATUSES = [
  "started",
  "completed",
  "failed",
  "refused",
  "dropped",
  "deferred",
  "resumed",
  "expired",
  "denied",
] as const;

/** Who an exchange ran as. */
export interface TelemetryPrincipal {
  readonly subject: string;
  readonly issuer: string | null;
  /** The outermost actor, when someone acted on the subject's behalf. */
  readonly actor: string | null;
}

/** One exchange row. */
export interface TelemetryExchangeRecord {
  readonly id: string;
  readonly routeId: string;
  readonly contextId: string;
  readonly correlationId: string;
  readonly causationId: string | null;
  readonly status: TelemetryExchangeStatus;
  readonly startedAt: string;
  readonly completedAt: string | null;
  readonly durationMs: number | null;
  /** Null for an anonymous exchange, and for rows recorded before callers were. */
  readonly principal: TelemetryPrincipal | null;
  /** The deferral the run parked under, when it deferred. */
  readonly deferralId: string | null;
  /**
   * The failure's message, or a drop's reason. Kept apart from the code so
   * a read can leave it out: a message can quote the data that failed.
   */
  readonly error: string | null;
  /** The failure's `RC` code, when the error carried one. */
  readonly errorCode: string | null;
  /** Index of the step that failed, from 0, matching {@link TelemetryStep.index}. */
  readonly errorStep: number | null;
  /** Which attempt failed, from 1. */
  readonly errorAttempt: number | null;
}

/** One step of an exchange's run, as {@link TelemetryReader.steps} reads it. */
export interface TelemetryStep {
  /** Position in the run, from 0; a route-scope retry starts again at 0. */
  readonly index: number;
  /** The step's label, such as `transform` or `to`. */
  readonly operation: string;
  readonly adapter: string | null;
  /** Milliseconds from the exchange's start to the step's start. */
  readonly offsetMs: number;
  /** Null while the step has not ended. */
  readonly durationMs: number | null;
  /** Which attempt, from 1: of a step-scope retry, else of a route-scope retry. */
  readonly attempt: number;
  readonly outcome: "running" | "completed" | "failed";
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

/**
 * A page of exchanges. The first page (no cursor) also says how many rows
 * the whole filter matches; later pages leave it out, so paging through a
 * large store does not count it again on every page.
 */
export interface TelemetryExchangePage extends TelemetryPage<TelemetryExchangeRecord> {
  readonly total?: number;
}

/**
 * Filters and paging for {@link TelemetryReader.exchanges}, newest first.
 * Filters combine with AND. Times are ISO 8601.
 */
export interface TelemetryExchangeQuery {
  readonly routeId?: string;
  readonly status?: TelemetryExchangeStatus;
  /** Only exchanges that started at or after this time. */
  readonly from?: string;
  /** Only exchanges that started before this time. */
  readonly to?: string;
  /** Only exchanges of this journey. */
  readonly correlationId?: string;
  /** Only failures with this `RC` code. */
  readonly errorCode?: string;
  /** Only exchanges run as this subject, and this issuer when given. */
  readonly principal?: { readonly subject: string; readonly issuer?: string };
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
  /** Only events at or after this time, ISO 8601. */
  readonly from?: string;
  /** Only events before this time, ISO 8601. */
  readonly to?: string;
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

/** A query over the meter's rollups. */
export interface TelemetryRollupQuery {
  /** The instrument, such as `routecraft.agent.runs`. */
  readonly instrument: string;
  /** Start of the window, ISO 8601; defaults to 24 hours before `to`. */
  readonly from?: string;
  /** End of the window, ISO 8601; defaults to now. */
  readonly to?: string;
  /**
   * Bucket width. Defaults to minutes for a window up to 2 hours, hours up
   * to 8 days, days beyond.
   */
  readonly resolution?: RollupResolution;
  /** Label keys to keep apart; every other label is summed over. */
  readonly groupBy?: readonly string[];
  /** Only series whose labels hold these values. */
  readonly where?: MeterLabels;
}

/** One bucket of a series. */
export interface TelemetryRollupPoint {
  /** Start of the bucket, ISO 8601. */
  readonly start: string;
  /** Measurements taken: adds for a counter, values for a histogram. */
  readonly count: number;
  /** Sum of the values: a counter's total. */
  readonly sum: number;
  readonly min: number;
  readonly max: number;
  /** A histogram's per-bucket counts against {@link TelemetryRollups.bounds}, the overflow bucket last. */
  readonly buckets?: readonly number[];
}

/** A series' totals over the window. */
export interface TelemetryRollupTotal {
  readonly count: number;
  readonly sum: number;
  readonly min: number | null;
  readonly max: number | null;
  /**
   * A histogram's percentiles, read as the upper bound of the bucket the
   * rank falls in (the largest value seen for the overflow bucket); absent
   * for a counter.
   */
  readonly p50?: number;
  readonly p95?: number;
  readonly p99?: number;
}

/** One label set's buckets, oldest first, with its totals. */
export interface TelemetryRollupSeries {
  /** The `groupBy` labels this series holds; empty when nothing is grouped. */
  readonly labels: MeterLabels;
  readonly points: readonly TelemetryRollupPoint[];
  readonly total: TelemetryRollupTotal;
}

/** The answer to a {@link TelemetryRollupQuery}. */
export interface TelemetryRollups {
  readonly instrument: string;
  /** `undefined` when the window holds no measurement. */
  readonly kind: "counter" | "histogram" | undefined;
  readonly resolution: RollupResolution;
  /** A histogram's bucket bounds. */
  readonly bounds?: readonly number[];
  readonly series: readonly TelemetryRollupSeries[];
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
  /** Exchanges, newest first; the first page carries the filter's total. */
  exchanges(query?: TelemetryExchangeQuery): TelemetryExchangePage;
  /**
   * One exchange, or null when it is not recorded. Without `contextId`, the
   * latest run when several contexts recorded the same id.
   */
  exchange(id: string, contextId?: string): TelemetryExchangeRecord | null;
  /**
   * The steps of an exchange's run in the order they started; empty when
   * the exchange or its step events are not stored. Without `contextId`,
   * the latest run's context when several recorded the same id.
   */
  steps(exchangeId: string, contextId?: string): TelemetryStep[];
  /** Events, by id. */
  events(query?: TelemetryEventQuery): TelemetryPage<TelemetryEventRecord>;
  /**
   * Log lines and events in one list, newest first.
   *
   * The search runs in slices with other work in between, and answers after
   * about a second with what it has. A page can therefore hold fewer rows
   * than asked for, even none, while `next` says there is more to search.
   * Nothing in it comes from a `_snapshot` payload, and none is searched.
   *
   * @throws RC5059 when the search or the cursor is not valid
   * @throws RC5003 when a time or the level is not valid
   *
   * @example
   * ```typescript
   * const page = await reader.records({
   *   search: "data.status:>=500 timeout*",
   *   routeId: "import-orders",
   *   level: "warn",
   * });
   * ```
   */
  records(
    query?: TelemetryRecordQuery,
  ): Promise<TelemetryPage<TelemetryRecord>>;
  /** The highest event id stored, 0 when there are none. */
  lastEventId(): number;
  /** The stored snapshot of an exchange, or null when none was captured. Without `contextId`, the latest when several contexts captured one. */
  snapshot(
    exchangeId: string,
    contextId?: string,
  ): TelemetrySnapshotRecord | null;
  /** Counts over the whole store; averages and percentiles over the last `windowSeconds` (default 300). */
  metrics(windowSeconds?: number): TelemetryMetrics;
  /** Exchange counts in fixed buckets ending now. */
  traffic(query?: TelemetryTrafficQuery): TelemetryTraffic;
  /**
   * The meter's rollups for one instrument, per label set and bucket. They
   * are written as each measurement is taken, so they hold totals past the
   * raw rows' retention.
   *
   * @throws RC5059 when the window or the resolution is invalid
   */
  rollups(query: TelemetryRollupQuery): TelemetryRollups;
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
    exchange: (id, contextId) => reader.exchange(id, contextId),
    steps: (exchangeId, contextId) => reader.steps(exchangeId, contextId),
    events: (query) => reader.events(query),
    records: (query) => reader.records(query),
    lastEventId: () => reader.lastEventId(),
    snapshot: (exchangeId, contextId) => reader.snapshot(exchangeId, contextId),
    metrics: (windowSeconds) => reader.metrics(windowSeconds),
    traffic: (query) => reader.traffic(query),
    rollups: (query) => reader.rollups(query),
  };
}

/** The telemetry store for code running in the application, provided by the telemetry plugin. */
export const TELEMETRY = port<TelemetryStore>("routecraft.telemetry@2");

/** Options for {@link openTelemetryReader}. */
export interface TelemetryReaderOptions {
  /** The store to read; defaults to `.routecraft/telemetry.db` under the working directory. */
  readonly dbPath?: string;
  /** Driver loader injection point for tests. */
  readonly loaders?: SqliteDriverLoaders;
}

/** The recent window averages and percentiles cover when the caller names none. */
const RECENT_WINDOW_SECONDS = 300;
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
  private closed = false;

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

  exchanges(query: TelemetryExchangeQuery = {}): TelemetryExchangePage {
    if (!this.shape.exchanges) return { items: [], total: 0 };
    const limit = pageLimit(query.limit);
    if (
      query.status !== undefined &&
      !(TELEMETRY_EXCHANGE_STATUSES as readonly string[]).includes(query.status)
    ) {
      throw rcError("RC5003", undefined, {
        message: `Telemetry filter "status": "${String(query.status)}" is not one of ${TELEMETRY_EXCHANGE_STATUSES.join(", ")}.`,
      });
    }
    const where: string[] = [];
    const params: unknown[] = [];
    const caller = this.shape.exchangeCaller;
    if (query.routeId !== undefined) {
      where.push("route_id = ?");
      params.push(query.routeId);
    }
    if (query.status !== undefined) {
      where.push("status = ?");
      params.push(query.status);
    }
    if (query.from !== undefined) {
      where.push("started_at >= ?");
      params.push(isoTime(query.from, "from"));
    }
    if (query.to !== undefined) {
      where.push("started_at < ?");
      params.push(isoTime(query.to, "to"));
    }
    if (query.correlationId !== undefined) {
      where.push("correlation_id = ?");
      params.push(query.correlationId);
    }
    if (query.errorCode !== undefined) {
      if (!caller) return { items: [], total: 0 };
      where.push("error_code = ?");
      params.push(query.errorCode);
    }
    if (query.principal !== undefined) {
      if (!caller) return { items: [], total: 0 };
      where.push("principal_subject = ?");
      params.push(query.principal.subject);
      if (query.principal.issuer !== undefined) {
        where.push("principal_issuer = ?");
        params.push(query.principal.issuer);
      }
    }
    if (query.ids !== undefined) {
      if (query.ids.length === 0) return { items: [], total: 0 };
      // One bound parameter however many ids, so a long list cannot reach
      // SQLite's limit on host parameters.
      where.push("id IN (SELECT value FROM json_each(?))");
      params.push(JSON.stringify(query.ids));
    }
    const filter = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const countParams = [...params];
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
    const page = this.db.prepare(
      `SELECT ${this.exchangeColumns()} FROM exchanges
       ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY started_at DESC, id DESC, context_id DESC LIMIT ?`,
    );
    if (query.cursor !== undefined) {
      return this.pageOf(
        page.all(...params, limit + 1) as ExchangeRow[],
        limit,
        scope,
      );
    }
    // One read transaction, so the total counts the snapshot the items came
    // from while a writer keeps adding rows.
    this.db.exec("BEGIN");
    try {
      const rows = page.all(...params, limit + 1) as ExchangeRow[];
      const { n } = this.db
        .prepare(`SELECT COUNT(*) AS n FROM exchanges ${filter}`)
        .get(...countParams) as { n: number };
      return { ...this.pageOf(rows, limit, scope), total: n };
    } finally {
      this.db.exec("COMMIT");
    }
  }

  private pageOf(
    rows: ExchangeRow[],
    limit: number,
    scope: CursorScope,
  ): TelemetryPage<TelemetryExchangeRecord> {
    const items = rows.slice(0, limit).map(toExchangeRecord);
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

  exchange(id: string, contextId?: string): TelemetryExchangeRecord | null {
    if (!this.shape.exchanges) return null;
    const row = (
      contextId === undefined
        ? this.statement(
            "exchange",
            `SELECT ${this.exchangeColumns()} FROM exchanges WHERE id = ?
             ORDER BY started_at DESC LIMIT 1`,
          ).get(id)
        : this.statement(
            "exchangeInContext",
            `SELECT ${this.exchangeColumns()} FROM exchanges
             WHERE id = ? AND context_id = ?`,
          ).get(id, contextId)
    ) as ExchangeRow | undefined;
    return row ? toExchangeRecord(row) : null;
  }

  steps(exchangeId: string, contextId?: string): TelemetryStep[] {
    const run = this.exchange(exchangeId, contextId);
    if (run === null || !this.shape.events) return [];
    const rows = this.statement(
      "steps",
      `SELECT timestamp, event_name AS name, details FROM events
       WHERE ${this.idColumn("exchange")} = ? AND context_id = ?
         AND event_name IN (${STEP_EVENTS.map((n) => `'${n}'`).join(", ")})
       ORDER BY id ASC`,
    ).all(exchangeId, run.contextId) as StepEventRow[];
    return traceSteps(rows, Date.parse(run.startedAt));
  }

  records(
    query: TelemetryRecordQuery = {},
  ): Promise<TelemetryPage<TelemetryRecord>> {
    return readRecords(
      {
        db: this.db,
        kinds: [
          ...(this.shape.logs ? (["log"] as const) : []),
          ...(this.shape.events ? (["event"] as const) : []),
        ],
        eventIdColumn: (kind) => this.idColumn(kind),
        closed: () => this.closed,
      },
      query,
    );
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
    if (query.from !== undefined) {
      where.push("timestamp >= ?");
      params.push(isoTime(query.from, "from"));
    }
    if (query.to !== undefined) {
      where.push("timestamp < ?");
      params.push(isoTime(query.to, "to"));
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

  snapshot(
    exchangeId: string,
    contextId?: string,
  ): TelemetrySnapshotRecord | null {
    if (!this.shape.snapshots) return null;
    const row = (
      contextId === undefined
        ? this.statement(
            "snapshot",
            `SELECT headers, body, truncated FROM exchange_snapshots
             WHERE exchange_id = ? ORDER BY julianday(captured_at) DESC LIMIT 1`,
          ).get(exchangeId)
        : this.statement(
            "snapshotInContext",
            `SELECT headers, body, truncated FROM exchange_snapshots
             WHERE exchange_id = ? AND context_id = ? LIMIT 1`,
          ).get(exchangeId, contextId)
    ) as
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

  rollups(query: TelemetryRollupQuery): TelemetryRollups {
    const window = rollupWindow(query);
    const empty: TelemetryRollups = {
      instrument: query.instrument,
      kind: undefined,
      resolution: window.resolution,
      series: [],
    };
    if (!this.shape.rollups) return empty;
    const where = Object.entries(query.where ?? {});
    const groupBy = [...new Set(query.groupBy ?? [])];
    for (const key of [...where.map(([key]) => key), ...groupBy]) {
      if (!LABEL_KEY.test(key)) {
        throw rcError("RC5059", undefined, {
          message: `Rollup label "${key}" is not a lowercase word`,
        });
      }
    }
    const filter = where
      .map(([key]) => `AND json_extract(labels, '$.${key}') = ?`)
      .join(" ");
    const params = [
      query.instrument,
      window.resolution,
      window.from,
      window.to,
      ...where.map(([, value]) =>
        typeof value === "boolean" ? Number(value) : value,
      ),
    ];
    const shape = `${where.map(([key]) => key).join(",")}|${groupBy.join(",")}`;
    const latest = this.statement(
      `rollups-kind:${shape}`,
      `SELECT kind FROM rollups WHERE instrument = ? AND resolution = ?
         AND bucket_start >= ? AND bucket_start < ? ${filter}
       ORDER BY bucket_start DESC LIMIT 1`,
    ).get(...params) as { kind: RollupRow["kind"] } | null | undefined;
    if (!latest) return empty;
    // A counter sums in SQL per group, so the row cap counts the answer's
    // points, not every label set the instrument holds.
    const rows =
      latest.kind === "counter"
        ? this.counterRows(shape, groupBy, filter, params)
        : (this.statement(
            `rollups:${shape}`,
            `SELECT kind, labels, bucket_start AS start, count, sum, min, max, bounds, buckets
             FROM rollups WHERE instrument = ? AND resolution = ?
               AND bucket_start >= ? AND bucket_start < ? ${filter}
             ORDER BY bucket_start ASC LIMIT ${MAX_ROLLUP_ROWS + 1}`,
          ).all(...params) as RollupRow[]);
    if (rows.length > MAX_ROLLUP_ROWS) {
      throw rcError("RC5059", undefined, {
        message: `A rollup read holds at most ${MAX_ROLLUP_ROWS} points; narrow the window, widen the resolution or group by fewer labels`,
      });
    }
    if (rows.length === 0) return empty;
    return groupRollups(
      latest.kind === "counter" ? { ...query, where: {} } : query,
      window.resolution,
      rows,
    );
  }

  /** A counter's rows summed per bucket and `groupBy` label values. */
  private counterRows(
    shape: string,
    groupBy: readonly string[],
    filter: string,
    params: ReadonlyArray<string | number | boolean>,
  ): RollupRow[] {
    const columns = groupBy
      .map(
        (key, i) =>
          `, json_extract(labels, '$.${key}') AS g${i}, json_type(labels, '$.${key}') AS t${i}`,
      )
      .join("");
    const grouping = groupBy.map((_, i) => `, g${i}, t${i}`).join("");
    const rows = this.statement(
      `rollups-counter:${shape}`,
      `SELECT bucket_start AS start, SUM(count) AS count, SUM(sum) AS sum,
         MIN(min) AS min, MAX(max) AS max${columns}
       FROM rollups WHERE instrument = ? AND resolution = ? AND kind = 'counter'
         AND bucket_start >= ? AND bucket_start < ? ${filter}
       GROUP BY bucket_start${grouping}
       ORDER BY bucket_start ASC LIMIT ${MAX_ROLLUP_ROWS + 1}`,
    ).all(...params) as Array<Record<string, unknown>>;
    return rows.map((row) => {
      const labels: Record<string, string | number | boolean> = {};
      groupBy.forEach((key, i) => {
        const type = row[`t${i}`];
        const value = row[`g${i}`];
        if (type === "true") labels[key] = true;
        else if (type === "false") labels[key] = false;
        else if (typeof value === "string" || typeof value === "number") {
          labels[key] = value;
        }
      });
      return {
        kind: "counter",
        labels: JSON.stringify(labels),
        start: row["start"] as number,
        count: row["count"] as number,
        sum: row["sum"] as number,
        min: row["min"] as number,
        max: row["max"] as number,
        bounds: null,
        buckets: null,
      };
    });
  }

  close(): void {
    this.closed = true;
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
      duration_ms AS durationMs, error,
      ${
        this.shape.exchangeCaller
          ? `principal_subject AS principalSubject, principal_issuer AS principalIssuer,
             actor_subject AS actorSubject, deferral_id AS deferralId,
             error_code AS errorCode, error_step AS errorStep,
             error_attempt AS errorAttempt`
          : `NULL AS principalSubject, NULL AS principalIssuer, NULL AS actorSubject,
             NULL AS deferralId, NULL AS errorCode, NULL AS errorStep,
             NULL AS errorAttempt`
      }`;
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
  /** The caller, deferral and failure columns. */
  readonly exchangeCaller: boolean;
  readonly rollups: boolean;
  readonly logs: boolean;
}

const CALLER_COLUMNS = [
  "principal_subject",
  "principal_issuer",
  "actor_subject",
  "deferral_id",
  "error_code",
  "error_step",
  "error_attempt",
] as const;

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
  const exchangeColumns = columns("exchanges");
  return {
    events: tables.has("events"),
    routes: tables.has("routes"),
    exchanges: tables.has("exchanges"),
    snapshots: tables.has("exchange_snapshots"),
    eventIds:
      eventColumns.has("exchange_id") && eventColumns.has("correlation_id"),
    exchangeCausation: exchangeColumns.has("causation_id"),
    exchangeCaller: CALLER_COLUMNS.every((c) => exchangeColumns.has(c)),
    rollups: tables.has("rollups"),
    logs: tables.has("logs"),
  };
}

/** Upper bounds that keep a traffic window allocatable and inside the dates `toISOString` accepts. */
const MAX_TRAFFIC_BUCKETS = 10_000;
const MAX_TRAFFIC_BUCKET_SECONDS = 31 * 24 * 60 * 60;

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
    query.from,
    query.to,
    query.correlationId,
    query.errorCode,
    query.principal === undefined
      ? undefined
      : JSON.stringify([query.principal.subject, query.principal.issuer]),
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
    filter.from,
    filter.to,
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

/** An exchange row as SQL returns it, before the caller is nested. */
interface ExchangeRow extends Omit<TelemetryExchangeRecord, "principal"> {
  readonly principalSubject: string | null;
  readonly principalIssuer: string | null;
  readonly actorSubject: string | null;
}

function toExchangeRecord(row: ExchangeRow): TelemetryExchangeRecord {
  const { principalSubject, principalIssuer, actorSubject, ...rest } = row;
  return {
    ...rest,
    principal:
      principalSubject === null
        ? null
        : {
            subject: principalSubject,
            issuer: principalIssuer,
            actor: actorSubject,
          },
  };
}

/** The events a step trace is read from. */
const STEP_EVENTS = [
  "route:step:started",
  "route:step:completed",
  "route:step:failed",
  "route:step:error",
  "route:retry:attempt",
  "route:retry:stopped",
] as const;

interface StepEventRow {
  readonly timestamp: string;
  readonly name: (typeof STEP_EVENTS)[number];
  readonly details: string;
}

interface MutableStep {
  index: number;
  operation: string;
  adapter: string | null;
  offsetMs: number;
  durationMs: number | null;
  attempt: number;
  outcome: TelemetryStep["outcome"];
}

/**
 * Fold an exchange's step and retry events, in id order, into its steps. A
 * thrown step reports `route:step:error` without a duration, so its
 * duration is measured between the two events.
 */
function traceSteps(rows: StepEventRow[], startedAt: number): TelemetryStep[] {
  const steps: MutableStep[] = [];
  let current: MutableStep | undefined;
  let next = 0;
  let routeAttempt = 1;
  for (const row of rows) {
    const details = parseDetails(row.details);
    const at = Date.parse(row.timestamp);
    switch (row.name) {
      case "route:step:started":
        current = {
          index: next++,
          operation: stringOf(details["operation"]) ?? "unknown",
          adapter: stringOf(details["adapter"]) ?? null,
          offsetMs: Number.isNaN(at - startedAt) ? 0 : at - startedAt,
          durationMs: null,
          attempt: routeAttempt,
          outcome: "running",
        };
        steps.push(current);
        break;
      case "route:step:completed":
      case "route:step:failed":
        if (current?.outcome === "running") {
          current.outcome =
            row.name === "route:step:completed" ? "completed" : "failed";
          current.durationMs = numberOf(details["duration"]) ?? null;
        }
        break;
      case "route:step:error":
        if (current?.outcome === "running") {
          current.outcome = "failed";
          const elapsed = at - (startedAt + current.offsetMs);
          current.durationMs = Number.isNaN(elapsed) ? null : elapsed;
        }
        break;
      case "route:retry:attempt": {
        const attempt = numberOf(details["attemptNumber"]);
        if (attempt === undefined) break;
        if (details["scope"] === "route") {
          routeAttempt = attempt + 1;
          next = 0;
        } else if (current) {
          current.attempt = attempt + 1;
        }
        break;
      }
      case "route:retry:stopped": {
        const attempt = numberOf(details["attemptNumber"]);
        if (attempt !== undefined && details["scope"] === "step" && current) {
          current.attempt = attempt;
        }
        break;
      }
    }
  }
  return steps;
}

function parseDetails(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

interface RollupRow {
  kind: "counter" | "histogram";
  labels: string;
  start: number;
  count: number;
  sum: number;
  min: number;
  max: number;
  bounds: string | null;
  buckets: string | null;
}

/** The widest day read, in seconds, so a read stays a few thousand points. */
const DAY_READ_LIMIT_S = 3_660 * 86_400;

/** Rows one rollup read may load, so a read stays bounded however many series an instrument has. */
const MAX_ROLLUP_ROWS = 100_000;

const LABEL_KEY = /^[a-z][a-z0-9_]*$/;

/**
 * The widest window a resolution answers: never longer than its rows are
 * kept, so a read the store cannot fill is refused rather than short.
 */
function readLimitS(resolution: RollupResolution): number {
  const kept = ROLLUP_RESOLUTIONS[resolution].keptMs;
  return kept === undefined ? DAY_READ_LIMIT_S : kept / 1000;
}

function rollupWindow(query: TelemetryRollupQuery): {
  resolution: RollupResolution;
  from: number;
  to: number;
} {
  const seconds = (
    iso: string | undefined,
    field: string,
    fallback: number,
  ): number => {
    if (iso === undefined) return fallback;
    const ms = zonedMs(iso);
    if (Number.isNaN(ms)) {
      throw rcError("RC5059", undefined, {
        message: `Rollup "${field}": "${iso}" is not an ISO 8601 time with a zone (Z or an offset)`,
      });
    }
    return Math.floor(ms / 1000);
  };
  const to = seconds(query.to, "to", Math.floor(Date.now() / 1000));
  const from = seconds(query.from, "from", to - 86_400);
  if (from >= to) {
    throw rcError("RC5059", undefined, {
      message: "Rollup window starts at or after its end",
    });
  }
  const span = to - from;
  const resolution =
    query.resolution ??
    (span <= 2 * 3_600 ? "1m" : span <= 8 * 86_400 ? "1h" : "1d");
  if (!Object.hasOwn(ROLLUP_RESOLUTIONS, resolution)) {
    throw rcError("RC5059", undefined, {
      message: `Rollup resolution "${String(resolution)}" is not one of ${Object.keys(ROLLUP_RESOLUTIONS).join(", ")}`,
    });
  }
  const limit = readLimitS(resolution);
  if (span > limit) {
    throw rcError("RC5059", undefined, {
      message: `A ${resolution} rollup read covers at most ${limit / 86_400} days; widen the resolution or narrow the window`,
    });
  }
  const width = ROLLUP_RESOLUTIONS[resolution].width;
  return { resolution, from: Math.floor(from / width) * width, to };
}

function groupRollups(
  query: TelemetryRollupQuery,
  resolution: RollupResolution,
  rows: readonly RollupRow[],
): TelemetryRollups {
  const latest = rows[rows.length - 1];
  const kind = latest?.kind;
  const bounds = latest?.bounds ?? null;
  const where = Object.entries(query.where ?? {});
  const keys = query.groupBy ?? [];
  const series = new Map<
    string,
    { labels: MeterLabels; points: Map<number, RollupStats> }
  >();
  for (const row of rows) {
    if (row.kind !== kind) continue;
    const labels = JSON.parse(row.labels) as Record<
      string,
      string | number | boolean
    >;
    if (where.some(([key, value]) => labels[key] !== value)) continue;
    const kept: Record<string, string | number | boolean> = {};
    for (const key of keys) {
      const value = labels[key];
      if (value !== undefined) kept[key] = value;
    }
    const id = JSON.stringify(kept);
    let entry = series.get(id);
    if (entry === undefined) {
      entry = { labels: kept, points: new Map() };
      series.set(id, entry);
    }
    const buckets =
      row.bounds === bounds && row.buckets !== null
        ? (JSON.parse(row.buckets) as number[])
        : undefined;
    const point = entry.points.get(row.start);
    if (point === undefined) {
      entry.points.set(row.start, {
        count: row.count,
        sum: row.sum,
        min: row.min,
        max: row.max,
        buckets,
      });
    } else {
      mergeInto(point, { ...row, buckets });
    }
  }
  const parsedBounds =
    bounds === null ? undefined : (JSON.parse(bounds) as number[]);
  return {
    instrument: query.instrument,
    kind,
    resolution,
    ...(parsedBounds !== undefined ? { bounds: parsedBounds } : {}),
    series: [...series.values()].map(({ labels, points }) => {
      const ordered = [...points.entries()].sort(([a], [b]) => a - b);
      return {
        labels,
        points: ordered.map(([start, p]) => ({
          start: new Date(start * 1000).toISOString(),
          count: p.count,
          sum: p.sum,
          min: p.min,
          max: p.max,
          ...(p.buckets !== undefined ? { buckets: p.buckets } : {}),
        })),
        total: totalOf(
          ordered.map(([, p]) => p),
          parsedBounds,
        ),
      };
    }),
  };
}

function totalOf(
  points: readonly RollupStats[],
  bounds: readonly number[] | undefined,
): TelemetryRollupTotal {
  if (points.length === 0) return { count: 0, sum: 0, min: null, max: null };
  const total: RollupStats = {
    count: 0,
    sum: 0,
    min: Infinity,
    max: -Infinity,
    buckets:
      bounds === undefined
        ? undefined
        : new Array<number>(bounds.length + 1).fill(0),
  };
  let bucketed = 0;
  for (const point of points) {
    mergeInto(total, point);
    if (bounds !== undefined && point.buckets !== undefined) {
      bucketed += point.buckets.reduce((a, b) => a + b, 0);
    }
  }
  const base = {
    count: total.count,
    sum: total.sum,
    min: total.min,
    max: total.max,
  };
  if (bounds === undefined || total.buckets === undefined || bucketed === 0) {
    return base;
  }
  const rank = (q: number): number => {
    const target = q * bucketed;
    let seen = 0;
    for (let i = 0; i < bounds.length; i++) {
      seen += total.buckets?.[i] ?? 0;
      if (seen >= target) return Math.min(bounds[i] ?? total.max, total.max);
    }
    return total.max;
  };
  return { ...base, p50: rank(0.5), p95: rank(0.95), p99: rank(0.99) };
}
