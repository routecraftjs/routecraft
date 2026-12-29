import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { defaultLogger, type Logger } from "../../logger.ts";
import type { ResolvedSqliteDriver } from "./driver.ts";
import {
  isSqliteBusy,
  migrateSqlite,
  needsRewrite,
  refuseForeignFile,
  type SqliteSchema,
} from "./database.ts";
import type { SqliteDatabase } from "./types.ts";

/** How long a write, or an open, waits on another connection's lock. */
const BUSY_TIMEOUT_MS = 5_000;

/** How long an open waits for its turn to rewrite an older file. */
const REWRITE_WAIT_MS = 120_000;

/** The pauses between two tries at a lock another connection holds. */
const FIRST_PAUSE_MS = 50;
const LONGEST_OPEN_PAUSE_MS = 2_000;
const LONGEST_ERASE_PAUSE_MS = 60_000;

/** What {@link openSqliteStore} opens. */
export interface SqliteStoreOptions {
  readonly driver: ResolvedSqliteDriver;
  /** A path from `resolveDatabasePath`. */
  readonly path: string;
  readonly schema: SqliteSchema;
  /** Looks at the file before anything in it changes, and may throw to refuse it. */
  readonly beforeSchema?: (db: SqliteDatabase) => void;
  /** WAL by default, which lets a reader proceed under a writer. */
  readonly journal?: "wal" | "delete";
  /** Runs before the driver opens the file, instead of creating its folder. */
  readonly prepareFile?: () => void;
  /** Told when a lock keeps the store waiting; the default logger otherwise. */
  readonly logger?: Pick<Logger, "warn"> | undefined;
}

/**
 * An open database file of one of the framework's stores.
 *
 * What a store deletes is overwritten: `secure_delete` overwrites the row,
 * and {@link SqliteStore.erase} empties the write-ahead log, which holds a
 * copy until then. Either one alone leaves the text readable.
 *
 * What neither reaches is the stale copy SQLite leaves in the unused part
 * of a page when it moves rows between pages: a short piece of a row
 * deleted later can stay there until the page is reused or the file is
 * vacuumed.
 */
export class SqliteStore<D extends SqliteDatabase = SqliteDatabase> {
  readonly db: D;
  readonly #path: string;
  readonly #logger: Pick<Logger, "warn"> | undefined;
  /** Whether deletes leave a copy in a log beside the file. */
  readonly #logged: boolean;
  #erasing: Promise<void> | undefined;
  #retry: ReturnType<typeof setTimeout> | undefined;
  #pause = FIRST_PAUSE_MS;
  #closed = false;

  /** Use {@link openSqliteStore}, which prepares the file first. */
  constructor(db: D, options: SqliteStoreOptions) {
    this.db = db;
    this.#path = options.path;
    this.#logger = options.logger;
    this.#logged = options.journal !== "delete" && options.path !== ":memory:";
  }

  /**
   * Remove what was deleted so far from the write-ahead log too. Call it
   * after a delete and await it.
   *
   * Calls made together share one run, since each waits for the disk.
   * While another connection still reads the log it cannot be emptied: this
   * resolves all the same, logs one warning, and goes on trying in the
   * background, at close, and at the next open.
   */
  erase(): Promise<void> {
    return (this.#erasing ??= Promise.resolve().then(() => {
      this.#erasing = undefined;
      this.#eraseNow();
    }));
  }

  #eraseNow(): void {
    if (this.#closed || !this.#logged) return;
    const failure = this.#emptyLog();
    if (failure === undefined) {
      clearTimeout(this.#retry);
      this.#retry = undefined;
      this.#pause = FIRST_PAUSE_MS;
      return;
    }
    if (this.#retry !== undefined) return;
    if (this.#pause === FIRST_PAUSE_MS) {
      (this.#logger ?? defaultLogger()).warn(
        { path: this.#path, ...(failure.cause ? { err: failure.cause } : {}) },
        failure.cause
          ? "Deleted data is still in the store's write-ahead log, which could not be emptied. It is tried again."
          : "Deleted data is still in the store's write-ahead log, because another connection reads it. It is removed once that reader lets go.",
      );
    }
    this.#retry = setTimeout(() => {
      this.#retry = undefined;
      this.#pause = Math.min(this.#pause * 2, LONGEST_ERASE_PAUSE_MS);
      this.#eraseNow();
    }, this.#pause);
    this.#retry.unref?.();
  }

  /**
   * Empty the log, or say what stood in the way: a `cause`, or none when it
   * is another connection's lock. Never waits, which would hold the thread.
   */
  #emptyLog(): { readonly cause?: unknown } | undefined {
    try {
      return withoutWaiting(this.db, () => {
        // A lock is reported in the row, not thrown.
        const row = this.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as
          { busy: number } | null | undefined;
        return row?.busy ? {} : undefined;
      });
    } catch (cause) {
      return isSqliteBusy(cause) ? {} : { cause };
    }
  }

  close(): void {
    if (this.#closed) return;
    clearTimeout(this.#retry);
    if (this.#logged) this.#emptyLog();
    this.#closed = true;
    this.db.close();
  }
}

/**
 * Open (creating if absent) the database file of a store: its journal, its
 * locks, its schema, and the overwriting of what it deletes.
 *
 * A file from before deletes were overwritten is rewritten once, which
 * takes free disk of up to twice its size. Several instances may open one
 * file at the same time; one rewrites it and the others wait.
 *
 * @throws The driver's error when the file cannot be opened, and the
 *   schema's own error when it is refused, rewritten or migrated in vain
 */
export async function openSqliteStore<
  D extends SqliteDatabase = SqliteDatabase,
>(options: SqliteStoreOptions): Promise<SqliteStore<D>> {
  const { driver, path } = options;
  if (path !== ":memory:") {
    if (options.prepareFile) options.prepareFile();
    else mkdirSync(dirname(path), { recursive: true });
  }
  const db = new driver.Database(path) as D;
  try {
    await prepareDatabase(db, options);
    const store = new SqliteStore(db, options);
    await store.erase();
    return store;
  } catch (cause) {
    // No store owns the handle yet, and an unclosed one leaves the file locked.
    try {
      db.close();
    } catch {
      // Already unusable; the original cause is what matters.
    }
    throw cause;
  }
}

/**
 * Set the pragmas, rewrite an older file, and bring the schema up to date.
 *
 * Every step is tried again while another connection holds a lock. The
 * rewrite is not repeated by the instance that did it: its lock is free
 * before the file says it is rewritten, so two instances could otherwise go
 * on rewriting in turn.
 */
async function prepareDatabase(
  db: SqliteDatabase,
  { path, schema, beforeSchema, journal = "wal", logger }: SqliteStoreOptions,
): Promise<void> {
  const started = performance.now();
  let limit = BUSY_TIMEOUT_MS;
  let rewriting = false;
  let rewritten = false;
  let waited = false;
  for (let pause = FIRST_PAUSE_MS; ; pause *= 2) {
    try {
      withoutWaiting(db, () => {
        // Before the journal mode, which the file keeps: a refused one is not ours to change.
        refuseForeignFile(db, schema);
        beforeSchema?.(db);
        db.exec(`PRAGMA journal_mode = ${journal}`);
        db.exec("PRAGMA secure_delete = ON");
        rewriting =
          !rewritten && path !== ":memory:" && needsRewrite(db, schema);
        if (rewriting) {
          limit = REWRITE_WAIT_MS;
          db.exec("VACUUM");
          rewriting = false;
          rewritten = true;
        }
        migrateSqlite(db, schema);
      });
      return;
    } catch (cause) {
      if (!isSqliteBusy(cause) || performance.now() - started >= limit) {
        if (!rewriting) throw cause;
        throw schema.onFailure({
          kind: "rewrite",
          cause,
          current: 0,
          tables: [],
          applicationId: 0,
        });
      }
    }
    if (rewriting && !waited) {
      waited = true;
      (logger ?? defaultLogger()).warn(
        { path },
        "Waiting for another connection before rewriting a store of an earlier version.",
      );
    }
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(pause, LONGEST_OPEN_PAUSE_MS)),
    );
  }
}

/** Run `work` so that a lock fails it at once, and not after a wait that holds the thread. */
function withoutWaiting<T>(db: SqliteDatabase, work: () => T): T {
  db.exec("PRAGMA busy_timeout = 0");
  try {
    return work();
  } finally {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  }
}
