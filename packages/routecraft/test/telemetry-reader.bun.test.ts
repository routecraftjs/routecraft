import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { testContext, type TestContext } from "@routecraft/testing";
import {
  apiKey,
  craft,
  definePlugin,
  direct,
  http,
  noop,
  openTelemetryReader,
  simple,
  TELEMETRY,
  telemetryPlugin,
  type TelemetryEventQuery,
  type TelemetryExchangeFilter,
  type TelemetryReader,
  type TelemetrySqliteOptions,
  type TelemetryStore,
} from "@routecraft/routecraft";
import { SqliteConnection } from "../src/telemetry/sqlite-connection.ts";
import { SqliteTelemetryReader } from "../src/telemetry/reader.ts";

let testDir: string;
let dbPath: string;
let t: TestContext | undefined;
let reader: TelemetryReader | undefined;

beforeEach(() => {
  testDir = resolve(tmpdir(), `routecraft-telemetry-reader-${randomUUID()}`);
  mkdirSync(testDir, { recursive: true });
  dbPath = resolve(testDir, "telemetry.db");
});

afterEach(async () => {
  reader?.close();
  reader = undefined;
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

/** Everything a database holds besides its rows: tables and indexes. */
function schemaOf(path: string): string[] {
  const db = new Database(path, { readonly: true });
  const names = (
    db.prepare("SELECT type, name FROM sqlite_master ORDER BY name").all() as {
      type: string;
      name: string;
    }[]
  ).map((r) => `${r.type}:${r.name}`);
  db.close();
  return names;
}

describe("telemetry reader over a store the sink wrote", () => {
  /**
   * @case The reader lists routes, exchanges, events and snapshots the real sink recorded
   * @preconditions Two routes run under the telemetry plugin with snapshot capture on, the second of which fails
   * @expectedResult Routes carry their counts, exchanges and events read back with their ids, and the snapshot is there
   */
  test("reads routes, exchanges, events and snapshots", async () => {
    await record(
      { captureSnapshots: true },
      craft()
        .id("orders")
        .from(simple(["a", "b", "c"]))
        .to(noop()),
      craft()
        .id("refunds")
        .from(simple(["x"]))
        .transform(() => {
          throw new Error("declined");
        }),
    );
    reader = await openTelemetryReader({ dbPath });

    const routes = reader.routes();
    expect(routes.map((r) => r.id).sort()).toEqual(["orders", "refunds"]);
    expect(routes.find((r) => r.id === "orders")!.completedExchanges).toBe(3);

    const orders = reader.exchanges({ routeId: "orders" }).items;
    expect(orders).toHaveLength(3);
    expect(orders.every((e) => e.status === "completed")).toBe(true);

    const one = orders[0]!;
    expect(reader.exchange(one.id)).toEqual(one);
    expect(reader.exchange("missing")).toBeNull();

    const failed = reader.exchanges({ routeId: "refunds" }).items[0]!;
    const events = reader.events({ exchangeId: failed.id, order: "asc" }).items;
    expect(events.map((e) => e.eventName)).toContain("route:exchange:failed");
    expect(events.every((e) => e.exchangeId === failed.id)).toBe(true);

    const journey = reader.events({
      correlationId: failed.correlationId,
    }).items;
    expect(journey.length).toBeGreaterThanOrEqual(events.length);

    expect(reader.snapshot(one.id)).not.toBeNull();
    expect(reader.lastEventId()).toBeGreaterThan(0);
    expect(reader.metrics().totalExchanges).toBe(4);
    expect(reader.traffic().counts.reduce((a, b) => a + b, 0)).toBe(4);
  });

  /**
   * @case Keyset pages walk every row exactly once
   * @preconditions Seven exchanges recorded; pages of three
   * @expectedResult Three pages of 3, 3 and 1 rows with no repeat, the last page without a cursor
   */
  test("pages exchanges and events by cursor", async () => {
    await record(
      {},
      craft()
        .id("many")
        .from(simple([1, 2, 3, 4, 5, 6, 7]))
        .to(noop()),
    );
    reader = await openTelemetryReader({ dbPath });

    const seen: string[] = [];
    let cursor: string | undefined;
    const sizes: number[] = [];
    do {
      const page = reader.exchanges({
        limit: 3,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      sizes.push(page.items.length);
      seen.push(...page.items.map((e) => e.id));
      cursor = page.next;
    } while (cursor !== undefined);
    expect(sizes).toEqual([3, 3, 1]);
    expect(new Set(seen).size).toBe(7);

    const first = reader.events({ limit: 5, order: "asc" });
    const second = reader.events({
      limit: 5,
      order: "asc",
      cursor: first.next!,
    });
    expect(second.items[0]!.id).toBeGreaterThan(first.items[4]!.id);

    const tail = reader.events({ after: reader.lastEventId() });
    expect(tail.items).toEqual([]);
  });

  /**
   * @case A malformed event read is refused when its time window holds no event too
   * @preconditions A store with events, read from a time after the last of them
   * @expectedResult RC5059 for a foreign cursor and RC5003 for a detail key that is no plain name; a well formed read answers an empty page
   */
  test("checks the cursor and detail keys of a read over an empty window", async () => {
    await record(
      {},
      craft()
        .id("one")
        .from(simple([1]))
        .to(noop()),
    );
    reader = await openTelemetryReader({ dbPath });
    const from = "2999-01-01T00:00:00.000Z";
    expect(reader!.events({ from }).items).toEqual([]);
    expect(() => reader!.events({ from, cursor: "junk" })).toThrow(
      expect.objectContaining({ rc: "RC5059" }),
    );
    expect(() => reader!.events({ from, details: { "a b": "x" } })).toThrow(
      expect.objectContaining({ rc: "RC5003" }),
    );
  });

  /**
   * @case Event filters by name and by a detail field
   * @preconditions Two routes that drop their exchange, recorded
   * @expectedResult names, namePrefix and details narrow the events to the matching rows only; an unsafe detail key, a garbled cursor and a cursor replayed under another filter are refused
   */
  test("filters events by name and by a detail field", async () => {
    await record(
      {},
      craft()
        .id("alpha")
        .from(simple([1]))
        .filter(() => false),
      craft()
        .id("beta")
        .from(simple([1]))
        .filter(() => false),
    );
    reader = await openTelemetryReader({ dbPath });

    const dropped = reader.events({ names: ["route:exchange:dropped"] }).items;
    expect(dropped).toHaveLength(2);

    const alpha = reader.events({
      namePrefix: "route:exchange:",
      details: { routeId: "alpha" },
    }).items;
    expect(alpha.length).toBeGreaterThan(0);
    expect(alpha.every((e) => e.details.includes('"alpha"'))).toBe(true);

    expect(() =>
      reader!.events({ details: { "routeId') OR 1=1 --": "x" } }),
    ).toThrow(/plain field name/);
    expect(() => reader!.exchanges({ cursor: "not-a-cursor" })).toThrow(
      /cursor is malformed/,
    );
    const first = reader.events({ namePrefix: "route:", limit: 1 });
    expect(first.next).toBeDefined();
    expect(() =>
      reader!.events({ namePrefix: "context:", cursor: first.next! }),
    ).toThrow(/different filter/);
  });
});

describe("telemetry reader never writes", () => {
  /**
   * @case A store an older version created: no snapshot table, no later columns, no indexes
   * @preconditions Bare events, routes and exchanges tables without exchange_id, correlation_id or causation_id
   * @expectedResult Every method answers, and the schema is the same afterwards
   */
  test("a read creates no table, column or index", async () => {
    const db = new Database(dbPath);
    db.exec(
      "CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL, context_id TEXT NOT NULL, event_name TEXT NOT NULL, details TEXT NOT NULL)",
    );
    db.exec(
      "CREATE TABLE routes (id TEXT NOT NULL, context_id TEXT NOT NULL, registered_at TEXT NOT NULL, status TEXT NOT NULL)",
    );
    db.exec(
      "CREATE TABLE exchanges (id TEXT NOT NULL, route_id TEXT NOT NULL, context_id TEXT NOT NULL, correlation_id TEXT NOT NULL, status TEXT NOT NULL, started_at TEXT NOT NULL, completed_at TEXT, duration_ms INTEGER, error TEXT)",
    );
    db.prepare(
      "INSERT INTO events (timestamp, context_id, event_name, details) VALUES (?, ?, ?, ?)",
    ).run(
      "2026-01-01T00:00:00.000Z",
      "c",
      "route:exchange:started",
      '{"exchangeId":"e1","_snapshot":{"input":1}}',
    );
    const insert = db.prepare(
      "INSERT INTO events (timestamp, context_id, event_name, details) VALUES (?, ?, ?, ?)",
    );
    insert.run(
      "2026-01-01T00:00:01.000Z",
      "c",
      "route:exchange:started",
      '{"exchangeId":"e10"}',
    );
    insert.run("2026-01-01T00:00:02.000Z", "c", "context:error", "not json");
    db.close();
    const before = schemaOf(dbPath);

    reader = await openTelemetryReader({ dbPath });
    reader.routes();
    reader.exchanges();
    reader.exchange("e1");
    expect(reader.events({ exchangeId: "e1" }).items).toHaveLength(1);
    expect(reader.events({ correlationId: "e1" }).items).toHaveLength(1);
    expect(reader.snapshot("e1")).toBeNull();
    expect(reader.eventSnapshots({ exchangeId: "e1" }).items).toMatchObject([
      { snapshot: '{"input":1}' },
    ]);
    reader.metrics();
    reader.traffic();
    reader.close();
    reader = undefined;

    expect(schemaOf(dbPath)).toEqual(before);
  });

  /**
   * @case A store that has a routes table and no exchanges table
   * @preconditions Only events and routes tables, one registered route
   * @expectedResult routes() lists the route with zero counts, and metrics() counts it
   */
  test("answers routes and metrics without an exchanges table", async () => {
    const db = new Database(dbPath);
    db.exec(
      "CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL, context_id TEXT NOT NULL, event_name TEXT NOT NULL, details TEXT NOT NULL)",
    );
    db.exec(
      "CREATE TABLE routes (id TEXT NOT NULL, context_id TEXT NOT NULL, registered_at TEXT NOT NULL, status TEXT NOT NULL)",
    );
    db.prepare(
      "INSERT INTO routes (id, context_id, registered_at, status) VALUES (?, ?, ?, ?)",
    ).run("only", "c", "2026-01-01T00:00:00.000Z", "started");
    db.close();

    reader = await openTelemetryReader({ dbPath });
    expect(reader.routes()).toEqual([
      expect.objectContaining({
        id: "only",
        status: "started",
        totalExchanges: 0,
      }),
    ]);
    expect(reader.metrics()).toMatchObject({
      totalRoutes: 1,
      totalExchanges: 0,
    });
  });

  /**
   * @case One exchange id recorded in two contexts at the same instant, paged one row at a time
   * @preconditions An exchanges table holding "x" under contexts "a" and "b" with equal started_at
   * @expectedResult Two pages, one row each, covering both contexts: the cursor keys on the context too
   */
  test("pages an exchange id held by two contexts", async () => {
    const db = new Database(dbPath);
    db.exec(
      "CREATE TABLE exchanges (id TEXT NOT NULL, route_id TEXT NOT NULL, context_id TEXT NOT NULL, correlation_id TEXT NOT NULL, causation_id TEXT, status TEXT NOT NULL DEFAULT 'started', started_at TEXT NOT NULL, completed_at TEXT, duration_ms INTEGER, error TEXT, PRIMARY KEY (id, context_id))",
    );
    const insert = db.prepare(
      "INSERT INTO exchanges (id, route_id, context_id, correlation_id, started_at) VALUES (?, ?, ?, ?, ?)",
    );
    insert.run("x", "r", "a", "x", "2026-01-01T00:00:00.000Z");
    insert.run("x", "r", "b", "x", "2026-01-01T00:00:00.000Z");
    db.close();

    reader = await openTelemetryReader({ dbPath });
    const first = reader.exchanges({ limit: 1 });
    expect(first.next).toBeDefined();
    const second = reader.exchanges({ limit: 1, cursor: first.next! });
    expect(
      [...first.items, ...second.items].map((e) => e.contextId).sort(),
    ).toEqual(["a", "b"]);
    expect(second.next).toBeUndefined();
  });

  /**
   * @case Opening a store that does not exist
   * @preconditions No file at the path
   * @expectedResult RC5014, and still no file
   */
  test("refuses a missing store without creating one", async () => {
    const missing = resolve(testDir, "none.db");
    await expect(openTelemetryReader({ dbPath: missing })).rejects.toThrow(
      /No telemetry store/,
    );
    expect(existsSync(missing)).toBe(false);
  });

  /**
   * @case The writer brings an older events table up to date
   * @preconditions An events table without exchange_id and correlation_id
   * @expectedResult Opening the writer adds both columns and their indexes, and fills them on the rows already stored so the reader's id filters find old events
   */
  test("the writer backfills the events id columns", async () => {
    const db = new Database(dbPath);
    db.exec(
      "CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL, context_id TEXT NOT NULL, event_name TEXT NOT NULL, details TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')))",
    );
    db.prepare(
      "INSERT INTO events (timestamp, context_id, event_name, details) VALUES (?, ?, ?, ?)",
    ).run(
      "2026-01-01T00:00:00.000Z",
      "ctx",
      "route:exchange:started",
      JSON.stringify({ exchangeId: "old-ex", correlationId: "old-corr" }),
    );
    db.close();

    const conn = await SqliteConnection.open({ dbPath });
    conn!.close();

    const schema = schemaOf(dbPath);
    expect(schema).toContain("index:idx_events_trace");
    expect(schema).toContain("index:idx_events_journey_order");
    const check = new Database(dbPath, { readonly: true });
    const columns = (
      check.prepare("PRAGMA table_info(events)").all() as { name: string }[]
    ).map((c) => c.name);
    check.close();
    expect(columns).toEqual(
      expect.arrayContaining([
        "exchange_id",
        "correlation_id",
        "causation_id",
        "sort_key",
      ]),
    );

    reader = await openTelemetryReader({ dbPath });
    expect(reader.events({ exchangeId: "old-ex" }).items).toHaveLength(1);
    expect(reader.events({ correlationId: "old-corr" }).items).toHaveLength(1);
  });
});

describe("telemetry sink exclusion", () => {
  /**
   * @case Exchanges of excluded routes are not recorded
   * @preconditions One route per exclusion fact (internal visibility, plugin registration, tag) beside ordinary routes; the tagged route and one ordinary route throw
   * @expectedResult Only the ordinary routes have exchanges and exchange events; the ordinary route's `context:error` is recorded and the excluded one's is not, though it carries only the exchange id; the excluded app routes are still listed
   */
  test("leaves out exchanges by visibility, plugin and tag", async () => {
    const helper = definePlugin({
      id: "acme.helpers",
      bind(c) {
        c.routes.register(
          craft()
            .id("from-plugin")
            .from(simple([1]))
            .to(noop())
            .build()[0]!,
        );
      },
    });
    t = await testContext()
      .with({
        plugins: [
          helper,
          telemetryPlugin({
            sqlite: {
              dbPath,
              eventFlushInterval: 20,
              exclude: {
                visibility: ["internal"],
                plugins: ["acme.helpers"],
                tags: ["ops"],
              },
            },
          }),
        ],
      })
      .routes(
        craft()
          .id("kept")
          .from(simple([1]))
          .to(noop()),
        craft()
          .id("quiet")
          .visibility("internal")
          .from(simple([1]))
          .to(noop()),
        craft()
          .id("polled")
          .tag("ops")
          .from(simple([1]))
          .transform(() => {
            throw new Error("boom");
          })
          .to(noop()),
        craft()
          .id("kept-fails")
          .from(simple([1]))
          .transform(() => {
            throw new Error("boom");
          })
          .to(noop()),
      )
      .build();
    await t.test();
    await t.stop();
    t = undefined;

    reader = await openTelemetryReader({ dbPath });
    const kept = reader.exchanges().items;
    expect(new Set(kept.map((e) => e.routeId))).toEqual(
      new Set(["kept", "kept-fails"]),
    );
    const exchangeEvents = reader
      .events({ namePrefix: "route:exchange:", limit: 1000 })
      .items.map((e) => JSON.parse(e.details) as { routeId?: string });
    expect(new Set(exchangeEvents.map((d) => d.routeId))).toEqual(
      new Set(["kept-fails"]),
    );
    const keptIds = new Set(kept.map((e) => e.id));
    const errors = reader.events({ names: ["context:error"] }).items;
    const failedId = kept.find((e) => e.routeId === "kept-fails")!.id;
    expect(errors.some((e) => e.exchangeId === failedId)).toBe(true);
    expect(
      errors.every((e) => e.exchangeId != null && keptIds.has(e.exchangeId)),
    ).toBe(true);
    expect(reader.routes().map((r) => r.id)).toEqual(
      expect.arrayContaining(["kept", "polled", "quiet"]),
    );
  });

  /**
   * @case Sign-in checks on excluded and on ordinary HTTP routes
   * @preconditions A walled HTTP mount with a route tagged "ops" (excluded by default) and a plain one; each called with a good key, and each with a bad one
   * @expectedResult Only the plain route's success is stored; both refusals are, naming their route
   */
  test("leaves out auth:success of an excluded route and keeps every refusal", async () => {
    let port = 0;
    t = await testContext()
      .on("server:listening", ({ details }) => {
        port = details.port;
      })
      .with({
        servers: { default: { port: 0 } },
        http: { auth: apiKey({ keys: ["good"], in: "header", name: "x-key" }) },
        plugins: [
          telemetryPlugin({ sqlite: { dbPath, eventFlushInterval: 20 } }),
        ],
      })
      .routes(
        craft()
          .id("polled")
          .tag("ops")
          .from(http({ path: "/polled", method: "GET" }))
          .to(noop()),
        craft()
          .id("plain")
          .from(http({ path: "/plain", method: "GET" }))
          .to(noop()),
      )
      .build();
    await t.startAndWaitReady();
    for (const path of ["polled", "plain"]) {
      for (const key of ["good", "bad"]) {
        await fetch(`http://127.0.0.1:${port}/${path}`, {
          headers: { "x-key": key },
        });
      }
    }
    await t.stop();
    t = undefined;

    reader = await openTelemetryReader({ dbPath });
    const routesOf = (name: string) =>
      reader!
        .events({ names: [name] })
        .items.map(
          (e) => (JSON.parse(e.details) as { routeId?: string }).routeId,
        )
        .sort();
    expect(routesOf("auth:success")).toEqual(["plain"]);
    expect(routesOf("auth:rejected")).toEqual(["plain", "polled"]);
  });

  /**
   * @case With no exclude set, routes tagged ops are left out and everything else is kept
   * @preconditions The SQLite sink without an exclude option; one route tagged ops beside one plain route
   * @expectedResult Only the plain route's exchange is recorded
   */
  test("leaves out ops-tagged exchanges by default", async () => {
    await record(
      {},
      craft()
        .id("plain")
        .from(simple([1]))
        .to(noop()),
      craft()
        .id("probe")
        .tag("ops")
        .from(simple([1]))
        .to(noop()),
    );
    reader = await openTelemetryReader({ dbPath });
    expect(reader.exchanges().items.map((e) => e.routeId)).toEqual(["plain"]);
  });

  /**
   * @case Setting tags replaces the ops default, while other exclusions keep it
   * @preconditions One route tagged ops beside a plain control route; first an exclude by visibility only, then `tags: []`
   * @expectedResult With visibility only the control route is recorded and the ops route is still left out; with an empty tag list the ops route is recorded
   */
  test("only an explicit tags list replaces the ops default", async () => {
    await record(
      { exclude: { visibility: ["internal"] } },
      craft()
        .id("control")
        .from(simple([1]))
        .to(noop()),
      craft()
        .id("probe")
        .tag("ops")
        .from(simple([1]))
        .to(noop()),
    );
    reader = await openTelemetryReader({ dbPath });
    expect(reader.exchanges().items.map((e) => e.routeId)).toEqual(["control"]);
    reader.close();
    rmSync(dbPath, { force: true });
    await record(
      { exclude: { tags: [] } },
      craft()
        .id("probe")
        .tag("ops")
        .from(simple([1]))
        .to(noop()),
    );
    reader = await openTelemetryReader({ dbPath });
    expect(reader.exchanges().items.map((e) => e.routeId)).toEqual(["probe"]);
  });
});

describe("TELEMETRY port", () => {
  function consumer(seen: { store?: TelemetryStore }) {
    return definePlugin({
      id: "acme.reader",
      requires: [TELEMETRY],
      bind(c) {
        seen.store = c.require(TELEMETRY);
      },
    });
  }

  /**
   * @case Code in the application reads the store through the port
   * @preconditions The telemetry plugin with its SQLite sink, and a plugin requiring TELEMETRY
   * @expectedResult The port carries a reader that sees the recorded exchange
   */
  test("provides a reader while the SQLite sink is on", async () => {
    const seen: { store?: TelemetryStore } = {};
    t = await testContext()
      .with({
        plugins: [
          telemetryPlugin({ sqlite: { dbPath, eventFlushInterval: 20 } }),
          consumer(seen),
        ],
      })
      .routes(
        craft()
          .id("ported")
          .from(simple([1]))
          .to(noop()),
        craft().id("keeps-running").from(direct()).to(noop()),
      )
      .build();
    await t.startAndWaitReady();
    const deadline = Date.now() + 2000;
    while (
      seen.store!.reader!.exchanges({ routeId: "ported" }).items.length === 0 &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(
      seen.store!.reader!.exchanges({ routeId: "ported" }).items,
    ).toHaveLength(1);
  });

  /**
   * @case The port without a SQLite sink
   * @preconditions disableSqlite: true
   * @expectedResult The port is provided and its reader is undefined
   */
  test("carries no reader when the sink is off", async () => {
    const seen: { store?: TelemetryStore } = {};
    t = await testContext()
      .with({
        plugins: [telemetryPlugin({ disableSqlite: true }), consumer(seen)],
      })
      .build();
    await t.ctx.start();
    expect(seen.store).toEqual({ reader: undefined });
  });
});

/**
 * The plan SQLite picks for the first query a read runs that holds `part`,
 * from the reader's own SQL and the values it binds: the plan depends on both.
 */
function plans(db: SqliteConnection["db"]) {
  let ran: Array<{ text: string; args: unknown[] }> = [];
  const reads = new SqliteTelemetryReader(
    new Proxy(db, {
      get(target, key) {
        if (key === "prepare") {
          return (text: string) => {
            const statement = target.prepare(text);
            const recorded =
              (run: "all" | "get") =>
              (...args: unknown[]) => {
                ran.push({ text, args });
                return statement[run](...args);
              };
            return { all: recorded("all"), get: recorded("get") };
          };
        }
        const value = Reflect.get(target, key) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    }),
  );
  return async (
    read: (reads: SqliteTelemetryReader) => unknown,
    part: string,
  ): Promise<string> => {
    ran = [];
    await read(reads);
    const { text, args } = ran.find((query) => query.text.includes(part))!;
    const rows = db.prepare(`EXPLAIN QUERY PLAN ${text}`).all(...args);
    return (rows as Array<{ detail: string }>).map((r) => r.detail).join("\n");
  };
}

/** The names of the indexes on exchanges. */
function exchangeIndexes(db: SqliteConnection["db"]): string[] {
  return (
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'exchanges' AND sql IS NOT NULL ORDER BY name",
      )
      .all() as Array<{ name: string }>
  ).map(({ name }) => name);
}

/** Puts the exchanges back as an older version left them: no sort key, and its own indexes. */
function useOlderIndexes(db: SqliteConnection["db"]): void {
  for (const name of exchangeIndexes(db)) {
    if (/_(order|moved_back)$/.test(name)) db.exec(`DROP INDEX ${name}`);
  }
  db.exec("ALTER TABLE exchanges DROP COLUMN sort_key");
  for (const [name, columns] of Object.entries({
    status: "status",
    route_id: "route_id",
    route_started: "route_id, started_at",
    principal: "principal_subject, principal_issuer",
    actor: "actor_subject",
    client: "client_id",
    error_code: "error_code",
  })) {
    db.exec(`CREATE INDEX idx_exchanges_${name} ON exchanges(${columns})`);
  }
}

describe("telemetry reads on a large store", () => {
  /** Exchanges by route: status and how many, all started just now, a few events each. */
  async function seed(
    routes: Record<string, Partial<Record<string, number>>>,
  ): Promise<SqliteConnection> {
    const conn = (await SqliteConnection.open({ dbPath }))!;
    const now = Date.now();
    const route = conn.db.prepare(
      "INSERT INTO routes (id, context_id, registered_at, status) VALUES (?, 'c', ?, 'started')",
    );
    const exchange = conn.db.prepare(
      `INSERT INTO exchanges (id, route_id, context_id, correlation_id, status, started_at, duration_ms)
       VALUES (?, ?, 'c', ?, ?, ?, 10)`,
    );
    const event = conn.db.prepare(
      `INSERT INTO events (timestamp, context_id, event_name, details, exchange_id, correlation_id)
       VALUES (?, 'c', ?, '{}', ?, ?)`,
    );
    conn.db.exec("BEGIN");
    let n = 0;
    for (const [id, counts] of Object.entries(routes)) {
      route.run(id, new Date(now).toISOString());
      for (const [status, count] of Object.entries(counts)) {
        for (let i = 0; i < count!; i++) {
          const ex = `ex-${n++}`;
          const at = new Date(now - n).toISOString();
          exchange.run(ex, id, ex, status, at);
          for (const name of ["route:step:started", "route:step:completed"]) {
            event.run(at, name, ex, ex);
          }
        }
      }
    }
    conn.db.exec("COMMIT");
    return conn;
  }

  /**
   * @case Route counts over every way an exchange can stand
   * @preconditions One route with completed, failed, dropped and running exchanges, one with only completed ones, one with none
   * @expectedResult Each count holds only its own status, the total holds all of them, and the average covers the recent ones
   */
  test("counts each route's exchanges by status", async () => {
    const conn = await seed({
      mixed: { completed: 5, failed: 3, dropped: 2, running: 1 },
      clean: { completed: 4 },
      idle: {},
    });
    try {
      const routes = new SqliteTelemetryReader(conn.db).routes();
      const counts = Object.fromEntries(
        routes.map((r) => [
          r.id,
          [
            r.totalExchanges,
            r.completedExchanges,
            r.failedExchanges,
            r.droppedExchanges,
            r.avgDurationMs,
          ],
        ]),
      );
      expect(counts).toEqual({
        mixed: [11, 5, 3, 2, 10],
        clean: [4, 4, 0, 0, 10],
        idle: [0, 0, 0, 0, null],
      });
      expect(new SqliteTelemetryReader(conn.db).metrics()).toMatchObject({
        totalExchanges: 15,
        completedExchanges: 9,
        failedExchanges: 3,
        droppedExchanges: 2,
      });
    } finally {
      conn.close();
    }
  });

  for (const analyzed of [false, true]) {
    /**
     * @case The plans SQLite picks for the reads a screen repeats
     * @preconditions 1,000 exchanges with two events each, with and without statistics; the plans are of the reader's own SQL
     * @expectedResult An exchange's events come from the exchange index, the newest page walks the list order, and route counts read no exchange row by row
     */
    test(`reads through indexes ${analyzed ? "with" : "without"} statistics`, async () => {
      const conn = await seed({
        a: { completed: 600, failed: 40 },
        b: { completed: 340, dropped: 20 },
      });
      try {
        if (analyzed) conn.db.exec("ANALYZE");
        const planOf = plans(conn.db);
        const names = ["route:step:started"];
        expect(await planOf((r) => r.steps("ex-1"), "FROM events")).toContain(
          "idx_events_trace",
        );
        expect(
          await planOf(
            (r) => r.events({ exchangeId: "ex-1", names }),
            "FROM events",
          ),
        ).toContain("idx_events_trace");
        const page = await planOf((r) => r.exchanges(), "FROM exchanges");
        expect(page).toContain("idx_exchanges_order (");
        expect(page).not.toMatch(/SCAN exchanges(?! USING)/);
        const routes = await planOf((r) => r.routes(), "FROM exchanges");
        expect(routes).toContain("COVERING INDEX idx_exchanges_route");
        expect(routes).toContain("idx_exchanges_status_order (status<?)");
        expect(routes).toContain("idx_exchanges_status_order (status>?)");
        expect(routes).not.toMatch(/SCAN exchanges(?! USING COVERING)/);
        const metrics = await planOf((r) => r.metrics(), "completedExchanges");
        expect(metrics).toContain("idx_exchanges_status_order (status<?)");
        expect(metrics).toContain("idx_exchanges_status_order (status>?)");
      } finally {
        conn.close();
      }
    });
  }

  /**
   * @case A caller that shows no total does not pay for counting it
   * @preconditions Two exchanges of one route, read a page of one at a time with and without total: false; and a filter that matches nothing
   * @expectedResult The same rows and cursor either way; without the total there is no COUNT in the SQL, and the field is absent
   */
  test("leaves the total out of a first page on request", async () => {
    const conn = await seed({ a: { completed: 2 } });
    const prepared = spyOn(conn.db, "prepare");
    try {
      const reads = new SqliteTelemetryReader(conn.db);
      const { total, ...page } = reads.exchanges({ routeId: "a", limit: 1 });
      expect(total).toBe(2);

      prepared.mockClear();
      expect(reads.exchanges({ routeId: "a", limit: 1, total: false })).toEqual(
        page,
      );
      expect(prepared.mock.calls.join("\n")).not.toContain("COUNT(");
      expect(reads.exchanges({ ids: [], total: false })).toEqual({ items: [] });
    } finally {
      prepared.mockRestore();
      conn.close();
    }
  });

  for (const analyzed of [false, true]) {
    /**
     * @case Which index each filter of the run list reads through, alone and beside another
     * @preconditions 1,000 exchanges with callers and error codes, with and without statistics; the plans are of the reader's own SQL
     * @expectedResult A filter alone walks its index newest first without sorting the matches; of two filters the leading one's index is read; two statuses walk the index once each
     */
    test(`filters through one index ${analyzed ? "with" : "without"} statistics`, async () => {
      const conn = await seed({
        a: { completed: 600, failed: 40 },
        b: { completed: 340, dropped: 20 },
      });
      try {
        conn.db.exec(
          `UPDATE exchanges SET principal_subject = 'p', actor_subject = 'a', client_id = 'k',
             error_code = CASE status WHEN 'failed' THEN 'RC5001' END`,
        );
        if (analyzed) conn.db.exec("ANALYZE");
        const planOf = plans(conn.db);
        const from = "2026-01-01T00:00:00.000Z";
        const page = (filter: TelemetryExchangeFilter): Promise<string> =>
          planOf((r) => r.exchanges({ ...filter, from }), "FROM exchanges");
        const principal = { subject: "p" };
        for (const [filter, index] of [
          [{ status: "failed" }, "status_order"],
          [{ routeId: "a" }, "route_order"],
          [{ errorCode: "RC5001" }, "error_code_order"],
          [{ principal }, "principal_order"],
          [{ actor: "a" }, "actor_order"],
          [{ clientId: "k" }, "client_order"],
        ] as const) {
          const plan = await page(filter);
          expect(plan).toContain(`INDEX idx_exchanges_${index} (`);
          expect(plan).toContain("LAST 2 TERMS OF ORDER BY");
        }
        for (const [filter, index] of [
          [{ routeId: "a", status: "failed" }, "route_order"],
          [{ correlationId: "ex-1", status: "completed" }, "journey_order"],
          [{ routeId: "a", errorCode: "RC5001" }, "error_code_order"],
          [{ errorCode: "RC5001", principal }, "error_code_order"],
          [{ principal, clientId: "k" }, "principal_order"],
          [{ principal, tag: "t" }, "principal_order"],
          [{ routeId: "a", principal }, "principal_route_order"],
          [
            { routeId: "a", principal, status: "failed" },
            "principal_route_order",
          ],
        ] as const) {
          expect(await page(filter)).toContain(
            `INDEX idx_exchanges_${index} (`,
          );
        }
        expect(await page({ status: "completed", tag: "t" })).not.toContain(
          "idx_exchanges_status_order",
        );
        const two = await page({ status: ["failed", "dropped", "failed"] });
        expect(
          two.match(/idx_exchanges_status_order \(status=\? AND <expr>>\?\)/g),
        ).toHaveLength(2);
      } finally {
        conn.close();
      }
    });

    /**
     * @case A count over a range on a store with the older indexes, where only the route's index holds the time
     * @preconditions 1,000 exchanges on three routes, with and without statistics; one slice's own SQL
     * @expectedResult Each slice is searched by its time bounds, within the route when the filter names one, never by the filter alone
     */
    test(`counts a slice by time ${analyzed ? "with" : "without"} statistics`, async () => {
      const conn = await seed({
        a: { completed: 500, failed: 20 },
        b: { completed: 300, failed: 20 },
        c: { completed: 160 },
      });
      try {
        useOlderIndexes(conn.db);
        if (analyzed) conn.db.exec("ANALYZE");
        const planOf = plans(conn.db);
        const slice = (filter: TelemetryExchangeFilter): Promise<string> =>
          planOf((r) => r.exchangeCounts(filter, "route"), "COUNT(*)");
        for (const filter of [
          { status: "failed" },
          { errorCode: "RC5001" },
          { principal: { subject: "p" } },
          { actor: "a" },
          { clientId: "k" },
        ] as const) {
          expect(await slice(filter)).toContain(
            "started_at>? AND started_at<?",
          );
        }
        expect(await slice({ routeId: "b", status: "failed" })).toContain(
          "(route_id=? AND started_at>? AND started_at<?)",
        );
      } finally {
        conn.close();
      }
    });
  }

  for (const analyzed of [false, true]) {
    /**
     * @case Which index each filter of the event log reads through when no exchange narrows it
     * @preconditions 1,000 exchanges with two events each, with and without statistics; the plans are of the reader's own SQL
     * @expectedResult Names and a prefix read the name index once per stored name and sort no more than those pages; a time window narrower than the probe becomes a range of ids
     */
    test(`reads the event log through one index ${analyzed ? "with" : "without"} statistics`, async () => {
      const conn = await seed({ a: { completed: 960, failed: 40 } });
      try {
        if (analyzed) conn.db.exec("ANALYZE");
        const planOf = plans(conn.db);
        const page = (query: TelemetryEventQuery): Promise<string> =>
          planOf((r) => r.events(query), "context_id AS contextId");
        const from = "2026-01-01T00:00:00.000Z";
        const byName = /idx_events_event_name \(event_name=\?/g;
        for (const query of [
          { names: ["route:step:started", "route:step:completed"] },
          { namePrefix: "ROUTE:step:" },
          { namePrefix: "route:step:", after: 5 },
          { namePrefix: "route:step:", order: "asc" },
        ] as const) {
          const plan = await page(query);
          expect(plan.match(byName)).toHaveLength(2);
          expect(plan).not.toContain("SCAN events");
        }
        for (const query of [{ from }, { from, to: "2100-01-01T00:00:00Z" }]) {
          expect(await page(query)).toBe(
            "SEARCH events USING INTEGER PRIMARY KEY (rowid>? AND rowid<?)",
          );
        }
        expect(
          await planOf((r) => r.events({ from }), "COUNT(*) AS n, MIN(id)"),
        ).toContain("COVERING INDEX idx_events_timestamp (timestamp>?");
        expect(
          await planOf((r) => r.events({ namePrefix: "route:" }), "RECURSIVE"),
        ).not.toMatch(/SCAN events/);
      } finally {
        conn.close();
      }
    });
  }

  /**
   * @case Every combination of name, time, order, tail and page over a log whose ids and times disagree
   * @preconditions 12,000 events over seven names, two differing only in case and one holding a LIKE wildcard, with times shuffled against the ids; the same filter applied in memory as the reference
   * @expectedResult Paging through each read returns exactly the reference rows in the same order, for windows on both sides of the probe's size
   */
  test("returns the same events whichever way it reads them", async () => {
    const conn = await seed({});
    try {
      const names = ["a:one", "a:two", "A:one", "a_:x", "b:one", "b:two", "c"];
      const base = Date.parse("2026-02-01T00:00:00.000Z");
      const at = (n: number): string => new Date(base + n * 1000).toISOString();
      const insert = conn.db.prepare(
        "INSERT INTO events (id, timestamp, context_id, event_name, details) VALUES (?, ?, 'c', ?, '{}')",
      );
      const all: Array<{ id: number; time: string; name: string }> = [];
      conn.db.exec("BEGIN");
      for (let id = 1; id <= 12_000; id++) {
        const row = {
          id,
          time: at((id * 7919) % 12_000),
          name: names[(id * 31) % names.length]!,
        };
        all.push(row);
        insert.run(row.id, row.time, row.name);
      }
      conn.db.exec("COMMIT");
      const reads = new SqliteTelemetryReader(conn.db);
      const like = (name: string, prefix: string): boolean =>
        name.toLowerCase().startsWith(prefix.toLowerCase());
      const nameFilters: TelemetryEventQuery[] = [
        {},
        { names: ["a:one", "c", "c", "gone"] },
        { namePrefix: "a:" },
        { namePrefix: "a_" },
        { namePrefix: "gone" },
        { names: ["A:one", "b:one"], namePrefix: "a:" },
        { names: Array.from({ length: 150 }, (_, i) => `n${i}`).concat("c") },
      ];
      const windows: TelemetryEventQuery[] = [
        {},
        { from: at(11_900) },
        { from: at(100) },
        { to: at(50) },
        { from: at(5_000), to: at(5_040) },
        { from: at(20_000) },
      ];
      for (const byName of nameFilters) {
        for (const window of windows) {
          for (const order of ["asc", "desc"] as const) {
            for (const after of [undefined, 11_000]) {
              const query: TelemetryEventQuery = {
                ...byName,
                ...window,
                order,
                ...(after === undefined ? {} : { after }),
                limit: 1000,
              };
              const expected = all
                .filter(
                  ({ id, time, name }) =>
                    (byName.names?.includes(name) ?? true) &&
                    like(name, byName.namePrefix ?? "") &&
                    time >= (window.from ?? "") &&
                    time < (window.to ?? "~") &&
                    id > (after ?? 0),
                )
                .map(({ id }) => id);
              if (order === "desc") expected.reverse();
              const got: number[] = [];
              let cursor: string | undefined;
              do {
                const page = reads.events({
                  ...query,
                  ...(cursor === undefined ? {} : { cursor }),
                });
                got.push(...page.items.map(({ id }) => id));
                cursor = page.next;
              } while (cursor !== undefined);
              expect(got, JSON.stringify(query)).toEqual(expected);
            }
          }
        }
      }
    } finally {
      conn.close();
    }
  });

  /**
   * @case A store with the indexes of an older version
   * @preconditions Every replaced index in place of the new ones; read once before a writer opens it and once after
   * @expectedResult The pages and counts are the same, and the writer leaves only the new indexes
   */
  test("replaces the indexes of an older store", async () => {
    const conn = await seed({
      a: { completed: 30, failed: 4 },
      b: { completed: 20, dropped: 2 },
    });
    const read = async (db: SqliteConnection["db"]) => {
      const reader = new SqliteTelemetryReader(db);
      return [
        reader.exchanges({ status: ["failed", "dropped"], limit: 3 }),
        reader.exchanges({ routeId: "a", status: "completed" }),
        await reader.exchangeCounts({ status: "failed" }, "route"),
      ];
    };
    const current = exchangeIndexes(conn.db);
    useOlderIndexes(conn.db);
    const before = await read(conn.db);
    conn.close();
    const upgraded = (await SqliteConnection.open({ dbPath }))!;
    try {
      expect(exchangeIndexes(upgraded.db)).toEqual(current);
      expect(await read(upgraded.db)).toEqual(before);
    } finally {
      upgraded.close();
    }
  });

  /**
   * @case The traffic of one route
   * @preconditions A store with the writer's own indexes
   * @expectedResult The time window bounds the search, so the route's older runs are not read
   */
  test("bounds a route's traffic by time", async () => {
    const conn = await seed({ a: { completed: 5 } });
    try {
      const plan = await plans(conn.db)(
        (r) => r.traffic({ routeId: "a" }),
        "FROM exchanges",
      );
      expect(plan).toContain("route_id=? AND started_at>?");
    } finally {
      conn.close();
    }
  });

  /**
   * @case An exchange's events by name in a store from before events carried their exchange's id
   * @preconditions An events table with the name index and no exchange_id column
   * @expectedResult The name index is used, since there is no exchange index to prefer
   */
  test("uses the name index on a store without exchange ids", async () => {
    const db = new Database(dbPath);
    try {
      db.exec(`CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL,
        context_id TEXT NOT NULL, event_name TEXT NOT NULL, details TEXT NOT NULL);
        CREATE INDEX idx_events_event_name ON events(event_name)`);
      const names = ["route:step:started"];
      const plan = await plans(db as unknown as SqliteConnection["db"])(
        (r) => r.events({ exchangeId: "ex-1", names }),
        "FROM events",
      );
      expect(plan).toContain("idx_events_event_name");
    } finally {
      db.close();
    }
  });
});
