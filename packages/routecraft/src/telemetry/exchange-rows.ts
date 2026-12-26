import { rcError } from "../error.ts";
import type { SqliteDatabase } from "../shared/sqlite/types.ts";
import {
  TELEMETRY_EXCHANGE_STATUSES,
  type TelemetryExchangeCount,
  type TelemetryExchangeFilter,
  type TelemetryExchangeGroup,
  type TelemetryExchangeRecord,
} from "./exchange-types.ts";
import { isoTime } from "./query-values.ts";
import { sortKeyEnd, sortKeyOf, type SortKeyShape } from "./sort-key.ts";
import { betweenSlices, readerClosed, readRange, SliceSize } from "./slices.ts";

/** Which later columns and tables the store's exchanges have; an older store lacks some. */
export interface ExchangeShape {
  readonly exchangeCausation: boolean;
  /** The caller, deferral and failure columns. */
  readonly exchangeCaller: boolean;
  readonly exchangeClient: boolean;
  readonly exchangeTags: boolean;
  readonly sortKeys: SortKeyShape;
}

/** The store as a read of its exchanges needs it. */
export interface ExchangeStore {
  readonly db: SqliteDatabase;
  readonly shape: ExchangeShape;
}

/** An exchange row as SQL returns it, before the caller is nested. */
export interface ExchangeRow extends Omit<
  TelemetryExchangeRecord,
  "principal" | "tags"
> {
  readonly principalSubject: string | null;
  readonly principalIssuer: string | null;
  readonly actorSubject: string | null;
  readonly clientId: string | null;
  /** A JSON array. */
  readonly tags: string;
}

/** The select list that reads an {@link ExchangeRow}. */
export function exchangeColumns(shape: ExchangeShape): string {
  return `id, route_id AS routeId, context_id AS contextId,
    correlation_id AS correlationId,
    ${shape.exchangeCausation ? "causation_id" : "NULL"} AS causationId,
    status, started_at AS startedAt, completed_at AS completedAt,
    duration_ms AS durationMs, error,
    ${
      shape.exchangeCaller
        ? `principal_subject AS principalSubject, principal_issuer AS principalIssuer,
           actor_subject AS actorSubject, deferral_id AS deferralId,
           error_code AS errorCode, error_step AS errorStep,
           error_attempt AS errorAttempt`
        : `NULL AS principalSubject, NULL AS principalIssuer, NULL AS actorSubject,
           NULL AS deferralId, NULL AS errorCode, NULL AS errorStep,
           NULL AS errorAttempt`
    },
    ${shape.exchangeClient ? "client_id" : "NULL"} AS clientId,
    ${
      shape.exchangeTags
        ? `(SELECT json_group_array(tag) FROM (SELECT tag FROM exchange_tags
             WHERE exchange_id = exchanges.id AND context_id = exchanges.context_id
             ORDER BY position))`
        : "'[]'"
    } AS tags`;
}

export function toExchangeRecord(row: ExchangeRow): TelemetryExchangeRecord {
  const {
    principalSubject,
    principalIssuer,
    actorSubject,
    clientId,
    tags,
    ...rest
  } = row;
  return {
    ...rest,
    principal:
      principalSubject === null
        ? null
        : {
            subject: principalSubject,
            issuer: principalIssuer,
            actor: actorSubject,
            clientId,
          },
    tags: JSON.parse(tags) as string[],
  };
}

/**
 * The filters an index serves, usually the fewest matches first. The first
 * one a read has leads: it alone may pick the index, and every other column
 * is kept off its own with a unary `+`. Without statistics SQLite cannot tell
 * two such indexes apart, and can walk every completed run to find one journey.
 * A tag comes late because its index holds no time: all its runs are read.
 * A route and a principal lead together, through the index on both.
 */
const LEADS = [
  "ids",
  "correlationId",
  "errorCode",
  "routeId",
  "principal",
  "actor",
  "clientId",
  "tag",
  "status",
] as const satisfies ReadonlyArray<keyof TelemetryExchangeFilter>;

type ExchangeLead = (typeof LEADS)[number];

/**
 * The leads of a count: ids and a correlation id are read without slices, and
 * the route's index holds the time. With any other filter the time range leads.
 */
const SLICE_LEADS: ReadonlySet<ExchangeLead> = new Set<ExchangeLead>([
  "ids",
  "correlationId",
  "routeId",
]);

/** Conditions joined with AND, and the values they bind. */
export interface ExchangeWhere {
  /** The filter whose index the read uses; undefined when the time range leads. */
  readonly lead: ExchangeLead | undefined;
  readonly where: readonly string[];
  readonly params: readonly unknown[];
}

/**
 * A filter as SQL conditions; undefined when nothing can match, because the
 * list of ids or states is empty or the store predates the column.
 *
 * A `tag` is looked up as the set of exchanges that carry it, which suits one
 * statement over the whole table. With `sliced` it is looked up for each row,
 * for a statement that is already bound to a slice of time.
 *
 * The time range is left out; see {@link startedWithin}.
 *
 * @throws RC5003 when a state is not valid
 */
export function exchangeWhere(
  filter: Omit<TelemetryExchangeFilter, "from" | "to">,
  shape: ExchangeShape,
  sliced = false,
): ExchangeWhere | undefined {
  const lead = LEADS.find(
    (key) => filter[key] !== undefined && (!sliced || SLICE_LEADS.has(key)),
  );
  const column = (key: ExchangeLead, name: string): string =>
    key === lead || (key === "principal" && lead === "routeId")
      ? name
      : `+${name}`;
  const where: string[] = [];
  const params: unknown[] = [];
  let possible = true;
  const add = (sql: string, ...values: unknown[]): void => {
    where.push(sql);
    params.push(...values);
  };
  const addIf = (stored: boolean, sql: string, value: unknown): void => {
    if (stored) add(sql, value);
    else possible = false;
  };
  if (filter.routeId !== undefined) {
    add(`${column("routeId", "route_id")} = ?`, filter.routeId);
  }
  if (filter.status !== undefined) {
    const statuses = oneOf(
      "status",
      filter.status,
      TELEMETRY_EXCHANGE_STATUSES,
    );
    if (statuses.length === 0) possible = false;
    add(
      `${column("status", "status")} IN (${statuses.map(() => "?").join(", ")})`,
      ...statuses,
    );
  }
  if (filter.correlationId !== undefined) {
    add(
      `${column("correlationId", "correlation_id")} = ?`,
      filter.correlationId,
    );
  }
  if (filter.errorCode !== undefined) {
    addIf(
      shape.exchangeCaller,
      `${column("errorCode", "error_code")} = ?`,
      filter.errorCode,
    );
  }
  if (filter.principal !== undefined) {
    const { subject, issuer } = filter.principal;
    addIf(
      shape.exchangeCaller,
      `${column("principal", "principal_subject")} = ?`,
      subject,
    );
    if (issuer !== undefined) {
      addIf(shape.exchangeCaller, "principal_issuer = ?", issuer);
    }
  }
  if (filter.actor !== undefined) {
    addIf(
      shape.exchangeCaller,
      `${column("actor", "actor_subject")} = ?`,
      filter.actor,
    );
  }
  if (filter.clientId !== undefined) {
    addIf(
      shape.exchangeClient,
      `${column("clientId", "client_id")} = ?`,
      filter.clientId,
    );
  }
  if (filter.tag !== undefined) {
    addIf(
      shape.exchangeTags,
      sliced
        ? "EXISTS (SELECT 1 FROM exchange_tags WHERE tag = ? AND exchange_id = exchanges.id AND context_id = exchanges.context_id)"
        : `(${column("tag", "id")}, context_id) IN (SELECT exchange_id, context_id FROM exchange_tags WHERE tag = ?)`,
      filter.tag,
    );
  }
  if (filter.ids !== undefined) {
    if (filter.ids.length === 0) possible = false;
    // One bound parameter however many ids, so a long list cannot reach
    // SQLite's limit on host parameters.
    add("id IN (SELECT value FROM json_each(?))", JSON.stringify(filter.ids));
  }
  return possible ? { lead, where, params } : undefined;
}

/**
 * The time range of a filter as SQL conditions. It is checked on the start
 * and bounds the sort key too, which is what the indexes are ordered by.
 *
 * @throws RC5003 when a time is not valid
 */
export function startedWithin(
  { db, shape }: ExchangeStore,
  filter: Pick<TelemetryExchangeFilter, "from" | "to">,
): Pick<ExchangeWhere, "where" | "params"> {
  const stored = shape.sortKeys.exchanges;
  const sortKey = sortKeyOf("exchanges", stored);
  const where: string[] = [];
  const params: string[] = [];
  const from =
    filter.from === undefined ? undefined : isoTime(filter.from, "from");
  if (from !== undefined) {
    where.push("+started_at >= ?", `${sortKey} >= ?`);
    params.push(from, from);
  }
  if (filter.to !== undefined) {
    const to = isoTime(filter.to, "to");
    where.push("+started_at < ?", `${sortKey} < ?`);
    params.push(
      to,
      sortKeyEnd(db, "exchanges", stored, { from: from ?? "", to }),
    );
  }
  return { where, params };
}

/**
 * A filter that takes one value or several, as a list.
 *
 * @throws RC5003 when a value is not one of the known ones
 */
export function oneOf<T extends string>(
  field: string,
  given: T | readonly T[],
  known: readonly T[],
): readonly T[] {
  const values = typeof given === "string" ? [given] : given;
  const unknown = values.find((value) => !known.includes(value));
  if (unknown !== undefined) {
    throw rcError("RC5003", undefined, {
      message: `Telemetry filter "${field}": "${String(unknown)}" is not one of ${known.join(", ")}.`,
    });
  }
  return values;
}

const NO_RANGE = { where: [], params: [] } as const;

/** What each group reads, given the columns the store has. */
function groupColumns(
  by: TelemetryExchangeGroup,
  shape: ExchangeShape,
): { readonly value: string; readonly issuer?: string } {
  const caller = (column: string): string =>
    shape.exchangeCaller ? column : "NULL";
  switch (by) {
    case "route":
      return { value: "route_id" };
    case "status":
      return { value: "status" };
    case "errorCode":
      return { value: caller("error_code") };
    case "principal":
      return {
        value: caller("principal_subject"),
        issuer: caller("principal_issuer"),
      };
    case "actor":
      return { value: caller("actor_subject") };
    case "client":
      return { value: shape.exchangeClient ? "client_id" : "NULL" };
    default:
      throw rcError("RC5003", undefined, {
        message: `Telemetry exchanges cannot be counted by "${String(by)}".`,
      });
  }
}

/** Text order with the absent value first, as SQLite sorts it. */
function byText(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return a < b ? -1 : 1;
}

/**
 * Count the exchanges a filter matches per value of one column. A count over
 * a time range is added up slice by slice, since a partial one is no answer.
 *
 * @throws RC5003 when the filter or the group is not valid
 * @throws RC5010 when the reader is closed before the count is complete
 */
export async function countExchanges(
  store: ExchangeStore & { readonly closed: () => boolean },
  filter: TelemetryExchangeFilter,
  by: TelemetryExchangeGroup,
): Promise<TelemetryExchangeCount[]> {
  const { db, shape } = store;
  const { value, issuer } = groupColumns(by, shape);
  const named = filter.correlationId !== undefined || filter.ids !== undefined;
  const range = readRange(filter, named);
  const matched = exchangeWhere(filter, shape, true);
  if (matched === undefined) return [];
  // Read in slices, the slices bound the range.
  const within = named ? startedWithin(store, filter) : NO_RANGE;
  const where = [...matched.where, ...within.where];
  const params = [...matched.params, ...within.params];
  const select = `SELECT ${value} AS value, ${issuer ?? "NULL"} AS issuer, COUNT(*) AS n`;
  const and = where.map((sql) => ` AND ${sql}`).join("");
  type Group = { value: string | null; issuer: string | null; n: number };

  const totals = new Map<string, Group>();
  const addUp = (groups: Group[]): void => {
    for (const group of groups) {
      const key = JSON.stringify([group.value, group.issuer]);
      const held = totals.get(key);
      if (held) held.n += group.n;
      else totals.set(key, group);
    }
  };
  if (named) {
    addUp(
      db
        .prepare(`${select} FROM exchanges WHERE 1${and} GROUP BY 1, 2`)
        .all(...params) as Group[],
    );
  } else {
    const sortKey = sortKeyOf("exchanges", shape.sortKeys.exchanges);
    const slice = `${sortKey} >= ? AND ${sortKey} <= ? AND (${sortKey}, rowid) < (?, ?)`;
    const edgeOf = db.prepare(
      `SELECT ${sortKey} AS at, rowid AS row FROM exchanges WHERE ${slice}
       ORDER BY ${sortKey} DESC, rowid DESC LIMIT 1 OFFSET ?`,
    );
    const count = db.prepare(
      `${select} FROM exchanges
       WHERE ${slice} AND (${sortKey}, rowid) >= (?, ?)
         AND +started_at >= ? AND +started_at < ?${and} GROUP BY 1, 2`,
    );
    const size = new SliceSize();
    let at = sortKeyEnd(db, "exchanges", shape.sortKeys.exchanges, range);
    let row = 0;
    for (;;) {
      const edge = size.run((rows) => {
        const found = (edgeOf.get(range.from, at, at, row, rows - 1) ??
          undefined) as { at: string; row: number } | undefined;
        const last = found ?? { at: range.from, row: 0 };
        addUp(
          count.all(
            ...[last.at, at, at, row, last.at, last.row],
            ...[range.from, range.to],
            ...params,
          ) as Group[],
        );
        return found;
      });
      if (edge === undefined) break;
      ({ at, row } = edge);
      await betweenSlices();
      if (store.closed()) throw readerClosed();
    }
  }
  return [...totals.values()]
    .sort(
      (a, b) =>
        b.n - a.n || byText(a.value, b.value) || byText(a.issuer, b.issuer),
    )
    .map((group) => ({
      value: group.value,
      ...(issuer !== undefined ? { issuer: group.issuer } : {}),
      count: group.n,
    }));
}
