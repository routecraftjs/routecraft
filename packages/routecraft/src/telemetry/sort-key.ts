/**
 * How the lists of the store are ordered: by the `sort_key` each row was
 * stamped with, which starts with a time and stays right when the clock is
 * set back. A row from before the column sorts by its time, which is a text
 * of the same form.
 */

import type { SqliteDatabase } from "../shared/sqlite/types.ts";

/** The tables that are listed, and the column each keeps its time in. */
const TIME_COLUMNS = {
  events: "timestamp",
  logs: "timestamp",
  exchanges: "started_at",
} as const;

export type ListedTable = keyof typeof TIME_COLUMNS;

/** Which listed tables have a `sort_key` column; an older store has none. */
export type SortKeyShape = Readonly<Record<ListedTable, boolean>>;

/** The expression a list is ordered by; the indexes are on the same one. */
export function sortKeyOf(table: ListedTable, stored = true): string {
  const time = TIME_COLUMNS[table];
  return stored ? `COALESCE(sort_key, ${time})` : time;
}

/** The rows stamped after the clock was set back, whose key is later than their time. */
function movedBack(table: ListedTable): string {
  // `~` sorts after the counter that follows the time in a key.
  return `sort_key > ${TIME_COLUMNS[table]} || '~'`;
}

/** Index on the rows {@link sortKeyEnd} asks for, empty unless a clock was set back. */
export function movedBackIndex(table: ListedTable): string {
  return `
CREATE INDEX IF NOT EXISTS idx_${table}_moved_back ON ${table}(sort_key) WHERE ${movedBack(table)}`;
}

/**
 * Where a walk over the sort keys of a time range starts: every row of the
 * range sorts before it. That is the range's own end, or further when the
 * clock was set back and rows of the range sort later than their time.
 */
export function sortKeyEnd(
  db: SqliteDatabase,
  table: ListedTable,
  stored: boolean,
  { from, to }: { readonly from: string; readonly to: string },
): string {
  if (!stored) return to;
  const time = TIME_COLUMNS[table];
  const { latest } = db
    .prepare(
      `SELECT MAX(sort_key) AS latest FROM ${table}
       WHERE ${movedBack(table)} AND +${time} >= ? AND +${time} < ?`,
    )
    .get(from, to) as { latest: string | null };
  return latest === null || latest < to ? to : `${latest}~`;
}
