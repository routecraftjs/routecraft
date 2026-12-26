import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { defaultLogger, type Logger } from "../../logger.ts";
import type { ResolvedSqliteDriver } from "./driver.ts";
import {
  isSqliteBusy,
  migrateSqlite,
  needsRewrite,
  type SqliteSchema,
} from "./database.ts";
import type { SqliteDatabase } from "./types.ts";

/** How long a write waits on another connection's lock. */
const BUSY_TIMEOUT_MS = 5_000;

/** How long an open waits for its turn to rewrite an older file. */
const REWRITE_WAIT_MS = 120_000;

/** The pauses between two tries at a lock another connection holds. */
const FIRST_PAUSE_MS = 50;
const LONGEST_REWRITE_PAUSE_MS = 2_000;
const LONGEST_ERASE_PAUSE_MS = 60_000;

/** What {@link openSqliteStore} opens. */
export interface SqliteStoreOptions {
  readonly driver: ResolvedSqliteDriver;
  /** A path from `resolveDatabasePath`. */
  readonly path: string;
  /**
   * The store's versioned schema, or, for a store that only ever adds to
   * its tables, the function that creates and extends them.
   */
  readonly schema: SqliteSchema | ((db: SqliteDatabase) => void);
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
 * What a store deletes is gone from the file: `secure_delete` overwrites
 * the row, and {@link SqliteStore.erase} empties the write-ahead log, which
 * holds a copy until then. Either one alone leaves the text readable.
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
   * after a delete and await it before saying the data is gone.
   *
   * Calls made together share one run. While another connection still reads
   * the log it cannot be emptied: this resolves all the same, logs one
   * warning, and goes on trying in the background, at close, and at the
   * next open.
   */
  erase(): Promise<void> {
    return (this.#erasing ??= Promise.resolve().then(() => {
      this.#erasing = undefined;
      this.eraseNow();
    }));
  }

  /** {@link erase} without waiting for calls to share it. */
  eraseNow(): void {
    if (this.#closed || !this.#logged) return;
    if (this.#emptyLog()) {
      clearTimeout(this.#retry);
      this.#retry = undefined;
      this.#pause = FIRST_PAUSE_MS;
      return;
    }
    if (this.#retry !== undefined) return;
    if (this.#pause === FIRST_PAUSE_MS) {
      (this.#logger ?? defaultLogger()).warn(
        { path: this.#path },
        "Deleted data is still in the store's write-ahead log, because another connection reads it. It is removed once that reader lets go.",
      );
    }
    this.#retry = setTimeout(() => {
      this.#retry = undefined;
      this.#pause = Math.min(this.#pause * 2, LONGEST_ERASE_PAUSE_MS);
      this.eraseNow();
    }, this.#pause);
    this.#retry.unref?.();
  }

  /** Whether the log is empty now. Never waits: a wait would hold the whole thread. */
  #emptyLog(): boolean {
    try {
      return withoutWaiting(this.db, () => {
        // A lock is reported in the row, not thrown.
        const row = this.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as
          { busy: number } | null | undefined;
        return !row?.busy;
      });
    } catch {
      return false;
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
  const { driver, path, schema, journal = "wal" } = options;
  if (options.prepareFile) options.prepareFile();
  else if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new driver.Database(path) as D;
  try {
    // Set because the drivers disagree: 5 s in better-sqlite3, 0 in bun:sqlite.
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    db.exec(`PRAGMA journal_mode = ${journal}`);
    db.exec("PRAGMA secure_delete = ON");
    if (typeof schema === "function") schema(db);
    else {
      if (path !== ":memory:") await rewriteOlder(db, schema, options);
      migrateSqlite(db, schema);
    }
    const store = new SqliteStore(db, options);
    store.eraseNow();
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

async function rewriteOlder(
  db: SqliteDatabase,
  schema: SqliteSchema,
  { path, logger }: SqliteStoreOptions,
): Promise<void> {
  const until = performance.now() + REWRITE_WAIT_MS;
  let waited = false;
  for (let pause = FIRST_PAUSE_MS; ; pause *= 2) {
    try {
      // Asked again before every try: another instance may have done it.
      if (!needsRewrite(db, schema)) return;
      withoutWaiting(db, () => db.exec("VACUUM"));
      return;
    } catch (cause) {
      if (!isSqliteBusy(cause) || performance.now() >= until) {
        throw schema.onFailure({
          kind: "rewrite",
          cause,
          current: 0,
          tables: [],
          applicationId: 0,
        });
      }
    }
    if (!waited) {
      waited = true;
      (logger ?? defaultLogger()).warn(
        { path },
        "Waiting for another connection before rewriting a store of an earlier version.",
      );
    }
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(pause, LONGEST_REWRITE_PAUSE_MS)),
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
