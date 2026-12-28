import {
  isSqliteBusy,
  sqliteWriteTransaction,
} from "../shared/sqlite/database.ts";
import type { SqliteConnection } from "./sqlite-connection.ts";

/**
 * Writes, and characters, held while the store refuses them. Past either, the
 * oldest go, security records last: a sink that stays down must never exhaust
 * the host process.
 */
const MAX_HELD_WRITES = 10_000;
const MAX_HELD_LENGTH = 64 * 1024 * 1024;

/** Characters that send a group early, so large payloads do not hold the thread in one go. */
const FLUSH_LENGTH = 1024 * 1024;

/** Codes that say the store cannot take any write now, not that this row is wrong. */
const STORE_FAULT =
  /^SQLITE_(IOERR|FULL|READONLY|CANTOPEN|NOMEM|CORRUPT|NOTADB|PROTOCOL|INTERRUPT|MISUSE)/;

/** One row for the store. */
export interface RowWrite {
  readonly statement: { run(...params: unknown[]): unknown };
  readonly params: readonly unknown[];
  /** The warning when the store refuses this row. */
  readonly failure: string;
  /** What names the row in that warning. */
  readonly bindings: Record<string, unknown>;
  /** The row that belongs to this one follows at once, so a group does not end here. */
  readonly continues?: true;
  /** A security record: the last to go when the store stays down. */
  readonly security?: true;
}

/** Where rows go; the application's is a {@link SqliteWriteQueue}. */
export interface RowWriter {
  add(write: RowWrite): void;
  /**
   * Registers a source that holds back rows which may still change. It is
   * asked to add them each interval and before a read, not when a group is
   * full: under load most of what it holds is about to be final.
   */
  drawFrom(source: () => void): void;
}

function lengthOf(write: RowWrite): number {
  let length = 0;
  for (const param of write.params) {
    if (typeof param === "string") length += param.length;
  }
  return length;
}

function isStoreFault(err: unknown): boolean {
  if (isSqliteBusy(err)) return true;
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && STORE_FAULT.test(code);
}

/**
 * Holds rows and writes them as one transaction, in the order they came.
 *
 * A transaction per row waits for the disk every time, on the thread that
 * serves requests. Exchanges, snapshots and events share this queue, so a
 * group holds a run together with its events. A process that dies loses what
 * is still held, at most one flush interval.
 *
 * A row that breaks a constraint is logged and skipped. A store that takes no
 * writes keeps the whole group for the next interval.
 */
export class SqliteWriteQueue implements RowWriter {
  private held: RowWrite[] = [];
  private heldLength = 0;
  /** The last flush failed: only the timer tries again, not every new row. */
  private failing = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly sources: Array<() => void> = [];
  private drawing = false;

  constructor(
    private readonly connection: SqliteConnection,
    private readonly batchSize: number,
    flushIntervalMs: number,
  ) {
    this.timer = setInterval(() => this.flush(), flushIntervalMs);
    this.timer.unref?.();
  }

  drawFrom(source: () => void): void {
    this.sources.push(source);
  }

  add(write: RowWrite): void {
    this.held.push(write);
    this.heldLength += lengthOf(write);
    if (this.failing) {
      this.dropOldest();
    } else if (
      write.continues !== true &&
      !this.drawing &&
      (this.held.length >= this.batchSize || this.heldLength >= FLUSH_LENGTH)
    ) {
      this.write();
    }
  }

  /** Writes everything held, here and by the sources. */
  flush(): void {
    this.drawing = true;
    try {
      for (const source of this.sources) source();
    } finally {
      this.drawing = false;
    }
    this.write();
  }

  private write(): void {
    if (this.held.length === 0) return;
    const { db, logger } = this.connection;
    try {
      sqliteWriteTransaction(db, () => {
        for (const write of this.held) {
          try {
            write.statement.run(...write.params);
          } catch (err) {
            if (isStoreFault(err)) throw err;
            logger?.warn({ err, ...write.bindings }, write.failure);
          }
        }
      });
    } catch (err) {
      this.failing = true;
      logger?.warn(
        { err, held: this.held.length },
        "Failed to write telemetry rows; retaining them for retry",
      );
      this.dropOldest();
      return;
    }
    this.failing = false;
    this.held = [];
    this.heldLength = 0;
  }

  /** Writes what is held before a read, unless the store is refusing writes. */
  flushForRead(): void {
    if (!this.failing) this.flush();
  }

  /** Stops the timer and writes what is held; nothing retries after this. */
  close(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.flush();
  }

  private dropOldest(): void {
    if (
      this.held.length <= MAX_HELD_WRITES &&
      this.heldLength <= MAX_HELD_LENGTH
    ) {
      return;
    }
    // A tenth more than needed, so an outage does not shift the array on every row.
    const keepWrites = MAX_HELD_WRITES * 0.9;
    const keepLength = MAX_HELD_LENGTH * 0.9;
    const before = this.held.length;
    let count = before;
    const dropWhile = (mayGo: (write: RowWrite) => boolean): void => {
      this.held = this.held.filter((write) => {
        const fits = count <= keepWrites && this.heldLength <= keepLength;
        if (fits || !mayGo(write)) return true;
        this.heldLength -= lengthOf(write);
        count--;
        return false;
      });
    };
    dropWhile((write) => write.security !== true);
    dropWhile(() => true);
    const dropped = before - count;
    this.connection.logger?.warn(
      { dropped },
      "Telemetry rows exceeded what is held while the store refuses writes; dropped the oldest",
    );
  }
}
