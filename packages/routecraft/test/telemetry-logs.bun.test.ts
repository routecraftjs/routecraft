import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import { BasicTracerProvider } from "@opentelemetry/sdk-trace-base";
import { testContext, type TestContext } from "@routecraft/testing";
import {
  craft,
  createLogger,
  noop,
  openTelemetryReader,
  simple,
  telemetryPlugin,
  type CraftConfig,
  type Logger,
  type TelemetryOptions,
  type TelemetryReader,
  type TelemetryRecord,
  type TelemetryRecordQuery,
  type TelemetrySqliteOptions,
} from "@routecraft/routecraft";
import { SqliteConnection } from "../src/telemetry/sqlite-connection.ts";
import { MeterRecorder } from "../src/telemetry/meter.ts";
import { SqliteLogWriter } from "../src/telemetry/sqlite-log-writer.ts";
import { LogStoreSink, lineSerializer } from "../src/telemetry/log-sink.ts";
import { ContextOrder } from "../src/order.ts";
import { readRecords } from "../src/telemetry/records.ts";

let dir: string;
let dbPath: string;
let t: TestContext | undefined;
let reader: TelemetryReader | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "routecraft-telemetry-logs-"));
  dbPath = join(dir, "telemetry.db");
});

afterEach(async () => {
  reader?.close();
  reader = undefined;
  await t?.stop();
  t = undefined;
  rmSync(dir, { recursive: true, force: true });
});

/** A logger of the application's own: not built by Routecraft, at `warn`. */
function ownLogger(): { logger: Logger; lines: unknown[][] } {
  const lines: unknown[][] = [];
  const order = ["trace", "debug", "info", "warn", "error", "fatal"];
  const make = (): Logger => {
    const write =
      (level: string) =>
      (...args: unknown[]) => {
        lines.push([level, ...args]);
      };
    return {
      child: () => make(),
      isLevelEnabled: (level) => order.indexOf(level) >= 3,
      trace: write("trace"),
      debug: write("debug"),
      info: write("info"),
      warn: write("warn"),
      error: write("error"),
      fatal: write("fatal"),
    };
  };
  return { logger: make(), lines };
}

type Routes = Parameters<ReturnType<typeof testContext>["routes"]>;

async function build(
  sqlite: Omit<TelemetrySqliteOptions, "dbPath">,
  config: { logger?: Logger; telemetry?: TelemetryOptions },
  ...routes: Routes
): Promise<TestContext> {
  t = await testContext()
    .with({
      logger: config.logger ?? createLogger({ file: join(dir, "app.log") }),
      plugins: [
        telemetryPlugin({ ...config.telemetry, sqlite: { dbPath, ...sqlite } }),
      ],
    } satisfies CraftConfig)
    .routes(...routes)
    .build();
  return t;
}

/** Run the routes once and stop, so every line is written. */
async function record(...args: Parameters<typeof build>): Promise<void> {
  const built = await build(...args);
  await built.test();
  await built.stop();
}

async function read(
  query: TelemetryRecordQuery = {},
): Promise<TelemetryRecord[]> {
  reader ??= await openTelemetryReader({ dbPath });
  return (await reader.records(query)).items;
}

const logs = (query: TelemetryRecordQuery = {}) =>
  read({ kind: "log", ...query });

/** Lines a route wrote itself, without the framework's own about it. */
const written = async () =>
  (await logs({ routeId: "orders" })).filter((l) => l.exchangeId !== null);

const orders = () =>
  craft()
    .id("orders")
    .from(simple("hello"))
    .log("debug", "Too quiet")
    .log("info", "Order read", () => ({ order: 7 }))
    .to(noop());

describe("storing log lines", () => {
  /**
   * @case An info line is stored although the logger prints warn and above, with a logger Routecraft built
   * @preconditions A file logger at the default level; a route that logs at debug and info
   * @expectedResult The info line is stored with its route, exchange and correlation; the debug line is not; the file holds neither
   */
  test("keeps info lines the printed level hides", async () => {
    await record({}, {}, orders());

    const [line, ...rest] = await written();
    expect(rest).toEqual([]);
    expect(line).toMatchObject({
      kind: "log",
      level: "info",
      severityNumber: 9,
      body: "Order read",
      routeId: "orders",
      traceId: null,
      spanId: null,
    });
    expect(line?.attributes).toMatchObject({ order: 7, route: "orders" });
    expect(line?.exchangeId).toBeString();
    expect(line?.correlationId).toBeString();
    expect(readFileSync(join(dir, "app.log"), "utf8")).not.toContain(
      "Order read",
    );
  });

  /**
   * @case An application's own logger gets only the lines its level allows while the store gets info
   * @preconditions A hand-written logger that reports warn as its lowest level and records every call
   * @expectedResult The info line is stored and never reaches the logger
   */
  test("asks each side for its own level", async () => {
    const own = ownLogger();
    await record({}, { logger: own.logger }, orders());

    expect((await written()).map((l) => l.body)).toEqual(["Order read"]);
    expect(own.lines.some(([level]) => level === "info")).toBe(false);
  });

  /**
   * @case A level the store alone wants reads as enabled
   * @preconditions A logger at warn with the store at info, then the same logger without telemetry
   * @expectedResult info is enabled with telemetry and debug is not; without telemetry info is not enabled either
   */
  test("reports the lower of the two levels as enabled", async () => {
    const built = await build({}, {}, orders());
    expect(built.ctx.logger.isLevelEnabled("info")).toBe(true);
    expect(built.ctx.logger.isLevelEnabled("debug")).toBe(false);
    await built.stop();

    t = await testContext()
      .with({ logger: createLogger({ file: join(dir, "app.log") }) })
      .routes(orders())
      .build();
    expect(t.ctx.logger.isLevelEnabled("info")).toBe(false);
  });

  /**
   * @case A child logger made before telemetry bound is stored once it did
   * @preconditions A plugin listed first keeps its own logger from bind, and logs after the start
   * @expectedResult The line is stored with the plugin's binding
   */
  test("reaches children made before the store was attached", async () => {
    let early: Logger | undefined;
    t = await testContext()
      .with({
        logger: createLogger({ file: join(dir, "app.log") }),
        plugins: [
          {
            id: "test.early",
            bind(c: { logger: Logger }) {
              early = c.logger.child({ part: "poller" });
              early.info("Before telemetry");
            },
          },
          telemetryPlugin({ sqlite: { dbPath } }),
        ],
      })
      .routes(orders())
      .build();
    early?.info("After telemetry");
    await t.stop();

    const stored = await logs({ search: "part:poller" });
    expect(stored.map((l) => l.body)).toEqual(["After telemetry"]);
    expect(stored[0]?.attributes["plugin"]).toBe("test.early");
  });

  /**
   * @case Credential headers, the logger's own paths and the store's paths never reach the table
   * @preconditions A Routecraft logger redacting `token`, the store redacting `customer.email`, a line and a child binding carrying each
   * @expectedResult Every secret is replaced; nothing in the file holds one
   */
  test("redacts before a line is stored", async () => {
    const logger = createLogger({
      file: join(dir, "app.log"),
      redact: ["token"],
    });
    const built = await build(
      { logs: { redact: ["customer.email"] } },
      { logger },
      orders(),
    );
    built.ctx.logger.child({ customer: { email: "SECRET-child" } }).info(
      {
        headers: { authorization: "SECRET-header", accept: "json" },
        token: "SECRET-token",
      },
      "Called",
    );
    built.ctx.logger.info({ customer: { email: "SECRET-line" } }, "Mailed");
    await built.stop();

    const stored = await logs({ search: "called" });
    expect(stored[0]?.attributes).toMatchObject({
      headers: { authorization: "[Redacted]", accept: "json" },
      token: "[Redacted]",
      customer: { email: "[Redacted]" },
    });
    const db = new Database(dbPath, { readonly: true });
    const rows = JSON.stringify(db.prepare("SELECT * FROM logs").all());
    db.close();
    expect(rows).toContain("Mailed");
    expect(rows).not.toContain("SECRET");
  });

  /**
   * @case A child of a Routecraft logger given to the context keeps its redaction in the store
   * @preconditions The context's logger is a child of a logger redacting `token`, and the store redacts another path
   * @expectedResult The token is replaced in the stored line
   */
  test("reads the redaction of a child logger", async () => {
    const logger = createLogger({
      file: join(dir, "app.log"),
      redact: ["token"],
    }).child({ service: "api" });
    const built = await build({ logs: { redact: ["other"] } }, { logger });
    built.ctx.logger.info({ token: "SECRET" }, "Called");
    await built.stop();
    const [line] = await logs({ search: "called" });
    expect(line?.attributes["token"]).toBe("[Redacted]");
  });

  /**
   * @case A logger that redacts the message itself keeps it out of the store too
   * @preconditions Loggers redacting `msg` in dot and in bracket form; a secret in the message
   * @expectedResult The stored message is replaced and the secret is not in the row
   */
  test.each(["msg", '["msg"]'])("redacts the message for %s", async (path) => {
    const built = await build(
      {},
      {
        logger: createLogger({ file: join(dir, "app.log"), redact: [path] }),
      },
    );
    built.ctx.logger.info({ probe: true }, "SECRET");
    await built.stop();
    const [line] = await logs({ search: "probe:true" });
    expect(line?.body).toBe("[Redacted]");
    expect(JSON.stringify(line)).not.toContain("SECRET");
  });

  /**
   * @case What the application bound to its own logger is stored with every line
   * @preconditions The context's logger is a child bound to a service name
   * @expectedResult The line carries the service, and not the process id or host name
   */
  test("keeps the bindings of the configured logger", async () => {
    const logger = createLogger({ file: join(dir, "app.log") }).child({
      service: "api",
    });
    const built = await build({}, { logger });
    built.ctx.logger.info("Called");
    await built.stop();
    const [line] = await logs({ search: "service:api called" });
    expect(line?.attributes["service"]).toBe("api");
    expect(line?.attributes).not.toHaveProperty("pid");
    expect(line?.attributes).not.toHaveProperty("hostname");
  });

  /**
   * @case A child's bindings are those it was made with
   * @preconditions The object passed to `child` is changed before the child logs its first line
   * @expectedResult The stored line has the first value
   */
  test("binds a child at the time it is made", async () => {
    const built = await build({}, {});
    const bindings = { tenant: "one" };
    const child = built.ctx.logger.child(bindings);
    bindings.tenant = "two";
    child.info("Called");
    await built.stop();
    const [line] = await logs({ search: "called" });
    expect(line?.attributes["tenant"]).toBe("one");
  });

  /**
   * @case A line of one route that names another belongs to the route it is stored under
   * @preconditions Route "quiet" excluded; a logger bound to "orders" logs a line about "quiet"
   * @expectedResult The line is stored, under "orders"
   */
  test("judges exclusion by the route the line is stored under", async () => {
    const built = await build(
      {},
      {},
      craft().id("quiet").tag("ops").from(simple("hello")).to(noop()),
    );
    built.ctx.logger
      .child({ route: "orders" })
      .info({ routeId: "quiet" }, "Resumed the other");
    await built.stop();
    const [line] = await logs({ search: "resumed" });
    expect(line?.routeId).toBe("orders");
  });

  /**
   * @case Telemetry says when an application's own logger redacts paths it cannot read
   * @preconditions An own logger, with `logs.redact` absent, then empty; then a Routecraft logger; then the store off
   * @expectedResult One warning in the first case only
   */
  test("warns when the logger's own redaction cannot be read", async () => {
    const warned = async (
      logs: TelemetrySqliteOptions["logs"],
    ): Promise<number> => {
      const own = ownLogger();
      const built = await build(logs ? { logs } : {}, { logger: own.logger });
      await built.stop();
      return own.lines.filter(([, , message]) =>
        String(message).includes("default redaction"),
      ).length;
    };
    expect(await warned(undefined)).toBe(1);
    expect(await warned({ redact: [] })).toBe(0);
    expect(await warned({ level: "silent" })).toBe(0);
  });

  /**
   * @case A logged error becomes the OpenTelemetry exception attributes
   * @preconditions An error with a code of its own, logged as `err`
   * @expectedResult Type, message and stack are under `exception.*`, the code stays under `err`, and the exception is searchable
   */
  test("stores an error as an exception", async () => {
    const built = await build({}, {});
    const err = Object.assign(new TypeError("no such column"), { code: "E1" });
    built.ctx.logger.error({ err }, "Query failed");
    built.ctx.logger.error({ err } as never, undefined as never);
    built.ctx.logger.error({ err, msg: "field" } as never, undefined as never);
    await built.stop();

    const [named, bare, line] = await logs({
      search: "exception.type:TypeError",
    });
    expect(named?.body).toBe("no such column");
    expect(named?.attributes).toMatchObject({ msg: "field" });
    expect(line).toMatchObject({ body: "Query failed", severityNumber: 17 });
    expect(line?.attributes).toMatchObject({
      "exception.message": "no such column",
      err: { code: "E1" },
    });
    expect(line?.attributes["exception.stacktrace"]).toContain("TypeError");
    expect(bare?.body).toBe("no such column");
  });

  /**
   * @case A binding named like a part of the record stays a binding
   * @preconditions A line whose bindings are called level, time and body, and one from a child that binds them
   * @expectedResult The record keeps its own level and time, and the bindings are attributes
   */
  test("keeps bindings apart from the record", async () => {
    const built = await build({}, {});
    const names = { level: "x", time: 1, body: "b" };
    built.ctx.logger.warn(names, "Named");
    built.ctx.logger.child(names).warn("Named by a child");
    await built.stop();

    const lines = await logs({ search: "named" });
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line.level).toBe("warn");
      expect(line.body).toStartWith("Named");
      expect(line.attributes).toMatchObject(names);
    }
  });

  /**
   * @case Telemetry's own lines and those of excluded routes are not stored, while the logger still gets them
   * @preconditions A logger under telemetry's plugin binding, and a route tagged "ops" that logs
   * @expectedResult Neither line is stored; both are printed
   */
  test("leaves out its own lines and excluded routes", async () => {
    const own = ownLogger();
    const built = await build(
      {},
      { logger: own.logger },
      craft()
        .id("quiet")
        .tag("ops")
        .from(simple("hello"))
        .log("warn", "Polled")
        .to(noop()),
    );
    built.ctx.logger
      .child({ plugin: "routecraft.telemetry" })
      .child({ part: "writer" })
      .warn("About myself");
    built.ctx.logger.warn({ routeId: "quiet" }, "About the route");
    const broken = {
      get extra(): string {
        throw new Error("no");
      },
      route: "quiet",
    };
    built.ctx.logger.child(broken).warn("From a broken child");
    await built.test();
    await built.stop();

    const bodies = (await logs()).map((l) => l.body);
    for (const text of [
      "Polled",
      "About myself",
      "About the route",
      "From a broken child",
    ]) {
      expect(bodies).not.toContain(text);
      expect(own.lines.flat()).toContain(text);
    }
  });

  /**
   * @case `silent` stores nothing, and lines after the stop are not stored
   * @preconditions One context with the store silent; one whose logger is used after it stopped
   * @expectedResult No log rows from the first, and none from after the stop in the second
   */
  test("stores nothing when silent or stopped", async () => {
    const silent = await build({ logs: { level: "silent" } }, {}, orders());
    expect(silent.ctx.logger.isLevelEnabled("info")).toBe(false);
    await silent.test();
    await silent.stop();
    expect(await logs()).toEqual([]);

    const built = await build({}, {});
    await built.stop();
    built.ctx.logger.warn("Too late");
    expect(await logs({ search: '"too late"' })).toEqual([]);
  });

  /**
   * @case A line carries trace and span id only with a real tracer
   * @preconditions A tracer provider from the OpenTelemetry SDK and a route that logs
   * @expectedResult The stored line names a 32 and a 16 digit id
   */
  test("names the live span of its exchange", async () => {
    await record(
      {},
      { telemetry: { tracerProvider: new BasicTracerProvider() } },
      orders(),
    );
    const [line] = await written();
    expect(line?.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(line?.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(line?.traceId).not.toMatch(/^0+$/);
  });

  /**
   * @case A logger's methods work detached and on a derived object
   * @preconditions A context with telemetry; `info` taken off the logger, and an object made from it
   * @expectedResult Both lines are stored
   */
  test("does not depend on how a method is called", async () => {
    const built = await build({}, {});
    const { info } = built.ctx.logger;
    info("Detached");
    Object.create(built.ctx.logger).info("Derived");
    await built.stop();
    expect((await logs({ search: "de*" })).map((l) => l.body)).toEqual(
      expect.arrayContaining(["Detached", "Derived"]),
    );
  });

  /**
   * @case An unusable level or redaction path is refused when the plugin is made
   * @preconditions A level that is none, a path that cannot be read, and a path that is not in a list
   * @expectedResult Each throws RC5003 naming the option
   */
  test("refuses options that cannot work", () => {
    expect(() =>
      telemetryPlugin({ sqlite: { logs: { level: "loud" as never } } }),
    ).toThrow(/logs\.level/);
    expect(() =>
      telemetryPlugin({ sqlite: { logs: { redact: ["a[b"] } } }),
    ).toThrow(/logs\.redact/);
    expect(() =>
      telemetryPlugin({ sqlite: { logs: { redact: "token" as never } } }),
    ).toThrow(/logs\.redact/);
  });
});

describe("a store that cannot keep up", () => {
  /** A sink over a real database, with the counts of what it dropped. */
  async function sinkOver(batchSize = 50): Promise<{
    sink: LogStoreSink;
    writer: SqliteLogWriter;
    connection: SqliteConnection;
    warnings: unknown[];
    dropped: () => Record<string, number>;
  }> {
    const warnings: unknown[] = [];
    const warn = (...args: unknown[]) => void warnings.push(args);
    const connection = (await SqliteConnection.open({ dbPath }, { warn }))!;
    const counts: Record<string, number> = {};
    const counter = {
      add(value: number, labels: { reason?: string } = {}) {
        counts[labels.reason!] = (counts[labels.reason!] ?? 0) + value;
      },
    };
    const writer = new SqliteLogWriter(connection, counter, batchSize, 60_000);
    const sink = new LogStoreSink(
      {
        writer,
        dropped: counter,
        isRouteExcluded: () => false,
        isExchangeExcluded: () => false,
        spanOf: () => undefined,
      },
      lineSerializer("info", [], () => new ContextOrder().log()),
    );
    return { sink, writer, connection, warnings, dropped: () => counts };
  }

  /**
   * @case A store that refuses writes costs the lines, one warning, and nothing in the caller
   * @preconditions The logs table is dropped under the writer, then two flushes run
   * @expectedResult No throw, every line counted as write_failed, one warning
   */
  test("drops and counts lines when a write fails", async () => {
    const { sink, writer, connection, warnings, dropped } = await sinkOver();
    connection.db.exec("DROP TABLE logs");
    sink.info("one");
    writer.flush();
    sink.info("two");
    writer.flush();
    expect(dropped()).toEqual({ write_failed: 2 });
    expect(warnings).toHaveLength(1);
    writer.close();
    connection.close();
  });

  /**
   * @case A full buffer drops new lines instead of growing, and a write never runs on the logging call
   * @preconditions 10,001 lines logged in one turn with a batch size of 50
   * @expectedResult Nothing is written during the turn, one line is counted as buffer_full, the rest are stored
   */
  test("bounds the buffer and writes off the logging call", async () => {
    const { sink, writer, connection, dropped } = await sinkOver();
    const count = () =>
      (
        connection.db.prepare("SELECT COUNT(*) AS n FROM logs").get() as {
          n: number;
        }
      ).n;
    for (let i = 0; i < 10_001; i++) sink.info({ i }, "burst");
    expect(count()).toBe(0);
    expect(dropped()).toEqual({ buffer_full: 1 });
    writer.close();
    expect(count()).toBe(10_000);
    connection.close();
  });

  /**
   * @case Bindings that cannot be read cost their line, not the caller
   * @preconditions A binding whose getter throws, on a line
   * @expectedResult No throw, and one line counted as serialize
   */
  test("counts a line it cannot serialize", async () => {
    const { sink, writer, connection, dropped } = await sinkOver();
    const hostile = {
      get value(): string {
        throw new Error("no");
      },
    };
    expect(() => sink.info(hostile, "Hostile")).not.toThrow();
    expect(dropped()).toEqual({ serialize: 1 });
    writer.close();
    connection.close();
  });

  /**
   * @case A very large line is cut to the row limit and keeps what identifies it
   * @preconditions A line with a 1 MB message, a 1 MB binding, a large object, an error with a huge stack, and an exchange id
   * @expectedResult The row is under 40,000 characters, marked as truncated, and keeps its exchange id and exception type
   */
  test("cuts a line that is too large", async () => {
    const { sink, writer, connection } = await sinkOver();
    const err = new RangeError("big");
    err.stack = "s".repeat(1_000_000);
    sink
      .child({ exchangeId: "ex-1" })
      .error(
        { blob: "b".repeat(1_000_000), list: Array(50_000).fill(1), err },
        "m".repeat(1_000_000),
      );
    writer.close();
    const row = connection.db.prepare("SELECT * FROM logs").get() as Record<
      string,
      string
    >;
    connection.close();
    expect(row["body"]!.length + row["attributes"]!.length).toBeLessThan(
      40_000,
    );
    expect(row["exchange_id"]).toBe("ex-1");
    expect(JSON.parse(row["attributes"]!)).toMatchObject({
      "log.truncated": true,
      "exception.type": "RangeError",
      list: "[truncated]",
    });
  });

  /**
   * @case A large message of characters that JSON escapes does not push out what identifies the line
   * @preconditions A 40,000 character message of control characters on a child bound to an exchange
   * @expectedResult The row keeps its exchange id and fits the limit
   */
  test("counts a cut message as it is stored", async () => {
    const { sink, writer, connection } = await sinkOver();
    sink.child({ exchangeId: "ex-1" }).info("\u0001".repeat(40_000));
    writer.close();
    const row = connection.db
      .prepare("SELECT exchange_id, body FROM logs")
      .get() as { exchange_id: string; body: string };
    connection.close();
    expect(row.exchange_id).toBe("ex-1");
    expect(JSON.stringify(row.body).length).toBeLessThan(8_200);
    expect(row.body.length).toBeGreaterThan(1_000);
  });

  /**
   * @case Log lines are pruned by their own age
   * @preconditions Rows 1 and 20 days old, retention 14 days for logs and none for the rest
   * @expectedResult Only the older row is gone
   */
  test("prunes lines by age", async () => {
    const { connection, writer } = await sinkOver();
    const now = Date.now();
    const insert = connection.db.prepare(
      "INSERT INTO logs (timestamp, severity_number, severity_text, body, attributes) VALUES (?, 9, 'info', ?, '{}')",
    );
    for (const days of [1, 20]) {
      insert.run(
        new Date(now - days * 86_400_000).toISOString(),
        `${days} days`,
      );
    }
    connection.prune({ logs: 14 * 86_400_000 }, now);
    expect(connection.db.prepare("SELECT body FROM logs").all()).toEqual([
      { body: "1 days" },
    ]);
    writer.close();
    connection.close();
  });

  /**
   * @case The meter carries the dropped lines
   * @preconditions A recorder's counter given to the writer, with a failing table
   * @expectedResult The instrument routecraft.logs.dropped holds the reason and the number
   */
  test("counts drops on the meter", async () => {
    const connection = (await SqliteConnection.open({ dbPath }))!;
    const meter = new MeterRecorder(undefined);
    const writer = new SqliteLogWriter(
      connection,
      meter.counter("routecraft.logs.dropped"),
      50,
      60_000,
    );
    connection.db.exec("DROP TABLE logs");
    writer.write({
      line: '{"@@level":"info","@@timestamp":"x"}',
      sortKey: "x",
    });
    writer.close();
    connection.close();
    expect(meter.drain()).toMatchObject([
      {
        instrument: "routecraft.logs.dropped",
        labels: '{"reason":"write_failed"}',
        sum: 1,
      },
    ]);
  });
});

describe("reading log lines and events", () => {
  interface Row {
    readonly at: number;
    readonly body: string;
    readonly data?: Record<string, unknown>;
    readonly level?: number;
    readonly exchange?: string;
    readonly correlation?: string;
  }

  const base = Date.now() - 3_600_000;
  const iso = (at: number) => new Date(base + at).toISOString();

  /** A store holding exactly these rows, `at` in milliseconds from a base. */
  async function store(logRows: Row[], eventRows: Row[]): Promise<void> {
    const connection = (await SqliteConnection.open({ dbPath }))!;
    const { db } = connection;
    const log = db.prepare(
      `INSERT INTO logs (timestamp, severity_number, severity_text, body, attributes, route_id, exchange_id, correlation_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const event = db.prepare(
      `INSERT INTO events (timestamp, context_id, event_name, details, exchange_id, correlation_id)
       VALUES (?, 'ctx', ?, ?, ?, ?)`,
    );
    db.exec("BEGIN");
    for (const r of logRows) {
      const level = r.level ?? 9;
      log.run(
        iso(r.at),
        level,
        level >= 17 ? "error" : level >= 13 ? "warn" : "info",
        r.body,
        JSON.stringify(r.data ?? {}),
        r.data?.["route"] ?? null,
        r.exchange ?? null,
        r.correlation ?? null,
      );
    }
    for (const r of eventRows) {
      event.run(
        iso(r.at),
        r.body,
        JSON.stringify(r.data ?? {}),
        r.exchange ?? null,
        r.correlation ?? null,
      );
    }
    db.exec("COMMIT");
    connection.close();
  }

  const bodies = async (query: TelemetryRecordQuery) =>
    (await read(query)).map((r) => r.body);

  /**
   * @case Log lines and events come back as one list, newest first, paged without gaps or repeats
   * @preconditions Lines and events interleaved, several in one millisecond, read three at a time
   * @expectedResult The pages joined equal the one-page read; rows without a sort key stand level within a millisecond, log lines first; the last page has no cursor
   */
  test("merges both kinds and pages them", async () => {
    const rows = (prefix: string): Row[] =>
      Array.from({ length: 10 }, (_, i) => ({
        at: Math.floor(i / 3) * 10,
        body: `${prefix}${i}`,
      }));
    await store(rows("log-"), rows("event:"));

    const whole = await bodies({});
    expect(whole).toHaveLength(20);
    expect(whole.slice(0, 5)).toEqual([
      "log-9",
      "event:9",
      "log-8",
      "log-7",
      "log-6",
    ]);

    const paged: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await reader!.records({
        limit: 3,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      paged.push(...page.items.map((r) => r.body));
      cursor = page.next;
    } while (cursor !== undefined);
    expect(paged).toEqual(whole);
  });

  /**
   * @case A failed event reads as an error, any other as info, and a level is a lower bound
   * @preconditions Lines at info, warn and error; events completed, failed, step error and error caught
   * @expectedResult warn and up returns the warn and error lines and the failure events; fatal returns none
   */
  test("gives events a level and filters by the lowest one", async () => {
    await store(
      [
        { at: 1, body: "info" },
        { at: 2, body: "warn", level: 13 },
        { at: 3, body: "error", level: 17 },
      ],
      [
        { at: 4, body: "route:exchange:completed" },
        { at: 5, body: "route:exchange:failed" },
        { at: 6, body: "route:step:error" },
        { at: 7, body: "route:error:caught" },
      ],
    );
    expect(await bodies({ level: "warn" })).toEqual([
      "route:step:error",
      "route:exchange:failed",
      "error",
      "warn",
    ]);
    expect(await bodies({ level: "fatal" })).toEqual([]);
    expect(await bodies({ level: "info" })).toHaveLength(7);
    expect(await bodies({ search: "level:error kind:event" })).toHaveLength(2);
  });

  /**
   * @case A route, an exchange and a journey each narrow both kinds
   * @preconditions Rows of two routes, one event naming its route as an object, one that only mentions the route id in its text
   * @expectedResult Only that route's rows; only that exchange's; a journey includes its root exchange
   */
  test("filters by route, exchange and journey", async () => {
    await store(
      [
        { at: 1, body: "a", data: { route: "a" }, exchange: "x1" },
        { at: 2, body: "b", data: { route: "b" }, correlation: "x1" },
      ],
      [
        { at: 3, body: "e:a", data: { routeId: "a" }, exchange: "x1" },
        { at: 4, body: "e:obj", data: { route: { routeId: "a" } } },
        { at: 5, body: "e:mention", data: { routeId: "b", reason: "a" } },
      ],
    );
    expect(await bodies({ routeId: "a" })).toEqual(["e:obj", "e:a", "a"]);
    expect(await bodies({ exchangeId: "x1" })).toEqual(["e:a", "a"]);
    expect(await bodies({ correlationId: "x1" })).toEqual(["e:a", "b", "a"]);
  });

  /**
   * @case The default range is the last day, unless an exchange or journey is named
   * @preconditions One line two days old with an exchange id
   * @expectedResult Absent by default, present for its exchange and for an explicit range
   */
  test("reads the last 24 hours unless told otherwise", async () => {
    const at = -2 * 86_400_000;
    await store([{ at, body: "old", exchange: "x1" }], []);
    expect(await bodies({})).toEqual([]);
    expect(await bodies({ exchangeId: "x1" })).toEqual(["old"]);
    expect(await bodies({ from: iso(at) })).toEqual(["old"]);
    expect(await bodies({ from: iso(at), to: iso(at) })).toEqual([]);
  });

  /**
   * @case Each form of the search finds what it names
   * @preconditions Lines with nested, dotted, quoted, non-ASCII and wildcard-like values
   * @expectedResult Every query returns exactly the named lines
   */
  test("searches text, fields, comparisons and wildcards", async () => {
    await store(
      [
        {
          at: 1,
          body: "Request timed out",
          data: { status: 504, url: "https://x.test/a%20b", ms: "900" },
        },
        {
          at: 2,
          body: "Request done",
          data: {
            status: 200,
            "auth.subject": "Ana",
            response: { status: 201 },
          },
        },
        {
          at: 3,
          body: 'Said "stop" \\ Émile',
          data: { tags: ["red", "blue"], note: 'a "b" c', kind: "special" },
        },
      ],
      [],
    );
    const cases: Array<[search: string, found: number[]]> = [
      ["request", [2, 1]],
      ["REQUEST done", [2]],
      ['"timed out"', [1]],
      ['"timed out', [1]],
      ['"out timed', []],
      ["time*out", [1]],
      ["out timed", [1]],
      ["a%20b", [1]],
      ["https://x.test/", [1]],
      ["status:504", [1]],
      ["data.status:>=500", [1]],
      ["status:<500", [2]],
      ["ms:>899", [1]],
      ["response.status:201", [2]],
      ["auth.subject:ana", [2]],
      ["auth.subject:a", []],
      ["auth.subject:a*", [2]],
      ["tags:blue", [3]],
      ["émile", [3]],
      ['"\\"stop\\" \\\\"', [3]],
      ['note:"a \\"b\\" c"', [3]],
      ["kind:log data.kind:special", [3]],
      ["message:*done", [2]],
      ["missing:*", []],
      ["status:*", [2, 1]],
      ["", [3, 2, 1]],
      ["*", [3, 2, 1]],
    ];
    const at = new Map([
      [iso(1), 1],
      [iso(2), 2],
      [iso(3), 3],
    ]);
    for (const [search, found] of cases) {
      const rows = await read({ search });
      expect([search, rows.map((r) => at.get(r.timestamp))]).toEqual([
        search,
        found,
      ]);
    }
  });

  /**
   * @case Nothing inside `_snapshot` is returned, found, compared or counted
   * @preconditions An event with `_snapshot` at the top and nested in an array, holding a secret, a number and a route id
   * @expectedResult The event reads back without it, and no form of search or filter matches what it holds
   */
  test("never shows or matches a snapshot payload", async () => {
    await store(
      [],
      [
        {
          at: 1,
          body: "tool:called",
          data: {
            routeId: "real",
            _snapshot: { args: "hunter2", amount: 900, routeId: "ghost" },
            calls: [{ name: "pay", _snapshot: { args: "hunter2" } }],
          },
        },
      ],
    );
    const [event] = await read({});
    expect(event?.attributes).toEqual({
      routeId: "real",
      calls: [{ name: "pay" }],
    });
    for (const query of [
      { search: "hunter2" },
      { search: "args:hunter2" },
      { search: "_snapshot.args:hunter2" },
      { search: "data._snapshot.amount:>1" },
      { search: "calls._snapshot.args:*" },
      { search: "amount:>1" },
      { routeId: "ghost" },
    ] satisfies TelemetryRecordQuery[]) {
      expect([query, await read(query)]).toEqual([query, []]);
    }
  });

  /**
   * @case A read that runs out of time answers with a cursor that continues it, letting other work run
   * @preconditions 30,000 lines with one match at the far end, read once in one call and once with a budget of zero
   * @expectedResult Timers fire while the one call is pending; the other comes back empty with a cursor until the match
   */
  test("stops at its time budget and can be continued", async () => {
    await store(
      Array.from({ length: 30_000 }, (_, i) => ({
        at: i,
        body: i === 0 ? "needle" : "hay",
      })),
      [],
    );
    const db = new Database(dbPath, { readonly: true });
    const from = {
      db: db as never,
      kinds: ["log"] as const,
      eventIdColumn: () => "exchange_id",
      sortKeys: { events: true, logs: true, exchanges: true },
      closed: () => false,
    };
    let turns = 0;
    const timer = setInterval(() => turns++, 0);
    const whole = await readRecords(from, { search: "needle" }, 60_000);
    clearInterval(timer);
    expect(whole.items).toHaveLength(1);
    expect(turns).toBeGreaterThan(0);

    let pages = 0;
    let cursor: string | undefined;
    const found: string[] = [];
    do {
      const page = await readRecords(
        from,
        { search: "needle", ...(cursor !== undefined ? { cursor } : {}) },
        0,
      );
      pages++;
      found.push(...page.items.map((r) => r.body));
      cursor = page.next;
    } while (cursor !== undefined && pages < 1_000);
    db.close();
    expect(found).toEqual(["needle"]);
    expect(pages).toBeGreaterThan(1);
  });

  /**
   * @case A letter that only JavaScript folds to ASCII is still found
   * @preconditions One line with the Kelvin sign and one with the Turkish dotted I
   * @expectedResult Each is found by the plain lower-case letter
   */
  test("finds letters SQLite does not fold", async () => {
    await store(
      [
        { at: 1, body: "300 \u212A" },
        { at: 2, body: "\u0130zmir" },
      ],
      [],
    );
    expect(await bodies({ search: "k" })).toEqual(["300 \u212A"]);
    expect(await bodies({ search: "i" })).toEqual(["\u0130zmir"]);
  });

  /**
   * @case A reader closed while a read waits its turn ends the read instead of failing it
   * @preconditions Enough lines for several slices; close() is called right after records()
   * @expectedResult The read resolves
   */
  test("survives a close in the middle of a read", async () => {
    await store(
      Array.from({ length: 20_000 }, (_, i) => ({ at: i, body: "hay" })),
      [],
    );
    const own = await openTelemetryReader({ dbPath });
    const pending = own.records({ search: "needle" });
    own.close();
    expect((await pending).items).toEqual([]);
  });

  /**
   * @case A bad search, cursor, level or time is the caller's fault
   * @preconditions Each malformed in turn, and a cursor replayed under another filter
   * @expectedResult RC5059 or RC5003, never a result
   */
  test("refuses what it cannot read", async () => {
    await store(
      [
        { at: 1, body: "a" },
        { at: 2, body: "b" },
      ],
      [],
    );
    reader = await openTelemetryReader({ dbPath });
    const { next } = await reader.records({ limit: 1 });
    expect(next).toBeString();
    const cases: Array<[TelemetryRecordQuery, string]> = [
      [{ search: "status:>high" }, "RC5059"],
      [{ search: "x".repeat(1_001) }, "RC5059"],
      [{ search: "x ".repeat(21) }, "RC5059"],
      [{ cursor: "junk" }, "RC5059"],
      [{ cursor: next!, search: "a" }, "RC5059"],
      [{ level: "loud" as never }, "RC5003"],
      [{ from: "yesterday" }, "RC5003"],
    ];
    for (const [query, rc] of cases) {
      const error = await reader.records(query).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect([query, (error as { rc?: string })?.rc]).toEqual([query, rc]);
    }
  });

  /**
   * @case A store written before log lines existed still answers with its events
   * @preconditions The logs table removed from a store with one event
   * @expectedResult The event, and an empty list for log lines
   */
  test("reads a store without log lines", async () => {
    await store([], [{ at: 1, body: "route:started" }]);
    const db = new Database(dbPath);
    db.exec("DROP TABLE logs");
    db.close();
    expect(await bodies({})).toEqual(["route:started"]);
    expect(await bodies({ kind: "log" })).toEqual([]);
  });
});
