import { rcError } from "../error.ts";
import {
  describeSqliteFile,
  SQLITE_APPLICATION_IDS,
  tablesIn,
  type SqliteMigrationFailure,
  type SqliteSchema,
} from "../shared/sqlite/database.ts";
import type { SqliteDatabase } from "../shared/sqlite/types.ts";
import { movedBackIndex, sortKeyOf } from "./sort-key.ts";

/**
 * SQLite DDL statements for the telemetry database.
 *
 * Tables:
 * - events: Framework events, but for the ordinary ones of a run, which its exchange tells
 * - routes: Route registration and lifecycle tracking
 * - exchanges: One row per run: caller, outcome, duration, failure and steps
 * - exchange_tags: the tags an exchange carried when it ended or parked
 * - exchange_snapshots: headers and body at an exchange's end, when captured
 * - logs: the application's log lines, after redaction
 * - rollups: meter measurements per series and time bucket, kept apart
 *   from the raw rows so a total survives their retention
 */

/** Create the events table for storing all framework events. */
const CREATE_EVENTS_TABLE = `
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp TEXT NOT NULL,
  context_id TEXT NOT NULL,
  event_name TEXT NOT NULL,
  details TEXT NOT NULL,
  exchange_id TEXT,
  correlation_id TEXT,
  causation_id TEXT,
  sort_key TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`;

/** Create the routes table for tracking route lifecycle. */
const CREATE_ROUTES_TABLE = `
CREATE TABLE IF NOT EXISTS routes (
  id TEXT NOT NULL,
  context_id TEXT NOT NULL,
  registered_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'registered',
  PRIMARY KEY (id, context_id)
)`;

/** Create the exchanges table for tracking exchange lifecycle. */
const CREATE_EXCHANGES_TABLE = `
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
  sort_key TEXT,
  steps TEXT,
  PRIMARY KEY (id, context_id)
)`;

/** Index on events.event_name for filtered queries. */
const CREATE_EVENTS_EVENT_NAME_INDEX = `
CREATE INDEX IF NOT EXISTS idx_events_event_name ON events(event_name)`;

/** Index on events.context_id for context-scoped queries. */
const CREATE_EVENTS_CONTEXT_ID_INDEX = `
CREATE INDEX IF NOT EXISTS idx_events_context_id ON events(context_id)`;

/** What the lists of each table are ordered by. */
const EXCHANGE_ORDER = sortKeyOf("exchanges");
const EVENT_ORDER = sortKeyOf("events");
const LOG_ORDER = sortKeyOf("logs");

/**
 * Index on exchanges in list order. It carries the start, which a time range
 * is checked against.
 */
const CREATE_EXCHANGES_ORDER_INDEX = `
CREATE INDEX IF NOT EXISTS idx_exchanges_order ON exchanges(${EXCHANGE_ORDER}, started_at)`;

/**
 * Index on exchanges by status in list order, for the newest of one status.
 * It carries the route so the counts per route read no row.
 */
const CREATE_EXCHANGES_STATUS_INDEX = `
CREATE INDEX IF NOT EXISTS idx_exchanges_status_order ON exchanges(status, ${EXCHANGE_ORDER}, route_id, started_at)`;

/** Index on exchanges.started_at for time-bucketed queries. */
const CREATE_EXCHANGES_STARTED_AT_INDEX = `
CREATE INDEX IF NOT EXISTS idx_exchanges_started_at ON exchanges(started_at)`;

/**
 * Indexes on exchanges by route. In list order it carries the status and the
 * start, so a route's failures in a time range are found without reading its
 * other rows; by start it serves a route's traffic.
 */
const CREATE_EXCHANGES_ROUTE_INDEX = `
CREATE INDEX IF NOT EXISTS idx_exchanges_route_order ON exchanges(route_id, ${EXCHANGE_ORDER}, status, started_at);
CREATE INDEX IF NOT EXISTS idx_exchanges_route_started_status ON exchanges(route_id, started_at, status)`;

/** Index on exchanges by correlation id, for reading a journey in order. */
const CREATE_EXCHANGES_CORRELATION_INDEX = `
CREATE INDEX IF NOT EXISTS idx_exchanges_journey_order ON exchanges(correlation_id, ${EXCHANGE_ORDER})`;

/**
 * Create the exchange_tags table, one row per tag an exchange carries,
 * keyed by tag for the tag filter.
 */
const CREATE_EXCHANGE_TAGS_TABLE = `
CREATE TABLE IF NOT EXISTS exchange_tags (
  tag TEXT NOT NULL,
  exchange_id TEXT NOT NULL,
  context_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  PRIMARY KEY (tag, exchange_id, context_id)
) WITHOUT ROWID`;

/** Index on an exchange's tags, for its row and for retention. */
const CREATE_EXCHANGE_TAGS_EXCHANGE_INDEX = `
CREATE INDEX IF NOT EXISTS idx_exchange_tags_exchange ON exchange_tags(exchange_id, context_id)`;

/**
 * Index on an exchange's events in time order, for exchange-scoped lookups
 * and for retention, which asks whether a trace has any event past its age.
 */
const CREATE_EVENTS_EXCHANGE_ID_INDEX = `
CREATE INDEX IF NOT EXISTS idx_events_trace ON events(exchange_id, context_id, timestamp)`;

/** Index on events in list order. */
const CREATE_EVENTS_ORDER_INDEX = `
CREATE INDEX IF NOT EXISTS idx_events_order ON events(${EVENT_ORDER})`;

/** Index on events by correlation id, for reading a journey in order. */
const CREATE_EVENTS_CORRELATION_ID_INDEX = `
CREATE INDEX IF NOT EXISTS idx_events_journey_order ON events(correlation_id, ${EVENT_ORDER})`;

/** Create the exchange_snapshots table for storing exchange headers and body. */
const CREATE_EXCHANGE_SNAPSHOTS_TABLE = `
CREATE TABLE IF NOT EXISTS exchange_snapshots (
  exchange_id TEXT NOT NULL,
  context_id TEXT NOT NULL,
  headers TEXT NOT NULL,
  body TEXT,
  truncated INTEGER NOT NULL DEFAULT 0,
  captured_at TEXT NOT NULL,
  PRIMARY KEY (exchange_id, context_id)
)`;

/**
 * Create the logs table: one row per log line, in the shape of an
 * OpenTelemetry log record. `attributes` is the line's bindings as JSON;
 * the ids are copied out of it so a read can filter on them by index.
 */
const CREATE_LOGS_TABLE = `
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
  span_id TEXT,
  sort_key TEXT
)`;

/** Index on logs.timestamp, for age retention. */
const CREATE_LOGS_TIMESTAMP_INDEX = `
CREATE INDEX IF NOT EXISTS idx_logs_timestamp ON logs(timestamp)`;

/** Index on logs in list order. */
const CREATE_LOGS_ORDER_INDEX = `
CREATE INDEX IF NOT EXISTS idx_logs_order ON logs(${LOG_ORDER})`;

/** Index on the lines of one exchange in list order. */
const CREATE_LOGS_EXCHANGE_INDEX = `
CREATE INDEX IF NOT EXISTS idx_logs_exchange_order ON logs(exchange_id, ${LOG_ORDER}) WHERE exchange_id IS NOT NULL`;

/** Index on the lines of one journey in list order. */
const CREATE_LOGS_CORRELATION_INDEX = `
CREATE INDEX IF NOT EXISTS idx_logs_journey_order ON logs(correlation_id, ${LOG_ORDER}) WHERE correlation_id IS NOT NULL`;

/**
 * Create the rollups table: one row per instrument, label set, resolution
 * and bucket. `buckets` holds a histogram's per-bucket counts as JSON, with
 * the bounds they were counted against, so a later change of bounds never
 * merges into rows counted against others.
 */
const CREATE_ROLLUPS_TABLE = `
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
const CREATE_ROLLUPS_AGE_INDEX = `
CREATE INDEX IF NOT EXISTS idx_rollups_age ON rollups(resolution, bucket_start)`;

/** Index on exchanges.causation_id, for walking a journey's tree downwards. */
const CREATE_EXCHANGES_CAUSATION_INDEX = `
CREATE INDEX IF NOT EXISTS idx_exchanges_causation_id ON exchanges(causation_id)`;

/** Index on events.timestamp, for time-range reads and age retention. */
const CREATE_EVENTS_TIMESTAMP_INDEX = `
CREATE INDEX IF NOT EXISTS idx_events_timestamp ON events(timestamp)`;

/**
 * An index for one filter whose column can be empty: in list order, with the
 * status, over the rows that have a value.
 */
const sparseIndex = (name: string, column: string): string => `
CREATE INDEX IF NOT EXISTS idx_exchanges_${name}_order ON exchanges(${column}, ${EXCHANGE_ORDER}, status)
  WHERE ${column} IS NOT NULL`;

/** Index for the principal filter. */
const CREATE_EXCHANGES_PRINCIPAL_INDEX = sparseIndex(
  "principal",
  "principal_subject",
);

/**
 * Index for one person's runs on one route. The principal index serves the
 * person alone: it reads their runs on every route in list order.
 */
const CREATE_EXCHANGES_PRINCIPAL_ROUTE_INDEX = `
CREATE INDEX IF NOT EXISTS idx_exchanges_principal_route_order ON exchanges(principal_subject, route_id, ${EXCHANGE_ORDER}, status)
  WHERE principal_subject IS NOT NULL`;

/** Index for the actor filter. */
const CREATE_EXCHANGES_ACTOR_INDEX = sparseIndex("actor", "actor_subject");

/** Index for the client filter. */
const CREATE_EXCHANGES_CLIENT_INDEX = sparseIndex("client", "client_id");

/** Index for the error code filter. */
const CREATE_EXCHANGES_ERROR_CODE_INDEX = sparseIndex(
  "error_code",
  "error_code",
);

/** Index on exchanges.deferral_id, so a continuation outcome finds the run that parked. */
const CREATE_EXCHANGES_DEFERRAL_INDEX = `
CREATE INDEX IF NOT EXISTS idx_exchanges_deferral_id ON exchanges(deferral_id)`;

/** Index on the snapshots' capture time, for age retention. */
const CREATE_SNAPSHOTS_CAPTURED_INDEX = `
CREATE INDEX IF NOT EXISTS idx_snapshots_captured ON exchange_snapshots(captured_at)`;

/** What a new store is made of. A later version adds a migration, and leaves this as it is. */
const FIRST_VERSION = [
  CREATE_EVENTS_TABLE,
  CREATE_ROUTES_TABLE,
  CREATE_EXCHANGES_TABLE,
  CREATE_EXCHANGE_SNAPSHOTS_TABLE,
  CREATE_EXCHANGE_TAGS_TABLE,
  CREATE_ROLLUPS_TABLE,
  CREATE_LOGS_TABLE,
  CREATE_EVENTS_EVENT_NAME_INDEX,
  CREATE_EVENTS_CONTEXT_ID_INDEX,
  CREATE_EVENTS_TIMESTAMP_INDEX,
  CREATE_EVENTS_EXCHANGE_ID_INDEX,
  CREATE_EVENTS_CORRELATION_ID_INDEX,
  CREATE_EVENTS_ORDER_INDEX,
  CREATE_EXCHANGES_STARTED_AT_INDEX,
  CREATE_EXCHANGES_CAUSATION_INDEX,
  CREATE_EXCHANGES_PRINCIPAL_INDEX,
  CREATE_EXCHANGES_PRINCIPAL_ROUTE_INDEX,
  CREATE_EXCHANGES_ACTOR_INDEX,
  CREATE_EXCHANGES_CLIENT_INDEX,
  CREATE_EXCHANGES_ERROR_CODE_INDEX,
  CREATE_EXCHANGES_DEFERRAL_INDEX,
  CREATE_EXCHANGES_ORDER_INDEX,
  CREATE_EXCHANGES_STATUS_INDEX,
  CREATE_EXCHANGES_ROUTE_INDEX,
  CREATE_EXCHANGES_CORRELATION_INDEX,
  CREATE_EXCHANGE_TAGS_EXCHANGE_INDEX,
  CREATE_SNAPSHOTS_CAPTURED_INDEX,
  CREATE_LOGS_TIMESTAMP_INDEX,
  CREATE_LOGS_ORDER_INDEX,
  CREATE_LOGS_EXCHANGE_INDEX,
  CREATE_LOGS_CORRELATION_INDEX,
  CREATE_ROLLUPS_AGE_INDEX,
  movedBackIndex("events"),
  movedBackIndex("logs"),
  movedBackIndex("exchanges"),
].join(";");

/**
 * Takes the history out of a store from before stores had a version, which
 * kept runs in another form, and leaves the rollups, which did not change.
 *
 * Event ids go on from the last one: a reader that polls by id would miss
 * everything until a new count had passed the id it holds.
 */
const START_AGAIN = `
CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT);
CREATE TEMP TABLE last_event AS SELECT seq FROM sqlite_sequence WHERE name = 'events';
DROP TABLE events;
DROP TABLE IF EXISTS routes;
DROP TABLE IF EXISTS exchanges;
DROP TABLE IF EXISTS exchange_snapshots;
DROP TABLE IF EXISTS exchange_tags;
DROP TABLE IF EXISTS logs;
${FIRST_VERSION};
INSERT INTO sqlite_sequence (name, seq) SELECT 'events', seq FROM last_event;
DROP TABLE last_event`;

/** The version of the store this build writes, and the only one it reads. */
const SCHEMA_VERSION = 1;

/** The table that tells a telemetry store from before stores were stamped. */
const IDENTITY_TABLE = "exchange_snapshots";

/** The store's schema, with a refusal in words an operator can act on. */
export const TELEMETRY_SCHEMA: SqliteSchema = {
  schemaVersion: SCHEMA_VERSION,
  migrations: [START_AGAIN],
  applicationId: SQLITE_APPLICATION_IDS.telemetry,
  identityTable: IDENTITY_TABLE,
  onFailure: (failure) =>
    rcError("RC5003", failure.cause, { message: refusalOf(failure) }),
};

function refusalOf(failure: SqliteMigrationFailure): string {
  switch (failure.kind) {
    case "foreign":
      return `This file is not a telemetry store; ${describeSqliteFile(failure)}. Point telemetry.sqlite.dbPath at its own file.`;
    case "downgrade":
      return `The telemetry store has schema version ${failure.current}, and this build understands ${SCHEMA_VERSION}. Run the newer Routecraft build, or point telemetry.sqlite.dbPath at another file.`;
    default:
      return "The schema of the telemetry store could not be brought up to date.";
  }
}

/** Whether the file holds the history of a build from before stores had a version. */
export function holdsUnversionedHistory(db: SqliteDatabase): boolean {
  return (
    pragma(db, "user_version") === 0 &&
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(IDENTITY_TABLE) != null
  );
}

const OWN_TABLES = new Set([
  "events",
  "routes",
  "exchanges",
  IDENTITY_TABLE,
  "exchange_tags",
  "rollups",
  "logs",
]);

/** The columns telemetry's own `logs` table has had since its first version. */
const LOG_COLUMNS = [
  "timestamp",
  "severity_number",
  "severity_text",
  "body",
  "attributes",
  "context_id",
  "exchange_id",
];

/**
 * Refuse a file from before stores had a version that an application also
 * keeps its own data in: starting again would delete a `logs` table that is
 * not telemetry's, or a trigger on one of the tables, and a version the
 * application set itself says nothing about telemetry's tables.
 *
 * @throws RC5003 when the file is shared
 */
export function refuseSharedFile(db: SqliteDatabase): void {
  if (pragma(db, "application_id") !== 0) return;
  const tables = tablesIn(db);
  if (!tables.includes(IDENTITY_TABLE)) return;
  const ownLogs =
    !tables.includes("logs") || hasColumns(db, "logs", LOG_COLUMNS);
  if (
    pragma(db, "user_version") === 0 &&
    ownLogs &&
    !hasTriggers(db) &&
    tables.every((name) => OWN_TABLES.has(name))
  ) {
    return;
  }
  throw rcError("RC5003", undefined, {
    message:
      "This database holds an application's own data beside the telemetry of an earlier version. Point telemetry.sqlite.dbPath at a file of its own.",
  });
}

function hasColumns(
  db: SqliteDatabase,
  table: string,
  columns: readonly string[],
): boolean {
  const rows = db
    .prepare("SELECT name FROM pragma_table_info(?)")
    .all(table) as Array<{ name: string }>;
  const present = new Set(rows.map((row) => row.name));
  return columns.every((column) => present.has(column));
}

/** Telemetry never made a trigger, so one is always somebody else's. */
function hasTriggers(db: SqliteDatabase): boolean {
  return (
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' LIMIT 1")
      .get() != null
  );
}

/** Whether the file is a telemetry store of the version this build reads. */
export function isReadable(db: SqliteDatabase): boolean {
  return (
    pragma(db, "application_id") === SQLITE_APPLICATION_IDS.telemetry &&
    pragma(db, "user_version") === SCHEMA_VERSION
  );
}

function pragma(
  db: SqliteDatabase,
  name: "user_version" | "application_id",
): number {
  return (db.prepare(`PRAGMA ${name}`).get() as Record<typeof name, number>)[
    name
  ];
}
