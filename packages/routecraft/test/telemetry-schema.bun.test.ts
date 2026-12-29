import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openTelemetryReader } from "../src/index.ts";
import { SqliteConnection } from "../src/telemetry/sqlite-connection.ts";

/** The tables of 0.7, one run in them, and a rollup as a 0.8 canary kept it. */
const UNVERSIONED = `
CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL, context_id TEXT NOT NULL, event_name TEXT NOT NULL, details TEXT NOT NULL);
CREATE INDEX idx_events_event_name ON events(event_name);
CREATE TABLE routes (id TEXT NOT NULL, context_id TEXT NOT NULL, registered_at TEXT NOT NULL, status TEXT NOT NULL, PRIMARY KEY (id, context_id));
CREATE TABLE exchanges (id TEXT NOT NULL, route_id TEXT NOT NULL, context_id TEXT NOT NULL, correlation_id TEXT NOT NULL, status TEXT NOT NULL, started_at TEXT NOT NULL, completed_at TEXT, duration_ms INTEGER, error TEXT, PRIMARY KEY (id, context_id));
CREATE TABLE exchange_snapshots (exchange_id TEXT NOT NULL, context_id TEXT NOT NULL, headers TEXT NOT NULL, body TEXT, PRIMARY KEY (exchange_id, context_id));
CREATE TABLE rollups (instrument TEXT NOT NULL, kind TEXT NOT NULL, labels TEXT NOT NULL, resolution TEXT NOT NULL, bucket_start INTEGER NOT NULL, count INTEGER NOT NULL, sum REAL NOT NULL, min REAL NOT NULL, max REAL NOT NULL, bounds TEXT, buckets TEXT, PRIMARY KEY (instrument, resolution, bucket_start, labels));
INSERT INTO routes VALUES ('r', 'c', '2026-01-01T00:00:00.000Z', 'started');
INSERT INTO exchanges VALUES ('x', 'r', 'c', 'x', 'completed', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z', 1000, NULL);
INSERT INTO exchange_snapshots VALUES ('x', 'c', '{}', '"private words"');
INSERT INTO events (id, timestamp, context_id, event_name, details) VALUES (41, '2026-01-01T00:00:00.000Z', 'c', 'route:exchange:started', '{"exchangeId":"x"}');
INSERT INTO rollups VALUES ('runs', 'counter', '{}', 'day', 1767225600, 7, 7, 1, 1, NULL, NULL)`;

/** The log table the first 0.8 canaries kept beside it. */
const UNVERSIONED_LOGS =
  "CREATE TABLE logs (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL, severity_number INTEGER NOT NULL, severity_text TEXT NOT NULL, body TEXT NOT NULL, attributes TEXT NOT NULL, context_id TEXT, route_id TEXT, exchange_id TEXT, correlation_id TEXT, trace_id TEXT, span_id TEXT)";

describe("the version of a telemetry store", () => {
  let dir: string;
  let dbPath: string;
  let warned: unknown[][];
  const logger = { warn: (...args: unknown[]) => void warned.push(args) };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "rc-telemetry-schema-"));
    dbPath = join(dir, "telemetry.db");
    warned = [];
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function write(sql: string): void {
    const db = new Database(dbPath);
    db.exec(sql);
    db.close();
  }

  /**
   * @case An application opens a store from before stores had a version, twice
   * @preconditions A store of 0.7 with one run, its snapshot, event 41 and a day rollup, beside the log table of a 0.8 canary
   * @expectedResult Its runs, routes, snapshots and events are gone from the lists and from the file, the rollup stays, new events are numbered from 42, and only the first open warns
   */
  test("starts an unversioned store again and keeps its rollups", async () => {
    write(`${UNVERSIONED}; ${UNVERSIONED_LOGS}`);
    const conn = (await SqliteConnection.open({ dbPath }, logger))!;
    conn.db
      .prepare(
        "INSERT INTO events (timestamp, context_id, event_name, details) VALUES ('2026-01-02T00:00:00.000Z', 'c', 'context:started', '{}')",
      )
      .run();
    conn.close();
    expect(warned).toEqual([
      [{ path: dbPath }, expect.stringContaining("starts again")],
    ]);

    (await SqliteConnection.open({ dbPath }, logger))!.close();
    expect(warned).toHaveLength(1);

    const reader = await openTelemetryReader({ dbPath });
    expect(reader.exchanges().items).toEqual([]);
    expect(reader.routes()).toEqual([]);
    expect(reader.snapshot("x")).toBeNull();
    expect(reader.events().items).toMatchObject([
      { id: 42, eventName: "context:started" },
    ]);
    reader.close();
    const db = new Database(dbPath, { readonly: true });
    expect(db.prepare("SELECT count FROM rollups").all()).toEqual([
      { count: 7 },
    ]);
    db.close();
    expect(readFileSync(dbPath, "latin1")).not.toContain("private words");
  });

  /**
   * @case A new store
   * @preconditions No file
   * @expectedResult It opens without a warning and reads as empty
   */
  test("says nothing about a new store", async () => {
    (await SqliteConnection.open({ dbPath }, logger))!.close();
    expect(warned).toEqual([]);
    const reader = await openTelemetryReader({ dbPath });
    expect(reader.exchanges()).toEqual({ items: [], total: 0 });
    reader.close();
  });

  /**
   * @case A reader opens a file this version did not write
   * @preconditions A store of 0.7, one of a later version, an empty file, and a file that is no database
   * @expectedResult Each is refused; the first three with RC5014 and what to do, and the store of 0.7 keeps its run
   */
  test("refuses to read another version and changes nothing", async () => {
    write(UNVERSIONED);
    const refused = expect.objectContaining({
      rc: "RC5014",
      message: expect.stringContaining("start the application once"),
    });
    await expect(openTelemetryReader({ dbPath })).rejects.toEqual(refused);
    const db = new Database(dbPath, { readonly: true });
    expect(db.prepare("SELECT id FROM exchanges").all()).toEqual([{ id: "x" }]);
    db.close();

    dbPath = join(dir, "later.db");
    (await SqliteConnection.open({ dbPath }))!.close();
    write("PRAGMA user_version = 99");
    await expect(openTelemetryReader({ dbPath })).rejects.toEqual(refused);

    dbPath = join(dir, "empty.db");
    writeFileSync(dbPath, "");
    await expect(openTelemetryReader({ dbPath })).rejects.toEqual(refused);

    dbPath = join(dir, "notes.txt");
    writeFileSync(dbPath, "not a database ".repeat(100));
    await expect(openTelemetryReader({ dbPath })).rejects.toThrow();
  });

  /**
   * @case A store of 0.7 in a database the application also uses itself
   * @preconditions The tables of 0.7 beside a table of customers, beside a logs table of the application (one with a severity too), with a trigger of the application, and under a version the application set
   * @expectedResult Telemetry opens none of them, says to use a file of its own, and deletes nothing
   */
  test("leaves a database it shares with the application alone", async () => {
    for (const [name, own] of [
      ["table", "CREATE TABLE customers (name TEXT)"],
      ["logs", "CREATE TABLE logs (line TEXT)"],
      [
        "similar-logs",
        "CREATE TABLE logs (id INTEGER PRIMARY KEY, timestamp TEXT, severity_number INTEGER, message TEXT)",
      ],
      [
        "trigger",
        "CREATE TRIGGER app AFTER INSERT ON events BEGIN SELECT 1; END",
      ],
      ["version", "PRAGMA user_version = 1"],
    ] as const) {
      dbPath = join(dir, `${name}.db`);
      warned = [];
      write(`${UNVERSIONED}; ${own}`);
      expect(await SqliteConnection.open({ dbPath }, logger)).toBeNull();
      expect(warned).toHaveLength(1);
      expect(String((warned[0]![0] as { err: Error }).err.message)).toContain(
        "a file of its own",
      );
      const db = new Database(dbPath, { readonly: true });
      expect(db.prepare("SELECT id FROM exchanges").all()).toEqual([
        { id: "x" },
      ]);
      db.close();
    }
  });

  /**
   * @case An application pointed at a file that is not its to change
   * @preconditions A store of a later version, and a database of something else that also has an events table
   * @expectedResult Neither opens, the reason is logged, and what they hold is untouched
   */
  test("leaves a later version and another program's file alone", async () => {
    (await SqliteConnection.open({ dbPath }))!.close();
    write("PRAGMA user_version = 99");
    expect(await SqliteConnection.open({ dbPath }, logger)).toBeNull();
    expect(String((warned[0]![0] as { err: Error }).err.message)).toContain(
      "schema version 99",
    );

    dbPath = join(dir, "agenda.db");
    write(
      "CREATE TABLE events (title TEXT); INSERT INTO events VALUES ('lunch')",
    );
    expect(await SqliteConnection.open({ dbPath }, logger)).toBeNull();
    expect(String((warned[1]![0] as { err: Error }).err.message)).toContain(
      "it holds events",
    );
    const db = new Database(dbPath, { readonly: true });
    expect(db.prepare("SELECT title FROM events").all()).toEqual([
      { title: "lunch" },
    ]);
    expect(db.prepare("PRAGMA journal_mode").get()).toEqual({
      journal_mode: "delete",
    });
    db.close();
  });
});
