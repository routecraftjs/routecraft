import {
  openTelemetryReader,
  type TelemetryEventQuery,
  type TelemetryEventRecord,
  type TelemetryExchangeQuery,
  type TelemetryExchangeRecord,
  type TelemetryPage,
  type TelemetryReader,
} from "@routecraft/routecraft";
import type {
  AgentSummary,
  ToolSummary,
  AgentRunInfo,
  ToolCallRow,
  ExchangeSnapshot,
  Metrics,
} from "./types.js";

const AGENT_LIFECYCLE = [
  "route:agent:started",
  "route:agent:finished",
  "route:agent:error",
] as const;

/** Parse an event `details` JSON string, returning {} on failure. */
function parseDetails(raw: string): Record<string, unknown> {
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function asString(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function asNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/** An event the store does not hold, told by the row of its exchange. */
function eventOf(
  run: TelemetryExchangeRecord,
  eventName: string,
  at: number,
  details: Record<string, unknown> = {},
): TelemetryEventRecord {
  const ids = {
    exchangeId: run.id,
    correlationId: run.correlationId,
  };
  return {
    id: 0,
    timestamp: new Date(at).toISOString(),
    contextId: run.contextId,
    eventName,
    details: JSON.stringify({
      routeId: run.routeId,
      ...ids,
      ...(run.causationId === null ? {} : { causationId: run.causationId }),
      ...details,
    }),
    ...ids,
  };
}

/** The events of a run that its row tells, and an older version stored. */
const ORDINARY: ReadonlySet<string> = new Set([
  "route:exchange:started",
  "route:exchange:completed",
  "route:step:started",
  "route:step:completed",
]);

/** The start of an exchange and its steps; a failed step has events of its own. */
function ordinaryEvents(
  reader: TelemetryReader,
  run: TelemetryExchangeRecord,
): TelemetryEventRecord[] {
  const startedAt = Date.parse(run.startedAt);
  // Durations are rounded, so a step could seem to end after its run.
  const endedAt =
    run.completedAt === null ? Infinity : Date.parse(run.completedAt);
  const steps = reader.steps(run.id, run.contextId).flatMap((step) => {
    const at = startedAt + step.offsetMs;
    const { operation, adapter, durationMs, metadata } = step;
    const named = { operation, ...(adapter === null ? {} : { adapter }) };
    const started = eventOf(run, "route:step:started", at, named);
    if (step.outcome !== "completed") return [started];
    return [
      started,
      eventOf(
        run,
        "route:step:completed",
        Math.min(at + (durationMs ?? 0), endedAt),
        {
          ...named,
          duration: durationMs,
          ...(metadata === null ? {} : { metadata }),
        },
      ),
    ];
  });
  return [eventOf(run, "route:exchange:started", startedAt), ...steps];
}

/** The end of an exchange that completed; any other end is a stored event. */
function completion(run: TelemetryExchangeRecord): TelemetryEventRecord[] {
  if (run.status !== "completed" || run.completedAt === null) return [];
  return [
    eventOf(run, "route:exchange:completed", Date.parse(run.completedAt), {
      duration: run.durationMs,
    }),
  ];
}

/** Read the sensitive `_snapshot` envelope from a tool event's details. */
function snapshotField(
  d: Record<string, unknown>,
  field: "input" | "output" | "error",
): { present: boolean; json: string | null } {
  const snap = d["_snapshot"];
  if (snap && typeof snap === "object" && field in (snap as object)) {
    const val = (snap as Record<string, unknown>)[field];
    return { present: true, json: JSON.stringify(val ?? null) };
  }
  return { present: false, json: null };
}

/**
 * Correlate a time-ordered list of `agent:tool:*` events into one row per
 * `toolCallId`, merging the invoked event with its later result/error.
 */
function correlateToolCalls(rows: TelemetryEventRecord[]): ToolCallRow[] {
  const byCall = new Map<string, ToolCallRow>();
  const order: string[] = [];
  for (const row of rows) {
    const d = parseDetails(row.details);
    const suffix = row.eventName.split(":").pop();
    const toolCallId = asString(d["toolCallId"]) ?? `${row.id}`;
    let call = byCall.get(toolCallId);
    if (!call) {
      call = {
        toolCallId,
        toolName: asString(d["toolName"]) ?? "?",
        routeId: asString(d["routeId"]) ?? "",
        exchangeId: row.exchangeId ?? asString(d["exchangeId"]) ?? "",
        agentName: asString(d["agentName"]) ?? null,
        status: "invoked",
        durationMs: null,
        timestamp: row.timestamp,
        hasInput: false,
        hasOutput: false,
        input: null,
        output: null,
        error: null,
        errorName: null,
      };
      byCall.set(toolCallId, call);
      order.push(toolCallId);
    }
    const toolName = asString(d["toolName"]);
    if (toolName) call.toolName = toolName;
    if (suffix === "invoked") {
      const snap = snapshotField(d, "input");
      call.hasInput = snap.present;
      call.input = snap.json;
    } else if (suffix === "result") {
      call.status = "result";
      call.durationMs = asNumber(d["duration"]) ?? call.durationMs;
      const snap = snapshotField(d, "output");
      call.hasOutput = snap.present;
      call.output = snap.json;
    } else if (suffix === "error") {
      call.status = "error";
      call.durationMs = asNumber(d["duration"]) ?? call.durationMs;
      call.errorName = asString(d["errorName"]) ?? call.errorName;
      // The full error rides in `_snapshot` (it can echo tool input) and
      // is only persisted when snapshot capture was on. Fall back to the
      // legacy top-level `error` field for events written before the
      // envelope move.
      const snap = snapshotField(d, "error");
      if (snap.present) {
        call.error = snap.json;
      } else if ("error" in d) {
        call.error = JSON.stringify(d["error"] ?? null);
      }
    }
  }
  return order.map((id) => byCall.get(id)!);
}

/**
 * Incremental aggregation state for one agent (Agents tab). Aggregates
 * survive across polls so each refresh only parses events newer than
 * `AgentAggState.lastId` instead of rescanning the whole events table.
 */
interface AgentAcc {
  key: string;
  source: "registered" | "inline";
  model: string | null;
  description: string | null;
  runs: Set<string>;
  errorCount: number;
  totalTokens: number;
  lastRunAt: string | null;
}

/** Incremental aggregation state for one tool (Tools tab). */
interface ToolAcc {
  name: string;
  source: "registered" | "observed";
  callCount: number;
  errorCount: number;
  lastCalledAt: string | null;
}

/**
 * The TUI's view of the telemetry store: the framework's read-only
 * {@link TelemetryReader} plus the Agents and Tools tabs, which the TUI
 * derives from the event stream itself.
 *
 * Use the static `open()` factory instead of the constructor directly.
 */
export class TelemetryDb {
  /** Incremental Agents-tab aggregation: only events with id > lastId are parsed per poll. */
  private agentAgg = { lastId: 0, agents: new Map<string, AgentAcc>() };
  /** Incremental Tools-tab aggregation: only events with id > lastId are parsed per poll. */
  private toolAgg = { lastId: 0, tools: new Map<string, ToolAcc>() };

  private constructor(private readonly reader: TelemetryReader) {}

  /** Open a telemetry database read-only. */
  static async open(dbPath: string): Promise<TelemetryDb> {
    return new TelemetryDb(await openTelemetryReader({ dbPath }));
  }

  /**
   * Get a summary of all routes with aggregated metrics.
   * Routes are grouped by ID across all context runs so that restarting
   * the same application does not create duplicate rows.
   */
  getRouteSummary(): Array<{
    id: string;
    status: string;
    totalExchanges: number;
    completedExchanges: number;
    failedExchanges: number;
    droppedExchanges: number;
    avgDurationMs: number | null;
  }> {
    return this.reader.routes();
  }

  /** Exchanges of one route, most recent first; a negative limit reads them all. */
  getExchangesByRoute(routeId: string, limit = -1): TelemetryExchangeRecord[] {
    return this.exchangeList({ routeId }, limit);
  }

  /** Exchanges across all routes, most recent first. */
  getAllExchanges(limit = -1): TelemetryExchangeRecord[] {
    return this.exchangeList({}, limit);
  }

  /**
   * Failed exchanges across all routes, most recent first, child exchanges
   * from split and multicast included.
   */
  getFailedExchanges(limit = -1): TelemetryExchangeRecord[] {
    return this.exchangeList({ status: "failed" }, limit);
  }

  /** One exchange by id, or null when it is not (yet) recorded. */
  getExchangeById(id: string): TelemetryExchangeRecord | null {
    return this.reader.exchange(id);
  }

  /**
   * What happened in an exchange and every exchange sharing its correlation
   * id, oldest first: the stored events, and the start, steps and end that an
   * exchange's own row tells.
   */
  getEventsByExchange(
    exchangeId: string,
    correlationId: string,
  ): TelemetryEventRecord[] {
    const journey = { correlationId: correlationId || exchangeId };
    const events = this.eventList({ ...journey, order: "asc" }, -1);
    // An older version stored the ordinary events too. Any of them tells one:
    // a run that joined this journey later started under another.
    const told = new Set(
      events
        .filter((event) => ORDINARY.has(event.eventName))
        .map((event) => `${event.contextId} ${event.exchangeId}`),
    );
    const runs = this.exchangeList(journey, -1)
      .reverse()
      .filter((run) => !told.has(`${run.contextId} ${run.id}`));
    if (runs.length === 0) return events;
    const before = runs.flatMap((run) => ordinaryEvents(this.reader, run));
    const after = runs.flatMap(completion);
    // The sort is stable, so within one millisecond a run's start stands
    // first and its end last.
    return [...before, ...events, ...after]
      .map((event, index) =>
        event.id === 0 ? { ...event, id: -1 - index } : event,
      )
      .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  }

  /** Recent events, newest first, optionally filtered by event name or route id. */
  getRecentEvents(options?: {
    limit?: number;
    eventNameFilter?: string;
    routeIdFilter?: string;
    sinceId?: number;
  }): TelemetryEventRecord[] {
    return this.eventList(
      {
        ...(options?.sinceId !== undefined ? { after: options.sinceId } : {}),
        ...(options?.eventNameFilter
          ? { nameContains: options.eventNameFilter }
          : {}),
        ...(options?.routeIdFilter ? { text: options.routeIdFilter } : {}),
      },
      options?.limit ?? 100,
    );
  }

  /** Aggregated metrics for the dashboard, percentiles over the last five minutes. */
  getMetrics(): Metrics {
    return this.reader.metrics();
  }

  /** Exchange counts in a rolling window, oldest first, for the sparkline. */
  getLiveTrafficBuckets(bucketCount = 60, bucketWidthSec = 5): number[] {
    return this.reader.traffic({
      buckets: bucketCount,
      bucketSeconds: bucketWidthSec,
    }).counts;
  }

  /** Throughput sparkline and recent error count for one route. */
  getSingleRouteActivity(
    routeId: string,
    bucketCount = 12,
    bucketWidthSec = 5,
  ): { throughput: number[]; recentErrors: number } {
    const { counts, failed } = this.reader.traffic({
      routeId,
      buckets: bucketCount,
      bucketSeconds: bucketWidthSec,
    });
    return { throughput: counts, recentErrors: failed };
  }

  /** The highest event id, for tailing. */
  getMaxEventId(): number {
    return this.reader.lastEventId();
  }

  /** The stored headers and body of an exchange, or null when none was captured. */
  getExchangeSnapshot(exchangeId: string): ExchangeSnapshot | null {
    return this.reader.snapshot(exchangeId);
  }

  // -- Agents tab --

  /**
   * List agents derived from registration (`agent:registered`) and
   * lifecycle (`route:agent:started|finished|error`) events. By-name
   * agents are keyed by their registered id; inline agents by their
   * dispatching route id.
   *
   * Aggregation is incremental: each call only reads and parses events
   * newer than the previous call's high-water mark, so the 2s TUI poll
   * stays cheap regardless of how large the events table has grown.
   */
  getAgents(): AgentSummary[] {
    const rows = this.eventList(
      {
        after: this.agentAgg.lastId,
        names: ["agent:registered", ...AGENT_LIFECYCLE],
        order: "asc",
      },
      -1,
    );

    const map = this.agentAgg.agents;
    const ensure = (key: string, source: "registered" | "inline"): AgentAcc => {
      let acc = map.get(key);
      if (!acc) {
        acc = {
          key,
          source,
          model: null,
          description: null,
          runs: new Set(),
          errorCount: 0,
          totalTokens: 0,
          lastRunAt: null,
        };
        map.set(key, acc);
      }
      return acc;
    };

    for (const row of rows) {
      if (row.id > this.agentAgg.lastId) this.agentAgg.lastId = row.id;
      const d = parseDetails(row.details);
      if (row.eventName === "agent:registered") {
        const key = asString(d["agentId"]);
        if (!key) continue;
        const acc = ensure(key, "registered");
        acc.model = asString(d["model"]) ?? acc.model;
        acc.description = asString(d["description"]) ?? acc.description;
        continue;
      }
      const suffix = row.eventName.split(":").pop();
      const agentName = asString(d["agentName"]);
      const routeId = asString(d["routeId"]) ?? "";
      const key = agentName ?? routeId;
      if (!key) continue;
      const acc = ensure(key, agentName ? "registered" : "inline");
      acc.model = asString(d["model"]) ?? acc.model;
      acc.lastRunAt = row.timestamp;
      if (suffix === "started") {
        const exId = row.exchangeId ?? asString(d["exchangeId"]);
        if (exId) acc.runs.add(exId);
      } else if (suffix === "finished") {
        acc.totalTokens += asNumber(d["totalTokens"]) ?? 0;
      } else if (suffix === "error") {
        acc.errorCount += 1;
      }
    }

    const result: AgentSummary[] = Array.from(map.values()).map((a) => ({
      key: a.key,
      source: a.source,
      model: a.model,
      description: a.description,
      runCount: a.runs.size,
      errorCount: a.errorCount,
      totalTokens: a.totalTokens,
      lastRunAt: a.lastRunAt,
    }));
    // Active agents (those that have run) first, most-recent first; then
    // registered-but-never-run agents alphabetically.
    result.sort((a, b) => {
      if (a.runCount > 0 !== b.runCount > 0) return a.runCount > 0 ? -1 : 1;
      if (a.lastRunAt && b.lastRunAt) return a.lastRunAt < b.lastRunAt ? 1 : -1;
      return a.key < b.key ? -1 : 1;
    });
    return result;
  }

  /**
   * The exchanges in which an agent ran, most recent first, synthesising a
   * minimal row when the dispatching exchange was not separately recorded.
   */
  getAgentRuns(
    agentKey: string,
    source: "registered" | "inline",
    limit = 50,
  ): TelemetryExchangeRecord[] {
    if (limit < 1) return [];
    // Doubled to absorb duplicate started events for one exchange, which
    // are deduped below, while still returning `limit` distinct runs.
    const rows = this.eventList(
      {
        names: ["route:agent:started"],
        details:
          source === "registered"
            ? { agentName: agentKey }
            : { agentName: null, routeId: agentKey },
      },
      limit * 2,
    );

    const seen = new Set<string>();
    const meta: Array<{
      exchangeId: string;
      routeId: string;
      correlationId: string;
      timestamp: string;
    }> = [];
    for (const row of rows) {
      const d = parseDetails(row.details);
      const exId = row.exchangeId ?? asString(d["exchangeId"]);
      if (!exId || seen.has(exId)) continue;
      seen.add(exId);
      meta.push({
        exchangeId: exId,
        routeId: asString(d["routeId"]) ?? "",
        correlationId: asString(d["correlationId"]) ?? "",
        timestamp: row.timestamp,
      });
      if (meta.length >= limit) break;
    }
    if (meta.length === 0) return [];

    return meta.map(
      (m) =>
        this.reader.exchange(m.exchangeId) ?? {
          id: m.exchangeId,
          routeId: m.routeId,
          contextId: "",
          correlationId: m.correlationId,
          causationId: null,
          status: "started",
          startedAt: m.timestamp,
          completedAt: null,
          durationMs: null,
          principal: null,
          deferralId: null,
          error: null,
          errorCode: null,
          errorStep: null,
          errorAttempt: null,
          tags: [],
        },
    );
  }

  /**
   * Batch variant of {@link getAgentRunInfo}: per-run model, finish reason
   * and token usage for a set of run exchanges, keyed by exchange id.
   */
  getAgentRunInfos(exchangeIds: string[]): Map<string, AgentRunInfo> {
    const result = new Map<string, AgentRunInfo>();
    if (exchangeIds.length === 0) return result;
    const rows = this.eventList(
      { exchangeId: exchangeIds, names: AGENT_LIFECYCLE, order: "asc" },
      -1,
    );
    for (const row of rows) {
      const exId = row.exchangeId;
      if (!exId) continue;
      let info = result.get(exId);
      if (!info) {
        info = emptyRunInfo(exId);
        result.set(exId, info);
      }
      applyRunEvent(info, row);
    }
    return result;
  }

  /** Per-run agent detail (model, finish reason, tokens) for an exchange. */
  getAgentRunInfo(exchangeId: string): AgentRunInfo | null {
    const rows = this.eventList(
      { exchangeId, names: AGENT_LIFECYCLE, order: "asc" },
      -1,
    );
    if (rows.length === 0) return null;
    const info = emptyRunInfo(exchangeId);
    for (const row of rows) applyRunEvent(info, row);
    return info;
  }

  /** Ordered tool calls made during a single agent run (exchange). */
  getAgentRunToolCalls(exchangeId: string): ToolCallRow[] {
    return correlateToolCalls(
      this.eventList(
        { exchangeId, namePrefix: "route:agent:tool:", order: "asc" },
        -1,
      ),
    );
  }

  // -- Tools tab --

  /**
   * List tools derived from registration (`agent:tool:registered`) and
   * invocation (`route:agent:tool:invoked|error`) events.
   *
   * Aggregation is incremental (see {@link getAgents}): each call only
   * parses events newer than the previous call's high-water mark.
   */
  getTools(): ToolSummary[] {
    const rows = this.eventList(
      {
        after: this.toolAgg.lastId,
        names: [
          "agent:tool:registered",
          "route:agent:tool:invoked",
          "route:agent:tool:error",
        ],
        order: "asc",
      },
      -1,
    );

    const map = this.toolAgg.tools;
    const ensure = (
      name: string,
      source: "registered" | "observed",
    ): ToolAcc => {
      let acc = map.get(name);
      if (!acc) {
        acc = { name, source, callCount: 0, errorCount: 0, lastCalledAt: null };
        map.set(name, acc);
      }
      return acc;
    };

    for (const row of rows) {
      if (row.id > this.toolAgg.lastId) this.toolAgg.lastId = row.id;
      const d = parseDetails(row.details);
      if (row.eventName === "agent:tool:registered") {
        const name = asString(d["toolName"]);
        // Promote: a tool first seen via an invocation ("observed") becomes
        // "registered" once its registration event arrives.
        if (name) ensure(name, "registered").source = "registered";
        continue;
      }
      const name = asString(d["toolName"]);
      if (!name) continue;
      const acc = ensure(name, "observed");
      const suffix = row.eventName.split(":").pop();
      if (suffix === "invoked") {
        acc.callCount += 1;
        acc.lastCalledAt = row.timestamp;
      } else if (suffix === "error") {
        acc.errorCount += 1;
        acc.lastCalledAt = row.timestamp;
      }
    }

    const result: ToolSummary[] = Array.from(map.values());
    result.sort((a, b) => {
      if (a.callCount > 0 !== b.callCount > 0) return a.callCount > 0 ? -1 : 1;
      if (a.lastCalledAt && b.lastCalledAt)
        return a.lastCalledAt < b.lastCalledAt ? 1 : -1;
      return a.name < b.name ? -1 : 1;
    });
    return result;
  }

  /**
   * Invocation history for a single tool, most recent call first. Each call
   * spans up to three events (invoked, result, error), hence three times
   * the limit in events.
   */
  getToolCalls(toolName: string, limit = 100): ToolCallRow[] {
    const rows = this.eventList(
      { namePrefix: "route:agent:tool:", details: { toolName } },
      limit * 3,
    );
    // Correlation expects chronological order; the newest-first page is
    // what keeps the most recent events under the limit.
    rows.reverse();
    const calls = correlateToolCalls(rows);
    calls.reverse();
    return calls.slice(0, limit);
  }

  /** Close the database connection. */
  close(): void {
    this.reader.close();
  }

  private exchangeList(
    query: TelemetryExchangeQuery,
    limit: number,
  ): TelemetryExchangeRecord[] {
    return collect(
      (cursor) =>
        this.reader.exchanges({
          ...query,
          ...cursorOf(cursor),
          limit,
          total: false,
        }),
      limit,
    );
  }

  private eventList(
    query: TelemetryEventQuery,
    limit: number,
  ): TelemetryEventRecord[] {
    return collect(
      (cursor) => this.reader.events({ ...query, ...cursorOf(cursor), limit }),
      limit,
    );
  }
}

function cursorOf(cursor: string | undefined): { cursor?: string } {
  return cursor !== undefined ? { cursor } : {};
}

/** Read pages until `limit` rows are in hand; a negative limit reads every page. */
function collect<T>(
  page: (cursor: string | undefined) => TelemetryPage<T>,
  limit: number,
): T[] {
  const rows: T[] = [];
  let cursor: string | undefined;
  do {
    const next = page(cursor);
    rows.push(...next.items);
    cursor = next.next;
  } while (cursor !== undefined && (limit < 0 || rows.length < limit));
  return limit < 0 ? rows : rows.slice(0, limit);
}

function emptyRunInfo(exchangeId: string): AgentRunInfo {
  return {
    exchangeId,
    model: null,
    finishReason: null,
    inputTokens: null,
    outputTokens: null,
    totalTokens: null,
    status: "running",
  };
}

function applyRunEvent(info: AgentRunInfo, row: TelemetryEventRecord): void {
  const d = parseDetails(row.details);
  const suffix = row.eventName.split(":").pop();
  info.model = asString(d["model"]) ?? info.model;
  if (suffix === "finished") {
    info.status = info.status === "error" ? "error" : "finished";
    info.finishReason = asString(d["finishReason"]) ?? info.finishReason;
    info.inputTokens = asNumber(d["inputTokens"]) ?? info.inputTokens;
    info.outputTokens = asNumber(d["outputTokens"]) ?? info.outputTokens;
    info.totalTokens = asNumber(d["totalTokens"]) ?? info.totalTokens;
  } else if (suffix === "error") {
    info.status = "error";
  }
}
