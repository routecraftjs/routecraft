import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { testContext, type TestContext } from "@routecraft/testing";
import {
  craft,
  definePlugin,
  direct,
  METER,
  noop,
  telemetryPlugin,
  TELEMETRY,
  type Meter,
  type TelemetryQueries,
} from "../src/index.ts";
import { MeterRecorder } from "../src/telemetry/meter.ts";
import { SqliteConnection } from "../src/telemetry/sqlite-connection.ts";
import { SqliteRollupWriter } from "../src/telemetry/sqlite-rollup-writer.ts";
import { openTelemetryReader } from "../src/telemetry/reader.ts";

/**
 * The meter and its rollups: measurements become per-minute, per-hour and
 * per-day rows as they are taken, so a total does not shrink when the raw
 * exchanges and events are pruned.
 */

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = resolve(tmpdir(), `routecraft-meter-${randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  dbPath = resolve(dir, "telemetry.db");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("MeterRecorder", () => {
  /**
   * @case Declaring instruments
   * @preconditions A recorder
   * @expectedResult A bad name, bad bounds and a conflicting redeclaration are RC5074; the same declaration returns the same instrument
   */
  test("refuses instruments it cannot keep", () => {
    const meter = new MeterRecorder(undefined);
    expect(() => meter.counter("Bad Name")).toThrow(
      expect.objectContaining({ rc: "RC5074" }),
    );
    expect(() => meter.histogram("a.b", { bounds: [10, 5] })).toThrow(
      expect.objectContaining({ rc: "RC5074" }),
    );
    const calls = meter.counter("acme.calls");
    expect(meter.counter("acme.calls")).toBe(calls);
    expect(() => meter.histogram("acme.calls")).toThrow(
      expect.objectContaining({ rc: "RC5074" }),
    );
  });

  /**
   * @case Measurements in one minute
   * @preconditions A fixed clock, a counter and a histogram
   * @expectedResult One cell per series and minute; a negative count and a bad label key are dropped; the histogram counts each value in its bucket
   */
  test("gathers one cell per series and minute", () => {
    const meter = new MeterRecorder(undefined, { now: () => 120_000 });
    const calls = meter.counter("acme.calls");
    const took = meter.histogram("acme.took", { bounds: [10, 100] });
    calls.add(2, { route: "a" });
    calls.add(3, { route: "a" });
    calls.add(1, { route: "b" });
    calls.add(-1, { route: "a" });
    calls.add(1, { "Bad-Key": "x" });
    took.record(5);
    took.record(50);
    took.record(500);
    const cells = meter.drain();
    const a = cells.find((c) => c.labels === '{"route":"a"}');
    expect(a).toMatchObject({ count: 2, sum: 5, minute: 120 });
    expect(cells.filter((c) => c.instrument === "acme.calls")).toHaveLength(2);
    expect(cells.find((c) => c.instrument === "acme.took")).toMatchObject({
      count: 3,
      min: 5,
      max: 500,
      buckets: [1, 1, 1],
    });
    expect(meter.drain()).toEqual([]);
  });
});

describe("MeterRecorder series cap", () => {
  /**
   * @case An instrument fed an unbounded label
   * @preconditions 2,001 distinct label sets on one counter
   * @expectedResult 2,000 series are kept and the rest count under { overflow: true }, with one warning
   */
  test("folds series past the cap into one overflow series", () => {
    const warned: unknown[] = [];
    const meter = new MeterRecorder({
      warn: ((d: unknown) => warned.push(d)) as never,
    });
    const calls = meter.counter("acme.calls");
    for (let i = 0; i < 2_002; i++) calls.add(1, { caller: `c${i}` });
    const cells = meter.drain();
    expect(cells).toHaveLength(2_001);
    expect(cells.find((c) => c.labels === '{"overflow":true}')?.sum).toBe(2);
    expect(warned).toHaveLength(1);
  });
});

describe("rollups in the store", () => {
  /**
   * @case A minute written to the store
   * @preconditions A connection, a recorder and its writer; measurements in two minutes of one hour
   * @expectedResult Minute rows stay apart, the hour and the day row hold the sum, and a read groups by label
   */
  test("adds each minute to its minute, hour and day rows", async () => {
    let now = Date.UTC(2026, 11, 16, 10, 0, 30);
    const conn = (await SqliteConnection.open({ dbPath }))!;
    const meter = new MeterRecorder(undefined, { now: () => now });
    const writer = new SqliteRollupWriter(conn, meter, 60_000);
    const tokens = meter.counter("acme.tokens");
    tokens.add(100, { model: "m1", kind: "input" });
    tokens.add(40, { model: "m1", kind: "output" });
    writer.flush();
    now += 60_000;
    tokens.add(10, { model: "m2", kind: "input" });
    writer.close();
    conn.close();

    const reader = await openTelemetryReader({ dbPath });
    const from = new Date(Date.UTC(2026, 11, 16, 9)).toISOString();
    const to = new Date(Date.UTC(2026, 11, 16, 11)).toISOString();
    const minutes = reader.rollups({ instrument: "acme.tokens", from, to });
    expect(minutes.resolution).toBe("1m");
    expect(minutes.kind).toBe("counter");
    expect(minutes.series).toHaveLength(1);
    expect(minutes.series[0]!.points.map((p) => p.sum)).toEqual([140, 10]);

    const byModel = reader.rollups({
      instrument: "acme.tokens",
      from,
      to,
      resolution: "1h",
      groupBy: ["model"],
    });
    expect(byModel.series.map((s) => [s.labels["model"], s.total.sum])).toEqual(
      [
        ["m1", 140],
        ["m2", 10],
      ],
    );
    const input = reader.rollups({
      instrument: "acme.tokens",
      from,
      to,
      resolution: "1d",
      where: { kind: "input" },
    });
    expect(input.series[0]!.total.sum).toBe(110);
    reader.close();
  });

  /**
   * @case A histogram's percentiles
   * @preconditions 100 values in known buckets
   * @expectedResult p50, p95 and p99 read as the upper bound of the bucket the rank falls in
   */
  test("reads percentiles from histogram buckets", async () => {
    const conn = (await SqliteConnection.open({ dbPath }))!;
    const meter = new MeterRecorder(undefined);
    const writer = new SqliteRollupWriter(conn, meter, 60_000);
    const took = meter.histogram("acme.took", { bounds: [10, 100, 1000] });
    for (let i = 0; i < 90; i++) took.record(5);
    for (let i = 0; i < 8; i++) took.record(50);
    for (let i = 0; i < 2; i++) took.record(5000);
    writer.close();
    conn.close();
    const reader = await openTelemetryReader({ dbPath });
    const read = reader.rollups({ instrument: "acme.took" });
    expect(read.bounds).toEqual([10, 100, 1000]);
    expect(read.series[0]!.total).toMatchObject({
      count: 100,
      p50: 10,
      p95: 100,
      p99: 5000,
    });
    reader.close();
  });

  /**
   * @case A histogram redeclared with other bounds across a deploy
   * @preconditions A day row counted against [10]; a new minute against [20]
   * @expectedResult The row keeps its count and sum and starts its buckets over on the new bounds, rather than adding counts for other ranges
   */
  test("starts the buckets over when the bounds change", async () => {
    const conn = (await SqliteConnection.open({ dbPath }))!;
    const before = new MeterRecorder(undefined);
    const first = new SqliteRollupWriter(conn, before, 60_000);
    before.histogram("acme.took", { bounds: [10] }).record(5);
    first.close();
    const after = new MeterRecorder(undefined);
    const second = new SqliteRollupWriter(conn, after, 60_000);
    after.histogram("acme.took", { bounds: [20] }).record(30);
    second.close();
    const row = conn.db
      .prepare(
        "SELECT count, sum, bounds, buckets FROM rollups WHERE instrument = 'acme.took' AND resolution = '1d'",
      )
      .get() as { count: number; sum: number; bounds: string; buckets: string };
    expect(row).toEqual({
      count: 2,
      sum: 35,
      bounds: "[20]",
      buckets: "[0,1]",
    });
    conn.close();
  });

  /**
   * @case Rollup retention
   * @preconditions Minute, hour and day rows three days old; retention.rollups of 400 days
   * @expectedResult The prune removes the minute rows and keeps the hour and day rows
   */
  test("keeps minutes for two days and days for their retention", async () => {
    const conn = (await SqliteConnection.open({ dbPath }))!;
    const now = Date.UTC(2026, 11, 16);
    const meter = new MeterRecorder(undefined, {
      now: () => now - 3 * 86_400_000,
    });
    const writer = new SqliteRollupWriter(conn, meter, 60_000);
    meter.counter("acme.calls").add(1);
    writer.close();
    conn.prune({ rollups: 400 * 86_400_000 }, now);
    const kept = (
      conn.db
        .prepare("SELECT resolution FROM rollups ORDER BY resolution")
        .all() as Array<{ resolution: string }>
    ).map((r) => r.resolution);
    expect(kept).toEqual(["1d", "1h"]);
    conn.close();
  });

  /**
   * @case Rollups kept for good
   * @preconditions Minute, hour and day rows 500 days old; retention.rollups off
   * @expectedResult The prune keeps the day row and still removes the minute and hour rows
   */
  test("keeps days for good and still prunes minutes and hours", async () => {
    const conn = (await SqliteConnection.open({ dbPath }))!;
    const now = Date.UTC(2026, 11, 16);
    const meter = new MeterRecorder(undefined, {
      now: () => now - 500 * 86_400_000,
    });
    const writer = new SqliteRollupWriter(conn, meter, 60_000);
    meter.counter("acme.calls").add(1);
    writer.close();
    conn.prune({}, now);
    const kept = conn.db
      .prepare("SELECT resolution FROM rollups")
      .all() as Array<{ resolution: string }>;
    expect(kept).toEqual([{ resolution: "1d" }]);
    conn.close();
  });

  /**
   * @case The store fails a flush
   * @preconditions A writer whose connection's database is closed
   * @expectedResult The flush does not throw; the cells go back to the recorder and the next drain still holds them
   */
  test("puts cells back when the store fails", async () => {
    const conn = (await SqliteConnection.open({ dbPath }))!;
    const meter = new MeterRecorder(undefined);
    const writer = new SqliteRollupWriter(conn, meter, 60_000);
    meter.counter("acme.calls").add(3);
    conn.db.close();
    expect(() => writer.flush()).not.toThrow();
    const cells = meter.drain();
    expect(cells.map((c) => [c.instrument, c.sum])).toEqual([
      ["acme.calls", 3],
    ]);
  });

  /**
   * @case Reading a window the reader refuses
   * @preconditions An open store
   * @expectedResult A reversed window, a bad time, a time without a zone, an inherited key as resolution, a minute read over three days, an hour read longer than hour rows are kept and a bad filter label are RC5059
   */
  test("refuses a window it cannot read", async () => {
    const conn = (await SqliteConnection.open({ dbPath }))!;
    conn.close();
    const reader = await openTelemetryReader({ dbPath });
    const refused = { rc: "RC5059" };
    expect(() =>
      reader.rollups({
        instrument: "acme.calls",
        from: "2026-12-16T10:00:00Z",
        to: "2026-12-16T09:00:00Z",
      }),
    ).toThrow(expect.objectContaining(refused));
    for (const from of ["yesterday", "2026-12-16T09:00:00"]) {
      expect(() => reader.rollups({ instrument: "acme.calls", from })).toThrow(
        expect.objectContaining(refused),
      );
    }
    expect(() =>
      reader.rollups({
        instrument: "acme.calls",
        resolution: "toString" as never,
      }),
    ).toThrow(expect.objectContaining(refused));
    expect(() =>
      reader.rollups({
        instrument: "acme.calls",
        from: "2026-10-01T00:00:00Z",
        to: "2026-12-01T00:00:00Z",
        resolution: "1h",
      }),
    ).toThrow(expect.objectContaining(refused));
    expect(() =>
      reader.rollups({ instrument: "acme.calls", where: { "a') OR (1": 1 } }),
    ).toThrow(expect.objectContaining(refused));
    expect(() =>
      reader.rollups({
        instrument: "acme.calls",
        from: "2026-12-10T00:00:00Z",
        to: "2026-12-13T00:00:00Z",
        resolution: "1m",
      }),
    ).toThrow(expect.objectContaining(refused));
    reader.close();
  });
});

describe("the telemetry plugin's meter", () => {
  let t: TestContext | undefined;

  afterEach(async () => {
    if (t) await t.stop();
    t = undefined;
  });

  /**
   * @case Exchanges counted, and a plugin measuring through the port
   * @preconditions The SQLite sink, two routes run (one fails), a route tagged ops (excluded by default) run, a plugin that declares a counter through METER
   * @expectedResult routecraft.exchanges holds the two by route and status, the failure with its code, and not the excluded route; the duration histogram holds both; the plugin's counter is stored; all of it outlives deleting the raw rows
   */
  test("counts exchanges and serves METER", async () => {
    const seen: { meter?: Meter; store?: TelemetryQueries | undefined } = {};
    t = await testContext()
      .with({
        plugins: [
          telemetryPlugin({ sqlite: { dbPath, eventFlushInterval: 20 } }),
          definePlugin({
            id: "acme.measures",
            requires: [METER, TELEMETRY],
            bind(c) {
              seen.meter = c.require(METER);
              seen.store = c.require(TELEMETRY).reader;
            },
          }),
        ],
      })
      .routes([
        craft().id("fine").from(direct()).to(noop()),
        craft().id("hidden").tag("ops").from(direct()).to(noop()),
        craft()
          .id("broken")
          .from(direct())
          .transform(() => {
            throw new Error("boom");
          }),
      ])
      .build();
    await t.startAndWaitReady();
    seen.meter!.counter("acme.widgets").add(7, { colour: "red" });
    await t.client.sendDirect("hidden", {});
    await t.client.sendDirect("fine", {});
    await t.client.sendDirect("broken", {}).catch(() => undefined);

    const read = () =>
      seen.store!.rollups({
        instrument: "routecraft.exchanges",
        groupBy: ["route", "status", "error_code"],
      });
    const deadline = Date.now() + 3000;
    while (read().series.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    new Database(dbPath).exec("DELETE FROM exchanges; DELETE FROM events;");

    const counted = read()
      .series.map((s) => s.labels)
      .sort((a, b) => String(a["route"]).localeCompare(String(b["route"])));
    expect(counted).toEqual([
      { route: "broken", status: "failed", error_code: "RC5001" },
      { route: "fine", status: "completed" },
    ]);
    const duration = seen.store!.rollups({
      instrument: "routecraft.exchange.duration",
    });
    expect(duration.kind).toBe("histogram");
    expect(duration.series[0]!.total.count).toBe(2);
    expect(
      seen.store!.rollups({ instrument: "acme.widgets" }).series[0]!.total.sum,
    ).toBe(7);
  });

  /**
   * @case The sink off
   * @preconditions disableSqlite: true and a plugin that looks METER up
   * @expectedResult A meter is provided; it still refuses a bad name and keeps nothing
   */
  test("provides a meter that keeps nothing without a store", async () => {
    const seen: { meter?: Meter | undefined } = {};
    t = await testContext()
      .with({
        plugins: [
          telemetryPlugin({ disableSqlite: true }),
          definePlugin({
            id: "acme.measures",
            optional: [METER],
            bind(c) {
              seen.meter = c.lookup(METER);
            },
          }),
        ],
      })
      .build();
    await t.ctx.start();
    expect(() => seen.meter!.counter("Bad")).toThrow(
      expect.objectContaining({ rc: "RC5074" }),
    );
    expect(() => seen.meter!.counter("acme.calls").add(1)).not.toThrow();
  });
});
