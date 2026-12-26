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
import { pageLimit, parseWithoutSnapshots } from "./query-values.ts";
import {
  likePatternOf,
  matchesSearch,
  parseSearch,
  type SearchTerm,
} from "./record-search.ts";
import { sortKeyEnd, sortKeyOf, type SortKeyShape } from "./sort-key.ts";
import type { TelemetryRecord, TelemetryRecordQuery } from "./record-types.ts";
import {
  betweenSlices,
  READ_BUDGET_MS,
  readRange,
  SliceSize,
} from "./slices.ts";

/**
 * An event name that reports a failure. `route:error:caught` is not one: the
 * route's own handler took it.
 */
const FAILED_EVENT = /:(failed|error)$/;
const FAILED_EVENT_SQL =
  "(event_name LIKE '%:failed' OR event_name LIKE '%:error')";

type RecordKind = TelemetryRecord["kind"];

/** Where the read of one table stands: every row sorting below it is unread. */
type Position = readonly [sortKey: string, id: number];

/** Sorts before every stored row, so nothing is unread. */
const END: Position = ["", 0];

const tableOf = (kind: RecordKind): "logs" | "events" =>
  kind === "log" ? "logs" : "events";

/** The store as a read of its records needs it. */
export interface RecordStore {
  readonly db: SqliteDatabase;
  /** The tables the store has; an older one has no log lines. */
  readonly kinds: readonly RecordKind[];
  /** The event's id column, or the expression that reads it from an old store. */
  readonly eventIdColumn: (id: "exchange" | "correlation") => string;
  readonly sortKeys: SortKeyShape;
  /** Whether the connection was closed while the read let other work run. */
  readonly closed: () => boolean;
}

interface Filter {
  readonly query: TelemetryRecordQuery;
  readonly terms: readonly SearchTerm[];
  /** The time range, `to` exclusive. */
  readonly from: string;
  readonly to: string;
}

/** A matching record and its place in the list. */
interface Found {
  readonly record: TelemetryRecord;
  readonly position: Position;
}

interface StoredRecord extends Omit<
  TelemetryRecord,
  "kind" | "level" | "severityNumber" | "attributes"
> {
  readonly level: LogLevel | null;
  readonly text: string;
  readonly sortKey: string;
}

interface Condition {
  readonly sql: string;
  readonly params: readonly unknown[];
}

/**
 * What a slice scans: the rows of any of these conditions, each answered by
 * an index of its own. A journey is two of them, because no single index
 * orders `exchange = ? OR correlation = ?` in list order.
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
  { query, terms, from, to }: Filter,
): Condition[] {
  const isLog = kind === "log";
  const conditions: Condition[] = [
    { sql: "+timestamp >= ? AND +timestamp < ?", params: [from, to] },
  ];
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
  readonly #found: Found[] = [];
  readonly #edge: (position: Position, rows: number) => Position;
  readonly #scan: (from: Position, below: Position) => StoredRecord[];
  readonly #filter: Filter;
  #position: Position;
  readonly #size = new SliceSize();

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
    const table = tableOf(kind);
    const sortKey = sortKeyOf(table, store.sortKeys[table]);
    const range = `${sortKey} >= ? AND ${sortKey} <= ? AND (${sortKey}, id) < (?, ?)`;
    const newestFirst = "ORDER BY sortKey DESC, id DESC";
    const columns = isLog
      ? `severity_text AS level, body, attributes AS text, route_id AS routeId,
         trace_id AS traceId, span_id AS spanId`
      : `NULL AS level, event_name AS body, details AS text, NULL AS routeId,
         NULL AS traceId, NULL AS spanId`;

    const edge = store.db.prepare(
      `${branches
        .map(
          ({
            sql,
          }) => `SELECT * FROM (SELECT ${sortKey} AS sortKey, id FROM ${table}
         WHERE ${range}${sql} ${newestFirst} LIMIT ?)`,
        )
        .join(" UNION ")} ${newestFirst} LIMIT 1 OFFSET ?`,
    );
    this.#edge = ([below, id], rows) => {
      const row = edge.get(
        ...branches.flatMap(({ params }) => [
          ...[filter.from, below, below, id],
          ...params,
          rows,
        ]),
        rows - 1,
      ) as { sortKey: string; id: number } | null | undefined;
      return row ? [row.sortKey, row.id] : END;
    };
    const scan = store.db.prepare(
      `SELECT ${sortKey} AS sortKey, id, timestamp, context_id AS contextId, ${exchange} AS exchangeId,
         ${correlation} AS correlationId, ${columns}
       FROM ${table}
       WHERE id IN (${branches
         .map(
           ({ sql }) => `SELECT id FROM ${table}
         WHERE ${range} AND (${sortKey}, id) >= (?, ?)${sql}`,
         )
         .join(" UNION ")})${matched.map(({ sql }) => ` AND ${sql}`).join("")}
       ${newestFirst}`,
    );
    this.#scan = (from, [below, id]) =>
      scan.all(
        ...branches.flatMap(({ params }) => [
          from[0] > filter.from ? from[0] : filter.from,
          ...[below, below, id, ...from],
          ...params,
        ]),
        ...matched.flatMap(({ params }) => params),
      ) as StoredRecord[];
  }

  /** The newest place an unread or a held record can be. */
  get head(): Position {
    const next = this.#found[0];
    return next === undefined ? this.#position : next.position;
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
    if (next === undefined) return this.#position;
    const [sortKey, id] = next.position;
    return [sortKey, id + 1];
  }

  take(): TelemetryRecord | undefined {
    return this.#found.shift()?.record;
  }

  /** Scan the next rows and keep the matching ones. */
  readSlice(): void {
    this.#size.run((rows) => this.#read(rows));
  }

  #read(rows: number): void {
    const below = this.#position;
    // The edge is found first and the scan bounded by it, so a row written
    // between the two statements cannot fall outside both slices.
    const edge = this.#edge(below, rows);
    for (const { sortKey, ...row } of this.#scan(edge, below)) {
      const record = recordOf(this.kind, row);
      const { routeId } = this.#filter.query;
      if (routeId !== undefined && record.routeId !== routeId) continue;
      if (matchesSearch(record, this.#filter.terms)) {
        this.#found.push({ record, position: [sortKey, row.id] });
      }
    }
    this.#position = edge;
  }
}

function recordOf(
  kind: RecordKind,
  row: Omit<StoredRecord, "sortKey">,
): TelemetryRecord {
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

/**
 * Whether `a` comes before `b` in the list: newer, else a log line before an
 * event. Only rows without a sort key of their own can stand level.
 */
function precedes(a: RecordSource, b: RecordSource): boolean {
  const [newer, older] = [a.head[0], b.head[0]];
  return newer === older ? a.kind === "log" : newer > older;
}

/**
 * Read a page of log lines and events merged in the order they happened.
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
  const start = startOf(store, query, scope);
  const filter: Filter = { query, terms, from: start.from, to: start.to };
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
    await betweenSlices();
    stop = store.closed() || performance.now() > deadline;
  }
  if (sources.every((source) => source.done)) return { items };
  const resumeAt = (kind: RecordKind): Position =>
    sources.find((source) => source.kind === kind)?.resumeAt ?? END;
  const key = [start.from, start.to, ...resumeAt("log"), ...resumeAt("event")];
  return { items, next: encodeCursor(JSON.stringify(key), scope) };
}

/** The result set a record cursor pages. */
function recordScope(query: TelemetryRecordQuery): CursorScope {
  return cursorScope(
    "telemetry.records@2",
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

/** Where a read begins in each table, and its time range. */
type Start = Readonly<Record<RecordKind, Position>> &
  Pick<Filter, "from" | "to">;

/**
 * A cursor carries the first page's range, so a default range does not move while its pages are read.
 *
 * @throws RC5059 when the cursor is malformed or from another query
 */
function startOf(
  { db, kinds, sortKeys }: RecordStore,
  query: TelemetryRecordQuery,
  scope: CursorScope,
): Start {
  if (query.cursor === undefined) {
    const range = readRange(
      query,
      query.exchangeId !== undefined || query.correlationId !== undefined,
    );
    const end = (kind: RecordKind): Position => {
      if (!kinds.includes(kind)) return END;
      const table = tableOf(kind);
      return [sortKeyEnd(db, table, sortKeys[table], range), 0];
    };
    return { ...range, log: end("log"), event: end("event") };
  }
  let key: unknown;
  try {
    key = JSON.parse(decodeCursor(query.cursor, scope));
  } catch (error: unknown) {
    if (error instanceof SyntaxError) malformedCursor();
    throw error;
  }
  if (!Array.isArray(key) || key.length !== 6) malformedCursor();
  const [from, to, logKey, logId, eventKey, eventId] = key as unknown[];
  if (
    typeof from !== "string" ||
    typeof to !== "string" ||
    typeof logKey !== "string" ||
    typeof eventKey !== "string" ||
    !Number.isInteger(logId) ||
    !Number.isInteger(eventId)
  ) {
    malformedCursor();
  }
  const position = (sortKey: string, id: number): Position =>
    sortKey === "" ? END : [sortKey, id];
  return {
    from,
    to,
    log: position(logKey, logId as number),
    event: position(eventKey, eventId as number),
  };
}
