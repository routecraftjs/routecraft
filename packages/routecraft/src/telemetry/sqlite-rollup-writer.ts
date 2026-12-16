import type { SqliteConnection } from "./sqlite-connection.ts";
import {
  mergeInto,
  ROLLUP_RESOLUTIONS,
  type MeterRecorder,
  type RollupCell,
  type RollupResolution,
  type RollupStats,
} from "./meter.ts";

interface StoredRow {
  kind: string;
  count: number;
  sum: number;
  min: number;
  max: number;
  bounds: string | null;
  buckets: string | null;
}

/**
 * Moves a {@link MeterRecorder}'s cells into the `rollups` table, adding
 * each minute to its minute, hour and day rows in one transaction, on the
 * same cadence as the event writer.
 *
 * A histogram row keeps the bounds it was counted against. A cell counted
 * against other bounds (the instrument was redeclared across a deploy)
 * keeps the row's count, sum, min and max and starts its buckets over,
 * rather than adding bucket counts that mean different ranges.
 *
 * Each flush is one `BEGIN IMMEDIATE` transaction: it reads rows and writes
 * them back, and a deferred transaction sharing a WAL file with another
 * writer could not upgrade to the write lock.
 */
export class SqliteRollupWriter {
  private readonly select: {
    get(...params: unknown[]): unknown;
  };
  private readonly upsert: { run(...params: unknown[]): unknown };
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly connection: SqliteConnection,
    private readonly recorder: MeterRecorder,
    flushIntervalMs: number,
  ) {
    const db = connection.db;
    this.select = db.prepare(
      `SELECT kind, count, sum, min, max, bounds, buckets FROM rollups
       WHERE instrument = ? AND resolution = ? AND bucket_start = ? AND labels = ?`,
    );
    this.upsert = db.prepare(
      `INSERT OR REPLACE INTO rollups
         (instrument, kind, labels, resolution, bucket_start, count, sum, min, max, bounds, buckets)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.timer = setInterval(() => this.flush(), flushIntervalMs);
    this.timer.unref?.();
  }

  /** Writes what the recorder gathered; on failure the cells go back to it. */
  flush(): void {
    const cells = this.recorder.drain();
    if (cells.length === 0) return;
    try {
      this.writeAll(cells);
    } catch (err) {
      this.recorder.restore(cells);
      this.connection.logger?.warn(
        { err, cells: cells.length },
        "Failed to write telemetry rollups; retaining for retry",
      );
    }
  }

  /** Stops the timer and writes what is left; nothing retries after this. */
  close(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    const cells = this.recorder.drain();
    if (cells.length === 0) return;
    try {
      this.writeAll(cells);
    } catch (err) {
      this.connection.logger?.warn(
        { err, cells: cells.length },
        "Failed to write telemetry rollups on stop; these measurements are lost",
      );
    }
  }

  private writeAll(cells: readonly RollupCell[]): void {
    const db = this.connection.db;
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const cell of cells) {
        for (const resolution of Object.keys(
          ROLLUP_RESOLUTIONS,
        ) as RollupResolution[]) {
          this.add(cell, resolution);
        }
      }
      db.exec("COMMIT");
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // The failed statement may have rolled the transaction back already.
      }
      throw err;
    }
  }

  private add(cell: RollupCell, resolution: RollupResolution): void {
    const width = ROLLUP_RESOLUTIONS[resolution].width;
    const start = Math.floor(cell.minute / width) * width;
    const bounds =
      cell.bounds === undefined ? null : JSON.stringify(cell.bounds);
    const row = this.select.get(
      cell.instrument,
      resolution,
      start,
      cell.labels,
    ) as StoredRow | null | undefined;
    const merged: RollupStats = {
      count: cell.count,
      sum: cell.sum,
      min: cell.min,
      max: cell.max,
      buckets: cell.buckets === undefined ? undefined : [...cell.buckets],
    };
    if (row && row.kind === cell.kind) {
      mergeInto(merged, {
        count: row.count,
        sum: row.sum,
        min: row.min,
        max: row.max,
        buckets:
          row.buckets === null || row.bounds !== bounds
            ? undefined
            : (JSON.parse(row.buckets) as number[]),
      });
    }
    this.upsert.run(
      cell.instrument,
      cell.kind,
      cell.labels,
      resolution,
      start,
      merged.count,
      merged.sum,
      merged.min,
      merged.max,
      bounds,
      merged.buckets === undefined ? null : JSON.stringify(merged.buckets),
    );
  }
}
