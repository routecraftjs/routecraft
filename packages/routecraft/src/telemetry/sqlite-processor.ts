import type { SqliteConnection } from "./sqlite-connection.ts";
import type { Logger } from "../logger.ts";
import type { DeferralOutcome } from "../kernel/continuation/types.ts";

/**
 * Semantic attribute keys used by the telemetry plugin to tag spans.
 */
export const ATTR = {
  SPAN_KIND: "routecraft.span.kind",
  ROUTE_ID: "routecraft.route.id",
  CONTEXT_ID: "routecraft.context.id",
  EXCHANGE_ID: "routecraft.exchange.id",
  CORRELATION_ID: "routecraft.correlation.id",
  CAUSATION_ID: "routecraft.causation.id",
  DURATION_MS: "routecraft.duration_ms",
  DROP_REASON: "routecraft.drop.reason",
  DROPPED: "routecraft.dropped",
  DEFERRAL_ID: "routecraft.deferral.id",
  DEFERRAL_OUTCOME: "routecraft.deferral.outcome",
  DEFERRAL_REASON: "routecraft.deferral.reason",
  ERROR: "routecraft.error",
  REFUSED: "routecraft.refused",
  OPERATION_TYPE: "routecraft.operation.type",
  ADAPTER_ID: "routecraft.adapter.id",
} as const;

/**
 * Span kind values used to identify what a span represents.
 */
export const SPAN_KIND = {
  ROUTE: "route",
  EXCHANGE: "exchange",
  OPERATION: "operation",
  DEFERRAL: "deferral",
} as const;

/**
 * Duck-typed OTel ReadableSpan for use in `onEnd`.
 * Only the fields SqliteSpanProcessor actually reads.
 */
interface OTelReadableSpan {
  name: string;
  attributes: Record<string, unknown>;
  status: { code: number; message?: string };
  startTime: [number, number]; // [seconds, nanoseconds]
  endTime: [number, number];
}

/**
 * Duck-typed OTel Span for use in `onStart`.
 */
interface OTelSpan {
  setAttribute(key: string, value: unknown): void;
  attributes?: Record<string, unknown>;
  spanContext?(): { traceId: string; spanId: string };
}

/** Who an exchange ran as, as the row stores it. */
export interface ExchangeCaller {
  readonly subject: string;
  readonly issuer?: string;
  /** The outermost actor, stored only when it is not the subject. */
  readonly actor?: string;
  /** The OAuth client the caller came through. */
  readonly client?: string;
}

/** What the row records about a failure. */
export interface ExchangeFailure {
  /** The error's message, stored apart from its code. */
  readonly message: string;
  /** The `RC` code, when the error carries one. */
  readonly code?: string;
  /** Index of the step that failed, counted from 0 in the order steps started. */
  readonly step?: number;
  /** Which attempt failed, counted from 1. */
  readonly attempt?: number;
  /** An authorization refusal at this route's gate, recorded as `refused`. */
  readonly refused: boolean;
}

/**
 * Keeps the stored caller when an event names none, so a terminal event
 * without a principal never erases the one the start recorded.
 */
const CALLER_UPDATE = `principal_subject = COALESCE(?, principal_subject),
  principal_issuer = CASE WHEN ? IS NULL THEN principal_issuer ELSE ? END,
  actor_subject = CASE WHEN ? IS NULL THEN actor_subject ELSE ? END,
  client_id = CASE WHEN ? IS NULL THEN client_id ELSE ? END`;

function callerParams(caller: ExchangeCaller | undefined): unknown[] {
  const subject = caller?.subject ?? null;
  return [
    subject,
    subject,
    caller?.issuer ?? null,
    subject,
    caller?.actor ?? null,
    subject,
    caller?.client ?? null,
  ];
}

/**
 * SQLite-backed SpanProcessor that writes route and exchange lifecycle
 * data to the `routes` and `exchanges` tables.
 *
 * Implements the OTel SpanProcessor interface via duck typing so
 * `@opentelemetry/sdk-trace-base` is not required at runtime for
 * the default SQLite path.
 *
 * The plugin calls `onStart`/`onEnd` directly from event handlers;
 * it also works when registered with a `BasicTracerProvider` for
 * external export scenarios.
 */
export class SqliteSpanProcessor {
  private readonly logger: Pick<Logger, "warn"> | undefined;
  private readonly upsertRouteStmt: { run(...params: unknown[]): unknown };
  private readonly updateRouteStatusStmt: {
    run(...params: unknown[]): unknown;
  };
  private readonly insertExchangeStmt: { run(...params: unknown[]): unknown };
  private readonly updateExchangeCorrelationStmt: {
    run(...params: unknown[]): unknown;
  };
  private readonly updateExchangeCompletedStmt: {
    run(...params: unknown[]): unknown;
  };
  private readonly updateExchangeFailedStmt: {
    run(...params: unknown[]): unknown;
  };
  private readonly updateExchangeDroppedStmt: {
    run(...params: unknown[]): unknown;
  };

  private readonly upsertSnapshotStmt: { run(...params: unknown[]): unknown };
  private readonly updateExchangeDeferredStmt: {
    run(...params: unknown[]): unknown;
  };
  private readonly settleDeferralStmt: { run(...params: unknown[]): unknown };
  private readonly tagExchangeStmt: { run(...params: unknown[]): unknown };

  constructor(connection: SqliteConnection) {
    this.logger = connection.logger;

    this.upsertSnapshotStmt = connection.db.prepare(
      `INSERT INTO exchange_snapshots (exchange_id, context_id, headers, body, truncated, captured_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(exchange_id, context_id) DO UPDATE
         SET headers = excluded.headers,
             body = excluded.body,
             truncated = excluded.truncated,
             captured_at = excluded.captured_at`,
    );

    this.upsertRouteStmt = connection.db.prepare(
      `INSERT INTO routes (id, context_id, registered_at, status)
       VALUES (?, ?, ?, 'registered')
       ON CONFLICT(id, context_id) DO UPDATE SET status = 'registered'`,
    );

    this.updateRouteStatusStmt = connection.db.prepare(
      "UPDATE routes SET status = ? WHERE id = ? AND context_id = ?",
    );

    this.insertExchangeStmt = connection.db.prepare(
      `INSERT OR IGNORE INTO exchanges (id, route_id, context_id, correlation_id, causation_id, status, started_at,
         principal_subject, principal_issuer, actor_subject, client_id, sort_key)
       VALUES (?, ?, ?, ?, ?, 'started', ?, ?, ?, ?, ?, ?)`,
    );

    this.updateExchangeCorrelationStmt = connection.db.prepare(
      `UPDATE exchanges SET correlation_id = ?, causation_id = ?
       WHERE id = ? AND context_id = ?`,
    );

    this.updateExchangeCompletedStmt = connection.db.prepare(
      `UPDATE exchanges SET status = 'completed', completed_at = ?, duration_ms = ?, ${CALLER_UPDATE}
       WHERE id = ? AND context_id = ?`,
    );

    this.updateExchangeFailedStmt = connection.db.prepare(
      `UPDATE exchanges SET status = ?, completed_at = ?, duration_ms = ?, error = ?,
         error_code = ?, error_step = ?, error_attempt = ?, ${CALLER_UPDATE}
       WHERE id = ? AND context_id = ?`,
    );

    this.updateExchangeDroppedStmt = connection.db.prepare(
      `UPDATE exchanges SET status = 'dropped', completed_at = ?, duration_ms = 0, error = ?, ${CALLER_UPDATE}
       WHERE id = ? AND context_id = ?`,
    );

    // A resume can finish before the park is announced, while its notify hook
    // is still settling. A finished row stays finished.
    this.updateExchangeDeferredStmt = connection.db.prepare(
      `UPDATE exchanges SET status = 'deferred', deferral_id = ?, completed_at = ?,
         duration_ms = MAX(0, CAST(ROUND((julianday(?) - julianday(started_at)) * 86400000) AS INTEGER)),
         ${CALLER_UPDATE}
       WHERE id = ? AND context_id = ?
         AND status NOT IN ('completed', 'failed', 'refused', 'dropped')`,
    );

    // Tags only accumulate, so a resumed run adds to what it parked with.
    this.tagExchangeStmt = connection.db.prepare(
      `INSERT OR IGNORE INTO exchange_tags (tag, exchange_id, context_id, position)
       SELECT value, ?, ?, key FROM json_each(?)`,
    );

    // By deferral id, not row key: the outcome can land in another context
    // than the one that parked, after a restart. The settle time becomes the
    // row's end, so a run parked past the exchange age is not pruned while
    // its continuation is still running.
    this.settleDeferralStmt = connection.db.prepare(
      `UPDATE exchanges SET status = ?, error = COALESCE(?, error), completed_at = ?
       WHERE deferral_id = ? AND status = 'deferred'`,
    );
  }

  // -- Direct API (called by plugin without OTel SDK) --

  writeRoute(routeId: string, contextId: string, registeredAt: string): void {
    try {
      this.upsertRouteStmt.run(routeId, contextId, registeredAt);
    } catch (err) {
      this.logger?.warn({ err, routeId }, "Failed to write telemetry route");
    }
  }

  updateRouteStatus(routeId: string, contextId: string, status: string): void {
    try {
      this.updateRouteStatusStmt.run(status, routeId, contextId);
    } catch (err) {
      this.logger?.warn(
        { err, routeId, status },
        "Failed to update telemetry route status",
      );
    }
  }

  writeExchange(
    exchangeId: string,
    routeId: string,
    contextId: string,
    correlationId: string,
    startedAt: string,
    causationId?: string,
    caller?: ExchangeCaller,
    sortKey?: string,
  ): void {
    try {
      this.insertExchangeStmt.run(
        exchangeId,
        routeId,
        contextId,
        correlationId,
        causationId ?? null,
        startedAt,
        caller?.subject ?? null,
        caller?.issuer ?? null,
        caller?.actor ?? null,
        caller?.client ?? null,
        sortKey ?? null,
      );
    } catch (err) {
      this.logger?.warn(
        { err, exchangeId, routeId },
        "Failed to write telemetry exchange",
      );
    }
  }

  /**
   * Re-stamp an exchange's row after `.correlate()` joined it to another
   * journey, so the row reads where the exchange ended up belonging.
   */
  correlateExchange(
    exchangeId: string,
    contextId: string,
    correlationId: string,
    causationId: string | undefined,
  ): void {
    try {
      this.updateExchangeCorrelationStmt.run(
        correlationId,
        causationId ?? null,
        exchangeId,
        contextId,
      );
    } catch (err) {
      this.logger?.warn(
        { err, exchangeId },
        "Failed to re-stamp telemetry exchange",
      );
    }
  }

  /** Record the tags an exchange carried when it ended or parked. */
  private tagExchange(
    exchangeId: string,
    contextId: string,
    tags: readonly string[] | undefined,
  ): void {
    if (tags === undefined) return;
    try {
      this.tagExchangeStmt.run(exchangeId, contextId, JSON.stringify(tags));
    } catch (err) {
      this.logger?.warn(
        { err, exchangeId },
        "Failed to write telemetry exchange tags",
      );
    }
  }

  completeExchange(
    exchangeId: string,
    contextId: string,
    completedAt: string,
    durationMs: number,
    caller?: ExchangeCaller,
    tags?: readonly string[],
  ): void {
    this.tagExchange(exchangeId, contextId, tags);
    try {
      this.updateExchangeCompletedStmt.run(
        completedAt,
        durationMs,
        ...callerParams(caller),
        exchangeId,
        contextId,
      );
    } catch (err) {
      this.logger?.warn(
        { err, exchangeId },
        "Failed to complete telemetry exchange",
      );
    }
  }

  /**
   * Record a failure. An authorization refusal is recorded as `refused`, not
   * `failed`: the caller was turned away, nothing broke.
   */
  failExchange(
    exchangeId: string,
    contextId: string,
    completedAt: string,
    durationMs: number,
    failure: ExchangeFailure,
    caller?: ExchangeCaller,
    tags?: readonly string[],
  ): void {
    this.tagExchange(exchangeId, contextId, tags);
    try {
      this.updateExchangeFailedStmt.run(
        failure.refused ? "refused" : "failed",
        completedAt,
        durationMs,
        failure.message,
        failure.code ?? null,
        failure.step ?? null,
        failure.attempt ?? null,
        ...callerParams(caller),
        exchangeId,
        contextId,
      );
    } catch (err) {
      this.logger?.warn(
        { err, exchangeId },
        "Failed to record telemetry exchange failure",
      );
    }
  }

  dropExchange(
    exchangeId: string,
    contextId: string,
    droppedAt: string,
    reason: string,
    caller?: ExchangeCaller,
    tags?: readonly string[],
  ): void {
    this.tagExchange(exchangeId, contextId, tags);
    try {
      this.updateExchangeDroppedStmt.run(
        droppedAt,
        reason,
        ...callerParams(caller),
        exchangeId,
        contextId,
      );
    } catch (err) {
      this.logger?.warn(
        { err, exchangeId },
        "Failed to record telemetry exchange drop",
      );
    }
  }

  /** Record that the exchange's run parked at a `.defer()`. */
  deferExchange(
    exchangeId: string,
    contextId: string,
    deferredAt: string,
    deferralId: string,
    caller?: ExchangeCaller,
    tags?: readonly string[],
  ): void {
    this.tagExchange(exchangeId, contextId, tags);
    try {
      this.updateExchangeDeferredStmt.run(
        deferralId,
        deferredAt,
        deferredAt,
        ...callerParams(caller),
        exchangeId,
        contextId,
      );
    } catch (err) {
      this.logger?.warn(
        { err, exchangeId },
        "Failed to record telemetry exchange deferral",
      );
    }
  }

  /** Move the run that parked under `deferralId` to how its deferral settled. */
  settleDeferral(
    deferralId: string,
    outcome: DeferralOutcome["kind"],
    settledAt: string,
    reason?: string,
  ): void {
    try {
      this.settleDeferralStmt.run(
        outcome,
        reason ?? null,
        settledAt,
        deferralId,
      );
    } catch (err) {
      this.logger?.warn(
        { err, deferralId },
        "Failed to record telemetry deferral outcome",
      );
    }
  }

  writeSnapshot(
    exchangeId: string,
    contextId: string,
    headers: string,
    body: string | null,
    truncated: boolean,
    capturedAt: string = new Date().toISOString(),
  ): void {
    try {
      this.upsertSnapshotStmt.run(
        exchangeId,
        contextId,
        headers,
        body,
        truncated ? 1 : 0,
        capturedAt,
      );
    } catch (err) {
      this.logger?.warn(
        { err, exchangeId },
        "Failed to write exchange snapshot",
      );
    }
  }

  // -- OTel SpanProcessor interface (duck-typed) --

  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- OTel SpanProcessor interface requires this parameter
  onStart(span: OTelSpan, _parentContext?: unknown): void {
    const attrs = span.attributes ?? ({} as Record<string, unknown>);
    const kind = attrs[ATTR.SPAN_KIND] as string | undefined;
    if (!kind) return;

    const contextId = attrs[ATTR.CONTEXT_ID] as string;
    const ts = new Date().toISOString();

    if (kind === SPAN_KIND.ROUTE) {
      const routeId = attrs[ATTR.ROUTE_ID] as string;
      this.writeRoute(routeId, contextId, ts);
    } else if (kind === SPAN_KIND.EXCHANGE) {
      const exchangeId = attrs[ATTR.EXCHANGE_ID] as string;
      const routeId = attrs[ATTR.ROUTE_ID] as string;
      const correlationId = attrs[ATTR.CORRELATION_ID] as string;
      const causationId = attrs[ATTR.CAUSATION_ID] as string | undefined;
      this.writeExchange(
        exchangeId,
        routeId,
        contextId,
        correlationId,
        ts,
        causationId,
      );
    }
  }

  onEnd(span: OTelReadableSpan): void {
    const attrs = span.attributes;
    const kind = attrs[ATTR.SPAN_KIND] as string | undefined;
    if (!kind) return;

    const contextId = attrs[ATTR.CONTEXT_ID] as string;
    const ts = new Date().toISOString();

    if (kind === SPAN_KIND.ROUTE) {
      const routeId = attrs[ATTR.ROUTE_ID] as string;
      this.updateRouteStatus(routeId, contextId, "stopped");
    } else if (kind === SPAN_KIND.EXCHANGE) {
      const exchangeId = attrs[ATTR.EXCHANGE_ID] as string;
      const durationMs = Number(attrs[ATTR.DURATION_MS] ?? 0);

      if (attrs[ATTR.DROPPED] === true) {
        const reason = (attrs[ATTR.DROP_REASON] as string) ?? "dropped";
        this.dropExchange(exchangeId, contextId, ts, reason);
      } else if (typeof attrs[ATTR.DEFERRAL_ID] === "string") {
        this.deferExchange(
          exchangeId,
          contextId,
          ts,
          attrs[ATTR.DEFERRAL_ID] as string,
        );
      } else if (attrs[ATTR.REFUSED] === true || span.status.code === 2) {
        // SpanStatusCode.ERROR = 2
        const error =
          (attrs[ATTR.ERROR] as string) ?? span.status.message ?? "unknown";
        this.failExchange(exchangeId, contextId, ts, durationMs, {
          message: error,
          refused: attrs[ATTR.REFUSED] === true,
        });
      } else {
        this.completeExchange(exchangeId, contextId, ts, durationMs);
      }
    }
  }

  async forceFlush(): Promise<void> {
    // Writes are synchronous, nothing to flush
  }

  async shutdown(): Promise<void> {
    // Connection lifecycle managed by SqliteConnection
  }
}
