import { OPS } from "../plugins/ops/store.ts";
import { registerTelemetryRoutes } from "./ops-routes.ts";
import { parseDuration } from "../shared/duration.ts";
import { rejectStaleOptions } from "../shared/stale-options.ts";
import {
  context as otelContext,
  trace,
  type Context as OtelContext,
  type Tracer,
  type Span,
  SpanStatusCode,
} from "@opentelemetry/api";
import { routeTags } from "../kernel/hooks.ts";
import { TRACE_SPANS, parseTraceparent } from "../trace-context.ts";
import type { ApplicationKey } from "../kernel/application.ts";
import {
  definePlugin,
  type Plugin,
  type PluginContext,
  type RouteDefinitionView,
} from "../kernel/plugin.ts";
import { safeStringify } from "../shared/safe-json.ts";
import type { EventName, EventHandler, ExchangeSnapshot } from "../types.ts";
import type {
  TelemetryExclude,
  TelemetryOptions,
  TelemetryLogOptions,
  TelemetryRetention,
  TelemetrySnapshotOptions,
  TelemetrySqliteOptions,
} from "./types.ts";
import { LOG_SINK } from "../log-tap.ts";
import type { ImmediateSubscription } from "../event-bus.ts";
import { SORT_KEY, type Sorted, type Stamp } from "../order.ts";
import {
  isThreshold,
  THRESHOLDS,
  type Logger,
  type LogThreshold,
  assertRedactPaths,
} from "../logger.ts";
import {
  LogStoreSink,
  lineSerializer,
  TELEMETRY_PLUGIN_ID,
} from "./log-sink.ts";
import { SqliteLogWriter } from "./sqlite-log-writer.ts";
import { rcError } from "../error.ts";
import {
  openTelemetryReader,
  queriesOf,
  TELEMETRY,
  type TelemetryReader,
} from "./reader.ts";
import type { TelemetryExchangeStatus } from "./exchange-types.ts";
import {
  DEFAULT_TELEMETRY_DB_PATH,
  type RetentionMs,
  SqliteConnection,
} from "./sqlite-connection.ts";
import { resolveDatabasePath } from "../shared/sqlite/database.ts";
import {
  SqliteSpanProcessor,
  ATTR,
  SPAN_KIND,
  type ExchangeCaller,
} from "./sqlite-processor.ts";
import type { PrincipalRef } from "../kernel/continuation/types.ts";
import { rcCodeOf } from "../brand.ts";
import { LRUCache } from "lru-cache";
import {
  type BufferedEvent,
  SqliteEventWriter,
} from "./sqlite-event-writer.ts";
import { SqliteRollupWriter } from "./sqlite-rollup-writer.ts";
import { SqliteWriteQueue } from "./sqlite-write-queue.ts";
import { METER, MeterRecorder, type Counter, type Histogram } from "./meter.ts";
import { QUIET_TAGS } from "../plugins/ops/tag.ts";
import { version as TRACER_VERSION } from "../../package.json";

/**
 * Default number of rows written in one transaction.
 */
const DEFAULT_BATCH_SIZE = 500;

/**
 * Default flush interval in milliseconds.
 */
const DEFAULT_FLUSH_INTERVAL_MS = 1000;

/**
 * Events that store what is held at once: a park, and how it settled. The
 * deferral itself is durable, so a crash that lost these rows would leave a
 * history that contradicts it: a parked run nobody sees, or a settled one that
 * reads as waiting for good.
 */
const PARK_EVENTS: ReadonlySet<string> = new Set([
  "route:exchange:deferred",
  "route:exchange:resumed",
  "route:exchange:expired",
  "route:exchange:denied",
]);

/** Default ages per kind of row: what a console's history window needs. */
const DEFAULT_RETENTION = {
  exchanges: "30d",
  events: "30d",
  snapshots: "7d",
  rollups: "400d",
  logs: "14d",
} as const satisfies Required<Omit<TelemetryRetention, "eventSnapshots">>;

/**
 * Default maximum snapshot body size in bytes.
 */
const DEFAULT_MAX_SNAPSHOT_BYTES = 65_536;

/** The options every application of one descriptor shares, resolved once. */
interface TelemetrySettings {
  readonly batchSize: number;
  readonly flushIntervalMs: number;
  readonly captureSnapshots: boolean;
  /** Set by the object form alone: whose payloads are left out. */
  readonly snapshotExclude: TelemetryExclude | undefined;
  readonly modelText: boolean;
  readonly maxSnapshotBytes: number;
  readonly retention: RetentionMs;
  readonly logs: {
    readonly level: LogThreshold;
    /** Undefined when the option is absent: no paths were considered. */
    readonly redact: readonly string[] | undefined;
  };
}

/**
 * Removed row-count caps, named so an old config fails at build instead of
 * silently keeping every row until the default age.
 */
const REMOVED_SQLITE_OPTIONS = {
  maxExchanges:
    'telemetry keeps rows by age now; set sqlite.retention.exchanges (for example "30d").',
  maxEvents:
    'telemetry keeps rows by age now; set sqlite.retention.events (for example "30d").',
};

/**
 * @throws RC5003 on a pre-0.7 `Ms`-suffixed name, a removed row cap, a
 *   duration that does not parse, or retention ages that cannot hold
 */
function resolveSettings(options: TelemetryOptions): TelemetrySettings {
  rejectStaleOptions(
    options.sqlite,
    "telemetry.sqlite",
    REMOVED_SQLITE_OPTIONS,
  );
  const sqlite = options.sqlite ?? {};
  const batchSize = Math.trunc(sqlite.eventBatchSize ?? DEFAULT_BATCH_SIZE);
  const flushIntervalMs = Math.trunc(
    sqlite.eventFlushInterval === undefined
      ? DEFAULT_FLUSH_INTERVAL_MS
      : parseDuration(
          sqlite.eventFlushInterval,
          "telemetry.sqlite.eventFlushInterval",
        ),
  );
  return {
    batchSize: batchSize > 0 ? batchSize : DEFAULT_BATCH_SIZE,
    flushIntervalMs:
      flushIntervalMs > 0 ? flushIntervalMs : DEFAULT_FLUSH_INTERVAL_MS,
    ...resolveCapture(sqlite.captureSnapshots),
    maxSnapshotBytes: Math.trunc(
      sqlite.maxSnapshotBytes ?? DEFAULT_MAX_SNAPSHOT_BYTES,
    ),
    retention: resolveRetention(
      sqlite.retention,
      isCaptureObject(sqlite.captureSnapshots),
    ),
    logs: resolveLogs(sqlite.logs),
  };
}

type CaptureOption = TelemetrySqliteOptions["captureSnapshots"];

function isCaptureObject(
  option: CaptureOption,
): option is TelemetrySnapshotOptions {
  return typeof option === "object" && option !== null;
}

/** @throws RC5003 on an option the object form does not have, which would otherwise store more than was asked for */
function resolveCapture(
  option: CaptureOption,
): Pick<
  TelemetrySettings,
  "captureSnapshots" | "snapshotExclude" | "modelText"
> {
  if (!isCaptureObject(option)) {
    return {
      captureSnapshots: option === true,
      snapshotExclude: undefined,
      modelText: false,
    };
  }
  const { exclude, modelText, ...unknown } = option;
  const facts = ["visibility", "plugins", "tags"];
  const stray =
    Object.keys(unknown)[0] ??
    Object.keys(exclude ?? {}).find((key) => !facts.includes(key));
  if (stray !== undefined) {
    throw rcError("RC5003", undefined, {
      message: `telemetry.sqlite.captureSnapshots has no option "${stray}"; it takes "modelText" and "exclude", and "exclude" takes "visibility", "plugins" and "tags".`,
    });
  }
  return {
    captureSnapshots: true,
    snapshotExclude: withOpsDefault(exclude),
    modelText: modelText === true,
  };
}

/** @throws RC5003 on a level that is none, or a redaction path that is not valid */
function resolveLogs(
  options: TelemetryLogOptions = {},
): TelemetrySettings["logs"] {
  const { level = "info", redact } = options;
  if (!isThreshold(level)) {
    throw rcError("RC5003", undefined, {
      message: `telemetry.sqlite.logs.level must be one of ${THRESHOLDS.join(", ")}; got ${JSON.stringify(level)}.`,
    });
  }
  if (redact !== undefined) {
    if (!Array.isArray(redact)) {
      throw rcError("RC5003", undefined, {
        message: "telemetry.sqlite.logs.redact must be a list of paths.",
      });
    }
    assertRedactPaths(redact, "telemetry.sqlite.logs.redact");
  }
  return { level, redact };
}

/**
 * Ages in milliseconds, `0` for a kind kept for good. An unset events or
 * snapshots age never outlives the exchanges age: it shrinks to match. Event
 * payloads relate to `events` the same way.
 *
 * @param agedPayloads - Whether an unset `eventSnapshots` still has an age
 * @throws RC5003 when an age does not parse, or an explicit age outlives the
 *   rows it hangs on: removing an exchange removes its events and snapshot
 *   with it, so a longer age could never hold
 */
function resolveRetention(
  retention: TelemetryRetention = {},
  agedPayloads = false,
): RetentionMs {
  const age = (kind: keyof typeof DEFAULT_RETENTION): number => {
    const value = retention[kind] ?? DEFAULT_RETENTION[kind];
    return value === false
      ? 0
      : parseDuration(value, `telemetry.sqlite.retention.${kind}`);
  };
  const exchanges = age("exchanges");
  const within = (kind: "events" | "snapshots"): number => {
    const value = age(kind);
    if (exchanges === 0 || (value !== 0 && value <= exchanges)) return value;
    if (retention[kind] === undefined) return exchanges;
    throw rcError("RC5003", undefined, {
      message: `telemetry.sqlite.retention.${kind} (${String(retention[kind])}) outlives retention.exchanges. Removing an exchange removes its ${kind} with it, so they cannot be kept longer; shorten ${kind} or lengthen exchanges.`,
    });
  };
  const events = within("events");
  const snapshots = within("snapshots");
  const payloads = (): number => {
    const value = retention.eventSnapshots;
    if (value === undefined) {
      const ages = agedPayloads ? [snapshots, events].filter(Boolean) : [];
      return ages.length > 0 ? Math.min(...ages) : 0;
    }
    const ms =
      value === false
        ? 0
        : parseDuration(value, "telemetry.sqlite.retention.eventSnapshots");
    if (events === 0 || (ms !== 0 && ms <= events)) return ms;
    throw rcError("RC5003", undefined, {
      message: `telemetry.sqlite.retention.eventSnapshots (${String(value)}) outlives retention.events. Removing an event removes what it carried, so that cannot be kept longer; shorten eventSnapshots or lengthen events.`,
    });
  };
  return {
    exchanges,
    events,
    snapshots,
    eventSnapshots: payloads(),
    rollups: age("rollups"),
    logs: age("logs"),
  };
}

/**
 * One application's telemetry: its SQLite handles, its tracer and the spans
 * it has open. The descriptor holds one per application it is bound in.
 *
 * Fan-out architecture:
 * - SQLite path: `SqliteSpanProcessor` (routes/exchanges) + `SqliteEventWriter` (events)
 * - External path: user's `TracerProvider` creates real OTel spans
 *
 * Both paths receive identical data.
 */
class TelemetryRun {
  private readonly options: TelemetryOptions;
  private readonly batchSize: number;
  private readonly flushIntervalMs: number;
  private readonly captureSnapshots: boolean;
  private readonly snapshotExclude: TelemetryExclude | undefined;
  private readonly modelText: boolean;
  private readonly maxSnapshotBytes: number;
  private readonly retention: RetentionMs;
  private readonly logs: TelemetrySettings["logs"];
  private readonly exclude: TelemetryExclude | undefined;

  private connection: SqliteConnection | undefined;
  private spanProcessor: SqliteSpanProcessor | undefined;
  private eventWriter: SqliteEventWriter | undefined;
  /** Holds the rows of the two above until they are written together. */
  private rows: SqliteWriteQueue | undefined;
  private logWriter: SqliteLogWriter | undefined;
  private rollupWriter: SqliteRollupWriter | undefined;
  private meter: MeterRecorder | undefined;
  /** The exchange instruments, while the store is open. */
  private exchangeMeter:
    { readonly count: Counter; readonly duration: Histogram } | undefined;
  private tracer: Tracer | undefined;
  private unsubscribers: Array<() => void> = [];
  private reader: TelemetryReader | undefined;
  private routes: PluginContext["routes"] | undefined;
  // Whether the SQLite sink leaves a route's exchanges out, by route id
  private excludedRoutes = new Map<string, boolean>();
  // The same for a route's payloads
  private excludedPayloads = new Map<string, boolean>();
  // Recent exchanges of excluded routes, for events that carry only the
  // exchange id (context:error)
  private excludedExchanges = new Set<string>();
  // Steps and attempts of live exchanges, by `${exchangeId}:${contextId}`,
  // so a failure can name where it stopped
  /**
   * Bounded because an exchange whose terminal event never arrives (a
   * crash, a resume in another process) would otherwise hold its entry
   * for good.
   */
  private progress = new LRUCache<string, ExchangeProgress>({
    max: PROGRESS_HELD,
  });

  // Track active spans for route lifecycle (long-lived)
  private routeSpans = new Map<string, Span>();
  // Track active spans for exchange lifecycle
  private exchangeSpans = new Map<string, Span>();
  // The same live exchange spans by exchange id alone, for outbound calls
  // (exchange ids are UUIDs, so they never collide across contexts)
  private liveSpans = new Map<string, Span>();

  /**
   * Deferrals resumed before their own `route:exchange:deferred`: the token
   * works while the park's notify hook still settles. The resumed run reuses
   * the exchange id, so that late event must not end the new run's span.
   */
  private resumedBeforeDeferred = new Set<string>();

  constructor(options: TelemetryOptions, settings: TelemetrySettings) {
    this.options = options;
    this.batchSize = settings.batchSize;
    this.flushIntervalMs = settings.flushIntervalMs;
    this.captureSnapshots = settings.captureSnapshots;
    this.snapshotExclude = settings.snapshotExclude;
    this.modelText = settings.modelText;
    this.maxSnapshotBytes = settings.maxSnapshotBytes;
    this.retention = settings.retention;
    this.logs = settings.logs;
    this.exclude = withOpsDefault(options.sqlite?.exclude);
  }

  async bind(ctx: PluginContext): Promise<void> {
    this.routes = ctx.routes;
    // -- SQLite path --
    if (!this.options.disableSqlite) {
      const sqlite = this.options.sqlite ?? {};
      const conn = await SqliteConnection.open(
        {
          ...(sqlite.dbPath !== undefined ? { dbPath: sqlite.dbPath } : {}),
          retention: this.retention,
        },
        ctx.logger,
      );
      if (conn) {
        this.connection = conn;
        const rows = new SqliteWriteQueue(
          conn,
          this.batchSize,
          this.flushIntervalMs,
        );
        this.rows = rows;
        this.spanProcessor = new SqliteSpanProcessor(conn, rows);
        this.eventWriter = new SqliteEventWriter(conn, rows);
        this.reader = await openReadOnly(conn, sqlite.dbPath, ctx.logger);
        const recorder = new MeterRecorder(ctx.logger);
        this.meter = recorder;
        this.rollupWriter = new SqliteRollupWriter(
          conn,
          recorder,
          this.flushIntervalMs,
        );
        this.exchangeMeter = {
          count: recorder.counter("routecraft.exchanges"),
          duration: recorder.histogram("routecraft.exchange.duration"),
        };
      } else {
        ctx.logger.warn(
          {},
          "Telemetry SQLite backend requires Bun. Disabled under this runtime. " +
            "Pass `telemetryPlugin({ tracerProvider })` to export traces via OTLP, or " +
            "`telemetryPlugin({ disableSqlite: true })` to silence this warning.",
        );
      }
    }

    // -- External OTel path --
    if (this.options.tracerProvider) {
      this.tracer = this.options.tracerProvider.getTracer(
        "routecraft",
        TRACER_VERSION,
      );
    } else if (trace.getTracerProvider() !== undefined) {
      // Use globally registered provider if no explicit one given
      // (no-op if no SDK installed)
      this.tracer = trace.getTracer("routecraft", TRACER_VERSION);
    }

    const queries = this.reader
      ? queriesOf(this.reader, () => this.rows?.flushForRead())
      : undefined;
    ctx.provide(TELEMETRY, { reader: queries });
    ctx.provide(
      METER,
      this.meter ?? new MeterRecorder(ctx.logger, { keep: false }),
    );
    registerTelemetryRoutes(ctx, () => (this.reader ? queries : undefined));

    // Outbound calls name the live exchange span in their traceparent.
    ctx.provide(TRACE_SPANS, {
      spanOf: (exchangeId) => this.liveSpans.get(exchangeId)?.spanContext(),
    });

    ctx.provide(LOG_SINK, {
      open: (redact, stamp) => this.openLogSink(ctx, redact, stamp),
    });

    // -- Subscribe to events --
    this.subscribeAll(ctx);
    this.subscribeRouteLifecycle(ctx);
    this.subscribeExchangeLifecycle(ctx);
    this.subscribeContinuations(ctx);
    this.subscribeProgress(ctx);
  }

  async stop(): Promise<void> {
    for (const unsub of this.unsubscribers) {
      unsub();
    }
    this.unsubscribers = [];
    this.liveSpans.clear();
    this.resumedBeforeDeferred.clear();

    // End any lingering route spans
    for (const span of this.routeSpans.values()) {
      span.end();
    }
    this.routeSpans.clear();

    // End any lingering exchange spans
    for (const span of this.exchangeSpans.values()) {
      span.end();
    }
    this.exchangeSpans.clear();

    this.rows?.close();
    this.rows = undefined;
    this.eventWriter = undefined;
    this.spanProcessor = undefined;
    // Before the rollups, which hold the count of lines this last write drops.
    this.logWriter?.close();
    this.logWriter = undefined;
    this.rollupWriter?.close();
    this.rollupWriter = undefined;
    this.exchangeMeter = undefined;
    this.meter = undefined;

    this.reader?.close();
    this.reader = undefined;
    this.progress.clear();
    this.excludedRoutes.clear();
    this.excludedExchanges.clear();

    if (this.connection) {
      this.connection.close();
      this.connection = undefined;
    }
  }

  /** The SQLite sink for an exchange event, unless its route is excluded. */
  private sinkFor(payload: {
    details: unknown;
  }): SqliteSpanProcessor | undefined {
    const routeId = (payload.details as { routeId?: unknown }).routeId;
    return this.isExcluded(routeId) ? undefined : this.spanProcessor;
  }

  /**
   * Counts an exchange that ended, and its duration when it ran to an end,
   * unless its route is excluded. A resumed run counts when it ends, not
   * when it resumes.
   */
  private measureEnd(
    payload: { details: { routeId: string } },
    status: Extract<
      TelemetryExchangeStatus,
      "completed" | "failed" | "refused" | "dropped" | "expired" | "denied"
    >,
    duration?: number,
    errorCode?: string,
  ): void {
    if (this.exchangeMeter === undefined || !this.sinkFor(payload)) return;
    const route = payload.details.routeId;
    this.exchangeMeter.count.add(1, {
      route,
      status,
      ...(errorCode !== undefined ? { error_code: errorCode } : {}),
    });
    if (duration !== undefined) {
      this.exchangeMeter.duration.record(duration, { route, status });
    }
  }

  /**
   * Whether the sink leaves this route's exchanges out. Read from the
   * route itself on first sight, so a route a plugin registered before this
   * one bound is judged the same as any other.
   */
  private isExcluded(routeId: unknown): boolean {
    if (!this.exclude) return false;
    return this.judge(this.exclude, this.excludedRoutes, routeId) === true;
  }

  /**
   * Whether an event's payload may be stored. Under the object form of
   * `captureSnapshots` an event that names no route, or one that is not
   * registered, keeps none: nothing says its payload is allowed.
   */
  private storesPayload(details: unknown): boolean {
    if (!this.captureSnapshots) return false;
    if (!this.snapshotExclude) return true;
    const routeId = (details as { routeId?: unknown } | null)?.routeId;
    return (
      this.judge(this.snapshotExclude, this.excludedPayloads, routeId) === false
    );
  }

  /** Whether `exclude` matches a route, remembered in `known`; undefined for a route nobody registered. */
  private judge(
    exclude: TelemetryExclude,
    known: Map<string, boolean>,
    routeId: unknown,
  ): boolean | undefined {
    if (typeof routeId !== "string") return undefined;
    let excluded = known.get(routeId);
    if (excluded === undefined) {
      const definition = this.routes?.get(routeId)?.definition;
      // Not remembered: a line can name a route that is registered later.
      if (definition === undefined) return undefined;
      excluded = excludes(exclude, definition);
      known.set(routeId, excluded);
    }
    return excluded;
  }

  /**
   * The exchange copy to store, or undefined when its route's payloads are
   * left out. Reading the copy is what makes it, so the route comes first.
   */
  private exchangeCopy(details: {
    readonly _snapshot?: { readonly exchange: ExchangeSnapshot };
  }): ExchangeSnapshot | undefined {
    return this.storesPayload(details)
      ? details._snapshot?.exchange
      : undefined;
  }

  /**
   * Whether an exchange's event belongs to an excluded route. Some events
   * carry the exchange id alone, and `context:error` can follow the
   * terminal event, so the verdict is remembered past the exchange's end in
   * a set bounded to the most recent {@link EXCLUDED_EXCHANGES_HELD}.
   */
  private excludesExchange(
    exchangeId: string,
    details: { readonly routeId?: unknown } | null,
  ): boolean {
    if (!this.exclude) return false;
    if (this.excludedExchanges.has(exchangeId)) return true;
    if (!this.isExcluded(details?.routeId)) return false;
    this.excludedExchanges.add(exchangeId);
    if (this.excludedExchanges.size > EXCLUDED_EXCHANGES_HELD) {
      const oldest = this.excludedExchanges.values().next().value;
      if (oldest !== undefined) this.excludedExchanges.delete(oldest);
    }
    return true;
  }

  // -- Log lines (logs table) --

  /** The logger that stores the context's lines, or undefined when none are. */
  private openLogSink(
    ctx: PluginContext,
    loggerRedact: readonly string[] | undefined,
    stamp: () => Stamp,
  ): Logger | undefined {
    const { level, redact } = this.logs;
    const { connection, meter } = this;
    if (level === "silent" || !connection || !meter) return undefined;
    if (loggerRedact === undefined && redact === undefined) {
      ctx.logger.warn(
        {},
        "Log lines are stored with only the default redaction: the paths your own logger redacts cannot be read. " +
          "Repeat them in telemetry.sqlite.logs.redact, or set it to [] when there are none.",
      );
    }
    const dropped = meter.counter("routecraft.logs.dropped");
    const writer = new SqliteLogWriter(
      connection,
      dropped,
      this.batchSize,
      this.flushIntervalMs,
    );
    this.logWriter = writer;
    return new LogStoreSink(
      {
        writer,
        dropped,
        isRouteExcluded: (routeId) => this.isExcluded(routeId),
        isExchangeExcluded: (id) => this.excludedExchanges.has(id),
        spanOf: (id) => this.liveSpans.get(id)?.spanContext(),
      },
      lineSerializer(
        level,
        [...(loggerRedact ?? []), ...(redact ?? [])],
        stamp,
      ),
    );
  }

  // -- Raw event log (events table) --

  private subscribeAll(ctx: PluginContext): void {
    this.unsubscribers.push(
      ctx.observe(
        "*",
        ((
          payload: {
            ts: string;
            contextId: string;
            details: unknown;
            _event?: string;
          } & Sorted,
        ) => {
          if (!this.eventWriter) return;
          const d = payload.details as Record<string, unknown> | null;
          const exchangeId =
            d && typeof d["exchangeId"] === "string"
              ? d["exchangeId"]
              : undefined;
          if (exchangeId && this.excludesExchange(exchangeId, d)) return;
          // A refusal is kept whatever the route: it is the security record.
          if (
            payload._event === "auth:success" &&
            this.isExcluded(d?.["routeId"])
          ) {
            return;
          }
          const corrId =
            d && typeof d["correlationId"] === "string"
              ? d["correlationId"]
              : undefined;
          const causeId =
            d && typeof d["causationId"] === "string"
              ? d["causationId"]
              : undefined;
          const event: BufferedEvent = {
            timestamp: payload.ts,
            ...(payload[SORT_KEY] !== undefined
              ? { sortKey: payload[SORT_KEY] }
              : {}),
            contextId: payload.contextId,
            eventName: payload._event ?? extractEventName(payload),
            // The subscription is made without snapshots when capture is off;
            // this is the second layer.
            details: safeStringify(
              withModelText(
                withoutExchangeCopy(payload.details),
                this.modelText ? this.maxSnapshotBytes : undefined,
              ),
              { dropSnapshot: !this.storesPayload(payload.details) },
            ),
          };
          if (exchangeId) event.exchangeId = exchangeId;
          if (corrId) event.correlationId = corrId;
          if (causeId) event.causationId = causeId;
          this.eventWriter.write(event);
          if (PARK_EVENTS.has(event.eventName)) this.rows?.flush();
        }) as EventHandler<EventName>,
        { snapshots: this.captureSnapshots },
      ),
    );
  }

  // -- Route lifecycle (spans) --

  private subscribeRouteLifecycle(ctx: PluginContext): void {
    // Route registered
    this.unsubscribers.push(
      ctx.observe("route:registered", ((payload: {
        ts: string;
        contextId: string;
        details: { route: { definition: { id: string } } };
      }) => {
        const routeId = payload.details.route.definition.id;
        const key = `${routeId}:${payload.contextId}`;

        // SQLite
        this.spanProcessor?.writeRoute(routeId, payload.contextId, payload.ts);

        // OTel
        if (this.tracer) {
          const span = this.tracer.startSpan(`route:${routeId}`, {
            attributes: {
              [ATTR.SPAN_KIND]: SPAN_KIND.ROUTE,
              [ATTR.ROUTE_ID]: routeId,
              [ATTR.CONTEXT_ID]: payload.contextId,
            },
          });
          // A route registered again in the same context replaces its span.
          this.routeSpans.get(key)?.end();
          this.routeSpans.set(key, span);
        }
      }) as EventHandler<EventName>),
    );

    // Route started
    this.unsubscribers.push(
      ctx.observe("route:started", ((payload: {
        ts: string;
        contextId: string;
        details: { route: { definition: { id: string } } };
      }) => {
        const routeId = payload.details.route.definition.id;

        // SQLite
        this.spanProcessor?.updateRouteStatus(
          routeId,
          payload.contextId,
          "started",
        );

        // OTel: add event to existing span
        const key = `${routeId}:${payload.contextId}`;
        const span = this.routeSpans.get(key);
        span?.addEvent("started");
      }) as EventHandler<EventName>),
    );

    // Route stopped
    this.unsubscribers.push(
      ctx.observe("route:stopped", ((payload: {
        ts: string;
        contextId: string;
        details: { route: { definition: { id: string } } };
      }) => {
        const routeId = payload.details.route.definition.id;

        // SQLite
        this.spanProcessor?.updateRouteStatus(
          routeId,
          payload.contextId,
          "stopped",
        );

        // OTel: end the route span
        const key = `${routeId}:${payload.contextId}`;
        const span = this.routeSpans.get(key);
        if (span) {
          span.addEvent("stopped");
          span.end();
          this.routeSpans.delete(key);
        }
      }) as EventHandler<EventName>),
    );
  }

  /**
   * Serialize and persist an exchange snapshot when capture is enabled.
   */
  private captureExchangeSnapshot(
    exchange: ExchangeSnapshot,
    contextId: string,
    capturedAt: string,
  ): void {
    if (!this.captureSnapshots || !this.spanProcessor) return;

    const headers = safeStringify(exchange.headers);
    let body = safeStringify(exchange.body);
    let truncated = false;

    if (body.length > this.maxSnapshotBytes) {
      body = body.slice(0, this.maxSnapshotBytes);
      truncated = true;
    }

    this.spanProcessor.writeSnapshot(
      exchange.id,
      contextId,
      headers,
      body,
      truncated,
      capturedAt,
    );
  }

  /**
   * Judge whether each exchange is excluded, and start its span. Told at
   * once: the exchange can log, or call out, before an event emitted from a
   * handler has had its turn.
   */
  private observeStarts(ctx: PluginContext): () => void {
    const immediate: ImmediateSubscription = { immediate: true };
    return ctx.observe(
      "route:exchange:started",
      ({ contextId, details }) => {
        const {
          routeId,
          exchangeId,
          correlationId,
          causationId,
          remoteParent,
        } = details;
        this.excludesExchange(exchangeId, details);
        if (!this.tracer) return;
        const span = this.tracer.startSpan(
          `exchange:${exchangeId}`,
          {
            attributes: {
              [ATTR.SPAN_KIND]: SPAN_KIND.EXCHANGE,
              [ATTR.ROUTE_ID]: routeId,
              [ATTR.EXCHANGE_ID]: exchangeId,
              [ATTR.CORRELATION_ID]: correlationId,
              ...(causationId !== undefined
                ? { [ATTR.CAUSATION_ID]: causationId }
                : {}),
              [ATTR.CONTEXT_ID]: contextId,
            },
          },
          this.parentOf(contextId, causationId, remoteParent),
        );
        this.exchangeSpans.set(`${exchangeId}:${contextId}`, span);
        this.liveSpans.set(exchangeId, span);
      },
      immediate,
    );
  }

  /**
   * The parent of an exchange span: the causing exchange's span while it is
   * live in this process, else the remote span a door adopted for this
   * exchange (`remoteParent` on `route:exchange:started`), else none, which
   * makes it a root (a continuation resumed days later is one, linked to its
   * cause by the causation attribute).
   */
  private parentOf(
    contextId: string,
    causationId: string | undefined,
    remoteParent: string | undefined,
  ): OtelContext | undefined {
    if (causationId !== undefined) {
      const causing = this.exchangeSpans.get(`${causationId}:${contextId}`);
      if (causing) return trace.setSpan(otelContext.active(), causing);
    }
    const remote =
      remoteParent === undefined ? undefined : parseTraceparent(remoteParent);
    if (remote === undefined) return undefined;
    return trace.setSpanContext(otelContext.active(), {
      ...remote,
      isRemote: true,
    });
  }

  // -- Continuations (exchange rows) --

  private subscribeContinuations(ctx: PluginContext): void {
    this.unsubscribers.push(
      ctx.observe("route:exchange:deferred", ((payload: {
        ts: string;
        contextId: string;
        details: {
          routeId: string;
          exchangeId: string;
          deferralId: string;
          principal?: PrincipalRef;
          tags?: readonly string[];
        };
      }) => {
        const { exchangeId, deferralId, principal, tags } = payload.details;
        this.sinkFor(payload)?.deferExchange(
          exchangeId,
          payload.contextId,
          payload.ts,
          deferralId,
          callerOf(principal),
          tags,
        );

        if (this.resumedBeforeDeferred.delete(deferralId)) return;
        this.endParkedSpan(exchangeId, payload.contextId, deferralId);
      }) as EventHandler<EventName>),
    );
    for (const outcome of ["resumed", "expired", "denied"] as const) {
      this.unsubscribers.push(
        ctx.observe(`route:exchange:${outcome}`, ((payload: {
          ts: string;
          contextId: string;
          details: {
            routeId: string;
            exchangeId: string;
            correlationId: string;
            deferralId: string;
            reason?: string;
          };
        }) => {
          if (outcome !== "resumed") {
            this.measureEnd(payload, outcome);
            this.recordUnresumed(payload, outcome);
          } else if (
            this.endParkedSpan(
              payload.details.exchangeId,
              payload.contextId,
              payload.details.deferralId,
            )
          ) {
            this.resumedBeforeDeferred.add(payload.details.deferralId);
          }
          this.sinkFor(payload)?.settleDeferral(
            payload.details.deferralId,
            outcome,
            payload.ts,
            payload.details.reason,
          );
        }) as EventHandler<EventName>),
      );
    }
  }

  /** Ends the span of a run that parked. Answers whether one was still open. */
  private endParkedSpan(
    exchangeId: string,
    contextId: string,
    deferralId: string,
  ): boolean {
    const key = `${exchangeId}:${contextId}`;
    const span = this.exchangeSpans.get(key);
    if (!span) return false;
    span.setAttribute(ATTR.DEFERRAL_ID, deferralId);
    span.end();
    this.exchangeSpans.delete(key);
    this.liveSpans.delete(exchangeId);
    return true;
  }

  /**
   * A span for a deferral nobody can resume any more. The parked run's own
   * span ended when it parked, possibly in another process, so the outcome
   * gets a span of its own that names the exchange and the journey.
   */
  private recordUnresumed(
    payload: {
      contextId: string;
      details: {
        routeId: string;
        exchangeId: string;
        correlationId: string;
        deferralId: string;
        reason?: string;
      };
    },
    outcome: "expired" | "denied",
  ): void {
    const { routeId, exchangeId, correlationId, deferralId, reason } =
      payload.details;
    this.tracer
      ?.startSpan(`deferral:${outcome}`, {
        attributes: {
          [ATTR.SPAN_KIND]: SPAN_KIND.DEFERRAL,
          [ATTR.ROUTE_ID]: routeId,
          [ATTR.CONTEXT_ID]: payload.contextId,
          [ATTR.EXCHANGE_ID]: exchangeId,
          [ATTR.CORRELATION_ID]: correlationId,
          [ATTR.DEFERRAL_ID]: deferralId,
          [ATTR.DEFERRAL_OUTCOME]: outcome,
          ...(reason !== undefined ? { [ATTR.DEFERRAL_REASON]: reason } : {}),
        },
      })
      .end();
  }

  /**
   * Counts the steps each live exchange starts and the attempts its retries
   * make. A route-scope retry runs the pipeline again from its first step,
   * so it restarts the count.
   */
  private subscribeProgress(ctx: PluginContext): void {
    if (!this.spanProcessor) return;
    const progressOf = (
      contextId: string,
      details: { exchangeId?: string },
    ): ExchangeProgress | undefined => {
      if (details.exchangeId === undefined) return undefined;
      const key = `${details.exchangeId}:${contextId}`;
      let entry = this.progress.get(key);
      if (entry === undefined) {
        entry = { steps: 0, routeAttempt: 1 };
        this.progress.set(key, entry);
      }
      return entry;
    };
    type Scoped = { contextId: string; details: { exchangeId?: string } };
    this.unsubscribers.push(
      ctx.observe("route:step:started", ((payload: Scoped) => {
        const entry = progressOf(payload.contextId, payload.details);
        if (!entry) return;
        if (entry.nextRouteAttempt !== undefined) {
          entry.routeAttempt = entry.nextRouteAttempt;
          entry.steps = 0;
          delete entry.nextRouteAttempt;
          delete entry.failedStep;
          delete entry.failedAttempt;
        }
        entry.steps += 1;
        delete entry.stepAttempt;
      }) as EventHandler<EventName>),
    );
    for (const name of ["route:step:failed", "route:step:error"] as const) {
      this.unsubscribers.push(
        ctx.observe(name, ((payload: Scoped) => {
          const entry = progressOf(payload.contextId, payload.details);
          if (!entry || entry.steps === 0) return;
          entry.failedStep = entry.steps - 1;
          entry.failedAttempt = entry.stepAttempt ?? entry.routeAttempt;
        }) as EventHandler<EventName>),
      );
    }
    this.unsubscribers.push(
      ctx.observe("route:retry:attempt", ((payload: {
        contextId: string;
        details: {
          exchangeId?: string;
          scope: "route" | "step";
          attemptNumber: number;
        };
      }) => {
        const entry = progressOf(payload.contextId, payload.details);
        if (!entry) return;
        const next = payload.details.attemptNumber + 1;
        if (payload.details.scope === "route") {
          entry.nextRouteAttempt = next;
        } else {
          entry.stepAttempt = next;
        }
      }) as EventHandler<EventName>),
    );
    this.unsubscribers.push(
      ctx.observe("route:retry:stopped", ((payload: {
        contextId: string;
        details: {
          exchangeId?: string;
          attemptNumber: number;
          success: boolean;
        };
      }) => {
        if (payload.details.success) return;
        const entry = progressOf(payload.contextId, payload.details);
        if (!entry) return;
        entry.failedAttempt = payload.details.attemptNumber;
      }) as EventHandler<EventName>),
    );
  }

  // -- Exchange lifecycle (spans) --

  private subscribeExchangeLifecycle(ctx: PluginContext): void {
    // Exchange started
    this.unsubscribers.push(
      ctx.observe("route:exchange:started", ((
        payload: {
          ts: string;
          contextId: string;
          details: {
            routeId: string;
            exchangeId: string;
            correlationId: string;
            causationId?: string;
            principal?: PrincipalRef;
          };
        } & Sorted,
      ) => {
        const { routeId, exchangeId, correlationId, causationId, principal } =
          payload.details;
        this.connection?.markLive(payload.contextId);
        this.sinkFor(payload)?.writeExchange(
          exchangeId,
          routeId,
          payload.contextId,
          correlationId,
          payload.ts,
          causationId,
          callerOf(principal),
          payload[SORT_KEY],
        );
      }) as EventHandler<EventName>),
    );

    this.unsubscribers.push(this.observeStarts(ctx));

    // Exchange re-stamped by `.correlate()`: the row and the span follow it.
    this.unsubscribers.push(
      ctx.observe("route:exchange:correlated", ((payload: {
        contextId: string;
        details: {
          exchangeId: string;
          correlationId: string;
          causationId?: string;
        };
      }) => {
        const { exchangeId, correlationId, causationId } = payload.details;
        this.sinkFor(payload)?.correlateExchange(
          exchangeId,
          payload.contextId,
          correlationId,
          causationId,
        );
        const span = this.exchangeSpans.get(
          `${exchangeId}:${payload.contextId}`,
        );
        if (span) {
          span.setAttribute(ATTR.CORRELATION_ID, correlationId);
          if (causationId !== undefined) {
            span.setAttribute(ATTR.CAUSATION_ID, causationId);
          }
        }
      }) as EventHandler<EventName>),
    );

    // Exchange completed
    this.unsubscribers.push(
      ctx.observe(
        "route:exchange:completed",
        ((payload: {
          ts: string;
          contextId: string;
          details: {
            exchangeId: string;
            routeId: string;
            duration: number;
            principal?: PrincipalRef;
            tags?: readonly string[];
            _snapshot?: { exchange: ExchangeSnapshot };
          };
        }) => {
          const { exchangeId, duration, principal, tags } = payload.details;
          const exchange = this.exchangeCopy(payload.details);
          const key = `${exchangeId}:${payload.contextId}`;
          this.progress.delete(key);
          this.measureEnd(payload, "completed", duration);

          // SQLite
          this.sinkFor(payload)?.completeExchange(
            exchangeId,
            payload.contextId,
            payload.ts,
            duration,
            callerOf(principal),
            tags,
          );

          // Snapshot
          if (exchange && this.sinkFor(payload)) {
            this.captureExchangeSnapshot(
              exchange,
              payload.contextId,
              payload.ts,
            );
          }

          // OTel
          const span = this.exchangeSpans.get(key);
          if (span) {
            span.setAttribute(ATTR.DURATION_MS, duration);
            span.end();
            this.exchangeSpans.delete(key);
            this.liveSpans.delete(exchangeId);
          }
        }) as EventHandler<EventName>,
        { snapshots: this.captureSnapshots },
      ),
    );

    // Exchange failed, or refused its caller
    for (const status of ["failed", "refused"] as const) {
      this.unsubscribers.push(
        ctx.observe(
          `route:exchange:${status}`,
          ((payload: {
            ts: string;
            contextId: string;
            details: {
              exchangeId: string;
              duration: number;
              routeId: string;
              error: unknown;
              principal?: PrincipalRef;
              tags?: readonly string[];
              _snapshot?: { exchange: ExchangeSnapshot };
            };
          }) => {
            const { exchangeId, duration, error, principal, tags } =
              payload.details;
            const exchange = this.exchangeCopy(payload.details);
            const key = `${exchangeId}:${payload.contextId}`;
            const errorStr =
              error instanceof Error ? error.message : String(error);
            const progress = this.progress.get(key);
            this.progress.delete(key);
            const code = rcCodeOf(error);
            this.measureEnd(payload, status, duration, code);

            // SQLite
            this.sinkFor(payload)?.failExchange(
              exchangeId,
              payload.contextId,
              payload.ts,
              duration,
              {
                message: errorStr,
                ...(code !== undefined ? { code } : {}),
                ...(progress?.failedStep !== undefined
                  ? { step: progress.failedStep }
                  : {}),
                attempt: progress?.failedAttempt ?? progress?.routeAttempt ?? 1,
                refused: status === "refused",
              },
              callerOf(principal),
              tags,
            );

            // Snapshot
            if (exchange && this.sinkFor(payload)) {
              this.captureExchangeSnapshot(
                exchange,
                payload.contextId,
                payload.ts,
              );
            }

            // OTel
            const span = this.exchangeSpans.get(key);
            if (span) {
              span.setAttribute(ATTR.DURATION_MS, duration);
              span.setAttribute(ATTR.ERROR, errorStr);
              // A rejected caller is an answer, not a fault of the instance.
              if (status === "refused") span.setAttribute(ATTR.REFUSED, true);
              else {
                span.setStatus({
                  code: SpanStatusCode.ERROR,
                  message: errorStr,
                });
              }
              span.end();
              this.exchangeSpans.delete(key);
              this.liveSpans.delete(exchangeId);
            }
          }) as EventHandler<EventName>,
          { snapshots: this.captureSnapshots },
        ),
      );
    }

    // Exchange dropped
    this.unsubscribers.push(
      ctx.observe(
        "route:exchange:dropped",
        ((payload: {
          ts: string;
          contextId: string;
          details: {
            exchangeId: string;
            routeId: string;
            reason?: string;
            principal?: PrincipalRef;
            tags?: readonly string[];
            _snapshot?: { exchange: ExchangeSnapshot };
          };
        }) => {
          const { exchangeId, reason, principal, tags } = payload.details;
          const exchange = this.exchangeCopy(payload.details);
          const key = `${exchangeId}:${payload.contextId}`;
          this.progress.delete(key);
          const dropReason = reason ?? "dropped";
          this.measureEnd(payload, "dropped");

          // SQLite
          this.sinkFor(payload)?.dropExchange(
            exchangeId,
            payload.contextId,
            payload.ts,
            dropReason,
            callerOf(principal),
            tags,
          );

          // Snapshot
          if (exchange && this.sinkFor(payload)) {
            this.captureExchangeSnapshot(
              exchange,
              payload.contextId,
              payload.ts,
            );
          }

          // OTel
          const span = this.exchangeSpans.get(key);
          if (span) {
            span.setAttribute(ATTR.DROPPED, true);
            span.setAttribute(ATTR.DROP_REASON, dropReason);
            span.end();
            this.exchangeSpans.delete(key);
            this.liveSpans.delete(exchangeId);
          }
        }) as EventHandler<EventName>,
        { snapshots: this.captureSnapshots },
      ),
    );
  }
}

/**
 * Create a telemetry plugin that instruments the framework with
 * OpenTelemetry traces and persists data to SQLite for the TUI.
 *
 * When no `tracerProvider` is given and `disableSqlite` is false (default),
 * events are persisted to a local SQLite database for the TUI to read.
 *
 * The descriptor holds no state of its own: what one application opens
 * lives under that application, so one descriptor listed by two
 * applications keeps their databases, tracers and spans apart.
 *
 * @param options - TracerProvider, SQLite path, and buffer configuration
 * @returns The telemetry plugin
 *
 * @example
 * ```typescript
 * import { telemetryPlugin } from "@routecraft/routecraft";
 *
 * // Default SQLite backend
 * telemetryPlugin()
 *
 * // Export to Better Stack via OTLP
 * telemetryPlugin({ tracerProvider: myTracerProvider })
 *
 * // External only, no SQLite
 * telemetryPlugin({ tracerProvider, disableSqlite: true })
 * ```
 */
export function telemetryPlugin(options: TelemetryOptions = {}): Plugin {
  const settings = resolveSettings(options);
  const runs = new WeakMap<ApplicationKey, TelemetryRun>();
  return definePlugin({
    id: TELEMETRY_PLUGIN_ID,
    provides: [TRACE_SPANS, TELEMETRY, METER, LOG_SINK],
    optional: [OPS],
    async bind(c) {
      const run = new TelemetryRun(options, settings);
      runs.set(c.application, run);
      try {
        await run.bind(c);
      } catch (error) {
        // A plugin whose bind threw is never stopped, and the run may
        // already hold the database open.
        runs.delete(c.application);
        await run.stop().catch(() => undefined);
        throw error;
      }
    },
    async stop(c) {
      const run = runs.get(c.application);
      runs.delete(c.application);
      await run?.stop();
    },
  });
}

/**
 * Extract a meaningful event name from a wildcard payload.
 *
 * This is a best-effort fallback for events that lack the `_event` field.
 * The `_event` field (checked by the caller) is the authoritative source.
 * These heuristics infer the event name from payload shape and may
 * misclassify events with overlapping fields.
 */
function extractEventName(payload: { details: unknown }): string {
  const d = payload.details as Record<string, unknown> | null;
  if (!d) return "unknown";

  if ("route" in d && typeof d["route"] === "object" && d["route"] !== null) {
    const route = d["route"] as { definition?: { id?: string } };
    if (route.definition?.id) {
      if ("reason" in d) return "route:stopping";
      return "route:event";
    }
  }

  // Step events also carry exchangeId, so the more specific shape
  // (operation present) must be checked before the exchange shapes.
  if ("routeId" in d && "operation" in d) {
    if ("error" in d) {
      return "duration" in d ? "route:step:failed" : "route:step:error";
    }
    if ("duration" in d) return "route:step:completed";
    return "route:step:started";
  }

  if ("routeId" in d && "exchangeId" in d) {
    if ("reason" in d) return "route:exchange:dropped";
    if ("error" in d && "duration" in d) return "route:exchange:failed";
    if ("duration" in d) return "route:exchange:completed";
    return "route:exchange:started";
  }

  if ("pluginId" in d) return "plugin:event";
  if ("error" in d && !("routeId" in d)) return "context:error";

  return "context:event";
}

/**
 * An event's details without the exchange copy of its snapshot. The copy is
 * stored once, in `exchange_snapshots`, by the terminal event of the
 * exchange; every other event row keeps the rest of its snapshot.
 */
function withoutExchangeCopy(details: unknown): unknown {
  if (details === null || typeof details !== "object") return details;
  const snapshot = (details as { _snapshot?: unknown })._snapshot;
  if (snapshot === null || typeof snapshot !== "object") return details;
  if (!("exchange" in snapshot)) return details;
  const kept: Record<string, unknown> = {};
  for (const key of Object.keys(snapshot)) {
    if (key !== "exchange") {
      kept[key] = (snapshot as Record<string, unknown>)[key];
    }
  }
  return { ...details, _snapshot: kept };
}

/**
 * An event's details with the model's text cut at `limit`, or without it when
 * there is no limit because nobody asked to store it.
 */
function withModelText(details: unknown, limit: number | undefined): unknown {
  if (details === null || typeof details !== "object") return details;
  const snapshot = (details as { _snapshot?: unknown })._snapshot;
  if (snapshot === null || typeof snapshot !== "object") return details;
  if (!("modelText" in snapshot)) return details;
  const { modelText, ...others } = snapshot;
  if (limit !== undefined) {
    return {
      ...details,
      _snapshot: { ...others, modelText: cutTexts(modelText, limit) },
    };
  }
  // JSON leaves an undefined field out.
  return {
    ...details,
    _snapshot: Object.keys(others).length > 0 ? others : undefined,
  };
}

function cutTexts(texts: unknown, limit: number): unknown {
  if (texts === null || typeof texts !== "object") return texts;
  const cut = Object.entries(texts).map(([field, text]) => [
    field,
    typeof text === "string" ? text.slice(0, limit) : text,
  ]);
  const long = Object.values(texts).some(
    (text) => typeof text === "string" && text.length > limit,
  );
  return { ...Object.fromEntries(cut), ...(long && { truncated: true }) };
}

/**
 * Whether the sink leaves a route's exchanges out. A route matches when any
 * one listed fact holds for it.
 */
function excludes(
  exclude: TelemetryExclude,
  route: RouteDefinitionView,
): boolean {
  if (exclude.visibility?.includes(route.visibility ?? "public")) return true;
  const origin = route.registeredBy;
  if (origin?.kind === "plugin" && exclude.plugins !== undefined) {
    if (exclude.plugins === true || exclude.plugins.includes(origin.plugin)) {
      return true;
    }
  }
  return routeTags(route).some((tag) => exclude.tags?.includes(tag));
}

/**
 * The ops routes read this store, and recording their reads would fill it
 * with its own polling; a site route records one exchange per asset, which
 * would bury every other route. So both tags are excluded unless `tags` is
 * set: other exclusions keep the default, and `tags: []` records them again.
 */
function withOpsDefault(
  exclude: TelemetryExclude | undefined,
): TelemetryExclude {
  return { ...exclude, tags: exclude?.tags ?? [...QUIET_TAGS] };
}

/** How many excluded exchange ids the event filter remembers. */
const EXCLUDED_EXCHANGES_HELD = 10_000;

/**
 * The plugin's own reader over the store it writes: a second, read-only
 * connection, so code reading through the port cannot write by mistake. A
 * store private to the writer (`:memory:`) has nothing to share, and a reader
 * that fails to open costs the readers, never the sink.
 */
async function openReadOnly(
  connection: SqliteConnection,
  dbPath: string | undefined,
  logger: PluginContext["logger"],
): Promise<TelemetryReader | undefined> {
  if (resolveDatabasePath(dbPath ?? DEFAULT_TELEMETRY_DB_PATH) === ":memory:") {
    return undefined;
  }
  try {
    return await openTelemetryReader({
      ...(dbPath !== undefined ? { dbPath } : {}),
      isLive: (contextId) => connection.isLive(contextId),
    });
  } catch (error: unknown) {
    logger.warn(
      { err: error },
      "Telemetry reader could not open the store; TELEMETRY provides no reader.",
    );
    return undefined;
  }
}

/** How far a live exchange got, for the row its failure writes. */
interface ExchangeProgress {
  /** Steps started in the current pass of the pipeline. */
  steps: number;
  /** The pass a route-scope retry is on, from 1. */
  routeAttempt: number;
  /**
   * The pass a route-scope retry scheduled, applied when its first step
   * starts. A shutdown during the backoff fails the run with the pass that
   * failed, not one that never ran.
   */
  nextRouteAttempt?: number;
  /** The attempt a step-scope retry is on for the current step, from 1. */
  stepAttempt?: number;
  failedStep?: number;
  failedAttempt?: number;
}

/** How many live exchanges the step counter follows at once. */
const PROGRESS_HELD = 10_000;

/** The caller columns of a row, from an event's principal. */
function callerOf(
  principal: PrincipalRef | undefined,
): ExchangeCaller | undefined {
  if (principal === undefined || typeof principal.subject !== "string") {
    return undefined;
  }
  return {
    subject: principal.subject,
    ...(principal.issuer !== undefined ? { issuer: principal.issuer } : {}),
    ...(principal.actorSubject !== undefined &&
    principal.actorSubject !== principal.subject
      ? { actor: principal.actorSubject }
      : {}),
    ...(principal.clientId !== undefined ? { client: principal.clientId } : {}),
  };
}
