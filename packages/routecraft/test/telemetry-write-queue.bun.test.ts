import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { z } from "zod";
import {
  craft,
  definePlugin,
  direct,
  noop,
  TELEMETRY,
  telemetryPlugin,
  type TelemetryStore,
} from "@routecraft/routecraft";
import { asDeferred, testContext, type TestContext } from "@routecraft/testing";
import { SqliteConnection } from "../src/telemetry/sqlite-connection.ts";
import { SqliteEventWriter } from "../src/telemetry/sqlite-event-writer.ts";
import { SqliteSpanProcessor } from "../src/telemetry/sqlite-processor.ts";
import { SqliteWriteQueue } from "../src/telemetry/sqlite-write-queue.ts";

/** Long enough that the timer never fires during a test. */
const NEVER = 60_000;

let dir: string;
let dbPath: string;
let conn: SqliteConnection;
let queue: SqliteWriteQueue | undefined;
let t: TestContext | undefined;
let warnings: string[];

/** Takes every transaction away from the store while `down` is true. */
const outage = { down: false, attempts: 0 };

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "rc-write-queue-"));
  dbPath = join(dir, "telemetry.db");
  warnings = [];
  outage.down = false;
  outage.attempts = 0;
  conn = (await SqliteConnection.open(
    { dbPath },
    { warn: (_: unknown, message?: string) => warnings.push(message ?? "") },
  ))!;
});

afterEach(async () => {
  outage.down = false;
  queue?.close();
  queue = undefined;
  conn.close();
  await t?.stop();
  t = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function open(batchSize: number): SqliteWriteQueue {
  const { db, logger } = conn;
  const store = {
    logger,
    db: {
      exec: (sql: string) => {
        if (sql.startsWith("BEGIN")) {
          outage.attempts++;
          if (outage.down) throw new Error("database is locked");
        }
        return db.exec(sql);
      },
    },
  } as unknown as SqliteConnection;
  queue = new SqliteWriteQueue(store, batchSize, NEVER);
  return queue;
}

function event(name: string, details = "{}") {
  return {
    timestamp: "2026-01-01T00:00:00.000Z",
    contextId: "c",
    eventName: name,
    details,
  };
}

/** What another connection to the file sees: committed rows only. */
function stored(sql: string): unknown[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
}

const eventNames = () =>
  stored("SELECT event_name AS name FROM events ORDER BY id").map(
    (row) => (row as { name: string }).name,
  );

describe("telemetry write queue", () => {
  /**
   * @case A whole run and an event are written together
   * @preconditions A queue of two rows; an exchange started and completed, then one event added
   * @expectedResult The run is one row, so nothing is stored yet; the event fills the group and both are stored in one transaction, the exchange as completed
   */
  test("stores a group in one transaction, in order", () => {
    const rows = open(2);
    const exchanges = new SqliteSpanProcessor(conn, rows);
    exchanges.writeExchange("e", "r", "c", "k", "2026-01-01T00:00:00.000Z");
    exchanges.completeExchange("e", "c", "2026-01-01T00:00:01.000Z", 1000);
    expect(stored("SELECT id FROM exchanges")).toEqual([]);

    new SqliteEventWriter(conn, rows).write(event("one"));

    expect(stored("SELECT id, status FROM exchanges")).toEqual([
      { id: "e", status: "completed" },
    ]);
    expect(eventNames()).toEqual(["one"]);
    expect(outage.attempts).toBe(1);
  });

  /**
   * @case A row the store refuses does not hold up the others
   * @preconditions Three events added, the second without the name its column requires
   * @expectedResult The first and the third are stored, the second is logged, and nothing is tried again
   */
  test("skips a row that breaks a constraint", () => {
    const rows = open(10);
    const events = new SqliteEventWriter(conn, rows);
    events.write(event("one"));
    events.write(event(null as unknown as string));
    events.write(event("three"));

    rows.flush();
    rows.flush();

    expect(eventNames()).toEqual(["one", "three"]);
    expect(warnings).toEqual(["Failed to write telemetry event"]);
    expect(outage.attempts).toBe(1);
  });

  /**
   * @case A store that takes no writes loses nothing, and is not asked again for every row
   * @preconditions A queue of two rows over a store that refuses transactions; five events added, then the store recovers
   * @expectedResult One attempt during the outage; the next flush stores all five in order
   */
  test("keeps the group while the store refuses writes", () => {
    const rows = open(2);
    const events = new SqliteEventWriter(conn, rows);
    outage.down = true;
    for (const name of ["1", "2", "3", "4", "5"]) events.write(event(name));
    rows.flushForRead();
    expect(outage.attempts).toBe(1);

    outage.down = false;
    rows.flush();

    expect(eventNames()).toEqual(["1", "2", "3", "4", "5"]);
  });

  /**
   * @case A store that fails halfway through a group keeps the whole group
   * @preconditions Three rows, the second of which meets a full disk once
   * @expectedResult Nothing is stored by the first flush; the second stores each row once, in order
   */
  test("rolls back a group the store fails on", () => {
    const rows = open(10);
    const events = new SqliteEventWriter(conn, rows);
    let full = true;
    events.write(event("one"));
    rows.add({
      statement: {
        run: () => {
          if (full) {
            throw Object.assign(new Error("database or disk is full"), {
              code: "SQLITE_FULL",
            });
          }
        },
      },
      params: [],
      failure: "never logged",
      bindings: {},
    });
    events.write(event("three"));

    rows.flush();
    expect(eventNames()).toEqual([]);

    full = false;
    rows.flush();
    expect(eventNames()).toEqual(["one", "three"]);
    expect(warnings).not.toContain("never logged");
  });

  /**
   * @case An outage that lasts does not grow memory without end
   * @preconditions A store that refuses transactions, given 10,050 events
   * @expectedResult After recovery at most 10,000 are stored, the newest among them, and the loss was logged
   */
  test("drops the oldest rows past the cap", () => {
    const rows = open(1);
    const events = new SqliteEventWriter(conn, rows);
    outage.down = true;
    for (let i = 0; i < 10_050; i++) events.write(event(`e${i}`));

    outage.down = false;
    rows.flush();

    const names = eventNames();
    expect(names.length).toBeLessThanOrEqual(10_000);
    expect(names.at(-1)).toBe("e10049");
    expect(names).not.toContain("e0");
    expect(warnings.some((w) => w.includes("dropped the oldest"))).toBe(true);
  });

  /**
   * @case A refused sign-in outlasts ordinary rows in an outage
   * @preconditions A store that refuses transactions, given one auth:rejected event and then 10,050 others
   * @expectedResult After recovery the refusal is stored, and the oldest of the others is not
   */
  test("drops security records last", () => {
    const rows = open(1);
    const events = new SqliteEventWriter(conn, rows);
    outage.down = true;
    events.write(event("auth:rejected"));
    for (let i = 0; i < 10_050; i++) events.write(event(`e${i}`));

    outage.down = false;
    rows.flush();

    const names = eventNames();
    expect(names[0]).toBe("auth:rejected");
    expect(names).not.toContain("e0");
    expect(names.at(-1)).toBe("e10049");
  });

  /**
   * @case A park whose row fills the group
   * @preconditions A queue of one row; an exchange is stored, then parks, and its event follows
   * @expectedResult The park is stored in one transaction with its event, not before it
   */
  test("does not end a group between a park and its event", () => {
    const rows = open(1);
    const exchanges = new SqliteSpanProcessor(conn, rows);
    const status = () => stored("SELECT status FROM exchanges");
    exchanges.writeExchange("e1", "r", "c", "e1", "2026-01-01T00:00:00.000Z");
    rows.flush();
    const before = status();

    exchanges.deferExchange("e1", "c", "2026-01-01T00:00:01.000Z", "d1");
    expect(status()).toEqual(before);

    new SqliteEventWriter(conn, rows).write(event("route:exchange:deferred"));
    expect(status()).toEqual([{ status: "deferred" }]);
    expect(eventNames()).toEqual(["route:exchange:deferred"]);
  });

  /**
   * @case Large payloads are written before the group is full
   * @preconditions A queue of 500 rows; two events of 600,000 characters added
   * @expectedResult Both are stored without a flush
   */
  test("writes early when the group is large", () => {
    const events = new SqliteEventWriter(conn, open(500));
    events.write(event("big-1", "x".repeat(600_000)));
    expect(eventNames()).toEqual([]);
    events.write(event("big-2", "x".repeat(600_000)));
    expect(eventNames()).toEqual(["big-1", "big-2"]);
  });
});

describe("telemetry that is written in groups", () => {
  /**
   * @case Code that reads history in the application sees a run that just ended
   * @preconditions Telemetry with a flush interval of a minute; a route ran; another connection and the TELEMETRY port read its history
   * @expectedResult The other connection sees nothing yet, the port shows the run as completed
   */
  test("stores what is held before the application reads", async () => {
    const seen: { store?: TelemetryStore } = {};
    t = await testContext()
      .with({
        plugins: [
          telemetryPlugin({ sqlite: { dbPath, eventFlushInterval: NEVER } }),
          definePlugin({
            id: "acme.reader",
            requires: [TELEMETRY],
            bind(c) {
              seen.store = c.require(TELEMETRY);
            },
          }),
        ],
      })
      .routes(craft().id("quick").from(direct()).to(noop()))
      .build();
    await t.startAndWaitReady();
    await t.client.sendDirect("quick", "x");
    expect(stored("SELECT status FROM exchanges")).toEqual([]);

    const page = seen.store!.reader!.exchanges({ routeId: "quick" });

    expect(page.items.map((row) => row.status)).toEqual(["completed"]);
  });

  /**
   * @case A park and its outcome are stored at once, because the deferral itself outlives a crash
   * @preconditions Telemetry with a flush interval of a minute; a route parks at .defer(), then a second route resumes it
   * @expectedResult Another connection sees the run as deferred right after the park, and no longer as deferred right after the resume
   */
  test("stores a park and how it settled at once", async () => {
    t = await testContext()
      .with({
        deferral: {},
        plugins: [
          telemetryPlugin({ sqlite: { dbPath, eventFlushInterval: NEVER } }),
        ],
      })
      .routes([
        craft()
          .id("parks")
          .from(direct())
          .defer({ input: z.object({ approved: z.boolean() }), ttl: "1h" })
          .to(noop()),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();
    const status = () =>
      stored("SELECT status FROM exchanges WHERE route_id = 'parks'");

    const parked = asDeferred(await t.client.sendDirect("parks", "x"));
    expect(status()).toEqual([{ status: "deferred" }]);
    expect(eventNames()).toContain("route:exchange:deferred");

    await t.client.sendDirect("answers", {
      token: parked.token,
      input: { approved: true },
    });
    expect(status()).not.toContainEqual({ status: "deferred" });
    expect(eventNames()).toContain("route:exchange:resumed");
  });
});
