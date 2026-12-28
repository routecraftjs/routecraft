import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { PluginContext } from "../kernel/plugin.ts";
import { outcome, type Refusal } from "../kernel/outcome.ts";
import { opsInput } from "../plugins/ops/input.ts";
import { DEFAULT_PAGE_SIZE, PAGE_FIELDS } from "../plugins/ops/pagination.ts";
import { opsRoute, type OpsRouteStart } from "../plugins/ops/route.ts";
import type { RouteDefinition } from "../route.ts";
import { rcCodeOf } from "../brand.ts";
import {
  AGENT_RUNS_INSTRUMENT,
  MODEL_CALLS_INSTRUMENT,
  MODEL_COST_INSTRUMENT,
  MODEL_TOKEN_INSTRUMENTS,
} from "./usage-instruments.ts";
import {
  TELEMETRY_EXCHANGE_STATUSES,
  type TelemetryExchangeRecord,
} from "./exchange-types.ts";
import { DAY_MS, ROLLUP_RESOLUTIONS } from "./meter.ts";
import { parseWithoutSnapshots } from "./query-values.ts";
import type {
  TelemetryEventRecord,
  TelemetryMetrics,
  TelemetryQueries,
  TelemetryRollups,
  TelemetryRouteSummary,
  TelemetryStep,
  TelemetryTraffic,
} from "./reader.ts";

/**
 * The telemetry store's reads served as ops routes, each also an MCP tool
 * when `ops.mcp` names it: exchanges, one exchange with its steps, an
 * exchange's stored snapshot, the stored event history, the store's
 * metrics, per-route stats and traffic, and agent usage from the meter's
 * rollups.
 *
 * Registered by the telemetry plugin, so a context without it has no such
 * paths. With the plugin but no SQLite store (switched off, no driver on
 * this runtime, or an in-memory store) every read refuses as `unavailable`
 * (503), so "nothing is recorded" never reads as "nothing happened".
 */

const STORE_OFF =
  "The telemetry store is off on this instance, so nothing is recorded to read.";

const ROUTE_FIELD = {
  type: "string",
  maxLength: 256,
  description: "Only this route id.",
} as const;

const WINDOW_FIELD = {
  type: "integer",
  minimum: 1,
  maximum: 2_678_400,
  description:
    "The recent window in seconds that averages and percentiles cover; 300 when left out.",
} as const;

const EXCHANGE_LIST_INPUT = opsInput({
  route: ROUTE_FIELD,
  status: {
    type: "enum",
    values: TELEMETRY_EXCHANGE_STATUSES,
    description: "Only exchanges in this state.",
  },
  from: {
    type: "time",
    description: "Only exchanges that started at or after this time.",
  },
  to: {
    type: "time",
    description: "Only exchanges that started before this time.",
  },
  correlationId: {
    type: "string",
    maxLength: 256,
    description: "Only the exchanges of this journey.",
  },
  errorCode: {
    type: "string",
    pattern: "^RC[0-9]{4}$",
    description: "Only failures with this RC code, such as RC5001.",
  },
  subject: {
    type: "string",
    maxLength: 512,
    description: "Only exchanges run as this subject.",
  },
  issuer: {
    type: "string",
    maxLength: 512,
    description: "With subject: only that subject from this issuer.",
  },
  id: {
    type: "strings",
    maxItems: 100,
    description: "Only these exchange ids.",
  },
  ...PAGE_FIELDS,
});

type ExchangeListQuery = StandardSchemaV1.InferOutput<
  typeof EXCHANGE_LIST_INPUT
>;

const EXCHANGE_ID_FIELD = {
  type: "string",
  maxLength: 256,
  description: "The exchange id.",
} as const;

const EXCHANGE_GET_INPUT = opsInput(
  {
    id: EXCHANGE_ID_FIELD,
    contextId: {
      type: "string",
      maxLength: 256,
      description:
        "The run to read when several contexts recorded the same exchange id; the latest when left out.",
    },
  },
  ["id"],
);

const SNAPSHOT_INPUT = EXCHANGE_GET_INPUT;

const EVENT_SNAPSHOTS_INPUT = opsInput(
  {
    id: EXCHANGE_ID_FIELD,
    contextId: {
      type: "string",
      maxLength: 256,
      description:
        "Only the run in this context; every run of the exchange id when left out.",
    },
    ...PAGE_FIELDS,
    limit: {
      type: "integer",
      minimum: 1,
      maximum: 100,
      description: "Items per page, 20 when left out, at most 100.",
    },
  },
  ["id"],
);

const EVENT_HISTORY_INPUT = opsInput({
  afterId: {
    type: "integer",
    minimum: 0,
    description:
      "Only events with an id above this one: the pollAfterId of an earlier read, to poll for new events.",
  },
  from: { type: "time", description: "Only events at or after this time." },
  to: { type: "time", description: "Only events before this time." },
  order: {
    type: "enum",
    values: ["asc", "desc"],
    description:
      "By event id: desc (the default) for newest first, asc for oldest first.",
  },
  exchangeId: {
    type: "strings",
    maxItems: 100,
    description: "Only the events of these exchanges.",
  },
  correlationId: {
    type: "string",
    maxLength: 256,
    description: "Only the events of this journey.",
  },
  name: {
    type: "strings",
    maxItems: 50,
    description: "Only events with exactly one of these names.",
  },
  namePrefix: {
    type: "string",
    maxLength: 200,
    description: "Only events whose name starts with this text.",
  },
  nameContains: {
    type: "string",
    maxLength: 200,
    description: "Only events whose name contains this text.",
  },
  ...PAGE_FIELDS,
});

type EventHistoryQuery = StandardSchemaV1.InferOutput<
  typeof EVENT_HISTORY_INPUT
>;

const METRICS_INPUT = opsInput({ windowSeconds: WINDOW_FIELD });

const TRAFFIC_INPUT = opsInput({
  buckets: {
    type: "integer",
    minimum: 1,
    maximum: 10_000,
    description:
      "Number of buckets ending now, oldest first; 60 when left out.",
  },
  bucketSeconds: {
    type: "integer",
    minimum: 1,
    maximum: 2_678_400,
    description: "Width of one bucket in seconds; 5 when left out.",
  },
  route: ROUTE_FIELD,
});

const USAGE_GROUPS = ["agent", "model", "route", "subject"] as const;

const USAGE_INPUT = opsInput({
  from: {
    type: "time",
    description:
      "Start of the window, rounded down to its bucket; 24 hours before `to` for hour buckets, 30 days for day buckets.",
  },
  to: { type: "time", description: "End of the window; now when left out." },
  bucket: {
    type: "enum",
    values: ["1h", "1d"],
    description:
      "Bucket width: 1d (the default) or 1h. An hour window spans at most 35 days.",
  },
  groupBy: {
    type: "strings",
    values: USAGE_GROUPS,
    maxItems: USAGE_GROUPS.length,
    description:
      "Keep usage apart by agent, model, route or subject (the caller, kept apart per issuer too); all of it together when left out.",
  },
});

type UsageQuery = StandardSchemaV1.InferOutput<typeof USAGE_INPUT>;

/** A label a usage bucket can be kept apart by. */
export type OpsUsageGroupKey =
  (typeof USAGE_GROUPS)[number] | "issuer" | "overflow";

/** What providers reported they charged, in one currency. */
export interface OpsUsageCost {
  amount: number;
  /**
   * The ISO 4217 code. Absent only under `overflow`, where the meter no
   * longer knows it and amounts of several currencies may be together.
   */
  currency?: string;
}

/** One bucket of model usage for one group, as `GET /ops/usage` answers it. */
export interface OpsUsageBucket {
  start: string;
  /**
   * The `groupBy` labels this bucket holds. Grouping by `subject` adds
   * `issuer`, since a caller is the two together. A label the calls did not
   * carry (no agent name, no caller) is left out, and `overflow: "true"`
   * marks usage the meter could no longer keep apart past its series cap.
   */
  group: Partial<Record<OpsUsageGroupKey, string>>;
  /** Agent runs that finished. */
  runs: number;
  /** Requests made to a model, by agents and `llm()` steps, failed ones included. */
  calls: number;
  /** Input tokens neither read from nor written to the cache; the four token fields sum to every token spent. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /**
   * What the providers reported they charged, one entry per currency.
   * Absent when no call in the bucket reported a cost, which is not zero.
   */
  cost?: OpsUsageCost[];
}

/** Model usage per bucket and group, oldest first, as `GET /ops/usage` answers it. */
export interface OpsUsage {
  /** The window read: `from` rounded down to its bucket, `to` as asked or now. */
  from: string;
  to: string;
  bucket: "1h" | "1d";
  /** Only buckets with usage; a bucket with none is absent rather than zero. */
  buckets: OpsUsageBucket[];
}

/**
 * Agent runs, and model calls with their tokens and cost, per bucket from
 * the meter's rollups, so the totals outlive the stored events.
 */
function modelUsage(store: TelemetryQueries, query: UsageQuery): OpsUsage {
  const bucket = query.bucket ?? "1d";
  const width = ROLLUP_RESOLUTIONS[bucket].width * 1000;
  const to = query.to ?? new Date().toISOString();
  const asked =
    query.from !== undefined
      ? Date.parse(query.from)
      : Date.parse(to) - (bucket === "1h" ? 1 : 30) * DAY_MS;
  const from = new Date(Math.floor(asked / width) * width).toISOString();
  const keys: OpsUsageGroupKey[] = [...new Set(query.groupBy ?? [])];
  if (keys.includes("subject")) keys.push("issuer");
  keys.push("overflow");
  const buckets = new Map<string, OpsUsageBucket>();
  const add = (
    instrument: string,
    into: (
      entry: OpsUsageBucket,
      sum: number,
      labels: TelemetryRollups["series"][number]["labels"],
    ) => void,
    more: readonly string[] = [],
  ): void => {
    const rollups = store.rollups({
      instrument,
      from,
      to,
      resolution: bucket,
      groupBy: [...keys, ...more],
    });
    for (const series of rollups.series) {
      const group: OpsUsageBucket["group"] = {};
      for (const key of keys) {
        const value = series.labels[key];
        if (value !== undefined) group[key] = String(value);
      }
      for (const point of series.points) {
        const id = `${point.start}\0${JSON.stringify(group)}`;
        let entry = buckets.get(id);
        if (entry === undefined) {
          entry = {
            start: point.start,
            group,
            runs: 0,
            calls: 0,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          };
          buckets.set(id, entry);
        }
        into(entry, point.sum, series.labels);
      }
    }
  };
  add(AGENT_RUNS_INSTRUMENT, (entry, sum) => {
    entry.runs += sum;
  });
  add(MODEL_CALLS_INSTRUMENT, (entry, sum) => {
    entry.calls += sum;
  });
  for (const [field, instrument] of Object.entries(MODEL_TOKEN_INSTRUMENTS)) {
    add(instrument, (entry, sum) => {
      entry[field as keyof typeof MODEL_TOKEN_INSTRUMENTS] += sum;
    });
  }
  add(
    MODEL_COST_INSTRUMENT,
    (entry, amount, { currency }) => {
      (entry.cost ??= []).push({
        amount,
        ...(currency !== undefined && { currency: String(currency) }),
      });
    },
    ["currency"],
  );
  return {
    from,
    to,
    bucket,
    buckets: [...buckets.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, entry]) => entry),
  };
}

/** A page of exchanges as `GET /ops/exchanges` answers it; `total` on the first page only. */
export interface OpsExchangePage {
  items: TelemetryExchangeRecord[];
  nextCursor?: string;
  total?: number;
}

/** One exchange with its steps, as `GET /ops/exchanges/{id}` answers it. */
export type OpsExchangeDetail = TelemetryExchangeRecord & {
  /** Without the `metadata` that code in the application reads. */
  steps: Array<Omit<TelemetryStep, "metadata">>;
  hasSnapshot: boolean;
};

/** A step as the route answers it: what its adapter reported stays in the application. */
function withoutMetadata(step: TelemetryStep): Omit<TelemetryStep, "metadata"> {
  const { index, operation, adapter, offsetMs, durationMs, attempt, outcome } =
    step;
  return {
    index,
    operation,
    adapter,
    offsetMs,
    durationMs,
    attempt,
    outcome,
  };
}

/** An exchange's stored headers and body, as `GET /ops/exchanges/{id}/snapshot` answers it. */
export interface OpsExchangeSnapshot {
  headers: unknown;
  /** Parsed JSON when the stored text parses, else that text; null when no body was captured. */
  body: unknown;
  truncated: boolean;
}

/** What one stored event carried. */
export interface OpsEventSnapshot {
  /** The event's id in `GET /ops/events/history`. */
  id: number;
  eventName: string;
  timestamp: string;
  contextId: string;
  snapshot: unknown;
}

/** A page of event payloads, as `GET /ops/exchanges/{id}/snapshot/events` answers it. */
export interface OpsEventSnapshotPage {
  items: OpsEventSnapshot[];
  nextCursor?: string;
}

/** One stored event, its details parsed from the JSON text the sink stored, without `_snapshot` payloads. */
export type OpsEvent = Omit<TelemetryEventRecord, "details"> & {
  details: unknown;
};

/** A page of stored events, as `GET /ops/events/history` answers it. */
export interface OpsEventPage {
  items: OpsEvent[];
  nextCursor?: string;
  /**
   * Where to poll from next, passed back as `afterId`: the highest id
   * stored when a complete read began, or the last id of an `asc` page
   * that more pages follow. Absent on a `desc` page that more pages follow,
   * which has no point to resume from until it is read to the end.
   */
  pollAfterId?: number;
}

/** Text the sink stored as JSON, parsed; the text itself when it does not parse. */
function parsed(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function listExchanges(
  reader: TelemetryQueries,
  query: ExchangeListQuery,
): OpsExchangePage | Refusal {
  if (query.issuer !== undefined && query.subject === undefined) {
    return outcome.refuse(
      "issuer filters a subject, so it needs subject too.",
      {
        kind: "invalid",
      },
    );
  }
  const page = reader.exchanges({
    ...(query.route !== undefined ? { routeId: query.route } : {}),
    ...(query.status !== undefined ? { status: query.status } : {}),
    ...(query.from !== undefined ? { from: query.from } : {}),
    ...(query.to !== undefined ? { to: query.to } : {}),
    ...(query.correlationId !== undefined
      ? { correlationId: query.correlationId }
      : {}),
    ...(query.errorCode !== undefined ? { errorCode: query.errorCode } : {}),
    ...(query.subject !== undefined
      ? {
          principal: {
            subject: query.subject,
            ...(query.issuer !== undefined ? { issuer: query.issuer } : {}),
          },
        }
      : {}),
    ...(query.id !== undefined ? { ids: query.id } : {}),
    limit: query.limit ?? DEFAULT_PAGE_SIZE,
    ...(query.after !== undefined ? { cursor: query.after } : {}),
  });
  return {
    items: page.items,
    ...(page.next !== undefined ? { nextCursor: page.next } : {}),
    ...(page.total !== undefined ? { total: page.total } : {}),
  };
}

function eventHistory(
  reader: TelemetryQueries,
  query: EventHistoryQuery,
): OpsEventPage {
  // Read before the page, so an event written between the two reads is
  // read again by the next poll rather than skipped.
  const highest = reader.lastEventId();
  const page = reader.events({
    ...(query.afterId !== undefined ? { after: query.afterId } : {}),
    ...(query.from !== undefined ? { from: query.from } : {}),
    ...(query.to !== undefined ? { to: query.to } : {}),
    ...(query.order !== undefined ? { order: query.order } : {}),
    ...(query.exchangeId !== undefined ? { exchangeId: query.exchangeId } : {}),
    ...(query.correlationId !== undefined
      ? { correlationId: query.correlationId }
      : {}),
    ...(query.name !== undefined ? { names: query.name } : {}),
    ...(query.namePrefix !== undefined ? { namePrefix: query.namePrefix } : {}),
    ...(query.nameContains !== undefined
      ? { nameContains: query.nameContains }
      : {}),
    limit: query.limit ?? DEFAULT_PAGE_SIZE,
    ...(query.after !== undefined ? { cursor: query.after } : {}),
  });
  const last = page.items[page.items.length - 1];
  const pollAfterId =
    page.next === undefined
      ? highest
      : query.order === "asc" && last !== undefined
        ? last.id
        : undefined;
  return {
    items: page.items.map((event) => ({
      ...event,
      details: withoutSnapshots(event.details),
    })),
    ...(page.next !== undefined ? { nextCursor: page.next } : {}),
    ...(pollAfterId !== undefined ? { pollAfterId } : {}),
  };
}

/** Event details as a caller may read them; text that is not JSON as it is. */
function withoutSnapshots(text: string): unknown {
  try {
    return parseWithoutSnapshots(text);
  } catch {
    return text;
  }
}

/**
 * Finish a telemetry read: run it against the store, or refuse as
 * `unavailable` when the store is off. A read may refuse on its own, such
 * as `not_found` for an exchange that is not recorded, and a query the
 * store refuses (`RC5059`: a cursor, window or rollup read it cannot
 * answer) is the caller's to fix, so both doors answer it as `invalid`.
 */
function readStore<B, T>(
  reader: () => TelemetryQueries | undefined,
  read: (store: TelemetryQueries, body: B) => T | Refusal,
): (route: OpsRouteStart<B>) => { build(): RouteDefinition[] } {
  return (route) =>
    route.validate((exchange) => {
      const store = reader();
      if (store === undefined)
        return outcome.refuse(STORE_OFF, { kind: "unavailable" });
      try {
        return read(store, exchange.body);
      } catch (err) {
        if (rcCodeOf(err) === "RC5059" && err instanceof Error) {
          return outcome.refuse(err.message, { kind: "invalid" });
        }
        throw err;
      }
    });
}

const NO_EXCHANGE = "No exchange with that id is recorded.";

/**
 * Register the telemetry reads as ops routes: the event history under the
 * events tier beside the live tail, the rest (agent usage included) under
 * the introspection tier.
 *
 * Called from the telemetry plugin's `bind`; registers nothing without an
 * ops plugin or with the introspection tier off. The two snapshot reads hold
 * what an exchange and its events carried, so only their own
 * `ops:snapshots:read` admits, never the tier's scope.
 *
 * @param c - The telemetry plugin's context, which declares `optional: [OPS]`
 * @param reader - The plugin's reader, read per request
 * @internal
 */
export function registerTelemetryRoutes(
  c: Pick<PluginContext, "lookup" | "routes">,
  reader: () => TelemetryQueries | undefined,
): void {
  opsRoute(
    c,
    {
      id: "routecraft.ops.exchanges.list",
      tier: "introspection",
      scope: "ops:exchanges:read",
      path: "/exchanges",
      input: EXCHANGE_LIST_INPUT,
      tool: {
        name: "ops-exchanges-list",
        description:
          "List recorded exchanges newest first, filtered by route, status, time, journey, error code, caller or id, a page at a time.",
      },
    },
    readStore(reader, listExchanges),
  );
  opsRoute(
    c,
    {
      id: "routecraft.ops.exchanges.get",
      tier: "introspection",
      scope: "ops:exchanges:read",
      path: "/exchanges/:id",
      input: EXCHANGE_GET_INPUT,
      tool: {
        name: "ops-exchanges-get",
        description:
          "One recorded exchange by id: its route, status, timing, caller, error, the steps of its run in order, and whether a snapshot is stored.",
      },
    },
    readStore(
      reader,
      (store, { id, contextId }): OpsExchangeDetail | Refusal => {
        const record = store.exchange(id, contextId);
        if (record === null)
          return outcome.refuse(NO_EXCHANGE, { kind: "not_found" });
        return {
          ...record,
          steps: store.steps(id, record.contextId).map(withoutMetadata),
          hasSnapshot: store.snapshot(id, record.contextId) !== null,
        };
      },
    ),
  );
  opsRoute(
    c,
    {
      id: "routecraft.ops.exchanges.snapshot",
      tier: "introspection",
      scope: "ops:snapshots:read",
      tierGrants: false,
      path: "/exchanges/:id/snapshot",
      input: SNAPSHOT_INPUT,
      tool: {
        name: "ops-exchanges-snapshot",
        description:
          "The headers and body stored for one exchange, when the store captured them; the latest run unless contextId names one.",
      },
    },
    readStore(
      reader,
      (store, { id, contextId }): OpsExchangeSnapshot | Refusal => {
        const snapshot = store.snapshot(id, contextId);
        if (snapshot === null) {
          return outcome.refuse("No snapshot is stored for that exchange.", {
            kind: "not_found",
          });
        }
        return {
          headers: parsed(snapshot.headers),
          body: snapshot.body === null ? null : parsed(snapshot.body),
          truncated: snapshot.truncated,
        };
      },
    ),
  );
  opsRoute(
    c,
    {
      id: "routecraft.ops.exchanges.snapshot.events",
      tier: "introspection",
      scope: "ops:snapshots:read",
      tierGrants: false,
      path: "/exchanges/:id/snapshot/events",
      input: EVENT_SNAPSHOTS_INPUT,
      tool: {
        name: "ops-exchanges-snapshot-events",
        description:
          "What the events of one exchange carried, oldest first: tool inputs and outputs, and the model's text. Empty when none is stored.",
      },
    },
    readStore(
      reader,
      (store, { id, contextId, limit, after }): OpsEventSnapshotPage => {
        const page = store.eventSnapshots({
          exchangeId: id,
          ...(contextId !== undefined ? { contextId } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(after !== undefined ? { cursor: after } : {}),
        });
        return {
          items: page.items.map((item) => ({
            ...item,
            snapshot: parsed(item.snapshot),
          })),
          ...(page.next !== undefined ? { nextCursor: page.next } : {}),
        };
      },
    ),
  );
  opsRoute(
    c,
    {
      id: "routecraft.ops.events.history",
      tier: "events",
      scope: "ops:events:read",
      path: "/events/history",
      input: EVENT_HISTORY_INPUT,
      tool: {
        name: "ops-events-history",
        description:
          "Stored events, newest first, filtered by exchange, journey, name or time, a page at a time; afterId polls for new ones. Payloads are left out.",
      },
    },
    readStore(reader, eventHistory),
  );
  opsRoute(
    c,
    {
      id: "routecraft.ops.metrics",
      tier: "introspection",
      scope: "ops:metrics:read",
      path: "/metrics",
      input: METRICS_INPUT,
      tool: {
        name: "ops-metrics",
        description:
          "Store-wide exchange counts and error rate, with average and p90/p95/p99 durations over a recent window.",
      },
    },
    readStore(reader, (store, { windowSeconds }): TelemetryMetrics =>
      store.metrics(windowSeconds),
    ),
  );
  opsRoute(
    c,
    {
      id: "routecraft.ops.metrics.routes",
      tier: "introspection",
      scope: "ops:metrics:read",
      path: "/metrics/routes",
      input: METRICS_INPUT,
      tool: {
        name: "ops-metrics-routes",
        description:
          "Every route the store has seen with its exchange counts by outcome and its average duration over a recent window.",
      },
    },
    readStore(
      reader,
      (store, { windowSeconds }): { items: TelemetryRouteSummary[] } => ({
        items: store.routes(windowSeconds),
      }),
    ),
  );
  opsRoute(
    c,
    {
      id: "routecraft.ops.metrics.traffic",
      tier: "introspection",
      scope: "ops:metrics:read",
      path: "/metrics/traffic",
      input: TRAFFIC_INPUT,
      tool: {
        name: "ops-metrics-traffic",
        description:
          "Exchange counts in fixed buckets ending now, oldest first, with the failures in that window, for all routes or one.",
      },
    },
    readStore(
      reader,
      (store, { buckets, bucketSeconds, route }): TelemetryTraffic =>
        store.traffic({
          ...(buckets !== undefined ? { buckets } : {}),
          ...(bucketSeconds !== undefined ? { bucketSeconds } : {}),
          ...(route !== undefined ? { routeId: route } : {}),
        }),
    ),
  );
  opsRoute(
    c,
    {
      id: "routecraft.ops.usage",
      tier: "introspection",
      scope: "ops:usage:read",
      path: "/usage",
      input: USAGE_INPUT,
      tool: {
        name: "ops-usage",
        description:
          "Agent runs, and model calls with their tokens (input, output, cache read, cache write) and reported cost, per hour or day bucket, optionally kept apart by agent, model, route or caller.",
      },
    },
    readStore(reader, modelUsage),
  );
}
