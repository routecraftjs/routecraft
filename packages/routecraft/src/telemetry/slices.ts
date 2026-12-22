import { rcError } from "../error.ts";
import { DAY_MS } from "./meter.ts";
import { isoTime } from "./query-values.ts";

/**
 * How long one read searches before it answers with what it has.
 *
 * The SQLite drivers are synchronous and a running statement cannot be
 * stopped, so a read that may touch the whole store runs as many short
 * statements and lets other work run in between.
 */
export const READ_BUDGET_MS = 1_000;

/** How long a read may hold the event loop at a time. */
export const SLICE_TARGET_MS = 10;

/**
 * Rows one slice scans, adjusted between these to stay near the target time.
 * It starts at the minimum, since the size of the rows is not known yet.
 */
const MIN_SLICE_ROWS = 100;
const MAX_SLICE_ROWS = 10_000;

/** How many rows the next slice of a read scans, from how long the last took. */
export class SliceSize {
  rows = MIN_SLICE_ROWS;

  /** Run one slice and size the next by it. */
  run<T>(slice: (rows: number) => T): T {
    const started = performance.now();
    const result = slice(this.rows);
    const factor = SLICE_TARGET_MS / Math.max(performance.now() - started, 0.1);
    this.rows = Math.trunc(
      Math.min(
        MAX_SLICE_ROWS,
        Math.max(MIN_SLICE_ROWS, this.rows * Math.min(factor, 4)),
      ),
    );
    return result;
  }
}

/** For a read with no partial answer whose reader was closed between slices. */
export function readerClosed(): Error {
  return rcError("RC5010", undefined, {
    message: "The telemetry reader was closed while it was being read.",
  });
}

/** Let other work run before the next slice. */
export function betweenSlices(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * The stored form of a read's time range, `to` exclusive. Without `from` it
 * is the 24 hours before `to`, or everything when the query names what it
 * reads by id.
 *
 * @throws RC5003 when a time is not valid
 */
export function readRange(
  query: { readonly from?: string; readonly to?: string },
  named: boolean,
): { readonly from: string; readonly to: string } {
  const to =
    query.to === undefined
      ? new Date(Date.now() + 1).toISOString()
      : isoTime(query.to, "to");
  if (query.from !== undefined) {
    return { from: isoTime(query.from, "from"), to };
  }
  return {
    from: named ? "" : new Date(Date.parse(to) - DAY_MS).toISOString(),
    to,
  };
}
