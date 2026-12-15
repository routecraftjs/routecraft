import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { testContext, type TestContext } from "@routecraft/testing";
import {
  craft,
  noop,
  openTelemetryReader,
  rcError,
  simple,
  telemetryPlugin,
  type TelemetryReader,
  type TelemetrySqliteOptions,
} from "@routecraft/routecraft";
import { SqliteConnection } from "../src/telemetry/sqlite-connection.ts";
import { SqliteSpanProcessor } from "../src/telemetry/sqlite-processor.ts";

let testDir: string;
let dbPath: string;
let t: TestContext | undefined;
let reader: TelemetryReader | undefined;
let conn: SqliteConnection | undefined;

beforeEach(() => {
  testDir = resolve(tmpdir(), `routecraft-telemetry-console-${randomUUID()}`);
  mkdirSync(testDir, { recursive: true });
  dbPath = resolve(testDir, "telemetry.db");
});

afterEach(async () => {
  reader?.close();
  reader = undefined;
  conn?.close();
  conn = undefined;
  await t?.stop();
  t = undefined;
  rmSync(testDir, { recursive: true, force: true });
});

async function record(
  sqlite: Omit<TelemetrySqliteOptions, "dbPath">,
  ...routes: Parameters<ReturnType<typeof testContext>["routes"]>
): Promise<void> {
  t = await testContext()
    .with({
      plugins: [
        telemetryPlugin({
          sqlite: { dbPath, eventFlushInterval: 20, ...sqlite },
        }),
      ],
    })
    .routes(...routes)
    .build();
  await t.test();
  await t.stop();
  t = undefined;
}

/** A writer over the store, without a running application. */
async function writer(): Promise<SqliteSpanProcessor> {
  conn = (await SqliteConnection.open({ dbPath }))!;
  return new SqliteSpanProcessor(conn);
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

describe("exchange row", () => {
  /**
   * @case An exchange run as an authenticated caller
   * @preconditions A route whose first step authenticates subject "alice" of issuer "https://id.example"
   * @expectedResult The row carries the principal with its issuer, no actor, and the principal filter finds it
   */
  test("records the principal", async () => {
    await record(
      {},
      craft()
        .id("who")
        .from(simple(["a"]))
        .authenticate(() => ({
          scheme: "test",
          subject: "alice",
          issuer: "https://id.example",
        }))
        .to(noop()),
    );
    reader = await openTelemetryReader({ dbPath });
    const [row] = reader.exchanges({ routeId: "who" }).items;
    expect(row!.principal).toEqual({
      subject: "alice",
      issuer: "https://id.example",
      actor: null,
    });
    expect(
      reader.exchanges({ principal: { subject: "alice" } }).items,
    ).toHaveLength(1);
    expect(
      reader.exchanges({
        principal: { subject: "alice", issuer: "https://other.example" },
      }).items,
    ).toHaveLength(0);
  });

  /**
   * @case A delegated caller: the actor differs from the subject
   * @preconditions The writer records a start for subject "alice" acting through actor "agent:zoe"
   * @expectedResult The row's principal names both
   */
  test("records the actor when it differs", async () => {
    const w = await writer();
    w.writeExchange(
      "ex-1",
      "r",
      "c",
      "ex-1",
      "2026-01-01T00:00:00.000Z",
      undefined,
      { subject: "alice", actor: "agent:zoe" },
    );
    reader = await openTelemetryReader({ dbPath });
    expect(reader.exchange("ex-1")!.principal).toEqual({
      subject: "alice",
      issuer: null,
      actor: "agent:zoe",
    });
  });

  /**
   * @case A step fails with an RC-coded error
   * @preconditions A route whose second pipeline step throws RC5003
   * @expectedResult Status failed, code RC5003, attempt 1, message stored apart, and errorStep names the step the trace marks failed
   */
  test("records the code, step and attempt of a failure", async () => {
    await record(
      {},
      craft()
        .id("breaks")
        .from(simple(["a"]))
        .transform((b) => b)
        .process(() => {
          throw rcError("RC5003", undefined, { message: "bad input" });
        })
        .to(noop()),
    );
    reader = await openTelemetryReader({ dbPath });
    const [row] = reader.exchanges({ routeId: "breaks" }).items;
    expect(row).toMatchObject({
      status: "failed",
      errorCode: "RC5003",
      errorAttempt: 1,
    });
    expect(row!.error).toContain("bad input");
    const failed = reader.steps(row!.id).find((s) => s.outcome === "failed");
    expect(failed).toBeDefined();
    expect(row!.errorStep).toBe(failed!.index);
    expect(reader.exchanges({ errorCode: "RC5003" }).total).toBe(1);
    expect(reader.exchanges({ errorCode: "RC5012" }).total).toBe(0);
  });

  /**
   * @case A route-scope retry that runs out of attempts
   * @preconditions .retry({ maxAttempts: 3 }) over a step that always throws
   * @expectedResult The row records attempt 3
   */
  test("records the attempt a retry failed on", async () => {
    await record(
      {},
      craft()
        .id("flaky")
        .retry({ maxAttempts: 3, backoff: 1 })
        .from(simple(["a"]))
        .process(() => {
          throw new Error("never");
        })
        .to(noop()),
    );
    reader = await openTelemetryReader({ dbPath });
    const [row] = reader.exchanges({ routeId: "flaky" }).items;
    expect(row).toMatchObject({ status: "failed", errorAttempt: 3 });
    const attempts = reader.steps(row!.id).map((s) => s.attempt);
    expect(Math.max(...attempts)).toBe(3);
  });

  /**
   * @case An authorize gate refuses an anonymous caller
   * @preconditions A route with .authorize() and no principal
   * @expectedResult Status denied, not failed, with code RC5012
   */
  test("records an authorize refusal as denied", async () => {
    await record(
      {},
      craft()
        .id("gated")
        .authorize()
        .from(simple(["a"]))
        .to(noop()),
    );
    reader = await openTelemetryReader({ dbPath });
    const [row] = reader.exchanges({ routeId: "gated" }).items;
    expect(row).toMatchObject({ status: "denied", errorCode: "RC5012" });
    expect(reader.exchanges({ status: "denied" }).total).toBe(1);
    expect(reader.exchanges({ status: "failed" }).total).toBe(0);
  });

  /**
   * @case A run parks at a deferral and the deferral settles, once per outcome
   * @preconditions Three started rows, each deferred under its own deferral id, then resumed, expired and denied
   * @expectedResult Each row keeps its deferral id, reads deferred while parked and then its outcome; an outcome for an unknown deferral changes nothing
   */
  test("records deferral and each continuation outcome", async () => {
    const w = await writer();
    const outcomes = ["resumed", "expired", "denied"] as const;
    for (const outcome of outcomes) {
      w.writeExchange(
        `ex-${outcome}`,
        "r",
        "c",
        `ex-${outcome}`,
        "2026-01-01T00:00:00.000Z",
      );
      w.deferExchange(
        `ex-${outcome}`,
        "c",
        "2026-01-01T00:00:02.000Z",
        `d-${outcome}`,
      );
    }
    reader = await openTelemetryReader({ dbPath });
    expect(reader.exchange("ex-resumed")).toMatchObject({
      status: "deferred",
      deferralId: "d-resumed",
      durationMs: 2000,
    });
    for (const outcome of outcomes) w.settleDeferral(`d-${outcome}`, outcome);
    w.settleDeferral("d-unknown", "expired");
    for (const outcome of outcomes) {
      expect(reader.exchange(`ex-${outcome}`)).toMatchObject({
        status: outcome,
        deferralId: `d-${outcome}`,
      });
    }
  });
});

describe("step trace", () => {
  /**
   * @case Reading the steps of a completed exchange
   * @preconditions A route with a transform and a to step
   * @expectedResult Steps come back in order with indexes from 0, labels, adapter, offsets from the start, durations, attempt 1 and outcome completed
   */
  test("reads an exchange's steps in order", async () => {
    await record(
      {},
      craft()
        .id("steps")
        .from(simple(["a"]))
        .transform((b) => b)
        .to(noop()),
    );
    reader = await openTelemetryReader({ dbPath });
    const [row] = reader.exchanges({ routeId: "steps" }).items;
    const steps = reader.steps(row!.id);
    expect(steps.length).toBeGreaterThanOrEqual(2);
    expect(steps.map((s) => s.index)).toEqual(steps.map((_, i) => i));
    expect(steps.map((s) => s.operation)).toEqual(
      expect.arrayContaining(["transform", "to"]),
    );
    for (const step of steps) {
      expect(step.outcome).toBe("completed");
      expect(step.attempt).toBe(1);
      expect(step.offsetMs).toBeGreaterThanOrEqual(0);
      expect(step.durationMs).not.toBeNull();
    }
    expect(steps.find((s) => s.operation === "to")!.adapter).not.toBeNull();
    expect(reader.steps("missing")).toEqual([]);
  });
});

describe("exchange query", () => {
  /** Rows across two routes, two journeys, a day apart. */
  async function seed(): Promise<void> {
    const w = await writer();
    const rows = [
      ["a1", "a", "j1", "2026-01-01T10:00:00.000Z", "alice"],
      ["a2", "a", "j1", "2026-01-02T10:00:00.000Z", "alice"],
      ["a3", "a", "j2", "2026-01-03T10:00:00.000Z", "bob"],
      ["b1", "b", "j2", "2026-01-03T11:00:00.000Z", undefined],
    ] as const;
    for (const [id, route, journey, at, subject] of rows) {
      w.writeExchange(
        id,
        route,
        "c",
        journey,
        at,
        undefined,
        subject ? { subject } : undefined,
      );
    }
    w.failExchange("a2", "c", "2026-01-02T10:00:01.000Z", 1000, {
      message: "boom",
      code: "RC5001",
      step: 2,
      attempt: 1,
      refused: false,
    });
  }

  /**
   * @case Each filter on its own and combined
   * @preconditions Four rows over two routes, two journeys, three days, two callers and one failure
   * @expectedResult Every filter narrows to the expected ids, filters combine with AND, and total counts the whole filter
   */
  test("filters by route, status, time, journey, code and caller", async () => {
    await seed();
    reader = await openTelemetryReader({ dbPath });
    const ids = (q: Parameters<TelemetryReader["exchanges"]>[0]) =>
      reader!
        .exchanges(q)
        .items.map((e) => e.id)
        .sort();
    expect(ids({ routeId: "a" })).toEqual(["a1", "a2", "a3"]);
    expect(ids({ status: "failed" })).toEqual(["a2"]);
    expect(ids({ from: "2026-01-02T00:00:00Z" })).toEqual(["a2", "a3", "b1"]);
    expect(ids({ to: "2026-01-02T10:00:00.000Z" })).toEqual(["a1"]);
    expect(ids({ correlationId: "j2" })).toEqual(["a3", "b1"]);
    expect(ids({ errorCode: "RC5001" })).toEqual(["a2"]);
    expect(ids({ principal: { subject: "alice" } })).toEqual(["a1", "a2"]);
    expect(
      ids({ routeId: "a", correlationId: "j2", from: "2026-01-03T00:00:00Z" }),
    ).toEqual(["a3"]);
    expect(reader.exchanges({ routeId: "a" }).total).toBe(3);
  });

  /**
   * @case Paging a filtered list
   * @preconditions Four rows, route "a" filter, one row per page
   * @expectedResult Every page carries total 3, pages cover each row once, and a cursor replayed under another filter is refused with RC5059
   */
  test("pages with a total, and refuses a cursor from another filter", async () => {
    await seed();
    reader = await openTelemetryReader({ dbPath });
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = reader.exchanges({
        routeId: "a",
        limit: 1,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      expect(page.total).toBe(3);
      seen.push(...page.items.map((e) => e.id));
      cursor = page.next;
    } while (cursor !== undefined);
    expect(seen).toEqual(["a3", "a2", "a1"]);

    const first = reader.exchanges({ routeId: "a", limit: 1 });
    expect(() =>
      reader!.exchanges({ errorCode: "RC5001", limit: 1, cursor: first.next! }),
    ).toThrow(expect.objectContaining({ rc: "RC5059" }));
  });

  /**
   * @case A time filter that is not a time
   * @preconditions A store with rows
   * @expectedResult RC5003 for exchanges and for events
   */
  test("refuses a malformed time", async () => {
    await seed();
    reader = await openTelemetryReader({ dbPath });
    expect(() => reader!.exchanges({ from: "yesterday" })).toThrow(
      expect.objectContaining({ rc: "RC5003" }),
    );
    expect(() => reader!.events({ to: "soon" })).toThrow(
      expect.objectContaining({ rc: "RC5003" }),
    );
  });
});

describe("event query", () => {
  /**
   * @case Events filtered by a time range
   * @preconditions Three events a minute apart
   * @expectedResult from is inclusive, to is exclusive
   */
  test("filters events by time range", async () => {
    const db = new Database(dbPath);
    conn = (await SqliteConnection.open({ dbPath }))!;
    const insert = db.prepare(
      "INSERT INTO events (timestamp, context_id, event_name, details) VALUES (?, 'c', 'context:started', '{}')",
    );
    for (const at of [
      "2026-01-01T10:00:00.000Z",
      "2026-01-01T10:01:00.000Z",
      "2026-01-01T10:02:00.000Z",
    ]) {
      insert.run(at);
    }
    db.close();
    reader = await openTelemetryReader({ dbPath });
    const times = reader
      .events({
        from: "2026-01-01T10:01:00.000Z",
        to: "2026-01-01T10:02:00.000Z",
      })
      .items.map((e) => e.timestamp);
    expect(times).toEqual(["2026-01-01T10:01:00.000Z"]);
  });
});

describe("retention by age", () => {
  /**
   * @case Pruning with a fixed clock
   * @preconditions Exchanges 40 and 10 days old with events and snapshots, an unrelated event 40 days old, a snapshot 8 days old; ages 30d exchanges, 30d events, 7d snapshots
   * @expectedResult The old exchange goes with its events and snapshot, the 40 day event goes, the 8 day snapshot goes, and every younger row stays
   */
  test("removes rows older than their age, with what belongs to them", async () => {
    const now = Date.parse("2026-03-01T00:00:00.000Z");
    const ago = (ms: number) => new Date(now - ms).toISOString();
    const w = await writer();
    w.writeExchange("old", "r", "c", "old", ago(40 * DAY));
    w.writeExchange("young", "r", "c", "young", ago(10 * DAY));
    w.writeExchange("fresh", "r", "c", "fresh", ago(1 * DAY));
    w.writeSnapshot("old", "c", "{}", "{}", false, ago(40 * DAY));
    w.writeSnapshot("young", "c", "{}", "{}", false, ago(8 * DAY));
    w.writeSnapshot("fresh", "c", "{}", "{}", false, ago(1 * DAY));
    const insert = conn!.db.prepare(
      "INSERT INTO events (timestamp, context_id, event_name, details, exchange_id) VALUES (?, 'c', ?, '{}', ?)",
    );
    insert.run(ago(29 * DAY), "route:step:started", "old");
    insert.run(ago(40 * DAY), "context:started", null);
    insert.run(ago(10 * DAY), "route:exchange:started", "young");

    conn!.prune(
      { exchanges: 30 * DAY, events: 30 * DAY, snapshots: 7 * DAY },
      now,
    );

    reader = await openTelemetryReader({ dbPath });
    expect(
      reader
        .exchanges()
        .items.map((e) => e.id)
        .sort(),
    ).toEqual(["fresh", "young"]);
    expect(reader.snapshot("old")).toBeNull();
    expect(reader.snapshot("young")).toBeNull();
    expect(reader.snapshot("fresh")).not.toBeNull();
    expect(reader.events().items.map((e) => e.exchangeId)).toEqual(["young"]);
  });

  /**
   * @case Retention options the store cannot honour, and the removed row caps
   * @preconditions events longer than exchanges, snapshots kept for good under aged exchanges, and maxExchanges
   * @expectedResult Each is refused with RC5003 when the plugin is created
   */
  test("refuses contradictory ages and the removed row caps", () => {
    expect(() =>
      telemetryPlugin({
        sqlite: { retention: { exchanges: "7d", events: "30d" } },
      }),
    ).toThrow(expect.objectContaining({ rc: "RC5003" }));
    expect(() =>
      telemetryPlugin({ sqlite: { retention: { snapshots: false } } }),
    ).toThrow(expect.objectContaining({ rc: "RC5003" }));
    expect(() =>
      telemetryPlugin({
        sqlite: { maxExchanges: 10 } as TelemetrySqliteOptions,
      }),
    ).toThrow(expect.objectContaining({ rc: "RC5003" }));
    expect(() =>
      telemetryPlugin({
        sqlite: {
          retention: { exchanges: false, events: false, snapshots: false },
        },
      }),
    ).not.toThrow();
  });
});

describe("migration of an existing store", () => {
  /**
   * @case Opening a store written before the caller, deferral and failure columns existed
   * @preconditions An exchanges table without the new columns; events recording a principal, a deferral that later expired, and a failure with an RC code
   * @expectedResult The writer adds the columns and fills principal, deferral id with its outcome, and error code from the events
   */
  test("adds the new columns and backfills them from events", async () => {
    const db = new Database(dbPath);
    db.exec(
      "CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL, context_id TEXT NOT NULL, event_name TEXT NOT NULL, details TEXT NOT NULL, exchange_id TEXT, correlation_id TEXT, causation_id TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')))",
    );
    db.exec(
      "CREATE TABLE exchanges (id TEXT NOT NULL, route_id TEXT NOT NULL, context_id TEXT NOT NULL, correlation_id TEXT NOT NULL, causation_id TEXT, status TEXT NOT NULL DEFAULT 'started', started_at TEXT NOT NULL, completed_at TEXT, duration_ms INTEGER, error TEXT, PRIMARY KEY (id, context_id))",
    );
    const exchange = db.prepare(
      "INSERT INTO exchanges (id, route_id, context_id, correlation_id, status, started_at, error) VALUES (?, 'r', 'c', ?, ?, '2026-01-01T00:00:00.000Z', ?)",
    );
    exchange.run("who", "who", "completed", null);
    exchange.run("parked", "parked", "started", null);
    exchange.run("broke", "broke", "failed", "bad");
    const event = db.prepare(
      "INSERT INTO events (timestamp, context_id, event_name, details, exchange_id) VALUES ('2026-01-01T00:00:00.000Z', 'c', ?, ?, ?)",
    );
    event.run(
      "route:exchange:started",
      JSON.stringify({ principal: { subject: "alice", issuer: "iss" } }),
      "who",
    );
    event.run(
      "route:exchange:deferred",
      JSON.stringify({ deferralId: "d1" }),
      "parked",
    );
    event.run(
      "route:exchange:expired",
      JSON.stringify({ deferralId: "d1" }),
      "parked",
    );
    event.run(
      "route:exchange:failed",
      JSON.stringify({ error: { rc: "RC5003", message: "bad" } }),
      "broke",
    );
    db.close();

    conn = (await SqliteConnection.open({ dbPath }))!;
    reader = await openTelemetryReader({ dbPath });
    expect(reader.exchange("who")!.principal).toEqual({
      subject: "alice",
      issuer: "iss",
      actor: null,
    });
    expect(reader.exchange("parked")).toMatchObject({
      status: "expired",
      deferralId: "d1",
    });
    expect(reader.exchange("broke")).toMatchObject({
      status: "failed",
      errorCode: "RC5003",
      error: "bad",
      errorStep: null,
    });
  });
});
