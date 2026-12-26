import type { TelemetryPage } from "./page.ts";

/**
 * Where an exchange's run stands or how it ended.
 *
 * - `started`: running, or the process ended before it did.
 * - `completed`, `failed`, `dropped`: how the run ended.
 * - `deferred`: parked at a `.defer()`, waiting to be resumed.
 * - `resumed`, `expired`, `denied`: how a parked run's deferral settled;
 *   a denial carries its reason in `error`. A run resumed in the same
 *   context reads its continuation's outcome instead.
 * - `refused`: the route refused its caller, by a gate, a check or `.error()`. A
 *   refusal deeper down, by a route it called, fails this one as `failed`.
 */
export type TelemetryExchangeStatus =
  (typeof TELEMETRY_EXCHANGE_STATUSES)[number];

/** Every {@link TelemetryExchangeStatus}, for validating a filter read from outside. */
export const TELEMETRY_EXCHANGE_STATUSES = [
  "started",
  "completed",
  "failed",
  "refused",
  "dropped",
  "deferred",
  "resumed",
  "expired",
  "denied",
] as const;

/** Who an exchange ran as. */
export interface TelemetryPrincipal {
  readonly subject: string;
  readonly issuer: string | null;
  /** The outermost actor, when someone acted on the subject's behalf. */
  readonly actor: string | null;
  /** The OAuth client the caller came through, when its token named one. */
  readonly clientId: string | null;
}

/** One exchange row. */
export interface TelemetryExchangeRecord {
  readonly id: string;
  readonly routeId: string;
  readonly contextId: string;
  readonly correlationId: string;
  readonly causationId: string | null;
  readonly status: TelemetryExchangeStatus;
  readonly startedAt: string;
  readonly completedAt: string | null;
  readonly durationMs: number | null;
  /** Null for an anonymous exchange, and for rows recorded before callers were. */
  readonly principal: TelemetryPrincipal | null;
  /** The deferral the run parked under, when it deferred. */
  readonly deferralId: string | null;
  /**
   * The failure's message, or a drop's reason. Kept apart from the code so
   * a read can leave it out: a message can quote the data that failed.
   */
  readonly error: string | null;
  /** The failure's `RC` code, when the error carried one. */
  readonly errorCode: string | null;
  /** Index of the step that failed, from 0, matching a step's `index`. */
  readonly errorStep: number | null;
  /** Which attempt failed, from 1. */
  readonly errorAttempt: number | null;
  /**
   * The tags `.tag()` added to the exchange, in order. Written when the run
   * ends or parks, so a running exchange reads none.
   */
  readonly tags: readonly string[];
}

/**
 * A page of exchanges. The first page (no cursor) also says how many rows
 * the whole filter matches, unless the query set `total: false`; later pages
 * leave it out, so paging through a large store does not count it again on
 * every page.
 */
export interface TelemetryExchangePage extends TelemetryPage<TelemetryExchangeRecord> {
  readonly total?: number;
}

/** Which exchanges a read is about. Filters combine with AND; times are ISO 8601. */
export interface TelemetryExchangeFilter {
  readonly routeId?: string;
  /** Only exchanges in this state, or in any of these. */
  readonly status?:
    TelemetryExchangeStatus | readonly TelemetryExchangeStatus[];
  /**
   * Only exchanges that started at or after this time. Without it
   * `exchanges()` reads everything stored, and `exchangeCounts()` the last 24
   * hours unless `correlationId` or `ids` names the exchanges.
   */
  readonly from?: string;
  /** Only exchanges that started before this time. */
  readonly to?: string;
  /** Only exchanges of this journey. */
  readonly correlationId?: string;
  /** Only failures with this `RC` code. */
  readonly errorCode?: string;
  /** Only exchanges run as this subject, and this issuer when given. */
  readonly principal?: { readonly subject: string; readonly issuer?: string };
  /** Only exchanges this actor ran on someone's behalf. */
  readonly actor?: string;
  /** Only exchanges whose caller came through this OAuth client. */
  readonly clientId?: string;
  /** Only exchanges carrying this tag; one that is still running carries none. */
  readonly tag?: string;
  /** Only these exchanges. */
  readonly ids?: readonly string[];
}

/** Filters and paging for `reader.exchanges()`, newest first. */
export interface TelemetryExchangeQuery extends TelemetryExchangeFilter {
  /** Rows per page; defaults to 100, at most 1000. */
  readonly limit?: number;
  readonly cursor?: string;
  /**
   * `false` leaves `total` out of the first page. Counting reads every
   * match, so on a large store it is nearly all a first page costs.
   *
   * @default true
   */
  readonly total?: boolean;
}

/** What `reader.exchangeCounts()` can count by. */
export type TelemetryExchangeGroup =
  "route" | "status" | "errorCode" | "principal" | "actor" | "client";

/** How many exchanges share one value. */
export interface TelemetryExchangeCount {
  /** The route id, status, code, subject, actor or client; null for the exchanges that have none. */
  readonly value: string | null;
  /** The subject's issuer, when counting by `principal`. */
  readonly issuer?: string | null;
  readonly count: number;
}
