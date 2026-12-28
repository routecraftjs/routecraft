import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { testContext, type TestContext } from "@routecraft/testing";
import { craft, simple, telemetryPlugin, noop } from "@routecraft/routecraft";
import { SqliteConnection } from "../src/telemetry/sqlite-connection.ts";
import type { SqliteDriverLoaders } from "../src/shared/sqlite/driver.ts";
import type { SqliteDatabaseConstructor } from "../src/shared/sqlite/types.ts";
import type { TelemetryOptions } from "../src/telemetry/types.ts";

/**
 * Helper: create a telemetryPlugin() plugin wired to a specific SQLite database.
 */
function sqliteTelemetry(
  dbPath: string,
  sqliteOpts?: Omit<NonNullable<TelemetryOptions["sqlite"]>, "dbPath">,
) {
  return telemetryPlugin({ sqlite: { dbPath, ...sqliteOpts } });
}

describe("TelemetryPlugin", () => {
  let t: TestContext;
  let dbPath: string;
  let testDir: string;

  beforeEach(() => {
    testDir = resolve(tmpdir(), `routecraft-telemetry-test-${randomUUID()}`);
    mkdirSync(testDir, { recursive: true });
    dbPath = resolve(testDir, "telemetry.db");
  });

  afterEach(async () => {
    if (t) {
      await t.stop();
    }
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  /**
   * @case telemetryPlugin() with SQLite creates the database file
   * @preconditions Fresh temp directory, no existing database
   * @expectedResult Database file exists after context starts
   */
  test("creates database file on apply", async () => {
    const plugin = sqliteTelemetry(dbPath);

    const route = craft()
      .id("test-route")
      .from(simple([1]))
      .to(noop());
    t = await testContext()
      .with({ plugins: [plugin] })
      .routes(route)
      .build();

    await t.ctx.start();
    await new Promise((r) => setTimeout(r, 50));

    expect(existsSync(dbPath)).toBe(true);
  });

  /**
   * @case telemetryPlugin() with SQLite creates all required tables
   * @preconditions Fresh database
   * @expectedResult events, routes, and exchanges tables exist
   */
  test("creates all required tables", async () => {
    const plugin = sqliteTelemetry(dbPath);

    const route = craft()
      .id("schema-test")
      .from(simple([1]))
      .to(noop());
    t = await testContext()
      .with({ plugins: [plugin] })
      .routes(route)
      .build();

    await t.ctx.start();
    await new Promise((r) => setTimeout(r, 50));

    const db = new Database(dbPath, { readonly: true });
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
      )
      .all() as Array<{ name: string }>;
    db.close();

    const tableNames = tables.map((t: { name: string }) => t.name);
    expect(tableNames).toContain("events");
    expect(tableNames).toContain("routes");
    expect(tableNames).toContain("exchanges");
  });

  /**
   * @case telemetryPlugin() with SQLite enables WAL mode by default
   * @preconditions Fresh database with default options
   * @expectedResult SQLite journal_mode is wal
   */
  test("enables WAL mode by default", async () => {
    const plugin = sqliteTelemetry(dbPath);

    const route = craft()
      .id("wal-test")
      .from(simple([1]))
      .to(noop());
    t = await testContext()
      .with({ plugins: [plugin] })
      .routes(route)
      .build();

    await t.ctx.start();
    await new Promise((r) => setTimeout(r, 50));

    const db = new Database(dbPath, { readonly: true });
    const result = db.query("PRAGMA journal_mode").get() as {
      journal_mode: string;
    };
    db.close();

    expect(result.journal_mode).toBe("wal");
  });

  /**
   * @case telemetryPlugin() records route registrations via SqliteSpanProcessor
   * @preconditions Context with one route and telemetry plugin
   * @expectedResult Route appears in the routes table after context starts
   */
  test("records route registrations", async () => {
    const plugin = sqliteTelemetry(dbPath, { eventFlushInterval: 100 });

    const route = craft()
      .id("recorded-route")
      .from(simple([1, 2]))
      .to(noop());
    t = await testContext()
      .with({ plugins: [plugin] })
      .routes(route)
      .build();

    await t.ctx.start();
    // Stop triggers teardown which flushes buffered telemetry, avoiding a fixed sleep.
    await t.stop();

    const db = new Database(dbPath, { readonly: true });
    const routes = db
      .prepare("SELECT * FROM routes WHERE id = ?")
      .all("recorded-route") as Array<{
      id: string;
      context_id: string;
      status: string;
    }>;
    db.close();

    expect(routes.length).toBeGreaterThanOrEqual(1);
    expect(routes[0]!.id).toBe("recorded-route");
  });

  /**
   * @case telemetryPlugin() records exchange lifecycle via SqliteSpanProcessor
   * @preconditions Context with simple source producing 3 messages
   * @expectedResult Exchange records appear in the exchanges table with correct status
   */
  test("records exchange lifecycle", async () => {
    const plugin = sqliteTelemetry(dbPath, {
      eventFlushInterval: 100,
      eventBatchSize: 5,
    });

    const route = craft()
      .id("exchange-test")
      .from(simple([10, 20, 30]))
      .to(noop());
    t = await testContext()
      .with({ plugins: [plugin] })
      .routes(route)
      .build();

    await t.ctx.start();
    await t.stop();

    const db = new Database(dbPath, { readonly: true });
    const exchanges = db
      .prepare("SELECT * FROM exchanges WHERE route_id = ? ORDER BY started_at")
      .all("exchange-test") as Array<{
      id: string;
      route_id: string;
      status: string;
      duration_ms: number | null;
    }>;
    db.close();

    expect(exchanges.length).toBe(3);
    for (const ex of exchanges) {
      expect(ex.status).toBe("completed");
      expect(ex.duration_ms).toBeGreaterThanOrEqual(0);
    }
  });

  /**
   * @case telemetryPlugin() records events in the events table via SqliteEventWriter
   * @preconditions Context with simple source
   * @expectedResult Events table contains entries after context runs
   */
  test("records events to events table", async () => {
    const plugin = sqliteTelemetry(dbPath, {
      eventFlushInterval: 100,
      eventBatchSize: 5,
    });

    const route = craft()
      .id("events-test")
      .from(simple([1]))
      .to(noop());
    t = await testContext()
      .with({ plugins: [plugin] })
      .routes(route)
      .build();

    await t.ctx.start();
    await t.stop();

    const db = new Database(dbPath, { readonly: true });
    const eventCount = db
      .prepare("SELECT COUNT(*) AS cnt FROM events")
      .get() as { cnt: number };
    db.close();

    expect(eventCount.cnt).toBeGreaterThan(0);
  });

  /**
   * @case The `_snapshot` envelope is stripped from event details when
   *   snapshot capture is off (the default)
   * @preconditions captureSnapshots not set; an event carrying a
   *   `_snapshot` sub-payload is emitted while the context runs
   * @expectedResult The persisted details omit `_snapshot` and its
   *   contents, but retain the non-sensitive sibling fields
   */
  test("drops _snapshot from event details when captureSnapshots is off", async () => {
    const plugin = sqliteTelemetry(dbPath, { eventFlushInterval: 50 });
    const route = craft()
      .id("snap-off")
      .from(simple([1]))
      .to(noop());
    t = await testContext()
      .with({ plugins: [plugin] })
      .routes(route)
      .build();

    // Emit the synthetic agent-tool event from inside a live exchange so
    // the telemetry subscription is still active (a finite source tears
    // the context down by the time start() resolves).
    t.ctx.once("route:exchange:started" as never, () => {
      t.ctx.emit(
        "route:agent:tool:result" as never,
        {
          routeId: "snap-off",
          exchangeId: "ex-1",
          toolName: "secretTool",
          _snapshot: { output: "TOP_SECRET_OUTPUT" },
        } as never,
      );
    });
    await t.test();

    const db = new Database(dbPath, { readonly: true });
    const row = db
      .prepare("SELECT details FROM events WHERE event_name = ?")
      .get("route:agent:tool:result") as { details: string } | undefined;
    db.close();

    expect(row).toBeDefined();
    expect(row!.details).not.toContain("_snapshot");
    expect(row!.details).not.toContain("TOP_SECRET_OUTPUT");
    expect(row!.details).toContain("secretTool");
  });

  /**
   * @case Exchange snapshots are stored only under capture, and never with a credential
   * @preconditions A route that sets an Authorization header and completes, run once with captureSnapshots off and once with it on
   * @expectedResult Off: no row in exchange_snapshots and no event row holding the header value. On: one snapshot row whose headers hold the ordinary header and not Authorization, and no event row holding the body, which is stored on that row alone
   */
  test("stores exchange snapshots only under capture, without credentials", async () => {
    const run = async (captureSnapshots: boolean): Promise<void> => {
      t = await testContext()
        .with({
          plugins: [
            sqliteTelemetry(dbPath, {
              eventFlushInterval: 50,
              captureSnapshots,
            }),
          ],
        })
        .routes(
          craft()
            .id("snap-exchange")
            .from(simple("body-1"))
            .header("Authorization", "Bearer s3cret")
            .header("x-kept", "yes")
            .to(noop()),
        )
        .build();
      await t.test();
    };
    const read = (): { snapshots: { headers: string }[]; events: string } => {
      const db = new Database(dbPath, { readonly: true });
      const snapshots = db
        .prepare("SELECT headers FROM exchange_snapshots")
        .all() as { headers: string }[];
      const events = JSON.stringify(
        db.prepare("SELECT details FROM events").all(),
      );
      db.close();
      return { snapshots, events };
    };

    await run(false);
    const off = read();
    expect(off.snapshots).toEqual([]);
    expect(off.events).not.toContain("s3cret");

    await run(true);
    const on = read();
    expect(on.snapshots).toHaveLength(1);
    expect(on.snapshots[0]!.headers).toContain("x-kept");
    expect(on.snapshots[0]!.headers).not.toContain("s3cret");
    expect(on.events).not.toContain("s3cret");
    expect(on.events).not.toContain("body-1");
  });

  /**
   * @case The `_snapshot` envelope is persisted when snapshot capture is on
   * @preconditions captureSnapshots: true; an event carrying a
   *   `_snapshot` sub-payload is emitted while the context runs
   * @expectedResult The persisted details retain `_snapshot` and its contents
   */
  test("keeps _snapshot in event details when captureSnapshots is on", async () => {
    const plugin = sqliteTelemetry(dbPath, {
      eventFlushInterval: 50,
      captureSnapshots: true,
    });
    const route = craft()
      .id("snap-on")
      .from(simple([1]))
      .to(noop());
    t = await testContext()
      .with({ plugins: [plugin] })
      .routes(route)
      .build();

    t.ctx.once("route:exchange:started" as never, () => {
      t.ctx.emit(
        "route:agent:tool:result" as never,
        {
          routeId: "snap-on",
          exchangeId: "ex-1",
          toolName: "secretTool",
          _snapshot: { output: "VISIBLE_OUTPUT" },
        } as never,
      );
    });
    await t.test();

    const db = new Database(dbPath, { readonly: true });
    const row = db
      .prepare("SELECT details FROM events WHERE event_name = ?")
      .get("route:agent:tool:result") as { details: string } | undefined;
    db.close();

    expect(row).toBeDefined();
    expect(row!.details).toContain("_snapshot");
    expect(row!.details).toContain("VISIBLE_OUTPUT");
  });

  /**
   * @case telemetryPlugin() with custom dbPath creates database at specified location
   * @preconditions Custom path in a nested temp directory
   * @expectedResult Database is created at the specified custom path
   */
  test("respects custom dbPath option", async () => {
    const customPath = resolve(testDir, "nested", "custom.db");
    const plugin = sqliteTelemetry(customPath);

    const route = craft()
      .id("custom-path")
      .from(simple([1]))
      .to(noop());
    t = await testContext()
      .with({ plugins: [plugin] })
      .routes(route)
      .build();

    await t.ctx.start();
    await new Promise((r) => setTimeout(r, 50));

    expect(existsSync(customPath)).toBe(true);
  });

  /**
   * @case telemetryPlugin() teardown flushes buffered events
   * @preconditions Context with telemetry that has buffered events
   * @expectedResult All buffered events are flushed before close
   */
  test("teardown flushes buffered events", async () => {
    const plugin = sqliteTelemetry(dbPath, {
      eventFlushInterval: 60000,
      eventBatchSize: 1000,
    });

    const route = craft()
      .id("teardown-test")
      .from(simple([1, 2]))
      .to(noop());
    t = await testContext()
      .with({ plugins: [plugin] })
      .routes(route)
      .build();

    await t.ctx.start();

    // Trigger teardown to flush buffered events before querying
    await t.stop();

    const db = new Database(dbPath, { readonly: true });
    const eventCount = db
      .prepare("SELECT COUNT(*) AS cnt FROM events")
      .get() as { cnt: number };
    db.close();

    expect(eventCount.cnt).toBeGreaterThan(0);
  });

  /**
   * @case telemetryPlugin() with disableSqlite does not create database
   * @preconditions disableSqlite: true, no tracerProvider
   * @expectedResult No database file created
   */
  test("disableSqlite prevents database creation", async () => {
    const plugin = telemetryPlugin({ disableSqlite: true });

    const route = craft()
      .id("no-sqlite")
      .from(simple([1]))
      .to(noop());
    t = await testContext()
      .with({ plugins: [plugin] })
      .routes(route)
      .build();

    await t.ctx.start();
    await new Promise((r) => setTimeout(r, 50));

    expect(existsSync(dbPath)).toBe(false);
  });

  /**
   * @case SqliteConnection.open returns a usable connection when the driver loader resolves
   * @preconditions Fresh temp directory; the shared resolver picks bun:sqlite natively under Bun, with no substitution needed
   * @expectedResult Connection is non-null and the db file is created on disk
   */
  test("SqliteConnection.open succeeds with a resolvable driver", async () => {
    const conn = await SqliteConnection.open({ dbPath });
    expect(conn).not.toBeNull();
    conn!.close();
    expect(existsSync(dbPath)).toBe(true);
  });

  /**
   * @case SqliteConnection.open degrades to null, loudly, when no driver resolves
   * @preconditions Injected loaders whose arms both throw, standing in for a Node runtime without better-sqlite3
   * @expectedResult open() resolves to null and warns, so the calling plugin skips the SQLite path instead of failing the context
   */
  test("SqliteConnection.open returns null when no driver resolves", async () => {
    const warnings: string[] = [];
    const conn = await SqliteConnection.open(
      { dbPath },
      {
        warn: (_bindings: unknown, message?: string) => {
          warnings.push(message ?? "");
        },
      },
      {
        bun: () => Promise.reject(new Error("no bun:sqlite here")),
        node: () => Promise.reject(new Error("no better-sqlite3 here")),
      },
    );
    expect(conn).toBeNull();
    expect(warnings.join(" ")).toContain("No SQLite driver available");
  });

  /**
   * @case Injected loaders replace the mutable static seam the resolver removed
   * @preconditions Loaders whose bun() arm is instrumented; the test runs under Bun, so that arm is the one the resolver takes
   * @expectedResult The injected arm is called exactly once and open() returns a working connection built from it
   */
  test("SqliteConnection.open uses the injected loaders", async () => {
    let bunArmCalls = 0;
    const loaders: SqliteDriverLoaders = {
      bun: () => {
        bunArmCalls += 1;
        return Promise.resolve(
          Database as unknown as SqliteDatabaseConstructor,
        );
      },
      node: () => Promise.reject(new Error("unused under Bun")),
    };
    const conn = await SqliteConnection.open({ dbPath }, undefined, loaders);
    expect(bunArmCalls).toBe(1);
    expect(conn).not.toBeNull();
    conn!.close();
  });
});
