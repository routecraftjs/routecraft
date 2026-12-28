import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import {
  craft,
  direct,
  noop,
  openTelemetryReader,
  telemetryPlugin,
  type Destination,
  type TelemetryReader,
} from "@routecraft/routecraft";
import { testContext, type TestContext } from "@routecraft/testing";
import { SqliteConnection } from "../src/telemetry/sqlite-connection.ts";
import { SqliteSpanProcessor } from "../src/telemetry/sqlite-processor.ts";
import { SqliteWriteQueue } from "../src/telemetry/sqlite-write-queue.ts";

/** Long enough that the timer never fires during a test. */
const NEVER = 60_000;
const START = "2026-01-01T00:00:00.000Z";
const at = (ms: number) => Date.parse(START) + ms;
const iso = (ms: number) => new Date(at(ms)).toISOString();

let dir: string;
let dbPath: string;
let conn: SqliteConnection | undefined;
let queue: SqliteWriteQueue | undefined;
let reader: TelemetryReader | undefined;
let t: TestContext | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rc-run-steps-"));
  dbPath = join(dir, "telemetry.db");
});

afterEach(async () => {
  await t?.stop();
  reader?.close();
  queue?.close();
  conn?.close();
  t = reader = queue = conn = undefined;
  rmSync(dir, { recursive: true, force: true });
});

async function runs(): Promise<SqliteSpanProcessor> {
  conn = (await SqliteConnection.open({ dbPath }))!;
  queue = new SqliteWriteQueue(conn, 500, NEVER);
  return new SqliteSpanProcessor(conn, queue);
}

/** What another connection to the file sees: committed rows only. */
function stored<T>(sql: string): T[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.prepare(sql).all() as T[];
  } finally {
    db.close();
  }
}

/** Operation and outcome of each stored step of run "e". */
async function stepsOfRun(): Promise<string[]> {
  const opened = await openTelemetryReader({ dbPath });
  try {
    return opened.steps("e").map((s) => `${s.operation} ${s.outcome}`);
  } finally {
    opened.close();
  }
}

describe("a run stored as one row", () => {
  /**
   * @case A route without a failure, a retry or an agent
   * @preconditions Telemetry with SQLite; one run of a transform and a destination that reports metadata, and one of a route that drops its exchange
   * @expectedResult The run's row has both steps in order with their adapter and metadata, no start, step or completion event is stored for either run, and the drop is
   */
  test("keeps the steps on the row and the ordinary events out of the store", async () => {
    const sends: Destination = {
      adapterId: "acme.adapter.sender",
      send: async () => {},
      getSendMetadata: () => ({ status: 201 }),
    };
    t = await testContext()
      .with({ plugins: [telemetryPlugin({ sqlite: { dbPath } })] })
      .routes(
        craft()
          .id("plain")
          .from(direct())
          .transform((body) => body)
          .to(sends),
        craft()
          .id("drops")
          .from(direct())
          .filter(() => false)
          .to(noop()),
      )
      .build();
    await t.startAndWaitReady();
    await t.client.sendDirect("plain", 1);
    await t.client.sendDirect("drops", 1).catch(() => undefined);
    await t.stop();
    t = undefined;

    reader = await openTelemetryReader({ dbPath });
    const [run] = reader.exchanges({ routeId: "plain" }).items;
    expect(run!.status).toBe("completed");
    expect(reader.steps(run!.id)).toMatchObject([
      { index: 0, operation: "transform", outcome: "completed" },
      {
        index: 1,
        operation: "to",
        adapter: "sender",
        outcome: "completed",
        metadata: { status: 201 },
      },
    ]);
    const names = reader
      .events({ limit: 1000 })
      .items.filter((event) => event.exchangeId !== null)
      .map((event) => event.eventName);
    expect(names).toContain("route:exchange:dropped");
    expect(names.filter((n) => /:(started|completed)$/.test(n))).toEqual([]);
  });

  /**
   * @case A run that takes longer than a flush interval
   * @preconditions A run flushed after its first step started, again after it completed, and again after the run ended
   * @expectedResult The row reads started with the step running, then with the step completed, then completed with both steps, each step once
   */
  test("adds to the row of a run that goes on", async () => {
    const w = await runs();
    w.writeExchange("e", "r", "c", "k", START);
    w.addStep("e", ["started", at(1), "transform", null]);
    queue!.flush();
    const status = () => stored("SELECT status, duration_ms FROM exchanges");
    expect(status()).toEqual([{ status: "started", duration_ms: null }]);
    expect(await stepsOfRun()).toEqual(["transform running"]);

    w.addStep("e", ["completed", 4]);
    queue!.flush();
    queue!.flush();
    expect(await stepsOfRun()).toEqual(["transform completed"]);

    w.addStep("e", ["started", at(9), "to", "noop"]);
    w.addStep("e", ["completed", 1]);
    w.completeExchange("e", "c", iso(10), 10);
    queue!.flush();
    expect(status()).toEqual([{ status: "completed", duration_ms: 10 }]);
    expect(await stepsOfRun()).toEqual(["transform completed", "to completed"]);
  });

  /**
   * @case What an adapter reports that cannot be stored, changes later, or holds a payload
   * @preconditions Three steps: one reports a BigInt, one an object that is changed afterwards, one a `_snapshot`; the run is flushed between them
   * @expectedResult Every step is there; the first without a report, the second as it was reported, the third without the payload
   */
  test("stores a report as it was told, or leaves it out", async () => {
    const w = await runs();
    w.writeExchange("e", "r", "c", "k", START);
    const step = (report: Record<string, unknown>) => {
      w.addStep("e", ["started", at(1), "to", "db"]);
      w.addStep("e", ["completed", 1, report]);
    };
    step({ rows: 10n });
    queue!.flush();
    const reused = { rows: 1 };
    step(reused);
    reused.rows = 2;
    step({ status: 1, _snapshot: { body: "SECRET" } });
    w.completeExchange("e", "c", iso(5), 5);
    queue!.flush();

    reader = await openTelemetryReader({ dbPath });
    expect(reader.steps("e").map((s) => [s.outcome, s.metadata])).toEqual([
      ["completed", null],
      ["completed", { rows: 1 }],
      ["completed", { status: 1 }],
    ]);
  });

  /**
   * @case How a run ends when its row was never written before
   * @preconditions Per row of the table a run with one step, ended that way within one flush interval
   * @expectedResult One row with that status and the step
   */
  test.each([
    [
      "failed",
      (w: SqliteSpanProcessor) =>
        w.failExchange("e", "c", iso(5), 5, { message: "no", refused: false }),
    ],
    [
      "dropped",
      (w: SqliteSpanProcessor) => w.dropExchange("e", "c", iso(5), "filtered"),
    ],
    [
      "deferred",
      (w: SqliteSpanProcessor) => w.deferExchange("e", "c", iso(5), "d"),
    ],
  ] as const)("stores a run that %s with its steps", async (status, end) => {
    const w = await runs();
    w.writeExchange("e", "r", "c", "k", START);
    w.addStep("e", ["started", at(1), "filter", null]);
    w.addStep("e", ["completed", 1]);
    end(w);
    queue!.flush();
    expect(stored("SELECT status FROM exchanges")).toEqual([{ status }]);
    expect(await stepsOfRun()).toEqual(["filter completed"]);
  });

  /**
   * @case A run joins another journey, and is told to complete as somebody it did not start as
   * @preconditions A run with one step, correlated to "j2" and then completed with the caller "alice"
   * @expectedResult One row with the new journey, the caller, its status and its step
   */
  test("keeps a run's new journey and its later caller", async () => {
    const w = await runs();
    w.writeExchange("e", "r", "c", "k", START);
    w.addStep("e", ["started", at(1), "authenticate", null]);
    w.correlateExchange("e", "c", "j2", "cause");
    w.addStep("e", ["completed", 1]);
    w.completeExchange("e", "c", iso(5), 5, { subject: "alice" });
    queue!.flush();
    expect(
      stored(
        "SELECT status, correlation_id, causation_id, principal_subject FROM exchanges",
      ),
    ).toEqual([
      {
        status: "completed",
        correlation_id: "j2",
        causation_id: "cause",
        principal_subject: "alice",
      },
    ]);
    expect(await stepsOfRun()).toEqual(["authenticate completed"]);
  });

  /**
   * @case A parked run that is resumed before its park was announced
   * @preconditions The run's start is told twice, then its park, then a step and its end
   * @expectedResult The row reads completed with the steps from before and after the park
   */
  test("follows a run that resumed before its park was told", async () => {
    const w = await runs();
    w.writeExchange("e", "r", "c", "k", START);
    w.addStep("e", ["started", at(1), "defer", null]);
    w.addStep("e", ["completed", 1]);
    w.writeExchange("e", "r", "c", "k", iso(3));
    w.deferExchange("e", "c", iso(4), "d");
    w.addStep("e", ["started", at(5), "to", "noop"]);
    w.addStep("e", ["completed", 1]);
    w.completeExchange("e", "c", iso(6), 6);
    queue!.flush();
    expect(stored("SELECT status, deferral_id FROM exchanges")).toEqual([
      { status: "completed", deferral_id: "d" },
    ]);
    expect(await stepsOfRun()).toEqual(["defer completed", "to completed"]);
  });

  /**
   * @case A run that an earlier version stored
   * @preconditions A row without steps, and its step events with a retry of the route between them
   * @expectedResult The steps are read from the events, with their attempt and metadata
   */
  test("reads the steps of an older run from its events", async () => {
    conn = (await SqliteConnection.open({ dbPath }))!;
    conn.db
      .prepare(
        "INSERT INTO exchanges (id, route_id, context_id, correlation_id, status, started_at) VALUES ('e', 'r', 'c', 'e', 'completed', ?)",
      )
      .run(START);
    const event = conn.db.prepare(
      "INSERT INTO events (timestamp, context_id, event_name, details, exchange_id) VALUES (?, 'c', ?, ?, 'e')",
    );
    const add = (ms: number, name: string, details: object) =>
      event.run(iso(ms), name, JSON.stringify(details));
    add(1, "route:step:started", { operation: "to", adapter: "http" });
    add(3, "route:step:error", {});
    add(3, "route:retry:attempt", { scope: "route", attemptNumber: 1 });
    add(4, "route:step:started", { operation: "to", adapter: "http" });
    add(9, "route:step:completed", { duration: 5, metadata: { status: 200 } });

    reader = await openTelemetryReader({ dbPath });
    const step = { index: 0, operation: "to", adapter: "http" };
    expect(reader.steps("e")).toEqual([
      {
        ...step,
        offsetMs: 1,
        durationMs: 2,
        attempt: 1,
        outcome: "failed",
        metadata: null,
      },
      {
        ...step,
        offsetMs: 4,
        durationMs: 5,
        attempt: 2,
        outcome: "completed",
        metadata: { status: 200 },
      },
    ]);
  });
});
