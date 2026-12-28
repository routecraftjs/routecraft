import type { SqliteConnection } from "./sqlite-connection.ts";
import type { RowWriter } from "./sqlite-write-queue.ts";
import type { TelemetryEvent } from "./types.ts";

/** An event on its way to the store. */
export interface BufferedEvent extends TelemetryEvent {
  /** The event's place in the order lists are sorted by. */
  readonly sortKey?: string;
}

/**
 * Writer for the SQLite `events` table.
 *
 * This is a SQLite-specific materialized view of the raw event stream.
 * External backends derive the same view from trace data.
 */
export class SqliteEventWriter {
  private readonly insertStmt: { run(...params: unknown[]): unknown };

  constructor(
    connection: SqliteConnection,
    private readonly rows: RowWriter,
  ) {
    this.insertStmt = connection.db.prepare(
      "INSERT INTO events (timestamp, context_id, event_name, details, exchange_id, correlation_id, causation_id, sort_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
  }

  write(event: BufferedEvent): void {
    this.rows.add({
      statement: this.insertStmt,
      params: [
        event.timestamp,
        event.contextId,
        event.eventName,
        event.details,
        event.exchangeId ?? null,
        event.correlationId ?? null,
        event.causationId ?? null,
        event.sortKey ?? null,
      ],
      failure: "Failed to write telemetry event",
      bindings: { eventName: event.eventName },
      ...(event.eventName === "auth:rejected" ? { security: true } : {}),
    });
  }
}
