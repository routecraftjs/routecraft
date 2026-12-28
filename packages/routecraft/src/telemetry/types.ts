import type { Duration } from "../shared/duration.ts";
import type { TracerProvider } from "@opentelemetry/api";
import type { LogThreshold } from "../logger.ts";
import type { RouteVisibility, Tag } from "../route.ts";

/**
 * Routes whose exchanges the SQLite sink leaves out: no exchange row, no
 * event carrying the exchange, no snapshot, no log line. A route is left out when any one
 * listed fact holds for it. The route itself is still recorded, and traces
 * exported through a `tracerProvider` are not affected.
 */
export interface TelemetryExclude {
  /** Routes at one of these visibility levels. */
  readonly visibility?: readonly RouteVisibility[];
  /** `true` for every route a plugin registered, or the ids of the plugins whose routes are left out. */
  readonly plugins?: true | readonly string[];
  /** Routes carrying any of these tags. */
  readonly tags?: readonly Tag[];
}

/**
 * Age limits for the SQLite store, per kind of row. Each takes a
 * {@link Duration} (`"30d"`, `"12h"`, or milliseconds), or `false` to keep
 * that kind for good.
 */
export interface TelemetryRetention {
  /**
   * Exchange rows, by when the exchange ended; a row that never ended by when
   * it started, unless its context is running in this process, and a parked
   * run not until it settles.
   * Defaults to `"30d"`.
   */
  readonly exchanges?: Duration | false;
  /**
   * Event rows, by their timestamp. A run's steps are no events: they stay as
   * long as its exchange. An exchange's events go together once the newest is
   * past the age, and stay while it is parked or still running in this
   * process. Defaults to `"30d"`.
   */
  readonly events?: Duration | false;
  /** Exchange snapshots, by when they were captured. Defaults to `"7d"`. */
  readonly snapshots?: Duration | false;
  /**
   * What the events carried: tool input and output, and the model's text, by
   * the event's timestamp, parked and running exchanges included. The event
   * itself stays for its own age, so this may not be longer than `events`.
   *
   * Unset with `captureSnapshots: true`, it is kept as long as its event.
   * Unset with the object form, it goes at the shorter of the `snapshots`
   * and `events` ages.
   */
  readonly eventSnapshots?: Duration | false;
  /**
   * Day rollups of the meter's measurements, kept apart from the raw rows
   * so a total outlives them. Minute rollups are kept for 2 days and hour
   * rollups for 35, each never longer than this. Defaults to `"400d"`.
   */
  readonly rollups?: Duration | false;
  /**
   * Log lines, by their timestamp, whether or not their exchange is still
   * stored. Defaults to `"14d"`.
   */
  readonly logs?: Duration | false;
}

/** Which payloads the SQLite store keeps, for `captureSnapshots`. */
export interface TelemetrySnapshotOptions {
  /**
   * Routes whose payloads are never stored; their exchanges, events and log
   * lines are. Routes tagged `"ops"` or `"site"` are left out unless `tags`
   * is set.
   *
   * It covers payloads only: an error message or a log line that quotes one
   * is still stored.
   */
  readonly exclude?: TelemetryExclude;
  /**
   * Also store the text and reasoning a model wrote in each request, for
   * `agent()` and `llm()`. Defaults to `false`.
   */
  readonly modelText?: boolean;
}

/** Which log lines the SQLite store keeps, and what it hides in them. */
export interface TelemetryLogOptions {
  /**
   * The lowest level stored, whatever level the application's own logger
   * prints. `"silent"` stores no lines. Defaults to `"info"`.
   */
  readonly level?: LogThreshold;
  /**
   * Paths whose values are replaced before a line is stored, written as
   * `createLogger({ redact })` takes them. Added to `DEFAULT_REDACT` and to the paths of a logger
   * Routecraft built (`createLogger`, or the default one). The paths an
   * application's own logger redacts cannot be read, so repeat them here:
   * without this option telemetry warns about it at start.
   */
  readonly redact?: readonly string[];
}

/**
 * SQLite-specific options for the telemetry plugin.
 *
 * These settings only apply when the SQLite backend is active.
 */
export interface TelemetrySqliteOptions {
  /**
   * Path to the SQLite database file.
   * Defaults to `.routecraft/telemetry.db` in the current working directory.
   */
  dbPath?: string;

  /**
   * How many rows (exchanges, snapshots and events) are held before they are
   * written to the store in one transaction; a megabyte of text writes them
   * sooner. Also how many log lines are held. Defaults to `500`.
   */
  eventBatchSize?: number;

  /**
   * Longest time a row is held before it is written. A process that crashes
   * loses the rows it still holds. Defaults to `1000` (1 second).
   */
  eventFlushInterval?: Duration;

  /**
   * How long rows are kept, by age, per kind. A row older than its kind's
   * age is removed on start and then every minute; removing an exchange
   * removes its events and its snapshot with it, so neither `events` nor
   * `snapshots` may be longer than `exchanges`. `false` keeps that kind
   * for good.
   *
   * Removed text is overwritten in the file; a backup keeps what it copied.
   *
   * Defaults to 30 days of exchanges and events, 14 days of log lines and
   * 7 days of snapshots.
   */
  retention?: TelemetryRetention;

  /**
   * The application's log lines, stored beside its events and read back with
   * `reader.records()`. On by default at `info`; `{ level: "silent" }` turns
   * it off.
   *
   * Lines logged before the plugin starts or after it stops, through
   * `defaultLogger()` directly, by telemetry itself, or for a route
   * `exclude` leaves out, are not stored.
   */
  logs?: TelemetryLogOptions;

  /**
   * Store payloads: an exchange's headers and body when it ends (completed,
   * failed, dropped), and what its events carried, such as an agent tool's
   * input and output.
   *
   * `true` stores them for every route. An object stores a payload only for
   * an event that names a registered route `exclude` leaves in, and can add
   * the model's own text.
   *
   * Off by default because payloads may contain sensitive data and
   * serialization adds overhead per exchange.
   *
   * @example
   * ```typescript
   * captureSnapshots: { modelText: true, exclude: { plugins: true } },
   * retention: { snapshots: "3d", eventSnapshots: "3d" },
   * ```
   */
  captureSnapshots?: boolean | TelemetrySnapshotOptions;

  /**
   * Maximum serialized size of an exchange body, and of a model's text and
   * reasoning each. What exceeds it is cut and flagged. Only applies when
   * `captureSnapshots` is on.
   *
   * Defaults to `65536` (64 KB).
   */
  maxSnapshotBytes?: number;

  /**
   * Routes whose exchanges and log lines are not recorded, such as the
   * routes an operations dashboard polls. Routes tagged `"ops"` or `"site"`
   * are left out unless `tags` is set: the ops routes that read this store would
   * otherwise fill it with their own polling, and a `site()` route records
   * one exchange per page and asset. A `tags` list replaces that default, so
   * include `"ops"` and `"site"` in it to keep them out; `tags: []` records
   * them again. Only this store: spans exported through a `tracerProvider`
   * and `plugin:http:request:completed` still see every request.
   */
  exclude?: TelemetryExclude;
}

/**
 * Configuration options for the telemetry plugin.
 */
export interface TelemetryOptions {
  /**
   * External OTel TracerProvider. When provided, spans are created via
   * this provider in addition to the default SQLite backend.
   *
   * Install `@opentelemetry/sdk-trace-base` and an exporter to use:
   *
   * @example
   * ```typescript
   * import { BasicTracerProvider, BatchSpanProcessor } from '@opentelemetry/sdk-trace-base'
   * import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http'
   *
   * const tracerProvider = new BasicTracerProvider()
   * tracerProvider.addSpanProcessor(
   *   new BatchSpanProcessor(new OTLPTraceExporter({ url: '...' }))
   * )
   * tracerProvider.register()
   *
   * telemetryPlugin({ tracerProvider })
   * ```
   */
  tracerProvider?: TracerProvider;

  /**
   * Disable the default SQLite backend. Only use when providing your
   * own `tracerProvider` for external export.
   *
   * Defaults to `false`.
   */
  disableSqlite?: boolean;

  /**
   * SQLite-specific configuration. Only applies when the SQLite backend
   * is active (`disableSqlite` is not `true`).
   */
  sqlite?: TelemetrySqliteOptions;
}

/**
 * A telemetry event record persisted to the SQLite `events` table: any event
 * but the ordinary ones of a run, which its exchange tells.
 */
export interface TelemetryEvent {
  /** Auto-incremented primary key */
  id?: number;
  /** ISO 8601 timestamp from the event payload */
  timestamp: string;
  /** Context ID from the event payload */
  contextId: string;
  /** Full event name (e.g. "route:exchange:failed") */
  eventName: string;
  /** JSON-serialized event details */
  details: string;
  /** Exchange ID extracted from payload details (nullable for non-exchange events) */
  exchangeId?: string;
  /** Correlation ID extracted from payload details (nullable for non-exchange events) */
  correlationId?: string;
  /** Causation ID extracted from payload details (absent on a chain root's events and non-exchange events) */
  causationId?: string;
}
