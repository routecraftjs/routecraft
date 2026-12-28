import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { testContext, type TestContext } from "@routecraft/testing";
import { z } from "zod";
import { asDeferred } from "@routecraft/testing";
import {
  DEFERS,
  authorize,
  craft,
  direct,
  noop,
  openTelemetryReader,
  rcError,
  simple,
  telemetryPlugin,
  type DeferringAdapter,
  type Enricher,
  type Exchange,
  type StepSignalContext,
  type TelemetryExchangeStatus,
  type TelemetryEventQuery,
  type TelemetryReader,
  type TelemetrySqliteOptions,
} from "@routecraft/routecraft";
import { SqliteConnection } from "../src/telemetry/sqlite-connection.ts";
import { SqliteSpanProcessor } from "../src/telemetry/sqlite-processor.ts";
import type { RowWriter } from "../src/telemetry/sqlite-write-queue.ts";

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
  setSystemTime();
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
  sources.length = 0;
  return new SqliteSpanProcessor(conn, writesNow);
}

const Approval = z.object({ approved: z.boolean() });

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const sources: Array<() => void> = [];

/** Stores each row as it comes, and what a source holds when `draw` is called. */
const draw = () => sources.forEach((source) => source());
const writesNow: RowWriter = {
  add: (write) => void write.statement.run(...write.params),
  drawFrom: (source) => void sources.push(source),
};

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
      clientId: null,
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
    draw();
    reader = await openTelemetryReader({ dbPath });
    expect(reader.exchange("ex-1")!.principal).toEqual({
      subject: "alice",
      issuer: null,
      actor: "agent:zoe",
      clientId: null,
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
   * @case The application stops while a route-scope retry waits out its backoff
   * @preconditions .retry({ maxAttempts: 3, backoff: 10000 }) over a step that always throws; the context stops during the first backoff
   * @expectedResult The row records attempt 1 and the step that failed in it, not the pass that never ran
   */
  test("records the failed pass when a shutdown cuts the backoff short", async () => {
    t = await testContext()
      .with({
        plugins: [
          telemetryPlugin({ sqlite: { dbPath, eventFlushInterval: 20 } }),
        ],
      })
      .routes(
        craft()
          .id("cut-short")
          .retry({ maxAttempts: 3, backoff: 10_000 })
          .from(simple(["a"]))
          .process(() => {
            throw new Error("never");
          })
          .to(noop()),
      )
      .build();
    const backingOff = new Promise<void>((settle) =>
      t!.ctx.on("route:retry:attempt", () => settle()),
    );
    await t.startAndWaitReady();
    await backingOff;
    await t.stop();
    t = undefined;
    reader = await openTelemetryReader({ dbPath });
    const [row] = reader.exchanges({ routeId: "cut-short" }).items;
    expect(row).toMatchObject({ status: "failed", errorAttempt: 1 });
    expect(row!.errorStep).not.toBeNull();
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
   * @expectedResult Status refused, not failed, with code RC5012
   */
  test("records an authorize refusal as refused", async () => {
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
    expect(row).toMatchObject({ status: "refused", errorCode: "RC5012" });
    expect(reader.exchanges({ status: "refused" }).total).toBe(1);
    expect(reader.exchanges({ status: "failed" }).total).toBe(0);
  });

  /**
   * @case A run parks at a deferral and the deferral settles, once per outcome
   * @preconditions Three started rows, each deferred under its own deferral id, then resumed, expired and denied
   * @expectedResult Each row keeps its deferral id, reads deferred while parked and then its outcome ending at the settle time; an outcome for an unknown deferral changes nothing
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
    const settledAt = "2026-01-01T00:00:05.000Z";
    for (const outcome of outcomes) {
      w.settleDeferral(`d-${outcome}`, outcome, settledAt);
    }
    w.settleDeferral("d-unknown", "expired", settledAt);
    for (const outcome of outcomes) {
      expect(reader.exchange(`ex-${outcome}`)).toMatchObject({
        status: outcome,
        deferralId: `d-${outcome}`,
        completedAt: settledAt,
      });
    }
  });
});

describe("exchange row through the running plugin", () => {
  /**
   * @case A caller route whose callee refuses at its own authorize gate
   * @preconditions Route "caller" sends to direct "callee", which has .authorize() and no principal arrives
   * @expectedResult The callee reads refused; the caller, which has no gate of its own, reads failed with the same code
   */
  test("marks only the route whose gate refused", async () => {
    await record(
      {},
      craft()
        .id("caller")
        .from(simple(["a"]))
        .to(direct("callee")),
      craft().id("callee").authorize().from(direct()).to(noop()),
    );
    reader = await openTelemetryReader({ dbPath });
    expect(reader.exchanges({ routeId: "callee" }).items[0]).toMatchObject({
      status: "refused",
      errorCode: "RC5012",
    });
    expect(reader.exchanges({ routeId: "caller" }).items[0]).toMatchObject({
      status: "failed",
      errorCode: "RC5012",
    });
  });

  /**
   * @case A route that calls itself, where only the inner call is refused
   * @preconditions Route "self" sends to itself once; only the inner call runs authorize({ roles: ["admin"] }), with no principal
   * @expectedResult Two rows for "self": the inner exchange reads refused, the outer one, which reached no gate, reads failed with the same code
   */
  test("binds a refusal to the exchange, not only the route", async () => {
    const gate = authorize({ roles: ["admin"] });
    const depthOf = (body: unknown) => (body as { depth: number }).depth;
    await record(
      {},
      craft()
        .id("entry")
        .from(simple([{ depth: 0 }]))
        .to(direct("self")),
      craft()
        .id("self")
        .from(direct())
        .validate((exchange: Exchange<unknown>) =>
          depthOf(exchange.body) === 0 ? exchange.body : gate(exchange),
        )
        .transform((body) => ({ depth: depthOf(body) + 1 }))
        .to(direct("self")),
    );
    reader = await openTelemetryReader({ dbPath });
    const rows = reader.exchanges({ routeId: "self" }).items;
    expect(rows.map((row) => row.status).sort()).toEqual(["failed", "refused"]);
    expect(rows.every((row) => row.errorCode === "RC5012")).toBe(true);
  });

  /**
   * @case A step-scope retry that runs out of attempts
   * @preconditions .retry({ maxAttempts: 2 }) wrapping only the step that always throws
   * @expectedResult The row records attempt 2, and the trace has the failed step at that attempt
   */
  test("records the attempt of a step-scope retry", async () => {
    await record(
      {},
      craft()
        .id("step-flaky")
        .from(simple(["a"]))
        .retry({ maxAttempts: 2, backoff: 1 })
        .process(() => {
          throw new Error("never");
        })
        .to(noop()),
    );
    reader = await openTelemetryReader({ dbPath });
    const [row] = reader.exchanges({ routeId: "step-flaky" }).items;
    expect(row).toMatchObject({ status: "failed", errorAttempt: 2 });
    const failed = reader
      .steps(row!.id)
      .find(
        (s) => s.index === row!.errorStep && s.attempt === row!.errorAttempt,
      );
    expect(failed?.outcome).toBe("failed");
  });

  /**
   * @case A run parks at a real .defer() site, resumes in the same context and then fails
   * @preconditions A defer-capable step between a transform and a step that throws; a resume ingress in the same application
   * @expectedResult The row reads failed with the caller's deferral id kept, and its error step points at the failed step of the trace, counted across the park
   */
  test("keeps the step count across a resume in the same context", async () => {
    const parks: Enricher<unknown, unknown> & DeferringAdapter = {
      [DEFERS]: () => ({ revival: "this-step" }),
      fetch: (_ex: Exchange<unknown>, ctx?: StepSignalContext) =>
        ctx?.defer?.revived !== undefined
          ? "resumed"
          : ctx!.defer!({ input: Approval, ttl: "1h" }),
    };
    t = await testContext()
      .with({
        deferral: {},
        plugins: [
          telemetryPlugin({ sqlite: { dbPath, eventFlushInterval: 20 } }),
        ],
      })
      .routes([
        craft()
          .id("parks")
          .from(direct())
          .transform((b) => b)
          .enrich(parks)
          .process(() => {
            throw new Error("after resume");
          }),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();
    const deferred = asDeferred(await t.client.sendDirect("parks", "work"));
    await t.client
      .sendDirect("answers", {
        token: deferred.token,
        input: { approved: true },
      })
      .catch(() => undefined);
    await t.stop();
    t = undefined;

    reader = await openTelemetryReader({ dbPath });
    const [row] = reader.exchanges({ routeId: "parks" }).items;
    expect(row).toMatchObject({ status: "failed" });
    expect(row!.deferralId).not.toBeNull();
    const failed = reader
      .steps(row!.id, row!.contextId)
      .find(
        (s) => s.index === row!.errorStep && s.attempt === row!.errorAttempt,
      );
    expect(failed?.outcome).toBe("failed");
  });

  /**
   * @case The system clock is set an hour back in a run that then parks, and in a step that then throws
   * @preconditions A step that sets the clock before a real .defer(), and a step that sets it and throws
   * @expectedResult The parked row and the failed step store a duration of 0, never a negative one
   */
  test("never stores a negative duration", async () => {
    const setBack = () => void setSystemTime(new Date(Date.now() - 3_600_000));
    t = await testContext()
      .with({
        deferral: {},
        plugins: [
          telemetryPlugin({ sqlite: { dbPath, eventFlushInterval: 20 } }),
        ],
      })
      .routes([
        craft()
          .id("parks")
          .from(direct())
          .tap(setBack)
          .defer({ input: Approval, ttl: "1h" })
          .to(noop()),
        craft()
          .id("throws")
          .from(direct())
          .process(() => {
            setBack();
            throw new Error("down");
          }),
      ])
      .build();
    await t.startAndWaitReady();
    await t.client.sendDirect("throws", "work").catch(() => undefined);
    setSystemTime();
    await t.client.sendDirect("parks", "work");
    await t.stop();
    t = undefined;

    reader = await openTelemetryReader({ dbPath });
    const [parked] = reader.exchanges({ routeId: "parks" }).items;
    expect(parked).toMatchObject({ status: "deferred", durationMs: 0 });
    const [threw] = reader.exchanges({ routeId: "throws" }).items;
    expect(reader.steps(threw!.id, threw!.contextId)).toMatchObject([
      { outcome: "failed", durationMs: 0 },
    ]);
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
    const operations = steps.map((s) => s.operation);
    expect(operations).toEqual(expect.arrayContaining(["transform", "to"]));
    expect(operations.indexOf("transform")).toBeLessThan(
      operations.indexOf("to"),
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
      refused: false,
    });
    draw();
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
   * @expectedResult The first page carries total 3 and later pages none, pages cover each row once, and a cursor replayed under another filter is refused with RC5059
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
      expect(page.total).toBe(cursor === undefined ? 3 : undefined);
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
   * @case Time bounds finer than the millisecond the store keeps
   * @preconditions An exchange started at exactly 10:00:00.000; bounds half a millisecond after it
   * @expectedResult A from bound half a millisecond later excludes the row, a to bound half a millisecond later includes it
   */
  test("rounds a bound finer than a millisecond up", async () => {
    await seed();
    reader = await openTelemetryReader({ dbPath });
    const ids = (q: { from?: string; to?: string }) =>
      reader!.exchanges({ routeId: "a", ...q }).items.map((e) => e.id);
    expect(ids({ from: "2026-01-01T10:00:00.0005Z" })).not.toContain("a1");
    expect(ids({ to: "2026-01-01T10:00:00.0005Z" })).toEqual(["a1"]);
    expect(ids({ to: "2026-01-01T10:00:00.000Z" })).toEqual([]);
  });

  /**
   * @case A time filter that is not a time, one without a zone, and an unknown status
   * @preconditions A store with rows
   * @expectedResult RC5003 for exchanges and for events
   */
  test("refuses a malformed time or status", async () => {
    await seed();
    reader = await openTelemetryReader({ dbPath });
    expect(() => reader!.exchanges({ from: "2026-01-01T10:00:00" })).toThrow(
      expect.objectContaining({ rc: "RC5003" }),
    );
    expect(() =>
      reader!.exchanges({ status: "denyed" as TelemetryExchangeStatus }),
    ).toThrow(expect.objectContaining({ rc: "RC5003" }));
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
   * @preconditions Exchanges 40 and 10 days old with events and snapshots, an unrelated event 40 days old, a snapshot 8 days old; a 40 day run that ended 5 days ago, a run parked 40 days ago, a run parked 40 days ago and resumed yesterday, a run started 40 days ago that its live context still writes, and the old id recorded again in a second context; ages 30d exchanges, 30d events, 7d snapshots
   * @expectedResult The old exchange, which never ended, goes by its start time with its events and snapshot, the 40 day event goes, the 8 day snapshot goes; the long run with its whole trace, the parked run with its old event, the resumed run, the live run, the second context's row and its event stay, as does every younger row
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
    w.writeExchange("long", "r", "c", "long", ago(40 * DAY));
    w.completeExchange("long", "c", ago(5 * DAY), 35 * DAY);
    w.writeExchange("parked", "r", "c", "parked", ago(40 * DAY));
    w.deferExchange("parked", "c", ago(40 * DAY), "d1");
    w.writeExchange("waking", "r", "c", "waking", ago(40 * DAY));
    w.deferExchange("waking", "c", ago(40 * DAY), "d2");
    w.settleDeferral("d2", "resumed", ago(1 * DAY));
    conn!.markLive("live");
    w.writeExchange("running", "r", "live", "running", ago(40 * DAY));
    new SqliteSpanProcessor(conn!, writesNow).writeExchange(
      "old",
      "r",
      "c2",
      "old2",
      ago(2 * DAY),
    );
    draw();
    insert.run(ago(29 * DAY), "route:step:started", "old");
    conn!.db
      .prepare(
        "INSERT INTO events (timestamp, context_id, event_name, details, exchange_id) VALUES (?, 'c2', 'route:exchange:started', '{}', 'old')",
      )
      .run(ago(2 * DAY));
    insert.run(ago(40 * DAY), "context:started", null);
    insert.run(ago(10 * DAY), "route:exchange:started", "young");
    insert.run(ago(40 * DAY), "route:step:started", "long");
    insert.run(ago(5 * DAY), "route:exchange:completed", "long");
    insert.run(ago(40 * DAY), "route:exchange:deferred", "parked");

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
    ).toEqual(["fresh", "long", "old", "parked", "running", "waking", "young"]);
    expect(reader.exchange("old", "c")).toBeNull();
    expect(reader.exchange("old", "c2")).not.toBeNull();
    expect(reader.snapshot("old")).toBeNull();
    expect(reader.snapshot("young")).toBeNull();
    expect(reader.snapshot("fresh")).not.toBeNull();
    expect(
      reader
        .events()
        .items.map((e) => `${e.exchangeId}@${e.contextId}`)
        .sort(),
    ).toEqual(["long@c", "long@c", "old@c2", "parked@c", "young@c"]);
  });

  /**
   * @case A store opens with far more past its age than one slice removes
   * @preconditions 10,000 exchanges and events 40 days old and one of today, opened with a 30d age; a second store closed while its pass is paused
   * @expectedResult Opening leaves part of the backlog, the thread runs other work while the rest goes, and only today's row stays; closing ends the pass without an error
   */
  test("prunes a backlog in slices that share the thread", async () => {
    const now = Date.now();
    const old = new Date(now - 40 * DAY).toISOString();
    const w = await writer();
    conn!.db.exec("BEGIN");
    const event = conn!.db.prepare(
      "INSERT INTO events (timestamp, context_id, event_name, details, exchange_id) VALUES (?, 'c', 'route:exchange:started', '{}', ?)",
    );
    for (let i = 0; i < 10_000; i++) {
      w.writeExchange(`old-${i}`, "r", "c", `old-${i}`, old);
      event.run(old, `old-${i}`);
    }
    w.writeExchange("today", "r", "c", "today", new Date(now).toISOString());
    draw();
    conn!.db.exec("COMMIT");
    conn!.close();
    const retention = { exchanges: 30 * DAY, events: 30 * DAY };
    (await SqliteConnection.open({ dbPath, retention }))!.close();
    conn = (await SqliteConnection.open({ dbPath, retention }))!;
    const left = () =>
      (
        conn!.db.prepare("SELECT COUNT(*) AS n FROM exchanges").get() as {
          n: number;
        }
      ).n;
    expect(left()).toBeGreaterThan(1);
    let turns = 0;
    while (left() > 1) {
      await new Promise((r) => setTimeout(r, 1));
      turns++;
    }
    expect(turns).toBeGreaterThan(1);
    expect(conn.db.prepare("SELECT id FROM exchanges").all()).toEqual([
      { id: "today" },
    ]);
    expect(conn.db.prepare("SELECT id FROM events").all()).toEqual([]);
  });

  /**
   * @case A backlog longer than several batches lies between rows the pass must keep
   * @preconditions 1,500 moments 40 days old, two rows to a moment: a parked run with an event, a finished run with an event and its row, a trace whose row is gone, and an event of no exchange, in turn; 30d ages
   * @expectedResult One pass keeps exactly the parked runs with their events and removes everything else, whatever shares a timestamp
   */
  test("steps over the rows it keeps and misses none behind them", async () => {
    const now = Date.parse("2026-03-01T00:00:00.000Z");
    const w = await writer();
    const event = conn!.db.prepare(
      "INSERT INTO events (timestamp, context_id, event_name, details, exchange_id) VALUES (?, 'c', 'route:exchange:started', '{}', ?)",
    );
    conn!.db.exec("BEGIN");
    for (let i = 0; i < 3_000; i++) {
      const at = new Date(now - 40 * DAY + Math.floor(i / 2)).toISOString();
      const kind = (["parked", "done", "bare", null] as const)[i % 4]!;
      const id = kind && `${kind}-${i}`;
      event.run(at, id);
      if (id === null || kind === "bare") continue;
      w.writeExchange(id, "r", "c", id, at);
      if (kind === "parked") w.deferExchange(id, "c", at, `d-${i}`);
      else w.completeExchange(id, "c", at, 0);
    }
    draw();
    conn!.db.exec("COMMIT");

    conn!.prune({ exchanges: 30 * DAY, events: 30 * DAY }, now);

    const kinds = (table: string, column: string) =>
      conn!.db
        .prepare(
          `SELECT substr(${column}, 1, 4) AS kind, COUNT(*) AS n FROM ${table} GROUP BY 1`,
        )
        .all();
    expect(kinds("exchanges", "id")).toEqual([{ kind: "park", n: 750 }]);
    expect(kinds("events", "exchange_id")).toEqual([{ kind: "park", n: 750 }]);
  });

  /**
   * @case A time window holds more events than the reader counts to find its ids
   * @preconditions 300,000 events a second apart under two names, read newest and oldest first through a window of 120,000 in the middle, with and without a name filter
   * @expectedResult Each page starts at the window's edge and holds only the names asked for; the next page continues it
   */
  test("reads a large window away from both ends of the log", async () => {
    await writer();
    const start = Date.parse("2026-01-01T00:00:00.000Z");
    conn!.db.exec(
      `INSERT INTO events (timestamp, context_id, event_name, details)
       WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300000)
       SELECT strftime('%Y-%m-%dT%H:%M:%S.000Z', ${start / 1000} + i, 'unixepoch'), 'c',
         CASE i % 2 WHEN 0 THEN 'route:even' ELSE 'plugin:odd' END, '{}' FROM n`,
    );
    reader = await openTelemetryReader({ dbPath });
    const window = {
      from: new Date(start + 100_000_000).toISOString(),
      to: new Date(start + 220_000_000).toISOString(),
      limit: 2,
    };
    const ids = (query: TelemetryEventQuery) => {
      const first = reader!.events(query);
      const next = reader!.events({ ...query, cursor: first.next! });
      return [...first.items, ...next.items].map(({ id }) => id);
    };
    expect(ids(window)).toEqual([219_999, 219_998, 219_997, 219_996]);
    expect(ids({ ...window, order: "asc" })).toEqual([
      100_000, 100_001, 100_002, 100_003,
    ]);
    expect(ids({ ...window, namePrefix: "route:" })).toEqual([
      219_998, 219_996, 219_994, 219_992,
    ]);
    expect(ids({ ...window, order: "asc", names: ["plugin:odd"] })).toEqual([
      100_001, 100_003, 100_005, 100_007,
    ]);
  });

  /**
   * @case Two connections in one process share a database file
   * @preconditions Connection A marks context "live" and holds an unfinished 40 day old row there; context "gone" holds an unfinished 40 day old row no one runs; connection B opens the same file and prunes with a 30d exchange age, then A closes and B prunes again
   * @expectedResult B's first prune keeps A's running row and removes the crashed one; once A closes, B's next prune removes A's row too
   */
  test("keeps a row another connection in this process still writes", async () => {
    const now = Date.parse("2026-03-01T00:00:00.000Z");
    const ago = (ms: number) => new Date(now - ms).toISOString();
    const w = await writer();
    conn!.markLive("live");
    w.writeExchange("running", "r", "live", "running", ago(40 * DAY));
    w.writeExchange("crashed", "r", "gone", "crashed", ago(40 * DAY));
    draw();
    const other = (await SqliteConnection.open({ dbPath }))!;
    try {
      const ids = () =>
        (
          other.db.prepare("SELECT id FROM exchanges ORDER BY id").all() as {
            id: string;
          }[]
        ).map((row) => row.id);
      other.prune({ exchanges: 30 * DAY }, now);
      expect(ids()).toEqual(["running"]);
      conn!.close();
      conn = undefined;
      other.prune({ exchanges: 30 * DAY }, now);
      expect(ids()).toEqual([]);
    } finally {
      other.close();
    }
  });

  /**
   * @case A trace with more events than one prune batch holds
   * @preconditions Exchange "big" with 6,000 events all past the age, exchange "spans" with 6,000 old events and one recent one; event age 30d
   * @expectedResult Every event of "big" goes and every event of "spans" stays, and no commit along the way leaves "big" partly removed: a trace is removed whole or not at all
   */
  test("removes a trace larger than a batch whole", async () => {
    const now = Date.parse("2026-03-01T00:00:00.000Z");
    const ago = (ms: number) => new Date(now - ms).toISOString();
    await writer();
    const insert = conn!.db.prepare(
      "INSERT INTO events (timestamp, context_id, event_name, details, exchange_id) VALUES (?, 'c', 'route:step:started', '{}', ?)",
    );
    conn!.db.exec("BEGIN");
    for (let i = 0; i < 6000; i++) {
      insert.run(ago(40 * DAY), "big");
      insert.run(ago(40 * DAY), "spans");
    }
    insert.run(ago(1 * DAY), "spans");
    conn!.db.exec("COMMIT");
    const count = conn!.db.prepare(
      "SELECT COUNT(*) AS n FROM events WHERE exchange_id = ?",
    );
    const db = conn!.db;
    const exec = db.exec.bind(db);
    const committed: number[] = [];
    db.exec = (sql: string) => {
      const result = exec(sql);
      if (sql === "COMMIT")
        committed.push((count.get("big") as { n: number }).n);
      return result;
    };

    conn!.prune({ events: 30 * DAY }, now);

    db.exec = exec;
    expect(committed.every((n) => n === 0 || n === 6000)).toBe(true);
    expect((count.get("big") as { n: number }).n).toBe(0);
    expect((count.get("spans") as { n: number }).n).toBe(6001);
  });

  /**
   * @case Retention options the store cannot honour, and the removed row caps
   * @preconditions events longer than exchanges, snapshots kept for good under aged exchanges, maxExchanges, and exchanges shorter than the unset defaults
   * @expectedResult Each explicit contradiction is refused with RC5003 when the plugin is created; unset ages shrink to the exchanges age instead
   */
  test("refuses contradictory ages and the removed row caps", () => {
    expect(() =>
      telemetryPlugin({ sqlite: { retention: { exchanges: "1d" } } }),
    ).not.toThrow();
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
   * @preconditions An exchanges table without the new columns; events recording a principal with its client, a deferral that later expired, a deferral denied with a reason, and a failure with an RC code
   * @expectedResult The writer adds the columns and fills principal, deferral id with its outcome, a denial's reason as the error, and error code from the events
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
    exchange.run("refused", "refused", "started", null);
    const event = db.prepare(
      "INSERT INTO events (timestamp, context_id, event_name, details, exchange_id) VALUES ('2026-01-01T00:00:00.000Z', 'c', ?, ?, ?)",
    );
    event.run(
      "route:exchange:started",
      JSON.stringify({
        principal: { subject: "alice", issuer: "iss", clientId: "portal" },
      }),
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
    event.run(
      "route:exchange:deferred",
      JSON.stringify({ deferralId: "d2" }),
      "refused",
    );
    event.run(
      "route:exchange:denied",
      JSON.stringify({ deferralId: "d2", reason: "not today" }),
      "refused",
    );
    db.close();

    conn = (await SqliteConnection.open({ dbPath }))!;
    reader = await openTelemetryReader({ dbPath });
    expect(reader.exchange("who")!.principal).toEqual({
      subject: "alice",
      issuer: "iss",
      actor: null,
      clientId: "portal",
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
    expect(reader.exchange("refused")).toMatchObject({
      status: "denied",
      error: "not today",
    });
  });

  /**
   * @case A 0.7 writer settles a deferral after a 0.8 writer already migrated the store
   * @preconditions A migrated store with a parked row; an expired event for its deferral written straight to the events table, as a 0.7 writer does
   * @expectedResult The next open moves the parked row to expired, ended at the outcome event's time
   */
  test("settles parked rows from outcomes an older writer logged", async () => {
    const w = await writer();
    w.writeExchange("parked", "r", "c", "parked", "2026-01-01T00:00:00.000Z");
    w.deferExchange("parked", "c", "2026-01-01T00:00:01.000Z", "d1");
    draw();
    conn!.db
      .prepare(
        "INSERT INTO events (timestamp, context_id, event_name, details, exchange_id) VALUES ('2026-01-01T00:00:02.000Z', 'c', 'route:exchange:expired', ?, 'parked')",
      )
      .run(JSON.stringify({ deferralId: "d1" }));
    conn!.close();
    conn = (await SqliteConnection.open({ dbPath }))!;
    reader = await openTelemetryReader({ dbPath });
    expect(reader.exchange("parked")).toMatchObject({
      status: "expired",
      completedAt: "2026-01-01T00:00:02.000Z",
    });
  });

  /**
   * @case Migrating a store with many exchanges in one context
   * @preconditions 5,000 exchanges in a single context, each with a started event carrying a principal and a failed event carrying an RC code
   * @expectedResult The migration fills every row and finishes in seconds, not the quadratic minutes a per-row lookup takes
   */
  test("backfills a large store in one pass", async () => {
    const db = new Database(dbPath);
    db.exec(
      "CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL, context_id TEXT NOT NULL, event_name TEXT NOT NULL, details TEXT NOT NULL, exchange_id TEXT, correlation_id TEXT, causation_id TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')))",
    );
    db.exec("CREATE INDEX idx_events_context_id ON events(context_id)");
    db.exec(
      "CREATE TABLE exchanges (id TEXT NOT NULL, route_id TEXT NOT NULL, context_id TEXT NOT NULL, correlation_id TEXT NOT NULL, causation_id TEXT, status TEXT NOT NULL DEFAULT 'started', started_at TEXT NOT NULL, completed_at TEXT, duration_ms INTEGER, error TEXT, PRIMARY KEY (id, context_id))",
    );
    const exchange = db.prepare(
      "INSERT INTO exchanges (id, route_id, context_id, correlation_id, status, started_at) VALUES (?, 'r', 'c', ?, 'failed', '2026-01-01T00:00:00.000Z')",
    );
    const event = db.prepare(
      "INSERT INTO events (timestamp, context_id, event_name, details, exchange_id) VALUES ('2026-01-01T00:00:00.000Z', 'c', ?, ?, ?)",
    );
    const rows = 5_000;
    db.transaction(() => {
      for (let n = 0; n < rows; n++) {
        const id = `x${n}`;
        exchange.run(id, id);
        event.run(
          "route:exchange:started",
          JSON.stringify({ principal: { subject: `u${n}` } }),
          id,
        );
        event.run(
          "route:exchange:failed",
          JSON.stringify({ error: { rc: "RC5003" } }),
          id,
        );
      }
    })();
    db.close();

    const began = performance.now();
    conn = (await SqliteConnection.open({ dbPath }))!;
    expect(performance.now() - began).toBeLessThan(5_000);
    reader = await openTelemetryReader({ dbPath });
    expect(reader.exchanges({ errorCode: "RC5003", limit: 1 }).total).toBe(
      rows,
    );
    expect(reader.exchange("x4999")!.principal?.subject).toBe("u4999");
  });
});
