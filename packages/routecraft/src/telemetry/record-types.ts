import type { LogLevel } from "../logger.ts";

/**
 * One log line or one event, in the shape of an OpenTelemetry log record.
 * For an event, `body` is its name and `attributes` its details, without the
 * `_snapshot` payloads at any level.
 */
export interface TelemetryRecord {
  readonly kind: "log" | "event";
  /** Unique within its kind. */
  readonly id: number;
  /** ISO 8601. */
  readonly timestamp: string;
  /** An event that reports a failure is `error`, any other event `info`. */
  readonly level: LogLevel;
  /** The OpenTelemetry severity number of `level`. */
  readonly severityNumber: number;
  readonly body: string;
  /** A logged error is under `exception.type`, `exception.message` and `exception.stacktrace`. */
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly contextId: string | null;
  readonly routeId: string | null;
  readonly exchangeId: string | null;
  readonly correlationId: string | null;
  /** Set on a log line written while its exchange had a real span; null on an event. */
  readonly traceId: string | null;
  readonly spanId: string | null;
}

/** Filters and paging for `reader.records()`. Filters combine with AND. */
export interface TelemetryRecordQuery {
  /**
   * Words separated by spaces, all of which must match, in any letter case:
   *
   * - `timeout` or `"socket closed"`: text in the message, the event name or
   *   any attribute value
   * - `field:value`: a record field (`kind`, `level`, `message`, `route`,
   *   `exchangeId`, `correlationId`, ...) or an attribute by its path;
   *   `data.` before a path names the attributes explicitly
   * - `data.status:>=500`: a number compared with `>`, `>=`, `<` or `<=`
   * - `*` in text or a value: any characters
   *
   * Quote text that holds a colon.
   */
  readonly search?: string;
  /** Only log lines, or only events; both by default. */
  readonly kind?: "log" | "event";
  /** The lowest level returned. */
  readonly level?: LogLevel;
  readonly routeId?: string;
  readonly exchangeId?: string;
  /**
   * Only one journey: every record carrying this correlation id, and those
   * of the root exchange whose own id it is.
   */
  readonly correlationId?: string;
  /**
   * Only records at or after this time, ISO 8601. Defaults to 24 hours
   * before `to`, or to everything stored when an exchange or a journey is
   * named.
   */
  readonly from?: string;
  /** Only records before this time, ISO 8601; defaults to now. */
  readonly to?: string;
  /** Rows per page; defaults to 100, at most 1000. */
  readonly limit?: number;
  readonly cursor?: string;
}
