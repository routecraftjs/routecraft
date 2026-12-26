import {
  cursorScope,
  decodeCursor,
  encodeCursor,
  malformedCursor,
  type CursorScope,
} from "../plugins/ops/pagination.ts";
import {
  exchangeColumns,
  oneOf,
  toExchangeRecord,
  type ExchangeRow,
  type ExchangeStore,
} from "./exchange-rows.ts";
import type { TelemetryExchangeRecord } from "./exchange-types.ts";
import {
  TELEMETRY_JOURNEY_STATUSES,
  type TelemetryJourney,
  type TelemetryJourneyDetail,
  type TelemetryJourneyExchange,
  type TelemetryJourneyExchangeStatus,
  type TelemetryJourneyQuery,
  type TelemetryJourneyRoute,
  type TelemetryJourneyStatus,
} from "./journey-types.ts";
import { sortKeyEnd, sortKeyOf } from "./sort-key.ts";
import type { TelemetryPage } from "./page.ts";
import { pageLimit } from "./query-values.ts";
import {
  betweenSlices,
  READ_BUDGET_MS,
  readerClosed,
  readRange,
  SLICE_TARGET_MS,
  SliceSize,
} from "./slices.ts";

/** Candidate rows read at once: two short columns and an id each. */
const SCAN_ROWS = 1_000;

/** The store as a read of its journeys needs it. */
export interface JourneyStore extends ExchangeStore {
  /**
   * Whether a context is running; undefined when this process cannot tell,
   * so an unfinished run is taken to be alive.
   */
  readonly isLive: ((contextId: string) => boolean) | undefined;
  /** Whether the connection was closed while the read let other work run. */
  readonly closed: () => boolean;
}

/** An exchange row by its sort key: newest first, `row` breaking a tie. */
interface Candidate {
  readonly at: string;
  readonly row: number;
  readonly correlationId: string;
}

type Position = Pick<Candidate, "at" | "row">;

/** Lets other work run once a read has held the event loop for its share. */
class Turn {
  #started = performance.now();

  async yieldWhenDue(): Promise<void> {
    if (performance.now() - this.#started < SLICE_TARGET_MS) return;
    await betweenSlices();
    this.#started = performance.now();
  }
}

/** One exchange, folded from every row recorded under its id. */
interface Folded {
  readonly first: TelemetryExchangeRecord;
  readonly latest: TelemetryExchangeRecord;
}

interface LoadedJourney {
  readonly summary: TelemetryJourney;
  /** Oldest first. */
  readonly exchanges: readonly TelemetryJourneyExchange[];
}

async function loadJourney(
  store: JourneyStore,
  correlationId: string,
  turn: Turn,
): Promise<LoadedJourney | "closed" | null> {
  const sortKey = sortKeyOf("exchanges", store.shape.sortKeys.exchanges);
  const rows = store.db.prepare(
    `SELECT rowid AS row, ${sortKey} AS at, ${exchangeColumns(store.shape)} FROM exchanges
     WHERE correlation_id = ? AND ${sortKey} >= ? AND (${sortKey}, rowid) > (?, ?)
     ORDER BY ${sortKey}, rowid LIMIT ?`,
  );
  const folded = new Map<string, Folded>();
  const size = new SliceSize();
  let after: Position = { at: "", row: 0 };
  for (;;) {
    const asked = size.rows;
    const slice = size.run(
      (limit) =>
        rows.all(correlationId, after.at, after.at, after.row, limit) as Array<
          ExchangeRow & Position
        >,
    );
    for (const { at, row, ...columns } of slice) {
      const record = toExchangeRecord(columns);
      const { first, latest } = folded.get(record.id) ?? {
        first: record,
        latest: record,
      };
      folded.set(record.id, {
        first: isLaterRun(record, first) ? first : record,
        latest: isLaterRun(record, latest) ? record : latest,
      });
      after = { at, row };
    }
    if (slice.length < asked) break;
    await turn.yieldWhenDue();
    if (store.closed()) return "closed";
  }
  if (folded.size === 0) return null;
  const exchanges = [...folded.values()].map((exchange) =>
    combined(exchange, store.isLive),
  );
  return { summary: summarize(correlationId, exchanges), exchanges };
}

function combined(
  { first, latest }: Folded,
  isLive: JourneyStore["isLive"],
): TelemetryJourneyExchange {
  // `resumed` as the last word is a continuation that has not ended yet.
  const unfinished = latest.status === "started" || latest.status === "resumed";
  const interrupted =
    unfinished && isLive !== undefined && !isLive(latest.contextId);
  return {
    ...latest,
    startedAt: first.startedAt,
    causationId: first.causationId,
    principal: latest.principal ?? first.principal,
    deferralId: latest.deferralId ?? first.deferralId,
    tags: latest.tags.length > 0 ? latest.tags : first.tags,
    status: interrupted ? "interrupted" : latest.status,
  };
}

const RUNNING: ReadonlySet<TelemetryJourneyExchangeStatus> = new Set([
  "started",
  "resumed",
  "deferred",
]);

/**
 * Whether `row` is of a later run than `held`, where one exchange has a row
 * in each context it ran in. What the rows say comes first: a parked or
 * resumed run came before the one that ended, and a resumed one before any
 * other. Then their times decide, not their places in a list, which the
 * latest time a context had seen can move.
 */
export function isLaterRun(
  row: Pick<TelemetryExchangeRecord, "status" | "startedAt">,
  held: Pick<TelemetryExchangeRecord, "status" | "startedAt">,
): boolean {
  const stage = stageOf(row) - stageOf(held);
  return stage === 0 ? row.startedAt >= held.startedAt : stage > 0;
}

function stageOf({ status }: Pick<TelemetryExchangeRecord, "status">): number {
  if (status === "resumed") return 0;
  return RUNNING.has(status) ? 1 : 2;
}

const FAILED: ReadonlySet<TelemetryJourneyExchangeStatus> = new Set([
  "failed",
  "refused",
  "denied",
  "expired",
]);

/** One journey from its exchanges, oldest first and at least one. */
function summarize(
  correlationId: string,
  exchanges: readonly TelemetryJourneyExchange[],
): TelemetryJourney {
  const ids = new Set(exchanges.map((exchange) => exchange.id));
  const root =
    exchanges.find(
      ({ causationId }) => causationId === null || !ids.has(causationId),
    ) ?? exchanges[0]!;
  const running = exchanges.some(({ status }) => RUNNING.has(status));
  const routes = new Map<
    string,
    TelemetryJourneyRoute & {
      statuses: Partial<Record<TelemetryJourneyExchangeStatus, number>>;
    }
  >();
  let endedAt: string | null = null;
  let failedCount = 0;
  for (const { routeId, status, startedAt, completedAt } of exchanges) {
    let route = routes.get(routeId);
    if (route === undefined) {
      route = { routeId, startedAt, statuses: {} };
      routes.set(routeId, route);
    }
    route.statuses[status] = (route.statuses[status] ?? 0) + 1;
    if (FAILED.has(status)) failedCount += 1;
    if (completedAt !== null && (endedAt === null || completedAt > endedAt)) {
      endedAt = completedAt;
    }
  }
  return {
    correlationId,
    status: running ? "running" : endOf(root.status),
    root,
    exchangeCount: exchanges.length,
    failedCount,
    startedAt: exchanges[0]!.startedAt,
    endedAt: running ? null : endedAt,
    parked: exchanges.some(({ deferralId }) => deferralId !== null),
    routes: [...routes.values()],
  };
}

/** What a finished root makes of its journey. */
function endOf(root: TelemetryJourneyExchangeStatus): TelemetryJourneyStatus {
  if (root === "completed" || root === "dropped") return root;
  return FAILED.has(root) ? "failed" : "interrupted";
}

/**
 * Read one journey whole.
 *
 * @throws RC5010 when the reader is closed before the journey is read
 * @internal
 */
export async function readJourney(
  store: JourneyStore,
  correlationId: string,
): Promise<TelemetryJourneyDetail | null> {
  const journey = await loadJourney(store, correlationId, new Turn());
  if (journey === "closed") throw readerClosed();
  return journey && { ...journey.summary, exchanges: journey.exchanges };
}

/**
 * Read a page of journeys by their newest exchange in the range. The scan
 * walks exchanges and shows a journey at the first of its rows it meets, read
 * whole through its own index, so a journey is never cut at a slice.
 *
 * @throws RC5059 when the cursor is not valid
 * @throws RC5003 when a time or a status is not valid
 * @internal
 */
export async function readJourneys(
  store: JourneyStore,
  query: TelemetryJourneyQuery,
  budgetMs = READ_BUDGET_MS,
): Promise<TelemetryPage<TelemetryJourney>> {
  const limit = pageLimit(query.limit);
  const statuses =
    query.status === undefined
      ? undefined
      : oneOf("status", query.status, TELEMETRY_JOURNEY_STATUSES);
  const scope = journeyScope(query);
  const start = startOf(store, query, scope);
  const next = candidates(store, query.correlationIds, start);
  const sortKey = sortKeyOf("exchanges", store.shape.sortKeys.exchanges);
  const newer = store.db.prepare(
    `SELECT 1 FROM exchanges
     WHERE correlation_id = ? AND ${sortKey} >= ?
       AND (${sortKey}, rowid) > (?, ?)
       AND +started_at < ? AND +started_at >= ? AND +rowid <= ? LIMIT 1`,
  );

  const turn = new Turn();
  const deadline = performance.now() + budgetMs;
  const met = new Set<string>();
  const items: TelemetryJourney[] = [];
  let position = start.position;
  for (;;) {
    const page = next(position);
    if (page.length === 0) return { items };
    for (const { correlationId, ...at } of page) {
      if (items.length === limit) return { items, next: cursorAt(position) };
      const before = position;
      position = at;
      // A row newer than this one put the journey on an earlier page.
      if (
        !met.has(correlationId) &&
        !newer.get(
          ...[correlationId, at.at, at.at, at.row],
          ...[start.to, start.from, start.lastRow],
        )
      ) {
        const journey = await loadJourney(store, correlationId, turn);
        if (journey === "closed") return { items, next: cursorAt(before) };
        if (
          journey !== null &&
          (statuses === undefined || statuses.includes(journey.summary.status))
        ) {
          items.push(journey.summary);
        }
      }
      met.add(correlationId);
      await turn.yieldWhenDue();
      if (store.closed() || performance.now() > deadline) {
        return { items, next: cursorAt(position) };
      }
    }
  }

  function cursorAt({ at, row }: Position): string {
    return encodeCursor(
      JSON.stringify([start.from, start.to, start.lastRow, at, row]),
      scope,
    );
  }
}

/** Reads the exchanges below a position, newest first; empty at the end of the range. */
function candidates(
  { db, shape }: JourneyStore,
  correlationIds: readonly string[] | undefined,
  { from, to, lastRow }: Start,
): (below: Position) => readonly Candidate[] {
  const sortKey = sortKeyOf("exchanges", shape.sortKeys.exchanges);
  if (correlationIds !== undefined) {
    const newest = db.prepare(
      `SELECT ${sortKey} AS at, rowid AS row, correlation_id AS correlationId
       FROM exchanges WHERE rowid IN (
         SELECT (SELECT rowid FROM exchanges
                 WHERE correlation_id = value AND +started_at >= ? AND +started_at < ?
                   AND +rowid <= ?
                 ORDER BY ${sortKey} DESC, rowid DESC LIMIT 1)
         FROM json_each(?))
         AND (${sortKey}, rowid) < (?, ?)
       ORDER BY ${sortKey} DESC, rowid DESC LIMIT ${SCAN_ROWS}`,
    );
    const ids = JSON.stringify(correlationIds);
    return ({ at, row }) =>
      newest.all(from, to, lastRow, ids, at, row) as Candidate[];
  }
  const rows = db.prepare(
    `SELECT ${sortKey} AS at, rowid AS row, correlation_id AS correlationId
     FROM exchanges
     WHERE ${sortKey} >= ? AND ${sortKey} <= ? AND (${sortKey}, rowid) < (?, ?)
       AND +started_at >= ? AND +started_at < ? AND +rowid <= ?
     ORDER BY ${sortKey} DESC, rowid DESC LIMIT ${SCAN_ROWS}`,
  );
  return ({ at, row }) =>
    rows.all(from, at, at, row, from, to, lastRow) as Candidate[];
}

/** The result set a journey cursor pages. */
function journeyScope(query: TelemetryJourneyQuery): CursorScope {
  return cursorScope(
    "telemetry.journeys@2",
    query.status === undefined ? undefined : JSON.stringify(query.status),
    query.from,
    query.to,
    query.correlationIds === undefined
      ? undefined
      : JSON.stringify(query.correlationIds),
  );
}

/** The range of a read and where in it to go on. */
interface Start {
  readonly from: string;
  readonly to: string;
  /**
   * The last row there was at the first page. A row written since can belong
   * anywhere in the list, and would hide its journey from the pages to come.
   */
  readonly lastRow: number;
  readonly position: Position;
}

/**
 * A cursor carries the first page's range, so a journey that moves on while
 * its list is paged keeps its place.
 *
 * @throws RC5059 when the cursor is malformed or from another query
 */
function startOf(
  { db, shape }: JourneyStore,
  query: TelemetryJourneyQuery,
  scope: CursorScope,
): Start {
  if (query.cursor === undefined) {
    const range = readRange(query, query.correlationIds !== undefined);
    const at = sortKeyEnd(db, "exchanges", shape.sortKeys.exchanges, range);
    const { lastRow } = db
      .prepare("SELECT COALESCE(MAX(rowid), 0) AS lastRow FROM exchanges")
      .get() as { lastRow: number };
    return { ...range, lastRow, position: { at, row: 0 } };
  }
  let key: unknown;
  try {
    key = JSON.parse(decodeCursor(query.cursor, scope));
  } catch (error: unknown) {
    if (error instanceof SyntaxError) malformedCursor();
    throw error;
  }
  if (!Array.isArray(key) || key.length !== 5) malformedCursor();
  const [from, to, lastRow, at, row] = key as unknown[];
  if (
    typeof from !== "string" ||
    typeof to !== "string" ||
    typeof at !== "string" ||
    !Number.isInteger(lastRow) ||
    !Number.isInteger(row)
  ) {
    malformedCursor();
  }
  return {
    from,
    to,
    lastRow: lastRow as number,
    position: { at, row: row as number },
  };
}
