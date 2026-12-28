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
import {
  countExchanges,
  exchangeColumns,
  exchangeWhere,
  startedWithin,
  toExchangeRecord,
  type ExchangeRow,
  type ExchangeShape,
} from "./exchange-rows.ts";
import type {
  TelemetryExchangeCount,
  TelemetryExchangeFilter,
  TelemetryExchangeGroup,
  TelemetryExchangePage,
  TelemetryExchangeQuery,
  TelemetryExchangeRecord,
} from "./exchange-types.ts";
import type {
  TelemetryJourney,
  TelemetryJourneyDetail,
  TelemetryJourneyQuery,
} from "./journey-types.ts";
import {
  isLaterRun,
  readJourney,
  readJourneys,
  type JourneyStore,
} from "./journeys.ts";
import type { TelemetryPage } from "./page.ts";
import { isoTime, pageLimit, positiveInt, zonedMs } from "./query-values.ts";
import type { TelemetryRecord, TelemetryRecordQuery } from "./record-types.ts";
import { readRecords } from "./records.ts";
import { sortKeyOf, type SortKeyShape } from "./sort-key.ts";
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

/** What one stored event carried. */
export interface TelemetryEventSnapshot {
  /** The event's id, as {@link TelemetryReader.events} gives it. */
  readonly id: number;
  readonly eventName: string;
  readonly timestamp: string;
  readonly contextId: string;
  /**
   * The `_snapshot` payload as JSON text. A model's text cut at
   * `maxSnapshotBytes` has `truncated: true` beside it.
   */
  readonly snapshot: string;
}

/** Which payloads {@link TelemetryReader.eventSnapshots} reads. */
export interface TelemetryEventSnapshotQuery {
  readonly exchangeId: string;
  /** Only this context's; every context that recorded the id when left out. */
  readonly contextId?: string;
  /** Rows per page; defaults to 20, at most 100. */
  readonly limit?: number;
  readonly cursor?: string;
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
  /**
   * Only events whose name or stored details contain this text. It matches
   * inside stored payloads too, so never fill it from someone who may not
   * read those.
   */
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
  /**
   * Every route the store has seen, most recently registered first;
   * `avgDurationMs` over the last `windowSeconds` (default 300). The counts
   * cover every exchange the store keeps, so this read grows with the store
   * and runs in the calling process: do not poll it in an application. For a
   * screen, {@link rollups} counts `routecraft.exchanges` by route and status.
   */
  routes(windowSeconds?: number): TelemetryRouteSummary[];
  /** Exchanges, newest first; the first page carries the filter's total unless `total` is false. */
  exchanges(query?: TelemetryExchangeQuery): TelemetryExchangePage;
  /**
   * How many of the exchanges a filter matches share each value, largest
   * first. Without `from` it counts the last 24 hours, or everything stored
   * when `correlationId` or `ids` names the exchanges.
   *
   * @throws RC5003 when the filter or the group is not valid
   *
   * @example
   * ```typescript
   * const byStatus = await reader.exchangeCounts({ tag: "mail" }, "status");
   * ```
   */
  exchangeCounts(
    filter: TelemetryExchangeFilter,
    by: TelemetryExchangeGroup,
  ): Promise<TelemetryExchangeCount[]>;
  /**
   * Journeys, by their newest exchange in the range: every exchange that
   * shares a correlation id, as one row.
   *
   * The read lets other work run in between, and answers after about a
   * second with what it has. A page can therefore hold fewer rows than asked
   * for, even none, while `next` says there is more to read.
   *
   * @throws RC5059 when the cursor is not valid
   * @throws RC5003 when a time or a status is not valid
   *
   * @example
   * ```typescript
   * const failed = await reader.journeys({ status: "failed", limit: 20 });
   * ```
   */
  journeys(
    query?: TelemetryJourneyQuery,
  ): Promise<TelemetryPage<TelemetryJourney>>;
  /**
   * One journey with its exchanges, oldest first, or null when none is
   * stored. A cause that is no longer stored stays as its id.
   */
  journey(correlationId: string): Promise<TelemetryJourneyDetail | null>;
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
  /**
   * What an exchange's events carried, oldest first: tool input and output,
   * and the model's text. An empty page means nothing is stored, because it
   * was not captured or is past its age.
   *
   * @throws RC5059 when the cursor is not valid
   */
  eventSnapshots(
    query: TelemetryEventSnapshotQuery,
  ): TelemetryPage<TelemetryEventSnapshot>;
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
 * @param beforeRead - Runs before each query of exchanges, snapshots and events, so the writer can store what it holds
 *
 * @internal
 */
export function queriesOf(
  reader: TelemetryReader,
  beforeRead: () => void,
): TelemetryQueries {
  const read = <T>(query: () => T): T => {
    beforeRead();
    return query();
  };
  return {
    routes: (windowSeconds) => read(() => reader.routes(windowSeconds)),
    exchanges: (query) => read(() => reader.exchanges(query)),
    exchangeCounts: (filter, by) =>
      read(() => reader.exchangeCounts(filter, by)),
    journeys: (query) => read(() => reader.journeys(query)),
    journey: (correlationId) => read(() => reader.journey(correlationId)),
    exchange: (id, contextId) => read(() => reader.exchange(id, contextId)),
    steps: (exchangeId, contextId) =>
      read(() => reader.steps(exchangeId, contextId)),
    events: (query) => read(() => reader.events(query)),
    records: (query) => read(() => reader.records(query)),
    lastEventId: () => read(() => reader.lastEventId()),
    snapshot: (exchangeId, contextId) =>
      read(() => reader.snapshot(exchangeId, contextId)),
    eventSnapshots: (query) => read(() => reader.eventSnapshots(query)),
    metrics: (windowSeconds) => read(() => reader.metrics(windowSeconds)),
    traffic: (query) => read(() => reader.traffic(query)),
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
  /**
   * Whether a context is running, known only to the process that writes the
   * store.
   *
   * @internal
   */
  readonly isLive?: (contextId: string) => boolean;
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
  return new SqliteTelemetryReader(
    new Database(dbPath, { readonly: true }),
    options.isLive,
  );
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

  constructor(
    private readonly db: SqliteDatabase,
    private readonly isLive?: (contextId: string) => boolean,
  ) {
    this.shape = readShape(db);
  }

  /**
   * Most exchanges complete, so the completed ones are counted as the total
   * less the rest, and only the rest are read. The two ranges on `status`
   * can use its index where `<>` cannot, and `+route_id` keeps SQLite from
   * grouping by a route index instead of the one that filters.
   */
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
      totals AS (
        SELECT route_id, COUNT(*) AS total FROM exchanges GROUP BY route_id
      ),
      not_completed AS (
        SELECT route_id, COUNT(*) AS n,
          SUM(status = 'failed') AS failed, SUM(status = 'dropped') AS dropped
        FROM exchanges WHERE status < 'completed' OR status > 'completed'
        GROUP BY +route_id
      ),
      recent_avg AS (
        SELECT route_id, AVG(duration_ms) AS avgDur FROM exchanges
        WHERE started_at >= ? GROUP BY +route_id
      )
      SELECT ur.id, ur.status,
        COALESCE(t.total, 0) AS totalExchanges,
        COALESCE(t.total, 0) - COALESCE(nc.n, 0) AS completedExchanges,
        COALESCE(nc.failed, 0) AS failedExchanges,
        COALESCE(nc.dropped, 0) AS droppedExchanges,
        ra.avgDur AS avgDurationMs
      FROM unique_routes ur
      LEFT JOIN totals t ON ur.id = t.route_id
      LEFT JOIN not_completed nc ON ur.id = nc.route_id
      LEFT JOIN recent_avg ra ON ur.id = ra.route_id
      ORDER BY ur.registered_at DESC`,
    ).all(isoSecondsAgo(windowSeconds)) as TelemetryRouteSummary[];
  }

  exchanges(query: TelemetryExchangeQuery = {}): TelemetryExchangePage {
    const none =
      query.total === false ? { items: [] } : { items: [], total: 0 };
    if (!this.shape.exchanges) return none;
    const limit = pageLimit(query.limit);
    const within = startedWithin(this.journeyStore(), query);
    const matched = exchangeWhere(query, this.shape);
    if (matched === undefined) return none;
    const conditions = [...matched.where, ...within.where];
    const filter =
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const scope = exchangeScope(query);
    // (id, context_id) is the row key: one exchange id can recur in a second
    // context after a restart, at the same instant.
    const before =
      query.cursor === undefined
        ? undefined
        : decodeExchangeCursor(query.cursor, scope);
    // One walk of the index per status: over several at once it is not in
    // list order, and SQLite sorts every match.
    const branches =
      matched.lead === "status"
        ? [...new Set([query.status!].flat())].map((status) =>
            exchangeWhere({ ...query, status }, this.shape)!,
          )
        : [matched];
    // The page is picked before its columns are read: SQLite computes every
    // selected column of every match when it has to sort them.
    const sortKey = sortKeyOf("exchanges", this.shape.sortKeys.exchanges);
    const newestFirst = `ORDER BY ${sortKey} DESC, id DESC, context_id DESC`;
    const page = this.db.prepare(
      `SELECT ${sortKey} AS sortKey, ${exchangeColumns(this.shape)} FROM exchanges
       WHERE rowid IN (${branches
         .map(({ where }) => {
           const terms = [
             // Always true: with no term to search on, SQLite sorts the whole
             // table instead of walking the index in order.
             ...(conditions.length > 0
               ? [...where, ...within.where]
               : [`${sortKey} >= ''`]),
             ...(before
               ? [
                   `${sortKey} <= ? AND (${sortKey}, id, context_id) < (?, ?, ?)`,
                 ]
               : []),
           ];
           return `SELECT * FROM (SELECT rowid FROM exchanges
             WHERE ${terms.join(" AND ")} ${newestFirst} LIMIT ?)`;
         })
         .join(" UNION ALL ")})
       ${newestFirst} LIMIT ?`,
    );
    const pageParams = [
      ...branches.flatMap(({ params }) => [
        ...params,
        ...within.params,
        ...(before ? [before[0], ...before] : []),
        limit + 1,
      ]),
      limit + 1,
    ];
    if (query.cursor !== undefined || query.total === false) {
      return this.pageOf(
        page.all(...pageParams) as ListedExchange[],
        limit,
        scope,
      );
    }
    // One read transaction, so the total counts the snapshot the items came
    // from while a writer keeps adding rows.
    this.db.exec("BEGIN");
    try {
      const rows = page.all(...pageParams) as ListedExchange[];
      const { n } = this.db
        .prepare(`SELECT COUNT(*) AS n FROM exchanges ${filter}`)
        .get(...matched.params, ...within.params) as { n: number };
      return { ...this.pageOf(rows, limit, scope), total: n };
    } finally {
      this.db.exec("COMMIT");
    }
  }

  private pageOf(
    rows: ListedExchange[],
    limit: number,
    scope: CursorScope,
  ): TelemetryPage<TelemetryExchangeRecord> {
    const listed = rows.slice(0, limit);
    const items = listed.map((row) => {
      const stored: ExchangeRow & { sortKey?: string } = { ...row };
      delete stored.sortKey;
      return toExchangeRecord(stored);
    });
    const last = listed[listed.length - 1];
    return rows.length > limit && last
      ? {
          items,
          next: encodeCursor(
            JSON.stringify([last.sortKey, last.id, last.contextId]),
            scope,
          ),
        }
      : { items };
  }

  async exchangeCounts(
    filter: TelemetryExchangeFilter,
    by: TelemetryExchangeGroup,
  ): Promise<TelemetryExchangeCount[]> {
    if (!this.shape.exchanges) return [];
    return countExchanges(this.journeyStore(), filter, by);
  }

  async journeys(
    query: TelemetryJourneyQuery = {},
  ): Promise<TelemetryPage<TelemetryJourney>> {
    if (!this.shape.exchanges) return { items: [] };
    return readJourneys(this.journeyStore(), query);
  }

  async journey(correlationId: string): Promise<TelemetryJourneyDetail | null> {
    if (!this.shape.exchanges) return null;
    return readJourney(this.journeyStore(), correlationId);
  }

  private journeyStore(): JourneyStore {
    return {
      db: this.db,
      shape: this.shape,
      isLive: this.isLive,
      closed: () => this.closed,
    };
  }

  exchange(id: string, contextId?: string): TelemetryExchangeRecord | null {
    if (!this.shape.exchanges) return null;
    if (contextId !== undefined) {
      const row = this.statement(
        "exchangeInContext",
        `SELECT ${exchangeColumns(this.shape)} FROM exchanges
         WHERE id = ? AND context_id = ?`,
      ).get(id, contextId) as ExchangeRow | undefined;
      return row ? toExchangeRecord(row) : null;
    }
    const rows = this.statement(
      "exchange",
      `SELECT ${exchangeColumns(this.shape)} FROM exchanges WHERE id = ?`,
    ).all(id) as ExchangeRow[];
    return rows
      .map(toExchangeRecord)
      .reduce<TelemetryExchangeRecord | null>(
        (latest, row) =>
          latest === null || isLaterRun(row, latest) ? row : latest,
        null,
      );
  }

  steps(exchangeId: string, contextId?: string): TelemetryStep[] {
    const run = this.exchange(exchangeId, contextId);
    if (run === null || !this.shape.events) return [];
    const rows = this.statement(
      "steps",
      `SELECT timestamp, event_name AS name, details FROM events
       WHERE ${this.idColumn("exchange")} = ? AND ${this.besideExchange("context_id")} = ?
         AND ${this.besideExchange("event_name")} IN (${STEP_EVENTS.map((n) => `'${n}'`).join(", ")})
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
        sortKeys: this.shape.sortKeys,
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
    const from =
      query.from === undefined ? undefined : isoTime(query.from, "from");
    const to = query.to === undefined ? undefined : isoTime(query.to, "to");
    // An exchange or a journey has few events and its own index leads.
    const narrowed =
      query.exchangeId !== undefined || query.correlationId !== undefined;
    const window =
      narrowed || (from === undefined && to === undefined)
        ? undefined
        : this.eventWindow(from, to);
    // Any other read walks the events by id, within one name when names are
    // asked. Not into a large window that starts away from the end the walk
    // starts at: getting there may cross most of the log.
    const walked =
      !narrowed &&
      (window !== undefined ||
        (order === "desc" ? to === undefined : from === undefined));
    const where: string[] = [];
    const params: unknown[] = [];
    if (query.after !== undefined) {
      where.push("id > ?");
      params.push(query.after);
    }
    const timestamp = walked ? "+timestamp" : "timestamp";
    if (from !== undefined) {
      where.push(`${timestamp} >= ?`);
      params.push(from);
    }
    if (to !== undefined) {
      where.push(`${timestamp} < ?`);
      params.push(to);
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
    if (query.names?.length === 0) return { items: [] };
    const names = walked ? this.eventNames(query) : undefined;
    if (names === undefined && query.names !== undefined) {
      where.push(
        `${narrowed ? this.besideExchange("event_name") : "event_name"} IN (SELECT value FROM json_each(?))`,
      );
      params.push(JSON.stringify(query.names));
    }
    if (names === undefined && query.namePrefix !== undefined) {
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
    if (names?.length === 0 || window === null) return { items: [] };
    if (window !== undefined) {
      where.push("id BETWEEN ? AND ?");
      params.push(window.first, window.last);
    }
    const byId = `ORDER BY id ${order === "desc" ? "DESC" : "ASC"} LIMIT ?`;
    // The page is picked name by name: over several names at once the name
    // index is not in id order, and SQLite reads every match to sort them.
    const picked =
      names === undefined
        ? where
        : [
            `id IN (${names
              .map(
                () =>
                  `SELECT * FROM (SELECT id FROM events
                   WHERE ${["event_name = ?", ...where].join(" AND ")} ${byId})`,
              )
              .join(" UNION ALL ")})`,
          ];
    const rows = this.db
      .prepare(
        `SELECT ${this.eventColumns()} FROM events
         ${picked.length > 0 ? `WHERE ${picked.join(" AND ")}` : ""} ${byId}`,
      )
      .all(
        ...(names?.flatMap((name) => [name, ...params, limit + 1]) ?? params),
        limit + 1,
      ) as TelemetryEventRecord[];
    const items = rows.slice(0, limit);
    const last = items[items.length - 1];
    return rows.length > limit && last
      ? { items, next: encodeCursor(String(last.id), scope) }
      : { items };
  }

  /**
   * The names to read one by one for a name filter: undefined without one, or
   * with more names than {@link MAX_NAME_BRANCHES}. A prefix is matched
   * against the stored names, found by stepping through the name index from
   * one name to the next.
   */
  private eventNames(query: TelemetryEventQuery): string[] | undefined {
    let names = query.names && [...new Set(query.names)];
    if (query.namePrefix !== undefined) {
      const stored = this.statement(
        "eventNamesByPrefix",
        `WITH RECURSIVE stored(name) AS (
           SELECT MIN(event_name) FROM events
           UNION ALL
           SELECT (SELECT MIN(event_name) FROM events WHERE event_name > name)
           FROM stored WHERE name IS NOT NULL)
         SELECT name FROM stored WHERE name LIKE ? ESCAPE '\\'`,
      ).all(`${escapeLike(query.namePrefix)}%`) as Array<{ name: string }>;
      const asked = names && new Set(names);
      names = stored
        .map(({ name }) => name)
        .filter((name) => asked?.has(name) ?? true);
    }
    return names && names.length <= MAX_NAME_BRANCHES ? names : undefined;
  }

  /**
   * The first and last id of the events in a time window; null when it holds
   * none, undefined when it holds more than {@link WINDOW_PROBE}, because
   * finding its bounds reads all of it.
   */
  private eventWindow(
    from: string | undefined,
    to: string | undefined,
  ): { first: number; last: number } | null | undefined {
    const { n, first, last } = this.statement(
      "eventWindow",
      `SELECT COUNT(*) AS n, MIN(id) AS first, MAX(id) AS last FROM (
         SELECT id FROM events WHERE timestamp >= ? AND timestamp < ?
         LIMIT ${WINDOW_PROBE + 1})`,
    ).get(from ?? "", to ?? "~") as { n: number; first: number; last: number };
    if (n === 0) return null;
    return n > WINDOW_PROBE ? undefined : { first, last };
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

  eventSnapshots(
    query: TelemetryEventSnapshotQuery,
  ): TelemetryPage<TelemetryEventSnapshot> {
    if (!this.shape.events) return { items: [] };
    const { exchangeId, contextId, cursor } = query;
    const limit = Math.min(pageLimit(query.limit ?? 20), 100);
    const scope = cursorScope(
      "telemetry.eventSnapshots",
      exchangeId,
      contextId,
    );
    const after = cursor === undefined ? 0 : decodeEventCursor(cursor, scope);
    const rows = this.statement(
      "eventSnapshots",
      `SELECT id, event_name AS eventName, timestamp, context_id AS contextId,
         json_extract(details, '$._snapshot') AS snapshot
       FROM events
       WHERE ${this.idColumn("exchange")} = ? AND id > ?
         AND (? IS NULL OR context_id = ?)
         AND CASE WHEN json_valid(details)
           THEN COALESCE(json_extract(details, '$._snapshot'), '{}') <> '{}'
           ELSE 0 END
       ORDER BY id LIMIT ?`,
    ).all(
      exchangeId,
      after,
      contextId ?? null,
      contextId ?? null,
      limit + 1,
    ) as TelemetryEventSnapshot[];
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return rows.length > limit && last
      ? { items, next: encodeCursor(String(last.id), scope) }
      : { items };
  }

  /** Completed exchanges are counted as the total less the rest, as in {@link routes}. */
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
              (SELECT COUNT(*) FROM exchanges)
                - (SELECT COUNT(*) FROM exchanges WHERE status < 'completed')
                - (SELECT COUNT(*) FROM exchanges WHERE status > 'completed') AS completedExchanges,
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

  private eventColumns(): string {
    return this.shape.eventIds
      ? `id, timestamp, context_id AS contextId, event_name AS eventName,
         details, exchange_id AS exchangeId, correlation_id AS correlationId`
      : `id, timestamp, context_id AS contextId, event_name AS eventName,
         details, NULL AS exchangeId, NULL AS correlationId`;
  }

  /**
   * A column filtered beside an exchange id, kept off its own index. An
   * exchange has few events, but without statistics SQLite can pick the
   * index of the other column and walk every event it matches; a unary `+`
   * leaves only the exchange's. A store that predates the id column has no
   * index on the exchange to prefer, so there the column stays as it is.
   */
  private besideExchange(column: "context_id" | "event_name"): string {
    return this.shape.eventIds ? `+${column}` : column;
  }

  /** The event's exchange or correlation id: its column, or read from `details` on a store that predates the columns. */
  private idColumn(kind: "exchange" | "correlation"): string {
    if (this.shape.eventIds) return `${kind}_id`;
    return `(CASE WHEN json_valid(details) THEN json_extract(details, '$.${kind}Id') END)`;
  }
}

/** Which tables and later columns the store has; an older store lacks some. */
interface StoreShape extends ExchangeShape {
  readonly events: boolean;
  readonly routes: boolean;
  readonly exchanges: boolean;
  readonly snapshots: boolean;
  /** events.exchange_id and events.correlation_id. */
  readonly eventIds: boolean;
  readonly rollups: boolean;
  readonly logs: boolean;
}

/** An exchange row with its place in the list. */
type ListedExchange = ExchangeRow & { readonly sortKey: string };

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
  const exchange = columns("exchanges");
  const sortKeys: SortKeyShape = {
    events: eventColumns.has("sort_key"),
    logs: columns("logs").has("sort_key"),
    exchanges: exchange.has("sort_key"),
  };
  return {
    events: tables.has("events"),
    routes: tables.has("routes"),
    exchanges: tables.has("exchanges"),
    snapshots: tables.has("exchange_snapshots"),
    eventIds:
      eventColumns.has("exchange_id") && eventColumns.has("correlation_id"),
    exchangeCausation: exchange.has("causation_id"),
    exchangeCaller: CALLER_COLUMNS.every((c) => exchange.has(c)),
    exchangeClient: exchange.has("client_id"),
    exchangeTags: tables.has("exchange_tags"),
    rollups: tables.has("rollups"),
    logs: tables.has("logs"),
    sortKeys,
  };
}

/** Names read one by one; SQLite allows 500 selects in one statement. */
const MAX_NAME_BRANCHES = 100;

/** Events counted to find the ids a time window spans. */
const WINDOW_PROBE = 100_000;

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
    "telemetry.exchanges@2",
    query.routeId,
    typeof query.status === "object"
      ? JSON.stringify(query.status)
      : query.status,
    query.from,
    query.to,
    query.correlationId,
    query.errorCode,
    query.actor,
    query.clientId,
    query.tag,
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
          current.durationMs = Number.isNaN(elapsed)
            ? null
            : Math.max(0, elapsed);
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
