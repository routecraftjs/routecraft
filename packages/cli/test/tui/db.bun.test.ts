import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { TelemetryDb } from "../../src/tui/db.js";
import { createTelemetryDb, seedTelemetryDb } from "./fixtures.js";

describe("TelemetryDb agents/tools derivation", () => {
  let dir: string;
  let dbPath: string;
  let db: TelemetryDb;

  beforeEach(async () => {
    dir = resolve(tmpdir(), `routecraft-tui-db-${randomUUID()}`);
    mkdirSync(dir, { recursive: true });
    dbPath = resolve(dir, "telemetry.db");
    await seedTelemetryDb(dbPath);
    db = await TelemetryDb.open(dbPath);
  });

  afterEach(() => {
    db.close();
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  });

  /**
   * @case getAgents lists registered, by-name and inline agents
   * @preconditions Seed with a never-run registered agent, a by-name run, an inline run
   * @expectedResult Three agents with correct source, model, run/error counts and tokens
   */
  test("getAgents derives registered, by-name and inline agents", () => {
    const agents = db.getAgents();
    const byKey = new Map(agents.map((a) => [a.key, a]));

    const researcher = byKey.get("researcher");
    expect(researcher).toBeDefined();
    expect(researcher!.source).toBe("registered");
    expect(researcher!.runCount).toBe(1);
    expect(researcher!.errorCount).toBe(0);
    expect(researcher!.totalTokens).toBe(30);
    expect(researcher!.model).toBe("anthropic:claude-opus-4-7");

    const inline = byKey.get("r2");
    expect(inline).toBeDefined();
    expect(inline!.source).toBe("inline");
    expect(inline!.runCount).toBe(1);
    expect(inline!.errorCount).toBe(1);
    expect(inline!.model).toBe("anthropic:claude-haiku-4-5");

    const summariser = byKey.get("summariser");
    expect(summariser).toBeDefined();
    expect(summariser!.source).toBe("registered");
    expect(summariser!.runCount).toBe(0);
    expect(summariser!.description).toBe("Summarises documents");
  });

  /**
   * @case getAgentRuns returns the dispatching exchanges for an agent
   * @preconditions researcher ran once in exchange ex1
   * @expectedResult One exchange row (ex1) from the exchanges table
   */
  test("getAgentRuns returns runs for a by-name agent", () => {
    const runs = db.getAgentRuns("researcher", "registered");
    expect(runs).toHaveLength(1);
    expect(runs[0]!.id).toBe("ex1");
    expect(runs[0]!.status).toBe("completed");
  });

  /**
   * @case An exchange id recorded in two contexts does not crowd out an older run
   * @preconditions researcher ran in ex1 and in an older ex9; ex1 also holds a newer row in a second context; two runs asked for
   * @expectedResult Both runs come back from the exchanges table, ex9 as completed rather than a synthesised started row
   */
  test("getAgentRuns resolves every run when one id spans two contexts", () => {
    const seed = new Database(dbPath);
    seed
      .prepare(
        "INSERT INTO events (timestamp, context_id, event_name, details, exchange_id) VALUES (?, ?, ?, ?, ?)",
      )
      .run(
        "2026-06-05T09:00:00.000Z",
        "ctx",
        "route:agent:started",
        JSON.stringify({
          routeId: "r1",
          exchangeId: "ex9",
          agentName: "researcher",
        }),
        "ex9",
      );
    const ex = seed.prepare(
      "INSERT INTO exchanges (id, route_id, context_id, correlation_id, status, started_at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    ex.run("ex1", "r1", "ctx2", "ex1", "completed", "2026-06-05T10:05:00.000Z");
    ex.run("ex9", "r1", "ctx", "ex9", "completed", "2026-06-05T09:00:00.000Z");
    seed.close();

    const runs = db.getAgentRuns("researcher", "registered", 2);
    const byId = new Map(runs.map((r) => [r.id, r]));
    expect([...byId.keys()].sort()).toEqual(["ex1", "ex9"]);
    expect(byId.get("ex9")!.status).toBe("completed");
    expect(byId.get("ex1")!.contextId).toBe("ctx2");
  });

  /**
   * @case getAgentRunInfo summarises model, finish reason and tokens
   * @preconditions ex1 has started + finished events
   * @expectedResult Finished status with model and token counts
   */
  test("getAgentRunInfo summarises a run", () => {
    const info = db.getAgentRunInfo("ex1");
    expect(info).not.toBeNull();
    expect(info!.status).toBe("finished");
    expect(info!.model).toBe("anthropic:claude-opus-4-7");
    expect(info!.finishReason).toBe("stop");
    expect(info!.inputTokens).toBe(20);
    expect(info!.outputTokens).toBe(10);
    expect(info!.totalTokens).toBe(30);
  });

  /**
   * @case getExchangeById fetches one exchange row for live detail refresh
   * @preconditions ex1 exists; "nope" does not
   * @expectedResult ex1 row with status, null for the unknown id
   */
  test("getExchangeById returns a single exchange or null", () => {
    const ex = db.getExchangeById("ex1");
    expect(ex).not.toBeNull();
    expect(ex!.status).toBe("completed");
    expect(ex!.routeId).toBe("r1");
    expect(db.getExchangeById("nope")).toBeNull();
  });

  /**
   * @case getAgentRunInfos batches per-run info for a set of exchanges
   * @preconditions ex1 finished with tokens; ex2 errored
   * @expectedResult One map entry per run with model, tokens and status
   */
  test("getAgentRunInfos returns per-run info keyed by exchange", () => {
    const infos = db.getAgentRunInfos(["ex1", "ex2"]);
    expect(infos.get("ex1")!.model).toBe("anthropic:claude-opus-4-7");
    expect(infos.get("ex1")!.totalTokens).toBe(30);
    expect(infos.get("ex1")!.status).toBe("finished");
    expect(infos.get("ex2")!.status).toBe("error");
    expect(db.getAgentRunInfos([]).size).toBe(0);
  });

  /**
   * @case getAgentRunToolCalls correlates invoked + result into one call
   * @preconditions ex1 has one invoked + result for toolCallId c1
   * @expectedResult One tool call with captured input/output and result status
   */
  test("getAgentRunToolCalls correlates a tool call with I/O", () => {
    const calls = db.getAgentRunToolCalls("ex1");
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.toolName).toBe("search");
    expect(call.status).toBe("result");
    expect(call.durationMs).toBe(5);
    expect(call.hasInput).toBe(true);
    expect(call.hasOutput).toBe(true);
    expect(call.input).toContain("hello");
    expect(call.output).toContain("a result");
  });

  /**
   * @case getTools derives the tool list from registration + invocations
   * @preconditions search is registered and invoked once
   * @expectedResult search present with callCount 1
   */
  test("getTools derives tools", () => {
    const tools = db.getTools();
    const search = tools.find((t) => t.name === "search");
    expect(search).toBeDefined();
    expect(search!.callCount).toBe(1);
    expect(search!.errorCount).toBe(0);
  });

  /**
   * @case getToolCalls returns per-tool invocation history
   * @preconditions search invoked once in ex1; other tools invoked in ex3
   * @expectedResult One call row with result status and exchange ex1, with
   *   the SQL-side toolName filter excluding the other tools' events
   */
  test("getToolCalls returns invocation history for a tool", () => {
    const calls = db.getToolCalls("search");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.exchangeId).toBe("ex1");
    expect(calls[0]!.status).toBe("result");
  });

  /**
   * @case Tool error persisted with snapshot capture off carries errorName only
   * @preconditions fetch errored in ex3 with errorName but no _snapshot envelope
   * @expectedResult Call has error status, errorName TypeError, and null error payload
   */
  test("tool error without snapshots surfaces errorName and no payload", () => {
    const calls = db.getToolCalls("fetch");
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.status).toBe("error");
    expect(call.errorName).toBe("TypeError");
    expect(call.error).toBeNull();
    expect(call.durationMs).toBe(3);
  });

  /**
   * @case Tool error stored with snapshot capture on
   * @preconditions archive errored in ex3 with the error in _snapshot
   * @expectedResult Call has error status and the serialized error
   */
  test("tool error with snapshots shows the stored error", () => {
    const calls = db.getToolCalls("archive");
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.status).toBe("error");
    expect(call.error).toContain("boom");
  });

  /**
   * @case getAgents incremental aggregation picks up events after the first call
   * @preconditions getAgents called once, then a new agent:started event is written
   * @expectedResult Second getAgents call reflects the new run without rescanning
   */
  test("getAgents aggregates incrementally across polls", () => {
    const before = db.getAgents();
    const researcherBefore = before.find((a) => a.key === "researcher");
    expect(researcherBefore!.runCount).toBe(1);

    const writer = new Database(dbPath);
    writer
      .prepare(
        "INSERT INTO events (timestamp, context_id, event_name, details, exchange_id, correlation_id) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        "2026-06-05T10:04:00.000Z",
        "ctx",
        "route:agent:started",
        JSON.stringify({
          routeId: "r1",
          exchangeId: "ex9",
          agentName: "researcher",
          model: "anthropic:claude-opus-4-7",
          toolNames: [],
          maxTurns: 20,
        }),
        "ex9",
        "ex9",
      );
    writer.close();

    const after = db.getAgents();
    const researcherAfter = after.find((a) => a.key === "researcher");
    expect(researcherAfter!.runCount).toBe(2);
  });

  /**
   * @case getTools incremental aggregation picks up new invocations
   * @preconditions getTools called once, then a new tool:invoked event is written
   * @expectedResult Second getTools call shows the increased call count
   */
  test("getTools aggregates incrementally across polls", () => {
    const before = db.getTools();
    const searchBefore = before.find((t) => t.name === "search");
    expect(searchBefore!.callCount).toBe(1);

    const writer = new Database(dbPath);
    writer
      .prepare(
        "INSERT INTO events (timestamp, context_id, event_name, details, exchange_id, correlation_id) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        "2026-06-05T10:04:01.000Z",
        "ctx",
        "route:agent:tool:invoked",
        JSON.stringify({
          routeId: "r1",
          exchangeId: "ex9",
          toolCallId: "c9",
          toolName: "search",
        }),
        "ex9",
        "ex9",
      );
    writer.close();

    const after = db.getTools();
    const searchAfter = after.find((t) => t.name === "search");
    expect(searchAfter!.callCount).toBe(2);
  });

  /**
   * @case The events of a run whose store holds its steps on its row
   * @preconditions A store the framework made: a completed run with one step on its row, and one stored event while that step ran
   * @expectedResult The start, the step, the event and the end are listed in the order they happened, each naming the exchange
   */
  test("getEventsByExchange tells a run from its row", async () => {
    const path = resolve(dir, "current.db");
    await createTelemetryDb(path);
    const writer = new Database(path);
    const start = Date.parse("2026-06-05T10:00:00.000Z");
    writer
      .prepare(
        "INSERT INTO exchanges (id, route_id, context_id, correlation_id, status, started_at, completed_at, duration_ms, steps) VALUES ('run', 'r', 'c', 'run', 'completed', ?, ?, 9, ?)",
      )
      .run(
        new Date(start).toISOString(),
        new Date(start + 9).toISOString(),
        JSON.stringify([
          ["started", start + 1, "to", "mail"],
          ["completed", 6],
        ]),
      );
    writer
      .prepare(
        "INSERT INTO events (timestamp, context_id, event_name, details, exchange_id, correlation_id) VALUES (?, 'c', 'acme:sent', '{}', 'run', 'run')",
      )
      .run(new Date(start + 5).toISOString());
    writer.close();

    const current = await TelemetryDb.open(path);
    const events = current.getEventsByExchange("run", "run");
    current.close();
    expect(events.map((event) => event.eventName)).toEqual([
      "route:exchange:started",
      "route:step:started",
      "acme:sent",
      "route:step:completed",
      "route:exchange:completed",
    ]);
    expect(new Set(events.map((event) => event.id)).size).toBe(5);
    expect(events.every((event) => event.exchangeId === "run")).toBe(true);
  });

  /**
   * @case Runs of one journey that share their first millisecond
   * @preconditions Route "a" calls "b" and both start in the same millisecond; the step of "a" lasts a rounded millisecond longer than its run
   * @expectedResult "a" is listed before "b", and the end of "a" comes last
   */
  test("getEventsByExchange lists a caller before what it called", async () => {
    const path = resolve(dir, "chain.db");
    await createTelemetryDb(path);
    const writer = new Database(path);
    const start = Date.parse("2026-06-05T10:00:00.000Z");
    const insert = writer.prepare(
      "INSERT INTO exchanges (id, route_id, context_id, correlation_id, status, started_at, completed_at, duration_ms, sort_key, steps) VALUES (?, 'r', 'c', 'a', 'completed', ?, ?, 2, ?, ?)",
    );
    const iso = new Date(start).toISOString();
    const end = new Date(start + 2).toISOString();
    const steps = JSON.stringify([
      ["started", start, "to", "direct"],
      ["completed", 3],
    ]);
    insert.run("a", iso, end, `${iso}#1`, steps);
    insert.run("b", iso, iso, `${iso}#2`, null);
    writer.close();

    const chain = await TelemetryDb.open(path);
    const events = chain.getEventsByExchange("a", "a");
    chain.close();
    expect(events.map((e) => `${e.exchangeId} ${e.eventName}`)).toEqual([
      "a route:exchange:started",
      "a route:step:started",
      "b route:exchange:started",
      "b route:exchange:completed",
      "a route:step:completed",
      "a route:exchange:completed",
    ]);
  });

  /**
   * @case A store that another version of Routecraft wrote
   * @preconditions The framework's own store with the version number of its file set to 0
   * @expectedResult Opening it fails and says to start the application on this version, instead of showing lists that lack its runs
   */
  test("refuses a store of another version", async () => {
    const path = resolve(dir, "older.db");
    await createTelemetryDb(path);
    const writer = new Database(path);
    writer.exec("PRAGMA user_version = 0");
    writer.close();
    await expect(TelemetryDb.open(path)).rejects.toThrow(
      /start the application once/,
    );
  });
});
