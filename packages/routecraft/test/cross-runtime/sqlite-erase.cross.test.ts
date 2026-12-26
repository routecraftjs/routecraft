import { afterAll, describe, expect, test, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteCredentialStore } from "../../src/plugins/credentials/sqlite-store.ts";
import { SqliteDeferralStore } from "../../src/plugins/deferral/sqlite-store.ts";
import {
  resolveSqliteDriver,
  type SqliteDriverLoaders,
} from "../../src/shared/sqlite/driver.ts";
import type {
  SqliteDatabase,
  SqliteDatabaseConstructor,
} from "../../src/shared/sqlite/types.ts";
import { SqliteConnection } from "../../src/telemetry/sqlite-connection.ts";

/**
 * What a store deletes is gone from its files, on both drivers.
 *
 * SQLite leaves deleted text readable in two places, the freed pages of the
 * file and its write-ahead log, and the drivers ship different defaults for
 * the settings that decide it. So this is checked on the bytes on disk, with
 * the store still open.
 */

const scratch = mkdtempSync(join(tmpdir(), "rc-erase-cross-"));

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** Long enough to fill overflow pages of its own. */
const WORD = "erase-me-";
const TEXT = WORD.repeat(2_000);
const LONG_AGO = new Date("2026-01-01T00:00:00.000Z");

/** How often the word stands in any file of the database. */
function hits(path: string): number {
  return ["", "-wal", "-journal"]
    .map((suffix) => path + suffix)
    .filter((file) => existsSync(file))
    .reduce(
      (sum, file) => sum + readFileSync(file, "latin1").split(WORD).length - 1,
      0,
    );
}

async function openRaw(path: string): Promise<SqliteDatabase> {
  const { Database } = await resolveSqliteDriver("test");
  return new Database(path);
}

/** The real driver, with its VACUUM in the hands of the test. */
async function onVacuum(
  vacuum: (run: () => void) => void,
): Promise<SqliteDriverLoaders> {
  const { Database } = await resolveSqliteDriver("test");
  const load = async (): Promise<SqliteDatabaseConstructor> =>
    class {
      constructor(path: string) {
        const db = new Database(path);
        const exec = db.exec.bind(db);
        db.exec = (sql: string) =>
          sql === "VACUUM" ? vacuum(() => exec(sql)) : exec(sql);
        return db;
      }
    } as unknown as SqliteDatabaseConstructor;
  return { bun: load, node: load };
}

function fullDisk(): Promise<SqliteDriverLoaders> {
  return onVacuum(() => {
    throw new Error("database or disk is full");
  });
}

async function settledDeferral(store: SqliteDeferralStore): Promise<void> {
  await store.create({
    id: "d",
    format: 3,
    routeId: "payout",
    position: 2,
    continuationHash: "c".repeat(64),
    actionFingerprint: "f".repeat(64),
    exchange: { body: TEXT, headers: { "routecraft.id": "ex-1" } },
    schema: { hash: "e".repeat(64) },
    waitingFor: "resume",
    deferredAt: LONG_AGO,
  });
  const claimed = await store.claimExpiry("d", LONG_AGO);
  if (!claimed.won) throw new Error("The claim was lost");
  const claim = (await store.get("d"))!.claim!;
  await store.markExpired("d", claim.id);
}

/** Leave a file as a version that did not overwrite its deletes left it. */
async function age(path: string, version: number): Promise<void> {
  const db = await openRaw(path);
  db.exec("PRAGMA secure_delete = OFF");
  db.exec("DELETE FROM deferrals");
  db.exec(`PRAGMA user_version = ${version}`);
  db.close();
}

describe("deleted text (cross-runtime)", () => {
  /**
   * @case A settled approval is purged
   * @preconditions A deferral store on disk with one expired record whose body holds a known word
   * @expectedResult The word is in the files before the purge and in none of them after it, with the store still open
   */
  test("leaves no trace in a deferral store", async () => {
    const path = join(scratch, "deferrals.db");
    const store = await SqliteDeferralStore.open({ path });
    try {
      await settledDeferral(store);
      expect(hits(path)).toBeGreaterThan(0);
      expect(await store.purgeSettled(new Date(Date.now() + 1_000))).toBe(1);
      expect(hits(path)).toBe(0);
    } finally {
      await store.close();
    }
  });

  /**
   * @case One settled deferral is removed by id
   * @preconditions The same store and record
   * @expectedResult The word is in none of the files after the removal, with the store still open
   */
  test("leaves no trace of a deferral removed by id", async () => {
    const path = join(scratch, "removed.db");
    const store = await SqliteDeferralStore.open({ path });
    try {
      await settledDeferral(store);
      expect(hits(path)).toBeGreaterThan(0);
      expect(await store.remove("d")).toBe(true);
      expect(hits(path)).toBe(0);
    } finally {
      await store.close();
    }
  });

  /**
   * @case A credential is deleted
   * @preconditions An unsealed credential store on disk that holds a known word
   * @expectedResult The word is in none of the files after the delete, with the store still open
   */
  test("leaves no trace in a credential store", async () => {
    const path = join(scratch, "credentials.db");
    const store = await SqliteCredentialStore.open({ path });
    try {
      await store.put("jo", { token: TEXT }, { ifVersion: null });
      expect(hits(path)).toBeGreaterThan(0);
      expect(await store.delete("jo")).toBe(true);
      expect(hits(path)).toBe(0);
    } finally {
      await store.close();
    }
  });

  /**
   * @case Telemetry ages out a payload and a log line
   * @preconditions A telemetry store on disk with an old event whose payload, and an old log line whose text, hold a known word
   * @expectedResult After one retention pass the word is in none of the files, with the store still open
   */
  test("leaves no trace in a telemetry store", async () => {
    const path = join(scratch, "telemetry.db");
    const connection = (await SqliteConnection.open({ dbPath: path }))!;
    try {
      const at = LONG_AGO.toISOString();
      connection.db
        .prepare(
          "INSERT INTO events (timestamp, context_id, event_name, details) VALUES (?, 'c', 'route:step:completed', ?)",
        )
        .run(at, JSON.stringify({ _snapshot: { exchange: { body: TEXT } } }));
      connection.db
        .prepare(
          "INSERT INTO logs (timestamp, severity_number, severity_text, body, attributes) VALUES (?, 13, 'WARN', ?, '{}')",
        )
        .run(at, TEXT);
      expect(hits(path)).toBeGreaterThan(0);
      connection.prune({ eventSnapshots: 1, logs: 1 }, Date.now());
      await Promise.resolve();
      expect(hits(path)).toBe(0);
      expect(
        connection.db.prepare("SELECT COUNT(*) AS n FROM events").get(),
      ).toMatchObject({ n: 1 });
    } finally {
      connection.close();
    }
  });

  /**
   * @case A store from before deletes were overwritten is opened
   * @preconditions A deferral file at schema version 5 whose freed pages still hold a known word
   * @expectedResult Opening it removes the word and moves the file to the version that marks it
   */
  test("is removed from a file an earlier version wrote", async () => {
    const path = join(scratch, "older.db");
    const first = await SqliteDeferralStore.open({ path });
    await settledDeferral(first);
    await first.close();
    await age(path, 5);
    expect(hits(path)).toBeGreaterThan(0);

    const store = await SqliteDeferralStore.open({ path });
    expect(hits(path)).toBe(0);
    await store.close();
    const db = await openRaw(path);
    expect(db.prepare("PRAGMA user_version").get()).toEqual({
      user_version: 6,
    });
    db.close();
  });

  /**
   * @case There is no room to rewrite an older file
   * @preconditions A deferral file at schema version 5 whose freed pages hold a known word, opened with a driver whose VACUUM reports a full disk
   * @expectedResult The open fails with RC5044 and leaves the file at version 5, so the next open rewrites it
   */
  test("fails the open when the file cannot be rewritten", async () => {
    const path = join(scratch, "older-full.db");
    const first = await SqliteDeferralStore.open({ path });
    await settledDeferral(first);
    await first.close();
    await age(path, 5);

    await expect(
      SqliteDeferralStore.open({ path, loaders: await fullDisk() }),
    ).rejects.toMatchObject({
      rc: "RC5044",
      message: expect.stringMatching(/temporary directory/),
    });
    const db = await openRaw(path);
    expect(db.prepare("PRAGMA user_version").get()).toEqual({
      user_version: 5,
    });
    db.close();
    const store = await SqliteDeferralStore.open({ path });
    expect(hits(path)).toBe(0);
    await store.close();
  });

  /**
   * @case Another instance takes the lock between the rewrite and its mark
   * @preconditions A deferral file at schema version 5, and a driver that lets a second connection take the write lock right after the VACUUM
   * @expectedResult The open waits for the lock, rewrites the file once, and succeeds
   */
  test("does not repeat its own rewrite", async () => {
    const path = join(scratch, "older-two.db");
    const first = await SqliteDeferralStore.open({ path });
    await settledDeferral(first);
    await first.close();
    await age(path, 5);
    const other = await openRaw(path);
    const rewrites = vi.fn(() => {
      other.exec("BEGIN IMMEDIATE");
      setTimeout(() => other.exec("ROLLBACK"), 100);
    });

    const store = await SqliteDeferralStore.open({
      path,
      loaders: await onVacuum((run) => {
        run();
        rewrites();
      }),
    });
    expect(rewrites).toHaveBeenCalledTimes(1);
    expect(hits(path)).toBe(0);
    other.close();
    await store.close();
  });

  /**
   * @case Another process is writing the older file when it is opened
   * @preconditions A deferral file at schema version 5, write-locked by a second connection for a moment
   * @expectedResult The open waits without holding the thread, warns once, and rewrites the file when the lock is gone
   */
  test("waits for its turn to rewrite an older file", async () => {
    const path = join(scratch, "older-locked.db");
    const first = await SqliteDeferralStore.open({ path });
    await settledDeferral(first);
    await first.close();
    await age(path, 5);
    const other = await openRaw(path);
    other.exec("BEGIN IMMEDIATE");
    const logger = { warn: vi.fn() };

    const opening = SqliteDeferralStore.open({ path, logger });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(hits(path)).toBeGreaterThan(0);
    other.exec("ROLLBACK");
    const store = await opening;
    expect(hits(path)).toBe(0);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    other.close();
    await store.close();
  });

  /**
   * @case Another connection reads the store while something is deleted
   * @preconditions A second connection inside a read transaction, and a purge
   * @expectedResult The purge answers at once and warns once, although the log still holds the word; the word goes after the reader lets go
   */
  test("goes once a reader lets go of the log", async () => {
    const path = join(scratch, "read.db");
    const logger = { warn: vi.fn() };
    const store = await SqliteDeferralStore.open({ path, logger });
    const reader = await openRaw(path);
    try {
      await settledDeferral(store);
      reader.exec("BEGIN");
      reader.prepare("SELECT id FROM deferrals").all();
      const started = performance.now();
      expect(await store.purgeSettled(new Date(Date.now() + 1_000))).toBe(1);
      expect(performance.now() - started).toBeLessThan(1_000);
      expect(hits(path)).toBeGreaterThan(0);
      reader.exec("COMMIT");
      await vi.waitFor(() => expect(hits(path)).toBe(0), { timeout: 5_000 });
      expect(logger.warn).toHaveBeenCalledTimes(1);
    } finally {
      reader.close();
      await store.close();
    }
  });

  /**
   * @case The path of a store names a file of another application
   * @preconditions A file at version 1 with a table of its own, and deleted text in its freed pages
   * @expectedResult The open is refused and the file is not rewritten: its deleted text is still there
   */
  test("is left alone in a file that is not the store's own", async () => {
    const path = join(scratch, "foreign.db");
    const db = await openRaw(path);
    db.exec("PRAGMA secure_delete = OFF");
    db.exec("CREATE TABLE theirs (text TEXT)");
    db.prepare("INSERT INTO theirs VALUES (?)").run(TEXT);
    db.exec("DELETE FROM theirs");
    db.exec("PRAGMA user_version = 1");
    db.close();
    const before = hits(path);
    expect(before).toBeGreaterThan(0);

    await expect(SqliteDeferralStore.open({ path })).rejects.toMatchObject({
      rc: "RC5044",
    });
    expect(hits(path)).toBe(before);
  });
});
