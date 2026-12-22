import { rcError } from "../error.ts";
import { LOG_LEVELS, type LogLevel } from "../logger.ts";
import type { SqliteDatabase } from "../shared/sqlite/types.ts";
import {
  cursorScope,
  decodeCursor,
  encodeCursor,
  malformedCursor,
  type CursorScope,
} from "../plugins/ops/pagination.ts";
import { SEVERITY_NUMBERS } from "./log-sink.ts";
import { DAY_MS } from "./meter.ts";
import { isoTime, pageLimit, parseWithoutSnapshots } from "./query-values.ts";
import {
  likePatternOf,
  matchesSearch,
  parseSearch,
  type SearchTerm,
} from "./record-search.ts";
import type { TelemetryRecord, TelemetryRecordQuery } from "./record-types.ts";

const DEFAULT_RANGE_MS = DAY_MS;

/** How long one read searches before it answers with what it has. */
const READ_BUDGET_MS = 1_000;

/**
 * Rows one slice scans, adjusted between these to stay near the target time.
 * It starts at the minimum, since the size of the rows is not known yet.
 */
const MIN_SLICE_ROWS = 100;
const MAX_SLICE_ROWS = 10_000;
const SLICE_TARGET_MS = 10;

/**
 * An event name that reports a failure. `route:error:caught` is not one: the
 * route's own handler took it.
 */
const FAILED_EVENT = /:(failed|error)$/;
const FAILED_EVENT_SQL =
  "(event_name LIKE '%:failed' OR event_name LIKE '%:error')";

type RecordKind = TelemetryRecord["kind"];

/** Where the read of one table stands: every row sorting below it is unread. */
type Position = readonly [timestamp: string, id: number];

/** Sorts before every stored row, so nothing is unread. */
const END: Position = ["", 0];

/** The store as a read of its records needs it. */
export interface RecordStore {
  readonly db: SqliteDatabase;
  /** The tables the store has; an older one has no log lines. */
  readonly kinds: readonly RecordKind[];
  /** The event's id column, or the expression that reads it from an old store. */
  readonly eventIdColumn: (id: "exchange" | "correlation") => string;
  /** Whether the connection was closed while the read let other work run. */
  readonly closed: () => boolean;
}

interface Filter {
  readonly query: TelemetryRecordQuery;
  readonly terms: readonly SearchTerm[];
  readonly from: string;
}

interface StoredRecord extends Omit<
  TelemetryRecord,
  "kind" | "level" | "severityNumber" | "attributes"
> {
  readonly level: LogLevel | null;
  readonly text: string;
}

interface Condition {
  readonly sql: string;
  readonly params: readonly unknown[];
}

/**
 * What a slice scans: the rows of any of these conditions, each answered by
 * an index of its own. A journey is two of them, because no single index
 * orders `exchange = ? OR correlation = ?` by time.
 */
function scanBranches(
  { query }: Filter,
  exchange: string,
  correlation: string,
): Condition[] {
  const { exchangeId, correlationId } = query;
  const ofExchange: Condition = {
    sql: exchangeId === undefined ? "" : ` AND ${exchange} = ?`,
    params: exchangeId === undefined ? [] : [exchangeId],
  };
  if (correlationId === undefined) return [ofExchange];
  return [exchange, correlation].map((column) => ({
    sql: ` AND ${column} = ?${ofExchange.sql}`,
    params: [correlationId, ...ofExchange.params],
  }));
}

/**
 * The conditions checked on each scanned row before it is parsed. They may
 * let through a row that does not match, never leave out one that does.
 */
function rowConditions(
  kind: RecordKind,
  { query, terms }: Filter,
): Condition[] {
  const isLog = kind === "log";
  const conditions: Condition[] = [];
  if (query.level !== undefined) {
    const lowest = SEVERITY_NUMBERS[query.level];
    if (isLog) {
      conditions.push({ sql: "severity_number >= ?", params: [lowest] });
    } else if (lowest > SEVERITY_NUMBERS.error) {
      conditions.push({ sql: "0", params: [] });
    } else if (lowest > SEVERITY_NUMBERS.info) {
      conditions.push({ sql: FAILED_EVENT_SQL, params: [] });
    }
  }
  if (query.routeId !== undefined) {
    conditions.push(
      isLog
        ? { sql: "route_id = ?", params: [query.routeId] }
        : {
            sql: "instr(details, ?) > 0",
            params: [JSON.stringify(query.routeId)],
          },
    );
  }
  const [body, text] = isLog
    ? ["body", "attributes"]
    : ["event_name", "details"];
  for (const term of terms) {
    const like = likePatternOf(term);
    if (like === undefined) continue;
    conditions.push(
      term.kind === "text"
        ? {
            sql: `(${text} LIKE ? ESCAPE '|' OR ${body} LIKE ? ESCAPE '|')`,
            params: [like, like],
          }
        : { sql: `${text} LIKE ? ESCAPE '|'`, params: [like] },
    );
  }
  return conditions;
}

/**
 * One table of the merged list, newest first, read a slice at a time. A
 * slice is bounded by the rows it scans rather than the rows it finds,
 * because a running statement cannot be stopped.
 */
class RecordSource {
  /** Matching records read and not yet handed out. */
  readonly #found: TelemetryRecord[] = [];
  readonly #edge: (position: Position, rows: number) => Position;
  readonly #scan: (from: Position, below: Position) => StoredRecord[];
  readonly #filter: Filter;
  #position: Position;
  #sliceRows = MIN_SLICE_ROWS;

  constructor(
    store: RecordStore,
    readonly kind: RecordKind,
    filter: Filter,
    position: Position,
  ) {
    this.#filter = filter;
    this.#position = position;
    const isLog = kind === "log";
    const exchange = isLog ? "exchange_id" : store.eventIdColumn("exchange");
    const correlation = isLog
      ? "correlation_id"
      : store.eventIdColumn("correlation");
    const branches = scanBranches(filter, exchange, correlation);
    const matched = rowConditions(kind, filter);
    const table = isLog ? "logs" : "events";
    const range =
      "timestamp >= ? AND timestamp <= ? AND (timestamp, id) < (?, ?)";
    const newestFirst = "ORDER BY timestamp DESC, id DESC";
    const columns = isLog
      ? `severity_text AS level, body, attributes AS text, route_id AS routeId,
         trace_id AS traceId, span_id AS spanId`
      : `NULL AS level, event_name AS body, details AS text, NULL AS routeId,
         NULL AS traceId, NULL AS spanId`;

    const edge = store.db.prepare(
      `${branches
        .map(
          ({ sql }) => `SELECT * FROM (SELECT timestamp, id FROM ${table}
         WHERE ${range}${sql} ${newestFirst} LIMIT ?)`,
        )
        .join(" UNION ")} ${newestFirst} LIMIT 1 OFFSET ?`,
    );
    this.#edge = ([timestamp, id], rows) => {
      const row = edge.get(
        ...branches.flatMap(({ params }) => [
          ...[filter.from, timestamp, timestamp, id],
          ...params,
          rows,
        ]),
        rows - 1,
      ) as { timestamp: string; id: number } | null | undefined;
      return row ? [row.timestamp, row.id] : END;
    };
    const scan = store.db.prepare(
      `SELECT id, timestamp, context_id AS contextId, ${exchange} AS exchangeId,
         ${correlation} AS correlationId, ${columns}
       FROM ${table}
       WHERE id IN (${branches
         .map(
           ({ sql }) => `SELECT id FROM ${table}
         WHERE ${range} AND (timestamp, id) >= (?, ?)${sql}`,
         )
         .join(" UNION ")})${matched.map(({ sql }) => ` AND ${sql}`).join("")}
       ${newestFirst}`,
    );
    this.#scan = (from, [timestamp, id]) =>
      scan.all(
        ...branches.flatMap(({ params }) => [
          from[0] > filter.from ? from[0] : filter.from,
          ...[timestamp, timestamp, id, ...from],
          ...params,
        ]),
        ...matched.flatMap(({ params }) => params),
      ) as StoredRecord[];
  }

  /** The newest place an unread or a held record can be. */
  get head(): Position {
    const next = this.#found[0];
    return next === undefined ? this.#position : [next.timestamp, next.id];
  }

  /** Whether the newest record is known, or there is none left. */
  get ready(): boolean {
    return this.#found.length > 0 || this.done;
  }

  get done(): boolean {
    return this.#found.length === 0 && this.#position === END;
  }

  /** Where a later read continues without missing a held record. */
  get resumeAt(): Position {
    const next = this.#found[0];
    return next === undefined ? this.#position : [next.timestamp, next.id + 1];
  }

  take(): TelemetryRecord | undefined {
    return this.#found.shift();
  }

  /** Scan the next rows and keep the matching ones. */
  readSlice(): void {
    const started = performance.now();
    const below = this.#position;
    // The edge is found first and the scan bounded by it, so a row written
    // between the two statements cannot fall outside both slices.
    const edge = this.#edge(below, this.#sliceRows);
    for (const row of this.#scan(edge, below)) {
      const record = recordOf(this.kind, row);
      const { routeId } = this.#filter.query;
      if (routeId !== undefined && record.routeId !== routeId) continue;
      if (matchesSearch(record, this.#filter.terms)) this.#found.push(record);
    }
    this.#position = edge;
    const factor = SLICE_TARGET_MS / Math.max(performance.now() - started, 0.1);
    this.#sliceRows = Math.trunc(
      Math.min(
        MAX_SLICE_ROWS,
        Math.max(MIN_SLICE_ROWS, this.#sliceRows * Math.min(factor, 4)),
      ),
    );
  }
}

function recordOf(kind: RecordKind, row: StoredRecord): TelemetryRecord {
  const { level: stored, text, ...rest } = row;
  const attributes = attributesOf(text);
  const level: LogLevel =
    stored ?? (FAILED_EVENT.test(row.body) ? "error" : "info");
  return {
    kind,
    ...rest,
    level,
    severityNumber: SEVERITY_NUMBERS[level],
    routeId: kind === "log" ? row.routeId : routeOf(attributes),
    attributes,
  };
}

/**
 * Stored JSON without its `_snapshot` payloads, at every level. Text that is
 * not a JSON object is left out: what it holds cannot be told apart.
 */
function attributesOf(text: string): Record<string, unknown> {
  try {
    const parsed = parseWithoutSnapshots(text);
    return parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** The route an event is about: `routeId`, or the `route` a lifecycle event names. */
function routeOf(details: Record<string, unknown>): string | null {
  const { routeId, route } = details;
  if (typeof routeId === "string") return routeId;
  const named = (route as { routeId?: unknown } | null | undefined)?.routeId;
  return typeof named === "string" ? named : null;
}

/** Whether `a` comes before `b` in the list: newer, else a log line before an event. */
function precedes(a: RecordSource, b: RecordSource): boolean {
  const [newer, older] = [a.head[0], b.head[0]];
  return newer === older ? a.kind === "log" : newer > older;
}

/**
 * Read a page of log lines and events merged by time.
 *
 * @throws RC5059 when the search or the cursor is not valid
 * @throws RC5003 when a time or the level is not valid
 * @internal
 */
export async function readRecords(
  store: RecordStore,
  query: TelemetryRecordQuery,
  budgetMs = READ_BUDGET_MS,
): Promise<{ items: TelemetryRecord[]; next?: string }> {
  const limit = pageLimit(query.limit);
  if (
    query.level !== undefined &&
    !(LOG_LEVELS as readonly unknown[]).includes(query.level)
  ) {
    throw rcError("RC5003", undefined, {
      message: `Telemetry filter "level": "${String(query.level)}" is not one of ${LOG_LEVELS.join(", ")}.`,
    });
  }
  const terms = parseSearch(query.search ?? "");
  const scope = recordScope(query);
  const start = startOf(query, scope);
  const filter: Filter = { query, terms, from: start.from };
  const sources = store.kinds
    .filter((kind) => query.kind === undefined || query.kind === kind)
    .map((kind) => new RecordSource(store, kind, filter, start[kind]));

  const deadline = performance.now() + budgetMs;
  const items: TelemetryRecord[] = [];
  let stop = false;
  while (items.length < limit) {
    const open = sources.filter((source) => !source.done);
    if (open.length === 0) return { items };
    const next = open.reduce((a, b) => (precedes(b, a) ? b : a));
    if (next.ready) {
      items.push(next.take()!);
      continue;
    }
    // Asked only here, so a slice that used up the time still hands out what
    // it found and every page moves on.
    if (stop) break;
    next.readSlice();
    await new Promise((resolve) => setImmediate(resolve));
    stop = store.closed() || performance.now() > deadline;
  }
  if (sources.every((source) => source.done)) return { items };
  const resumeAt = (kind: RecordKind): Position =>
    sources.find((source) => source.kind === kind)?.resumeAt ?? END;
  const key = [start.from, ...resumeAt("log"), ...resumeAt("event")];
  return { items, next: encodeCursor(JSON.stringify(key), scope) };
}

/** The result set a record cursor pages. */
function recordScope(query: TelemetryRecordQuery): CursorScope {
  return cursorScope(
    "telemetry.records",
    query.search,
    query.kind,
    query.level,
    query.routeId,
    query.exchangeId,
    query.correlationId,
    query.from,
    query.to,
  );
}

/** Where a read begins in each table, and the oldest time it goes back to. */
type Start = Readonly<Record<RecordKind, Position>> & { readonly from: string };

/**
 * A cursor carries the start of the first page's range, so a default range
 * does not move while its pages are read.
 *
 * @throws RC5059 when the cursor is malformed or from another query
 */
function startOf(query: TelemetryRecordQuery, scope: CursorScope): Start {
  if (query.cursor === undefined) {
    const to =
      query.to === undefined
        ? new Date(Date.now() + 1).toISOString()
        : isoTime(query.to, "to");
    const named =
      query.exchangeId !== undefined || query.correlationId !== undefined;
    const from =
      query.from !== undefined
        ? isoTime(query.from, "from")
        : named
          ? ""
          : new Date(Date.parse(to) - DEFAULT_RANGE_MS).toISOString();
    return { from, log: [to, 0], event: [to, 0] };
  }
  let key: unknown;
  try {
    key = JSON.parse(decodeCursor(query.cursor, scope));
  } catch (error: unknown) {
    if (error instanceof SyntaxError) malformedCursor();
    throw error;
  }
  if (!Array.isArray(key) || key.length !== 5) malformedCursor();
  const [from, logTime, logId, eventTime, eventId] = key as unknown[];
  if (
    typeof from !== "string" ||
    typeof logTime !== "string" ||
    typeof eventTime !== "string" ||
    !Number.isInteger(logId) ||
    !Number.isInteger(eventId)
  ) {
    malformedCursor();
  }
  const position = (timestamp: string, id: number): Position =>
    timestamp === "" ? END : [timestamp, id];
  return {
    from,
    log: position(logTime, logId as number),
    event: position(eventTime, eventId as number),
  };
}
