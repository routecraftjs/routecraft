import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { BasicTracerProvider } from "@opentelemetry/sdk-trace-base";
import { testContext } from "@routecraft/testing";
import {
  craft,
  direct,
  event,
  noop,
  openTelemetryReader,
  simple,
  telemetryPlugin,
  type TelemetryReader,
} from "@routecraft/routecraft";
import { EventBus } from "../src/event-bus.ts";
import { ContextOrder } from "../src/order.ts";
import { cursorScope, encodeCursor } from "../src/plugins/ops/pagination.ts";
import { SqliteConnection } from "../src/telemetry/sqlite-connection.ts";

const START = Date.parse("2026-01-01T12:00:00.000Z");

describe("the order of a context", () => {
  /**
   * @case The clock is set back between two events
   * @preconditions An event, the clock one hour back, a log line and another event
   * @expectedResult Each stamp reports the clock as it read, and the sort keys still ascend
   */
  test("keeps ascending when the clock is set back", () => {
    const clock = spyOn(Date, "now").mockReturnValue(START);
    try {
      const order = new ContextOrder();
      const first = order.event(order.nextSeq());
      clock.mockReturnValue(START - 3_600_000);
      const line = order.log();
      const second = order.event(order.nextSeq());
      expect(second.timestamp).toBe("2026-01-01T11:00:00.000Z");
      const keys = [first.sortKey, line.sortKey, second.sortKey];
      expect(keys.toSorted()).toEqual(keys);
    } finally {
      clock.mockRestore();
    }
  });

  /**
   * @case Many events and lines in one millisecond, past where the counter gains a digit
   * @preconditions A fixed clock, 40 events each followed by a line
   * @expectedResult The keys sort in the order they were taken, each line right after its event
   */
  test("orders what happens in one millisecond", () => {
    const clock = spyOn(Date, "now").mockReturnValue(START);
    try {
      const order = new ContextOrder();
      const keys = Array.from({ length: 40 }, () => [
        order.event(order.nextSeq()).sortKey,
        order.log().sortKey,
      ]).flat();
      expect(keys.toSorted()).toEqual(keys);
      expect(new Set(keys).size).toBe(80);
    } finally {
      clock.mockRestore();
    }
  });
});

describe("an event nobody listens for", () => {
  /**
   * @case Events without a reader are left out, and counted all the same
   * @preconditions One handler for "context:error"; two other events are emitted between two errors
   * @expectedResult `skip` says so for the others only, and the reader sees a gap of three
   */
  test("leaves a gap in the numbers", () => {
    const bus = new EventBus("test", console, new ContextOrder());
    const seen: number[] = [];
    bus.on("context:error", ({ seq }) => {
      seen.push(seq);
    });
    const failed = { error: new Error("x") } as never;
    bus.emit("context:error", failed);
    expect(bus.skip("context:started")).toBe(true);
    bus.emit("context:started", {} as never);
    expect(bus.skip("context:error")).toBe(false);
    bus.emit("context:error", failed);
    expect(seen[1]! - seen[0]!).toBe(3);
  });
});

describe("the order events are delivered in", () => {
  type Seen = [reader: string, event: string, seq: number];

  function busWith(): { bus: EventBus; errors: unknown[][]; seen: Seen[] } {
    const errors: unknown[][] = [];
    const log = (...args: unknown[]): void => void errors.push(args);
    return {
      bus: new EventBus("ctx", { warn: log, error: log }, new ContextOrder()),
      errors,
      seen: [],
    };
  }

  /**
   * @case A handler emits while an event is still being delivered to the others
   * @preconditions Two catch-all readers around a handler of context:starting that emits context:started
   * @expectedResult Both readers see the first event before the second, and both are delivered when emit returns
   */
  test("delivers a nested event after the current one", () => {
    const { bus, seen } = busWith();
    const reader = (name: string) =>
      bus.on("*", ({ _event, seq }) => void seen.push([name, _event, seq]));
    reader("a");
    bus.on("context:starting", () => bus.emit("context:started", {}));
    reader("b");
    bus.emit("context:starting", {});
    expect(seen).toEqual([
      ["a", "context:starting", 1],
      ["b", "context:starting", 1],
      ["a", "context:started", 2],
      ["b", "context:started", 2],
    ]);
  });

  /**
   * @case A handler throws, and one handler unsubscribes another that waits
   * @preconditions A throwing handler of context:starting beside a reader of everything that leaves on the first event
   * @expectedResult The error event follows, the reader that left does not see it, and a later emit is delivered as before
   */
  test("delivers to who is subscribed when the turn comes", () => {
    const { bus, seen } = busWith();
    bus.on("context:starting", () => {
      throw new Error("boom");
    });
    const leave = bus.on("*", ({ _event, seq }) => {
      seen.push(["left", _event, seq]);
      leave();
    });
    bus.on("context:error", ({ _event, seq }) => {
      seen.push(["stays", _event, seq]);
    });
    bus.emit("context:starting", {});
    bus.emit("context:error", { error: new Error("later") });
    expect(seen).toEqual([
      ["left", "context:starting", 1],
      ["stays", "context:error", 2],
      ["stays", "context:error", 3],
    ]);
  });

  /**
   * @case A handler answers every event with two more
   * @preconditions A handler of context:started that emits it twice
   * @expectedResult The burst ends at the limit with one logged error, and the next event is delivered with the dropped ones showing as a gap
   */
  test("ends a burst that feeds itself", () => {
    const { bus, errors } = busWith();
    let last = 0;
    const stop = bus.on("context:started", ({ seq }) => {
      last = seq;
      bus.emit("context:started", {});
      bus.emit("context:started", {});
    });
    bus.emit("context:started", {});
    expect(last).toBe(10_001);
    expect(errors).toHaveLength(1);
    stop();
    let next = 0;
    bus.on("context:starting", ({ seq }) => void (next = seq));
    bus.emit("context:starting", {});
    expect(next).toBe(20_004);
  });
});

describe("lists of a store whose clock was set back", () => {
  let dir: string;
  let dbPath: string;
  let reader: TelemetryReader | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "routecraft-event-order-"));
    dbPath = join(dir, "telemetry.db");
  });

  afterEach(() => {
    reader?.close();
    reader = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  const iso = (minute: number): string =>
    new Date(START + minute * 60_000).toISOString();

  /**
   * Three steps of one context: at minute 0, at minute 60, and, after the
   * clock went back an hour, at minute 1. Each is an exchange, its event and
   * a log line. One row of an older version sits at minute 30.
   */
  async function store(): Promise<void> {
    const connection = (await SqliteConnection.open({ dbPath }))!;
    const { db } = connection;
    const order = new ContextOrder();
    const clock = spyOn(Date, "now");
    try {
      for (const [n, minute] of [0, 60, 1].entries()) {
        clock.mockReturnValue(START + minute * 60_000);
        const event = order.event(order.nextSeq());
        const line = order.log();
        const id = `x${String(n + 1)}`;
        db.prepare(
          "INSERT INTO exchanges (id, route_id, context_id, correlation_id, status, started_at, sort_key) VALUES (?, 'r', 'c', ?, 'completed', ?, ?)",
        ).run(id, id, event.timestamp, event.sortKey);
        db.prepare(
          "INSERT INTO events (timestamp, context_id, event_name, details, sort_key) VALUES (?, 'c', ?, '{}', ?)",
        ).run(event.timestamp, `event ${id}`, event.sortKey);
        db.prepare(
          "INSERT INTO logs (timestamp, severity_number, severity_text, body, attributes, sort_key) VALUES (?, 9, 'info', ?, '{}', ?)",
        ).run(line.timestamp, `line ${id}`, line.sortKey);
      }
    } finally {
      clock.mockRestore();
    }
    db.prepare(
      "INSERT INTO exchanges (id, route_id, context_id, correlation_id, status, started_at) VALUES ('old', 'r', 'o', 'old', 'completed', ?)",
    ).run(iso(30));
    db.prepare(
      "INSERT INTO events (timestamp, context_id, event_name, details) VALUES (?, 'o', 'event old', '{}')",
    ).run(iso(30));
    connection.close();
    reader = await openTelemetryReader({ dbPath });
  }

  /** Every page of a read, one item at a time. */
  async function paged<T>(
    read: (page: { limit: number; cursor?: string }) => Promise<{
      readonly items: readonly T[];
      readonly next?: string;
    }>,
  ): Promise<T[]> {
    const items: T[] = [];
    let cursor: string | undefined;
    do {
      const page = await read({
        limit: 1,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      items.push(...page.items);
      cursor = page.next;
    } while (cursor !== undefined);
    return items;
  }

  const lists = {
    records: async (range: { from: string; to?: string }) =>
      (await paged((page) => reader!.records({ ...range, ...page }))).map(
        ({ body }) => body,
      ),
    exchanges: async (range: { from: string; to?: string }) =>
      (
        await paged(async (page) => reader!.exchanges({ ...range, ...page }))
      ).map(({ id }) => id),
    route: async (range: { from: string; to?: string }) =>
      (
        await paged(async (page) =>
          reader!.exchanges({ ...range, ...page, routeId: "r" }),
        )
      ).map(({ id }) => id),
    journeys: async (range: { from: string; to?: string }) =>
      (await paged((page) => reader!.journeys({ ...range, ...page }))).map(
        ({ correlationId }) => correlationId,
      ),
  };

  /**
   * @case Records, runs, a route's runs and journeys, all read one item at a time
   * @preconditions The three steps with the clock back an hour before the third, and an older row between
   * @expectedResult The third step is listed as the newest although its time is not, each line above its event, and the older row by its time
   */
  test("lists the newest first whatever the clock said", async () => {
    await store();
    const all = { from: iso(-1) };
    expect(await lists.records({ ...all, to: iso(120) })).toEqual([
      "line x3",
      "event x3",
      "line x2",
      "event x2",
      "event old",
      "line x1",
      "event x1",
    ]);
    const ids = ["x3", "x2", "old", "x1"];
    expect(await lists.exchanges(all)).toEqual(ids);
    expect(await lists.route(all)).toEqual(ids);
    expect(await lists.journeys({ ...all, to: iso(120) })).toEqual(ids);
  });

  /**
   * @case A time range that holds the step whose sort key lies beyond it
   * @preconditions A range from minute 0 to minute 10, read as lists and as counts
   * @expectedResult Every read finds the first and the third step by their own time and leaves the second out
   */
  test("finds a row by its own time", async () => {
    await store();
    const range = { from: iso(0), to: iso(10) };
    expect(await lists.records(range)).toEqual([
      "line x3",
      "event x3",
      "line x1",
      "event x1",
    ]);
    expect(await lists.exchanges(range)).toEqual(["x3", "x1"]);
    expect(await lists.route(range)).toEqual(["x3", "x1"]);
    expect(await lists.journeys(range)).toEqual(["x3", "x1"]);
    expect(reader!.exchanges({ ...range, limit: 1 }).total).toBe(2);
    for (const filter of [
      {},
      { routeId: "r" },
      { status: "completed" },
    ] as const) {
      expect(
        await reader!.exchangeCounts({ ...filter, ...range }, "route"),
      ).toEqual([{ value: "r", count: 2 }]);
    }
  });

  /**
   * @case A cursor from before the lists had an order of their own, and a time that is empty
   * @preconditions Cursors under the names the lists had then
   * @expectedResult Each cursor is refused as RC5059 and the empty time as RC5003
   */
  test("refuses an older cursor and an empty time", async () => {
    await store();
    const old = (list: string): string =>
      encodeCursor(
        JSON.stringify([iso(60), "x2", "c"]),
        cursorScope(`telemetry.${list}`),
      );
    const refusal = { rc: "RC5059" };
    expect(() => reader!.exchanges({ cursor: old("exchanges") })).toThrow(
      expect.objectContaining(refusal),
    );
    for (const list of ["journeys", "records"] as const) {
      await expect(reader![list]({ cursor: old(list) })).rejects.toMatchObject(
        refusal,
      );
    }
    expect(() => reader!.exchanges({ from: "" })).toThrow(
      expect.objectContaining({ rc: "RC5003" }),
    );
  });

  /**
   * @case A file an older version wrote, opened by a reader that may not change it
   * @preconditions The same store without the sort key columns and their indexes
   * @expectedResult Every list reads by time, as that version did
   */
  test("reads a store without sort keys by time", async () => {
    await store();
    reader!.close();
    const db = new Database(dbPath);
    const names = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND sql LIKE '%sort_key%'",
      )
      .all() as Array<{ name: string }>;
    for (const { name } of names) db.exec(`DROP INDEX ${name}`);
    for (const table of ["events", "logs", "exchanges"]) {
      db.exec(`ALTER TABLE ${table} DROP COLUMN sort_key`);
    }
    db.close();
    reader = await openTelemetryReader({ dbPath });
    const ids = ["x2", "old", "x3", "x1"];
    const all = { from: iso(-1), to: iso(120) };
    expect(await lists.exchanges(all)).toEqual(ids);
    expect(await lists.journeys(all)).toEqual(ids);
    expect((await lists.records(all)).slice(0, 2)).toEqual([
      "line x2",
      "event x2",
    ]);
  });

  /**
   * @case A line logged inside a step of a running route
   * @preconditions A route with one step that logs and then throws, recorded by the telemetry plugin
   * @expectedResult The line is listed after the start of the route and before the step's error, also when all share a millisecond
   */
  test("lists a line between the events around it", async () => {
    const t = await testContext()
      .with({ plugins: [telemetryPlugin({ sqlite: { dbPath } })] })
      .routes([
        craft()
          .id("logs")
          .from(simple("x"))
          .process((exchange) => {
            exchange.logger.warn("inside the step");
            throw new Error("after the line");
          }),
      ])
      .build();
    try {
      await t.test();
    } finally {
      await t.stop();
    }
    reader = await openTelemetryReader({ dbPath });
    const { items } = await reader.records({ limit: 1_000 });
    const bodies = items.map(({ body }) => body);
    const line = bodies.indexOf("inside the step");
    expect(bodies.slice(line + 1)).toContain("route:started");
    expect(bodies.slice(0, line)).toContain("route:step:error");
  });

  /**
   * @case A run whose rows stand in two contexts
   * @preconditions Per row of the table: the earlier run, the later one, and a clock that ran ahead for the earlier one, at the time it wrote or only before it
   * @expectedResult The exchange and its journey read as the later run left them
   */
  test.each([
    ["resumed", "completed", "completed", "completed"],
    ["deferred", "completed", "completed", "completed"],
    ["resumed", "deferred", "deferred", "running"],
    ["started", "deferred", "deferred", "running"],
  ] as const)(
    "reads a run %s and then %s",
    async (first, second, status, journey) => {
      for (const wroteAhead of first === "started" ? [false] : [false, true]) {
        const connection = await SqliteConnection.open({ dbPath });
        const insert = connection!.db.prepare(
          `INSERT OR REPLACE INTO exchanges
           (id, route_id, context_id, correlation_id, status, started_at, sort_key)
         VALUES ('x', 'r', ?, 'x', ?, ?, ?)`,
        );
        const place = `${iso(60)}00000001e`;
        insert.run("ahead", first, iso(wroteAhead ? 60 : 0), place);
        insert.run("right", second, iso(1), `${iso(1)}00000001e`);
        connection!.close();
        const store = await openTelemetryReader({ dbPath });
        try {
          expect(store.exchange("x")?.status).toBe(status);
          const read = await store.journey("x");
          expect(read?.status).toBe(journey);
          expect(read?.root.startedAt).toBe(iso(wroteAhead ? 60 : 0));
        } finally {
          store.close();
        }
      }
    },
  );

  /**
   * @case A journey goes on while its list is paged and the clock goes back
   * @preconditions Journeys K and J, a first page that lists K, then an exchange of J with an earlier time and a later place
   * @expectedResult J is on the next page, once
   */
  test("keeps a journey that moves on in its list", async () => {
    const connection = await SqliteConnection.open({ dbPath });
    const insert = connection!.db.prepare(
      `INSERT INTO exchanges
         (id, route_id, context_id, correlation_id, status, started_at, sort_key)
       VALUES (?, 'r', 'c', ?, 'completed', ?, ?)`,
    );
    insert.run("j1", "J", iso(0), `${iso(0)}00000001e`);
    insert.run("k1", "K", iso(30), `${iso(30)}00000002e`);
    reader = await openTelemetryReader({ dbPath });
    const query = { from: iso(-60), to: iso(60), limit: 1 };
    const page = await reader.journeys(query);
    insert.run("j2", "J", iso(-30), `${iso(30)}00000003e`);
    connection!.close();
    const rest = await reader.journeys({ ...query, cursor: page.next! });
    expect(
      [...page.items, ...rest.items].map(({ correlationId }) => correlationId),
    ).toEqual(["K", "J"]);
  });

  /**
   * @case An event() route logs in its first step
   * @preconditions Tracing is on, and the route starts while the event it watches is still being delivered
   * @expectedResult The line carries the trace of its exchange
   */
  test("links a line to the exchange an event started", async () => {
    const t = await testContext()
      .with({
        plugins: [
          telemetryPlugin({
            sqlite: { dbPath },
            tracerProvider: new BasicTracerProvider(),
          }),
        ],
      })
      .routes([
        craft()
          .id("watch")
          .from(event("route:exchange:completed"))
          .process((exchange) => {
            exchange.logger.warn("watched");
            return exchange;
          })
          .to(noop()),
        craft().id("runs").from(direct()).to(noop()),
      ])
      .build();
    try {
      await t.startAndWaitReady();
      await t.client.sendDirect("runs", {});
    } finally {
      await t.stop();
    }
    reader = await openTelemetryReader({ dbPath });
    const { items } = await reader.records({ limit: 1_000 });
    const line = items.find(({ body }) => body === "watched");
    expect(line?.traceId).toMatch(/^[0-9a-f]{32}$/);
  });

  /**
   * @case An excluded event() route logs through the context in its first step
   * @preconditions The line names only its exchange, and is written before the start of that exchange has had its turn
   * @expectedResult The line is not stored
   */
  test("leaves out a line of an excluded route an event started", async () => {
    const lines: string[] = [];
    const t = await testContext()
      .with({
        plugins: [
          telemetryPlugin({
            sqlite: { dbPath, exclude: { tags: ["hidden"] } },
          }),
        ],
      })
      .routes([
        craft()
          .id("watch")
          .tag("hidden")
          .from(event("route:exchange:completed"))
          .process((exchange) => {
            t.ctx.logger.warn({ exchangeId: exchange.id }, "hidden line");
            lines.push(exchange.id);
            return exchange;
          })
          .to(noop()),
        craft().id("runs").from(direct()).to(noop()),
      ])
      .build();
    try {
      await t.startAndWaitReady();
      await t.client.sendDirect("runs", {});
    } finally {
      await t.stop();
    }
    expect(lines).toHaveLength(1);
    reader = await openTelemetryReader({ dbPath });
    const { items } = await reader.records({ limit: 1_000 });
    expect(items.map(({ body }) => body)).not.toContain("hidden line");
  });

  /**
   * @case The walk of a list in order
   * @preconditions The store's own index on the rows whose sort key lies beyond their time
   * @expectedResult Only the third step is in it, so an ordinary store keeps it empty
   */
  test("indexes only rows written after the clock went back", async () => {
    await store();
    const db = new Database(dbPath, { readonly: true });
    const rows = db
      .prepare(
        "SELECT id FROM exchanges INDEXED BY idx_exchanges_moved_back WHERE sort_key > started_at || '~'",
      )
      .all();
    db.close();
    expect(rows).toEqual([{ id: "x3" }]);
  });
});

describe("stopping from an event handler", () => {
  /**
   * @case A handler that stops the context when a run fails
   * @preconditions A route on `context:stopping`, and a handler on `route:exchange:failed` that calls `stop()`
   * @expectedResult The route still runs: its event is delivered before its intake closes
   */
  test("delivers context:stopping to the routes that watch it", async () => {
    const seen: string[] = [];
    const t = await testContext()
      .routes([
        craft()
          .id("watch")
          .from(event("context:stopping"))
          .process((exchange) => {
            seen.push(exchange.body._event);
            return exchange;
          })
          .to(noop()),
        craft()
          .id("fails")
          .from(direct())
          .process(() => {
            throw new Error("fails");
          })
          .to(noop()),
      ])
      .build();
    await t.startAndWaitReady();
    let stopped: Promise<unknown> | undefined;
    t.ctx.on("route:exchange:failed", () => {
      stopped = t.ctx.stop();
    });
    await t.client.sendDirect("fails", {}).catch(() => undefined);
    await stopped;
    expect(seen).toEqual(["context:stopping"]);
  });
});
