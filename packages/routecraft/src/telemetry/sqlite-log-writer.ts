import type { SqliteConnection } from "./sqlite-connection.ts";
import type { Counter } from "./meter.ts";
import { rowOf, type BufferedLog, type LogRow } from "./log-sink.ts";

/** Lines, and characters, held for the next write; past either, new lines are dropped. */
const MAX_BUFFERED_LINES = 10_000;
const MAX_BUFFERED_LENGTH = 16 * 1024 * 1024;

/** Lines one transaction writes, so a burst does not hold the event loop. */
const MAX_BATCH = 1_000;

/**
 * Buffered batch writer for the `logs` table.
 *
 * A write never runs on the logging call: a full batch is written on the
 * next turn of the event loop, anything less on the flush interval. A batch
 * the store refuses is dropped and counted, never retried, so a store that
 * stays down costs log lines and nothing else.
 */
export class SqliteLogWriter {
  /** Whether lines are still taken: false once the plugin stopped. */
  open = true;
  private buffer: BufferedLog[] = [];
  private buffered = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private scheduled = false;
  private failing = false;
  private readonly insert: (rows: LogRow[]) => void;

  constructor(
    private readonly connection: SqliteConnection,
    private readonly dropped: Counter,
    private readonly batchSize: number,
    flushIntervalMs: number,
  ) {
    const statement = connection.db.prepare(
      `INSERT INTO logs (timestamp, severity_number, severity_text, body, attributes,
         context_id, route_id, exchange_id, correlation_id, trace_id, span_id, sort_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.insert = connection.db.transaction((rows: LogRow[]) => {
      for (const row of rows) {
        statement.run(
          row.timestamp,
          row.severityNumber,
          row.level,
          row.body,
          row.attributes,
          row.contextId,
          row.routeId,
          row.exchangeId,
          row.correlationId,
          row.traceId,
          row.spanId,
          row.sortKey,
        );
      }
    });
    this.timer = setInterval(() => this.flush(), flushIntervalMs);
    this.timer.unref?.();
  }

  write(entry: BufferedLog): void {
    if (!this.open) return;
    if (
      this.buffer.length >= MAX_BUFFERED_LINES ||
      this.buffered + entry.line.length > MAX_BUFFERED_LENGTH
    ) {
      this.dropped.add(1, { reason: "buffer_full" });
      return;
    }
    this.buffer.push(entry);
    this.buffered += entry.line.length;
    if (this.buffer.length >= this.batchSize) this.schedule();
  }

  /** Writes one batch; what is left over goes on the next turn. */
  flush(): void {
    const batch = this.buffer.splice(0, MAX_BATCH);
    if (batch.length === 0) return;
    for (const entry of batch) this.buffered -= entry.line.length;
    if (this.buffer.length > 0) this.schedule();
    try {
      this.insert(batch.map(rowOf));
      this.failing = false;
    } catch (err) {
      this.dropped.add(batch.length, { reason: "write_failed" });
      if (this.failing) return;
      this.failing = true;
      // Telemetry's own lines are never stored, so this cannot feed itself.
      this.connection.logger?.warn(
        { err, dropped: batch.length },
        "Failed to store log lines; lines are dropped until a write succeeds",
      );
    }
  }

  /** Takes no more lines and writes what is buffered. */
  close(): void {
    this.open = false;
    clearInterval(this.timer);
    while (this.buffer.length > 0) this.flush();
  }

  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      this.flush();
    });
  }
}
