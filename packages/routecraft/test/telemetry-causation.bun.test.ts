import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
  type ReadableSpan,
} from "@opentelemetry/sdk-trace-base";
import { asDeferred, testContext, type TestContext } from "@routecraft/testing";
import { z } from "zod";
import {
  craft,
  direct,
  http,
  noop,
  outcome,
  simple,
  telemetryPlugin,
  type CraftConfig,
} from "../src/index.ts";
import { SqliteConnection } from "../src/telemetry/sqlite-connection.ts";
import { SqliteSpanProcessor } from "../src/telemetry/sqlite-processor.ts";
import type { RowWriter } from "../src/telemetry/sqlite-write-queue.ts";

const PARENT_TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const PARENT_SPAN = "00f067aa0ba902b7";

function tracing(): {
  exporter: InMemorySpanExporter;
  provider: BasicTracerProvider;
} {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  return { exporter, provider };
}

/** The exchange span of a route, by its route attribute. */
function exchangeSpan(
  spans: readonly ReadableSpan[],
  routeId: string,
): ReadableSpan {
  const span = spans.find(
    (s) =>
      s.attributes["routecraft.span.kind"] === "exchange" &&
      s.attributes["routecraft.route.id"] === routeId,
  );
  if (!span) throw new Error(`no exchange span for ${routeId}`);
  return span;
}

/** Stores each row as it comes, and what a source holds when `draw` is called. */
function writesNow(): RowWriter & { draw(): void } {
  const sources: Array<() => void> = [];
  return {
    add: (write) => void write.statement.run(...write.params),
    drawFrom: (source) => void sources.push(source),
    draw: () => sources.forEach((source) => source()),
  };
}

describe("Telemetry: causation", () => {
  let t: TestContext | undefined;
  let close: (() => Promise<void>) | undefined;
  let testDir: string;

  beforeEach(() => {
    testDir = resolve(tmpdir(), `routecraft-telemetry-cause-${randomUUID()}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(async () => {
    if (t) await t.stop();
    if (close) await close();
    t = undefined;
    close = undefined;
    if (existsSync(testDir)) rmSync(testDir, { recursive: true, force: true });
  });

  /**
   * @case A direct() callee's exchange span is a child of its caller's
   * @preconditions telemetry with an in-memory tracer and no SQLite; a caller route sends to a callee through direct()
   * @expectedResult Both spans share the trace id, the callee's parent span id is the caller's span id, and the callee carries routecraft.causation.id naming the caller exchange
   */
  test("a callee's span is parented to its caller's", async () => {
    const { exporter, provider } = tracing();
    t = await testContext()
      .with({
        plugins: [
          telemetryPlugin({ disableSqlite: true, tracerProvider: provider }),
        ],
      })
      .routes([
        craft().id("span-caller").from(simple("x")).to(direct("span-callee")),
        craft()
          .id("span-callee")
          .from(direct())
          .to(() => "ok"),
      ])
      .build();
    await t.test();

    const spans = exporter.getFinishedSpans();
    const caller = exchangeSpan(spans, "span-caller");
    const callee = exchangeSpan(spans, "span-callee");
    expect(callee.spanContext().traceId).toBe(caller.spanContext().traceId);
    expect(callee.parentSpanContext?.spanId).toBe(caller.spanContext().spanId);
    expect(callee.attributes["routecraft.causation.id"]).toBe(
      caller.attributes["routecraft.exchange.id"],
    );
    expect(caller.parentSpanContext).toBeUndefined();
  });

  /**
   * @case With telemetry on, an outbound traceparent names the live exchange span
   * @preconditions telemetry with an in-memory tracer; a route calls a recording server with http()
   * @expectedResult The traceparent's trace and parent ids are the route's exchange span's
   */
  test("an outbound traceparent names the exchange span", async () => {
    const requests: IncomingHttpHeaders[] = [];
    const server = createServer((req, res) => {
      requests.push(req.headers);
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    close = () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      });
    const port = (server.address() as AddressInfo).port;
    const { exporter, provider } = tracing();
    t = await testContext()
      .with({
        plugins: [
          telemetryPlugin({ disableSqlite: true, tracerProvider: provider }),
        ],
      })
      .routes(
        craft()
          .id("span-sender")
          .from(simple("x"))
          .to(http({ url: `http://127.0.0.1:${port}/`, method: "POST" })),
      )
      .build();
    await t.test();

    const span = exchangeSpan(exporter.getFinishedSpans(), "span-sender");
    const { traceId, spanId } = span.spanContext();
    expect(requests[0]!["traceparent"]).toBe(`00-${traceId}-${spanId}-01`);
  });

  /**
   * @case An adopted remote context becomes the exchange span's remote parent
   * @preconditions telemetry with an in-memory tracer; an http door with traceContext "always" receives a traceparent
   * @expectedResult The door's exchange span has the remote trace id and the remote span as its parent
   */
  test("an adopted context parents the exchange span", async () => {
    const { exporter, provider } = tracing();
    let port = 0;
    t = await testContext()
      .with({
        servers: { default: { port: 0, host: "127.0.0.1" } },
        http: { traceContext: "always" },
        plugins: [
          telemetryPlugin({ disableSqlite: true, tracerProvider: provider }),
        ],
      } as CraftConfig)
      .on("server:listening", (({ details }: { details: { port: number } }) => {
        port = details.port;
      }) as never)
      .routes(
        craft()
          .id("span-door")
          .from(http({ path: "/in", method: "POST" }))
          .transform(() => ({ ok: true }))
          .to(noop()),
      )
      .build();
    await t.startAndWaitReady();
    await fetch(`http://127.0.0.1:${port}/in`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        traceparent: `00-${PARENT_TRACE}-${PARENT_SPAN}-01`,
      },
      body: "{}",
    });
    await t.drain();

    const span = exchangeSpan(exporter.getFinishedSpans(), "span-door");
    expect(span.spanContext().traceId).toBe(PARENT_TRACE);
    expect(span.parentSpanContext?.spanId).toBe(PARENT_SPAN);
    expect(span.parentSpanContext?.isRemote).toBe(true);
  });

  /**
   * @case A telemetry database an earlier version created gains the causation columns
   * @preconditions A database whose events and exchanges tables predate causation_id
   * @expectedResult Opening it adds causation_id to both tables, keeps the existing row, and creates the causation index
   */
  test("migrates an existing database in place", async () => {
    const dbPath = resolve(testDir, "old.db");
    const old = new Database(dbPath);
    old.exec(`CREATE TABLE events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL,
      context_id TEXT NOT NULL, event_name TEXT NOT NULL, details TEXT NOT NULL,
      exchange_id TEXT, correlation_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')))`);
    old.exec(`CREATE TABLE exchanges (
      id TEXT NOT NULL, route_id TEXT NOT NULL, context_id TEXT NOT NULL,
      correlation_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'started',
      started_at TEXT NOT NULL, completed_at TEXT, duration_ms INTEGER, error TEXT,
      PRIMARY KEY (id, context_id))`);
    old.exec(
      "INSERT INTO exchanges (id, route_id, context_id, correlation_id, started_at) VALUES ('e1', 'r', 'c', 'k', 'now')",
    );
    old.close();

    const conn = await SqliteConnection.open({ dbPath });
    expect(conn).not.toBeNull();
    conn!.close();

    const db = new Database(dbPath, { readonly: true });
    const columns = (table: string) =>
      (
        db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
      ).map((c) => c.name);
    expect(columns("events")).toContain("causation_id");
    expect(columns("exchanges")).toContain("causation_id");
    expect(
      db.prepare("SELECT causation_id FROM exchanges WHERE id = 'e1'").get(),
    ).toEqual({ causation_id: null });
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_exchanges_causation_id'",
        )
        .get(),
    ).toEqual({ name: "idx_exchanges_causation_id" });
    db.close();
  });

  /**
   * @case The span processor registered directly with an OpenTelemetry provider records an exchange's cause
   * @preconditions A SqliteSpanProcessor on a fresh database, handed an exchange span whose attributes carry routecraft.causation.id
   * @expectedResult The exchange row carries that id as causation_id
   */
  test("the span processor records causation_id from the span", async () => {
    const conn = await SqliteConnection.open({
      dbPath: resolve(testDir, "processor.db"),
    });
    expect(conn).not.toBeNull();
    try {
      const rows = writesNow();
      new SqliteSpanProcessor(conn!, rows).onStart({
        attributes: {
          "routecraft.span.kind": "exchange",
          "routecraft.context.id": "c",
          "routecraft.exchange.id": "e2",
          "routecraft.route.id": "r",
          "routecraft.correlation.id": "k",
          "routecraft.causation.id": "e1",
        },
      } as unknown as Parameters<SqliteSpanProcessor["onStart"]>[0]);
      rows.draw();
      expect(
        conn!.db
          .prepare("SELECT causation_id FROM exchanges WHERE id = 'e2'")
          .get(),
      ).toEqual({ causation_id: "e1" });
    } finally {
      conn!.close();
    }
  });

  /**
   * @case The SQLite sink records each exchange's cause, on its row and on its events
   * @preconditions telemetry with SQLite; a caller route sends to a callee through direct(), and the callee drops it
   * @expectedResult The callee's exchange row and its route:exchange:dropped event carry the caller's exchange id as causation_id; the caller's carry NULL
   */
  test("records causation_id on rows and events", async () => {
    const dbPath = resolve(testDir, "telemetry.db");
    t = await testContext()
      .with({ plugins: [telemetryPlugin({ sqlite: { dbPath } })] })
      .routes([
        craft().id("row-caller").from(simple("x")).to(direct("row-callee")),
        craft()
          .id("row-callee")
          .from(direct())
          .filter(() => false)
          .to(noop()),
      ])
      .build();
    await t.test();

    const db = new Database(dbPath, { readonly: true });
    const rows = db
      .prepare("SELECT id, route_id, causation_id FROM exchanges")
      .all() as { id: string; route_id: string; causation_id: string | null }[];
    const caller = rows.find((r) => r.route_id === "row-caller")!;
    const callee = rows.find((r) => r.route_id === "row-callee")!;
    expect(caller.causation_id).toBeNull();
    expect(callee.causation_id).toBe(caller.id);
    const dropped = db
      .prepare(
        "SELECT causation_id FROM events WHERE event_name = 'route:exchange:dropped' AND exchange_id = ?",
      )
      .get(callee.id) as { causation_id: string | null };
    expect(dropped.causation_id).toBe(caller.id);
    db.close();
  });

  /**
   * @case A parked run's span ends when it parks, and the resumed run gets its own
   * @preconditions telemetry with an in-memory tracer and no SQLite; a route parks at .defer() and is resumed in the same process
   * @expectedResult Before the resume one finished exchange span for the route carries routecraft.deferral.id; after it a second one without that attribute is finished too
   */
  test("ends a parked run's span at the park", async () => {
    const { exporter, provider } = tracing();
    t = await testContext()
      .with({
        deferral: {},
        plugins: [
          telemetryPlugin({ disableSqlite: true, tracerProvider: provider }),
        ],
      })
      .routes([
        craft()
          .id("span-parks")
          .from(direct())
          .defer({ input: z.object({ approved: z.boolean() }), ttl: "1h" })
          .to(noop()),
        craft().id("span-answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();
    const parkedSpans = () =>
      exporter
        .getFinishedSpans()
        .filter(
          (s) =>
            s.attributes["routecraft.span.kind"] === "exchange" &&
            s.attributes["routecraft.route.id"] === "span-parks",
        )
        .map((s) => s.attributes["routecraft.deferral.id"]);

    const deferred = asDeferred(await t.client.sendDirect("span-parks", "x"));
    expect(parkedSpans()).toEqual([deferred.deferralId]);

    await t.client.sendDirect("span-answers", {
      token: deferred.token,
      input: { approved: true },
    });
    expect(parkedSpans()).toEqual([deferred.deferralId, undefined]);
  });

  /**
   * @case A denied deferral leaves a span that says why
   * @preconditions telemetry with an in-memory tracer; a route whose .error() parks with a notify hook that throws, so the park is denied
   * @expectedResult One span of kind "deferral" names the route, the outcome "denied" and the reason route:exchange:denied carried
   */
  test("records why a deferral was denied", async () => {
    const { exporter, provider } = tracing();
    t = await testContext()
      .with({
        deferral: {},
        plugins: [
          telemetryPlugin({ disableSqlite: true, tracerProvider: provider }),
        ],
      })
      .routes([
        craft()
          .id("span-denied")
          .error(() =>
            outcome.defer({
              ttl: "1h",
              notify: () => {
                throw new Error("the mail server said no");
              },
            }),
          )
          .from(direct())
          .transform(() => {
            throw new Error("needs a human");
          })
          .to(noop()),
      ])
      .build();
    const reasons: string[] = [];
    t.ctx.on("route:exchange:denied", ({ details }) => {
      reasons.push(details.reason);
    });
    await t.startAndWaitReady();
    await expect(t.client.sendDirect("span-denied", {})).rejects.toMatchObject({
      rc: "RC5067",
    });

    const spans = exporter
      .getFinishedSpans()
      .filter((s) => s.attributes["routecraft.span.kind"] === "deferral");
    expect(reasons).toHaveLength(1);
    expect(spans.map((s) => s.attributes)).toEqual([
      expect.objectContaining({
        "routecraft.route.id": "span-denied",
        "routecraft.deferral.outcome": "denied",
        "routecraft.deferral.reason": reasons[0]!,
      }),
    ]);
  });

  /**
   * @case The span processor records a parked run as parked
   * @preconditions A SqliteSpanProcessor fed the start and the end of an exchange span that carries routecraft.deferral.id
   * @expectedResult The exchange row reads deferred, not completed
   */
  test("the span processor stores a parked span as deferred", async () => {
    const conn = await SqliteConnection.open({
      dbPath: resolve(testDir, "parked.db"),
    });
    try {
      const processor = new SqliteSpanProcessor(conn!, writesNow());
      const attributes = {
        "routecraft.span.kind": "exchange",
        "routecraft.context.id": "c",
        "routecraft.exchange.id": "e",
        "routecraft.route.id": "r",
        "routecraft.correlation.id": "k",
      };
      processor.onStart({ attributes } as unknown as Parameters<
        SqliteSpanProcessor["onStart"]
      >[0]);
      processor.onEnd({
        attributes: { ...attributes, "routecraft.deferral.id": "d" },
        status: { code: 0 },
      } as unknown as Parameters<SqliteSpanProcessor["onEnd"]>[0]);
      expect(
        conn!.db.prepare("SELECT status FROM exchanges WHERE id = 'e'").get(),
      ).toEqual({ status: "deferred" });
    } finally {
      conn!.close();
    }
  });

  /**
   * @case A resume that finishes before the park is announced keeps both runs apart
   * @preconditions telemetry with SQLite and an in-memory tracer; a route whose .error() parks with a notify hook that resumes the park and waits for that run to finish
   * @expectedResult Two exchange spans finish: the parked one with routecraft.deferral.id and the resumed one with its duration and no deferral id; the exchange row reads completed
   */
  test("a resume inside the notify hook keeps both spans", async () => {
    const { exporter, provider } = tracing();
    const dbPath = resolve(testDir, "race.db");
    let failed = false;
    t = await testContext()
      .with({
        deferral: {},
        plugins: [
          telemetryPlugin({ sqlite: { dbPath }, tracerProvider: provider }),
        ],
      })
      .routes([
        craft()
          .id("span-race")
          .error(() =>
            outcome.defer({
              ttl: "1h",
              notify: async (ack) => {
                await t!.client.sendDirect("race-answers", {
                  token: ack.token,
                  input: {},
                });
              },
            }),
          )
          .from(direct())
          .transform((body) => {
            if (failed) return body;
            failed = true;
            throw new Error("needs a human");
          })
          .to(noop()),
        craft().id("race-answers").from(direct()).resume(),
      ])
      .build();
    const events: string[] = [];
    for (const name of ["deferred", "completed"] as const) {
      t.ctx.on(`route:exchange:${name}`, ({ details }) => {
        if (details.routeId === "span-race") events.push(name);
      });
    }
    await t.startAndWaitReady();
    await t.client.sendDirect("span-race", {});
    expect(events).toEqual(["completed", "deferred"]);

    const spans = exporter
      .getFinishedSpans()
      .filter(
        (s) =>
          s.attributes["routecraft.span.kind"] === "exchange" &&
          s.attributes["routecraft.route.id"] === "span-race",
      );
    expect(
      spans.map((s) => [
        "routecraft.deferral.id" in s.attributes,
        "routecraft.duration_ms" in s.attributes,
      ]),
    ).toEqual([
      [true, false],
      [false, true],
    ]);
    await t.stop();
    t = undefined;
    const db = new Database(dbPath, { readonly: true });
    expect(
      db
        .prepare("SELECT status FROM exchanges WHERE route_id = 'span-race'")
        .all(),
    ).toEqual([{ status: "completed" }]);
    db.close();
  });

  /**
   * @case The log line that announces a park links to the parked run's span
   * @preconditions telemetry storing info logs in SQLite, with an in-memory tracer; a route parks at .defer()
   * @expectedResult The stored "Exchange deferred" line carries the span id of the exchange span that ended at the park
   */
  test("the park's log line carries its span", async () => {
    const { exporter, provider } = tracing();
    const dbPath = resolve(testDir, "park-log.db");
    t = await testContext()
      .with({
        deferral: {},
        plugins: [
          telemetryPlugin({
            sqlite: { dbPath, logs: { level: "info" } },
            tracerProvider: provider,
          }),
        ],
      })
      .routes(
        craft()
          .id("log-parks")
          .from(direct())
          .defer({ input: z.object({ approved: z.boolean() }), ttl: "1h" })
          .to(noop()),
      )
      .build();
    await t.startAndWaitReady();
    await t.client.sendDirect("log-parks", "x");
    await t.stop();
    t = undefined;

    const db = new Database(dbPath, { readonly: true });
    const lines = db
      .prepare("SELECT span_id FROM logs WHERE body = 'Exchange deferred'")
      .all();
    db.close();
    expect(lines).toEqual([
      {
        span_id: exchangeSpan(
          exporter.getFinishedSpans(),
          "log-parks",
        ).spanContext().spanId,
      },
    ]);
  });
});
