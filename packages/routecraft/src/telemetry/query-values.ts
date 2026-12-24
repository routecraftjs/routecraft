import { rcError } from "../error.ts";

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;

export function pageLimit(limit: number | undefined): number {
  return Math.min(positiveInt(limit, DEFAULT_LIMIT), MAX_LIMIT);
}

export function positiveInt(
  value: number | undefined,
  fallback: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const n = Math.trunc(value);
  return n > 0 ? n : fallback;
}

/** An ISO 8601 date-time that names its zone: `Z` or an offset. */
const ZONED_TIME = /T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i;

/** Milliseconds of an ISO 8601 time that names its zone, else `NaN`. */
export function zonedMs(value: string): number {
  return ZONED_TIME.test(value) ? Date.parse(value) : Number.NaN;
}

/**
 * A time filter as the stored form: ISO 8601 in UTC, which orders as text.
 * A time without a zone is refused, since it would be read in the host's
 * zone and shift the window by hours.
 *
 * @throws RC5003 when the value is not a time with a zone
 */
export function isoTime(value: string, field: string): string {
  const ms = zonedMs(value);
  if (Number.isNaN(ms)) {
    throw rcError("RC5003", undefined, {
      message: `Telemetry filter "${field}": "${value}" is not an ISO 8601 time with a zone (Z or an offset).`,
    });
  }
  // The store keeps milliseconds and Date.parse truncates below them, so a
  // finer bound rounds up: `>= from` and `< to` then hold for stored rows.
  const fraction = /\.(\d+)/.exec(value)?.[1] ?? "";
  const finer = /[1-9]/.test(fraction.slice(3)) ? 1 : 0;
  return new Date(ms + finer).toISOString();
}

/**
 * Stored event details without their `_snapshot` payloads, at every level.
 * A payload is what a caller sent, which only `ops:snapshots:read` opens.
 *
 * @throws SyntaxError when the text is not JSON
 */
export function parseWithoutSnapshots(text: string): unknown {
  const parsed: unknown = JSON.parse(text);
  if (!text.includes('"_snapshot"')) return parsed;
  // A list, not recursion or a reviver: a payload can nest deeper than the stack.
  const open: unknown[] = [parsed];
  while (open.length > 0) {
    const value = open.pop();
    if (value === null || typeof value !== "object") continue;
    delete (value as { _snapshot?: unknown })._snapshot;
    for (const child of Object.values(value)) open.push(child);
  }
  return parsed;
}
