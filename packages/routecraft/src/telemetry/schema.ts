/**
 * SQLite DDL statements for the telemetry database.
 *
 * Tables:
 * - events: All framework events (context, route, exchange, step, operation, plugin, error)
 * - routes: Route registration and lifecycle tracking
 * - exchanges: Exchange lifecycle tracking: caller, outcome, duration and failure
 * - exchange_snapshots: headers and body at an exchange's end, when captured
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

/** Index on exchanges.route_id for route-scoped queries. */
export const CREATE_EXCHANGES_ROUTE_ID_INDEX = `
CREATE INDEX IF NOT EXISTS idx_exchanges_route_id ON exchanges(route_id)`;

/** Index on exchanges.status for filtered queries. */
export const CREATE_EXCHANGES_STATUS_INDEX = `
CREATE INDEX IF NOT EXISTS idx_exchanges_status ON exchanges(status)`;

/** Index on exchanges.started_at for time-bucketed queries. */
export const CREATE_EXCHANGES_STARTED_AT_INDEX = `
CREATE INDEX IF NOT EXISTS idx_exchanges_started_at ON exchanges(started_at)`;

/** Composite index on exchanges(route_id, started_at) for per-route time queries. */
export const CREATE_EXCHANGES_ROUTE_STARTED_INDEX = `
CREATE INDEX IF NOT EXISTS idx_exchanges_route_started ON exchanges(route_id, started_at)`;

/** Index on exchanges.correlation_id for correlation chain lookups. */
export const CREATE_EXCHANGES_CORRELATION_INDEX = `
CREATE INDEX IF NOT EXISTS idx_exchanges_correlation_id ON exchanges(correlation_id)`;

/** Index on events.exchange_id for exchange-scoped event lookups. */
export const CREATE_EVENTS_EXCHANGE_ID_INDEX = `
CREATE INDEX IF NOT EXISTS idx_events_exchange_id ON events(exchange_id)`;

/** Index on events.correlation_id for correlation chain event lookups. */
export const CREATE_EVENTS_CORRELATION_ID_INDEX = `
CREATE INDEX IF NOT EXISTS idx_events_correlation_id ON events(correlation_id)`;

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

/** Index on exchanges.causation_id, for walking a journey's tree downwards. */
export const CREATE_EXCHANGES_CAUSATION_INDEX = `
CREATE INDEX IF NOT EXISTS idx_exchanges_causation_id ON exchanges(causation_id)`;

/** Index on events.timestamp, for time-range reads and age retention. */
export const CREATE_EVENTS_TIMESTAMP_INDEX = `
CREATE INDEX IF NOT EXISTS idx_events_timestamp ON events(timestamp)`;

/** Index on exchanges.principal_subject, for the principal filter. */
export const CREATE_EXCHANGES_PRINCIPAL_INDEX = `
CREATE INDEX IF NOT EXISTS idx_exchanges_principal ON exchanges(principal_subject, principal_issuer)`;

/** Index on exchanges.error_code, for the error code filter. */
export const CREATE_EXCHANGES_ERROR_CODE_INDEX = `
CREATE INDEX IF NOT EXISTS idx_exchanges_error_code ON exchanges(error_code)`;

/** Index on exchanges.deferral_id, so a continuation outcome finds the run that parked. */
export const CREATE_EXCHANGES_DEFERRAL_INDEX = `
CREATE INDEX IF NOT EXISTS idx_exchanges_deferral_id ON exchanges(deferral_id)`;

/**
 * A backfill reads the events of each exchange, so the events index on
 * `exchange_id` must exist before it runs; it is otherwise created after
 * every column is in place.
 */
const EVENTS_BY_EXCHANGE = `CREATE INDEX IF NOT EXISTS idx_events_exchange_id ON events(exchange_id);`;

/** The details of the first event of one kind recorded for the row's exchange. */
function eventOf(name: string, path: string): string {
  return `(SELECT json_extract(e.details, '${path}') FROM events e
     WHERE e.exchange_id = exchanges.id AND e.context_id = exchanges.context_id
       AND e.event_name = '${name}' AND json_valid(e.details)
     ORDER BY e.id LIMIT 1)`;
}

/** Moves a parked row to the outcome its deferral's event recorded. */
function settledBy(outcome: "resumed" | "expired" | "denied"): string {
  return `UPDATE exchanges SET status = '${outcome}'
    WHERE status = 'deferred' AND deferral_id IN (
      SELECT json_extract(details, '$.deferralId') FROM events
      WHERE event_name = 'route:exchange:${outcome}' AND json_valid(details));`;
}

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
  /** Fills the new column on the rows already stored, run once right after it is added. */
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
    backfill: `${EVENTS_BY_EXCHANGE}
      UPDATE exchanges SET principal_subject = ${eventOf("route:exchange:started", "$.principal.subject")}`,
  },
  {
    table: "exchanges",
    column: "principal_issuer",
    definition: "TEXT",
    backfill: `UPDATE exchanges SET principal_issuer = ${eventOf("route:exchange:started", "$.principal.issuer")}
      WHERE principal_subject IS NOT NULL`,
  },
  {
    table: "exchanges",
    column: "actor_subject",
    definition: "TEXT",
    backfill: `UPDATE exchanges SET actor_subject = ${eventOf("route:exchange:started", "$.principal.actorSubject")}
      WHERE principal_subject IS NOT NULL`,
  },
  {
    table: "exchanges",
    column: "deferral_id",
    definition: "TEXT",
    backfill: `${EVENTS_BY_EXCHANGE}
      UPDATE exchanges SET deferral_id = ${eventOf("route:exchange:deferred", "$.deferralId")};
      UPDATE exchanges SET status = 'deferred' WHERE deferral_id IS NOT NULL AND status = 'started';
      ${settledBy("resumed")} ${settledBy("expired")} ${settledBy("denied")}`,
  },
  {
    table: "exchanges",
    column: "error_code",
    definition: "TEXT",
    backfill: `${EVENTS_BY_EXCHANGE}
      UPDATE exchanges SET error_code = ${eventOf("route:exchange:failed", "$.error.rc")}
      WHERE status = 'failed'`,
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
  CREATE_EXCHANGES_ERROR_CODE_INDEX,
  CREATE_EXCHANGES_DEFERRAL_INDEX,
] as const;

/** All DDL statements in execution order. */
export const ALL_DDL = [
  CREATE_EVENTS_TABLE,
  CREATE_ROUTES_TABLE,
  CREATE_EXCHANGES_TABLE,
  CREATE_EVENTS_EVENT_NAME_INDEX,
  CREATE_EVENTS_CONTEXT_ID_INDEX,
  CREATE_EVENTS_TIMESTAMP_INDEX,
  CREATE_EXCHANGES_ROUTE_ID_INDEX,
  CREATE_EXCHANGES_STATUS_INDEX,
  CREATE_EXCHANGES_STARTED_AT_INDEX,
  CREATE_EXCHANGES_ROUTE_STARTED_INDEX,
  CREATE_EXCHANGES_CORRELATION_INDEX,
  CREATE_EXCHANGE_SNAPSHOTS_TABLE,
] as const;
