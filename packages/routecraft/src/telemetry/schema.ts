import type { DeferralOutcome } from "../kernel/continuation/types.ts";

/**
 * SQLite DDL statements for the telemetry database.
 *
 * Tables:
 * - events: All framework events (context, route, exchange, step, operation, plugin, error)
 * - routes: Route registration and lifecycle tracking
 * - exchanges: Exchange lifecycle tracking: caller, outcome, duration and failure
 * - exchange_tags: the tags an exchange carried when it ended or parked
 * - exchange_snapshots: headers and body at an exchange's end, when captured
 * - logs: the application's log lines, after redaction
 * - rollups: meter measurements per series and time bucket, kept apart
 *   from the raw rows so a total survives their retention
 */

/** Create the events table for storing all framework events. */
export const CREATE_EVENTS_TABLE = `
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp TEXT NOT NULL,
  context_id TEXT NOT NULL,
  event_name TEXT NOT NULL,
  details TEXT NOT NULL,
  exchange_id TEXT,
  correlation_id TEXT,
  causation_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`;

/** Create the routes table for tracking route lifecycle. */
export const CREATE_ROUTES_TABLE = `
CREATE TABLE IF NOT EXISTS routes (
  id TEXT NOT NULL,
  context_id TEXT NOT NULL,
  registered_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'registered',
  PRIMARY KEY (id, context_id)
)`;

/** Create the exchanges table for tracking exchange lifecycle. */
export const CREATE_EXCHANGES_TABLE = `
CREATE TABLE IF NOT EXISTS exchanges (
  id TEXT NOT NULL,
  route_id TEXT NOT NULL,
  context_id TEXT NOT NULL,
  correlation_id TEXT NOT NULL,
  causation_id TEXT,
  status TEXT NOT NULL DEFAULT 'started',
  started_at TEXT NOT NULL,
  completed_at TEXT,
  duration_ms INTEGER,
  error TEXT,
  principal_subject TEXT,
  principal_issuer TEXT,
  actor_subject TEXT,
  client_id TEXT,
  deferral_id TEXT,
  error_code TEXT,
  error_step INTEGER,
  error_attempt INTEGER,
  PRIMARY KEY (id, context_id)
)`;

/** Index on events.event_name for filtered queries. */
export const CREATE_EVENTS_EVENT_NAME_INDEX = `
CREATE INDEX IF NOT EXISTS idx_events_event_name ON events(event_name)`;

/** Index on events.context_id for context-scoped queries. */
export const CREATE_EVENTS_CONTEXT_ID_INDEX = `
CREATE INDEX IF NOT EXISTS idx_events_context_id ON events(context_id)`;

/**
 * Index on exchanges by status and start, for the newest of one status. It
 * carries the route so the counts per route read no row, and replaces an
 * earlier index on the status alone.
 */
export const CREATE_EXCHANGES_STATUS_INDEX = `
CREATE INDEX IF NOT EXISTS idx_exchanges_status_started ON exchanges(status, started_at, route_id);
DROP INDEX IF EXISTS idx_exchanges_status`;

/** Index on exchanges.started_at for time-bucketed queries. */
export const CREATE_EXCHANGES_STARTED_AT_INDEX = `
CREATE INDEX IF NOT EXISTS idx_exchanges_started_at ON exchanges(started_at)`;

/**
 * Index on exchanges by route and start. It carries the status, so a route's
 * failures are found without reading its other rows, and replaces two earlier
 * indexes that led with the route.
 */
export const CREATE_EXCHANGES_ROUTE_STARTED_INDEX = `
CREATE INDEX IF NOT EXISTS idx_exchanges_route_started_status ON exchanges(route_id, started_at, status);
DROP INDEX IF EXISTS idx_exchanges_route_started;
DROP INDEX IF EXISTS idx_exchanges_route_id`;

/**
 * Index on exchanges by correlation id and start, for reading a journey in
 * order. It replaces an earlier index on the id alone.
 */
export const CREATE_EXCHANGES_CORRELATION_INDEX = `
CREATE INDEX IF NOT EXISTS idx_exchanges_journey ON exchanges(correlation_id, started_at);
DROP INDEX IF EXISTS idx_exchanges_correlation_id`;

/**
 * Create the exchange_tags table, one row per tag an exchange carries,
 * keyed by tag for the tag filter.
 */
export const CREATE_EXCHANGE_TAGS_TABLE = `
CREATE TABLE IF NOT EXISTS exchange_tags (
  tag TEXT NOT NULL,
  exchange_id TEXT NOT NULL,
  context_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  PRIMARY KEY (tag, exchange_id, context_id)
) WITHOUT ROWID`;

/** Index on an exchange's tags, for its row and for retention. */
export const CREATE_EXCHANGE_TAGS_EXCHANGE_INDEX = `
CREATE INDEX IF NOT EXISTS idx_exchange_tags_exchange ON exchange_tags(exchange_id, context_id)`;

/**
 * Index on an exchange's events in time order, for exchange-scoped lookups
 * and for retention, which asks whether a trace has any event past its age.
 * Replaces the single-column `idx_events_exchange_id`, dropped as redundant.
 */
export const CREATE_EVENTS_EXCHANGE_ID_INDEX = `
CREATE INDEX IF NOT EXISTS idx_events_trace ON events(exchange_id, context_id, timestamp);
DROP INDEX IF EXISTS idx_events_exchange_id`;

/**
 * Index on events by correlation id and time, for reading a journey in order.
 * It replaces an earlier index on the id alone.
 */
export const CREATE_EVENTS_CORRELATION_ID_INDEX = `
CREATE INDEX IF NOT EXISTS idx_events_journey ON events(correlation_id, timestamp);
DROP INDEX IF EXISTS idx_events_correlation_id`;

/** Create the exchange_snapshots table for storing exchange headers and body. */
export const CREATE_EXCHANGE_SNAPSHOTS_TABLE = `
CREATE TABLE IF NOT EXISTS exchange_snapshots (
  exchange_id TEXT NOT NULL,
  context_id TEXT NOT NULL,
  headers TEXT NOT NULL,
  body TEXT,
  truncated INTEGER NOT NULL DEFAULT 0,
  captured_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (exchange_id, context_id)
)`;

/**
 * Create the logs table: one row per log line, in the shape of an
 * OpenTelemetry log record. `attributes` is the line's bindings as JSON;
 * the ids are copied out of it so a read can filter on them by index.
 */
export const CREATE_LOGS_TABLE = `
CREATE TABLE IF NOT EXISTS logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp TEXT NOT NULL,
  severity_number INTEGER NOT NULL,
  severity_text TEXT NOT NULL,
  body TEXT NOT NULL,
  attributes TEXT NOT NULL,
  context_id TEXT,
  route_id TEXT,
  exchange_id TEXT,
  correlation_id TEXT,
  trace_id TEXT,
  span_id TEXT
)`;

/** Index on logs.timestamp, for time-range reads and age retention. */
export const CREATE_LOGS_TIMESTAMP_INDEX = `
CREATE INDEX IF NOT EXISTS idx_logs_timestamp ON logs(timestamp)`;

/** Index on logs by exchange and time, for the lines of one exchange. */
export const CREATE_LOGS_EXCHANGE_INDEX = `
CREATE INDEX IF NOT EXISTS idx_logs_exchange_id ON logs(exchange_id, timestamp) WHERE exchange_id IS NOT NULL`;

/** Index on logs by correlation id and time, for the lines of one journey. */
export const CREATE_LOGS_CORRELATION_INDEX = `
CREATE INDEX IF NOT EXISTS idx_logs_correlation_id ON logs(correlation_id, timestamp) WHERE correlation_id IS NOT NULL`;

/**
 * Create the rollups table: one row per instrument, label set, resolution
 * and bucket. `buckets` holds a histogram's per-bucket counts as JSON, with
 * the bounds they were counted against, so a later change of bounds never
 * merges into rows counted against others.
 */
export const CREATE_ROLLUPS_TABLE = `
CREATE TABLE IF NOT EXISTS rollups (
  instrument TEXT NOT NULL,
  kind TEXT NOT NULL,
  labels TEXT NOT NULL,
  resolution TEXT NOT NULL,
  bucket_start INTEGER NOT NULL,
  count INTEGER NOT NULL,
  sum REAL NOT NULL,
  min REAL NOT NULL,
  max REAL NOT NULL,
  bounds TEXT,
  buckets TEXT,
  PRIMARY KEY (instrument, resolution, bucket_start, labels)
)`;

/** Index on a resolution's buckets by time, for retention. */
export const CREATE_ROLLUPS_AGE_INDEX = `
CREATE INDEX IF NOT EXISTS idx_rollups_age ON rollups(resolution, bucket_start)`;

/** Index on exchanges.causation_id, for walking a journey's tree downwards. */
export const CREATE_EXCHANGES_CAUSATION_INDEX = `
CREATE INDEX IF NOT EXISTS idx_exchanges_causation_id ON exchanges(causation_id)`;

/** Index on events.timestamp, for time-range reads and age retention. */
export const CREATE_EVENTS_TIMESTAMP_INDEX = `
CREATE INDEX IF NOT EXISTS idx_events_timestamp ON events(timestamp)`;

/**
 * An index for one filter whose column can be empty: in time order, with the
 * status, over the rows that have a value. It replaces an earlier index
 * without the time.
 */
const sparseIndex = (name: string, column: string): string => `
CREATE INDEX IF NOT EXISTS idx_exchanges_${name}_started ON exchanges(${column}, started_at, status)
  WHERE ${column} IS NOT NULL;
DROP INDEX IF EXISTS idx_exchanges_${name}`;

/** Index for the principal filter. */
export const CREATE_EXCHANGES_PRINCIPAL_INDEX = sparseIndex(
  "principal",
  "principal_subject",
);

/**
 * Index for one person's runs on one route. The principal index serves the
 * person alone: it reads their runs on every route in time order.
 */
export const CREATE_EXCHANGES_PRINCIPAL_ROUTE_INDEX = `
CREATE INDEX IF NOT EXISTS idx_exchanges_principal_route_started ON exchanges(principal_subject, route_id, started_at, status)
  WHERE principal_subject IS NOT NULL`;

/** Index for the actor filter. */
export const CREATE_EXCHANGES_ACTOR_INDEX = sparseIndex(
  "actor",
  "actor_subject",
);

/** Index for the client filter. */
export const CREATE_EXCHANGES_CLIENT_INDEX = sparseIndex("client", "client_id");

/** Index for the error code filter. */
export const CREATE_EXCHANGES_ERROR_CODE_INDEX = sparseIndex(
  "error_code",
  "error_code",
);

/** Index on exchanges.deferral_id, so a continuation outcome finds the run that parked. */
export const CREATE_EXCHANGES_DEFERRAL_INDEX = `
CREATE INDEX IF NOT EXISTS idx_exchanges_deferral_id ON exchanges(deferral_id)`;

/** Index on the snapshots' capture time, read as a date so either stored form orders. */
export const CREATE_SNAPSHOTS_CAPTURED_INDEX = `
CREATE INDEX IF NOT EXISTS idx_snapshots_captured ON exchange_snapshots(julianday(captured_at))`;

/** The exchange lifecycle events that can carry the caller. */
const CALLER_EVENTS = [
  "route:exchange:started",
  "route:exchange:deferred",
  "route:exchange:completed",
  "route:exchange:failed",
  "route:exchange:dropped",
]
  .map((name) => `'${name}'`)
  .join(", ");

/**
 * Fill each row from one event of its exchange, picked set-wise from the
 * events side: a correlated lookup per row scans a whole context's events
 * and takes hours on a full store. `pick` is MIN or MAX over the event id,
 * and the bare columns read from that event.
 */
function fillFrom(
  names: string,
  pick: "MIN" | "MAX",
  columns: Readonly<Record<string, string>>,
  where: string,
): string {
  const selected = Object.entries(columns)
    .map(([column, path]) => `json_extract(details, '${path}') AS ${column}`)
    .join(", ");
  const set = Object.keys(columns)
    .map((column) => `${column} = e.${column}`)
    .join(", ");
  return `UPDATE exchanges SET ${set}
    FROM (SELECT exchange_id, context_id, ${pick}(id), ${selected} FROM events
          WHERE event_name IN (${names}) AND json_valid(details) AND ${where}
          GROUP BY exchange_id, context_id) AS e
    WHERE exchanges.id = e.exchange_id AND exchanges.context_id = e.context_id;`;
}

/**
 * Moves a parked row to the outcome its deferral's event recorded, ended at
 * that event's time as a live settle would, with a denial's reason as the
 * row's error.
 */
function settledBy(outcome: DeferralOutcome["kind"]): string {
  const events = `FROM events WHERE event_name = 'route:exchange:${outcome}' AND json_valid(details)`;
  const settledAt = `COALESCE((SELECT timestamp ${events}
           AND json_extract(details, '$.deferralId') = exchanges.deferral_id
           ORDER BY id DESC LIMIT 1), completed_at)`;
  const error =
    outcome === "denied"
      ? `, error = COALESCE((SELECT json_extract(details, '$.reason') ${events}
           AND json_extract(details, '$.deferralId') = exchanges.deferral_id
           AND json_type(details, '$.reason') = 'text'
           ORDER BY id DESC LIMIT 1), error)`
      : "";
  return `UPDATE exchanges SET status = '${outcome}', completed_at = ${settledAt}${error}
    WHERE status = 'deferred' AND deferral_id IN (
      SELECT json_extract(details, '$.deferralId') ${events});`;
}

/**
 * Settles every parked row whose outcome is already in the event log. Run on
 * each open, not only when the columns are added: a 0.7 writer sharing the
 * file records an outcome as an event without touching the row.
 */
export const SETTLE_PARKED = `${settledBy("resumed")} ${settledBy("expired")} ${settledBy("denied")}`;

/**
 * Columns added after a table first shipped, by table. A database created by
 * an earlier version has the table without them, and `CREATE TABLE IF NOT
 * EXISTS` leaves it as it is, so each is added in place when missing.
 * Additive and nullable only: an older row reads the column as NULL, unless
 * the entry carries a `backfill` that fills it from what the row already holds.
 */
export const ADDED_COLUMNS: ReadonlyArray<{
  readonly table: string;
  readonly column: string;
  readonly definition: string;
  /**
   * Fills the new column on the rows already stored, run once after every
   * missing column is in place, so one backfill may fill its neighbours too.
   */
  readonly backfill?: string;
}> = [
  {
    table: "events",
    column: "exchange_id",
    definition: "TEXT",
    backfill:
      "UPDATE events SET exchange_id = json_extract(details, '$.exchangeId') WHERE json_valid(details)",
  },
  {
    table: "events",
    column: "correlation_id",
    definition: "TEXT",
    backfill:
      "UPDATE events SET correlation_id = json_extract(details, '$.correlationId') WHERE json_valid(details)",
  },
  { table: "events", column: "causation_id", definition: "TEXT" },
  { table: "exchanges", column: "causation_id", definition: "TEXT" },
  {
    table: "exchanges",
    column: "principal_subject",
    definition: "TEXT",
    backfill: fillFrom(
      CALLER_EVENTS,
      "MIN",
      {
        principal_subject: "$.principal.subject",
        principal_issuer: "$.principal.issuer",
        actor_subject: "$.principal.actorSubject",
      },
      "json_type(details, '$.principal.subject') = 'text'",
    ).concat(
      " UPDATE exchanges SET actor_subject = NULL WHERE actor_subject = principal_subject;",
    ),
  },
  { table: "exchanges", column: "principal_issuer", definition: "TEXT" },
  { table: "exchanges", column: "actor_subject", definition: "TEXT" },
  {
    table: "exchanges",
    column: "client_id",
    definition: "TEXT",
    backfill: fillFrom(
      CALLER_EVENTS,
      "MIN",
      { client_id: "$.principal.clientId" },
      "json_type(details, '$.principal.clientId') = 'text'",
    ),
  },
  {
    table: "exchanges",
    column: "deferral_id",
    definition: "TEXT",
    backfill: `${fillFrom(
      "'route:exchange:deferred'",
      "MAX",
      { deferral_id: "$.deferralId" },
      "json_type(details, '$.deferralId') = 'text'",
    )}
      UPDATE exchanges SET status = 'deferred' WHERE deferral_id IS NOT NULL AND status = 'started';`,
  },
  {
    table: "exchanges",
    column: "error_code",
    definition: "TEXT",
    backfill: fillFrom(
      "'route:exchange:failed'",
      "MAX",
      { error_code: "$.error.rc" },
      "json_type(details, '$.error.rc') = 'text'",
    ),
  },
  { table: "exchanges", column: "error_step", definition: "INTEGER" },
  { table: "exchanges", column: "error_attempt", definition: "INTEGER" },
];

/** DDL that depends on an added column, run after the columns are in place. */
export const POST_MIGRATION_DDL = [
  CREATE_EVENTS_EXCHANGE_ID_INDEX,
  CREATE_EVENTS_CORRELATION_ID_INDEX,
  CREATE_EXCHANGES_CAUSATION_INDEX,
  CREATE_EXCHANGES_PRINCIPAL_INDEX,
  CREATE_EXCHANGES_PRINCIPAL_ROUTE_INDEX,
  CREATE_EXCHANGES_ACTOR_INDEX,
  CREATE_EXCHANGES_CLIENT_INDEX,
  CREATE_EXCHANGES_ERROR_CODE_INDEX,
  CREATE_EXCHANGES_DEFERRAL_INDEX,
  CREATE_SNAPSHOTS_CAPTURED_INDEX,
] as const;

/** All DDL statements in execution order. */
export const ALL_DDL = [
  CREATE_EVENTS_TABLE,
  CREATE_ROUTES_TABLE,
  CREATE_EXCHANGES_TABLE,
  CREATE_EVENTS_EVENT_NAME_INDEX,
  CREATE_EVENTS_CONTEXT_ID_INDEX,
  CREATE_EVENTS_TIMESTAMP_INDEX,
  CREATE_EXCHANGES_STATUS_INDEX,
  CREATE_EXCHANGES_STARTED_AT_INDEX,
  CREATE_EXCHANGES_ROUTE_STARTED_INDEX,
  CREATE_EXCHANGES_CORRELATION_INDEX,
  CREATE_EXCHANGE_SNAPSHOTS_TABLE,
  CREATE_EXCHANGE_TAGS_TABLE,
  CREATE_EXCHANGE_TAGS_EXCHANGE_INDEX,
  CREATE_ROLLUPS_TABLE,
  CREATE_ROLLUPS_AGE_INDEX,
  CREATE_LOGS_TABLE,
  CREATE_LOGS_TIMESTAMP_INDEX,
  CREATE_LOGS_EXCHANGE_INDEX,
  CREATE_LOGS_CORRELATION_INDEX,
] as const;
