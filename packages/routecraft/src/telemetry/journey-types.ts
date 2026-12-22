import type {
  TelemetryExchangeRecord,
  TelemetryExchangeStatus,
} from "./exchange-types.ts";

/** Every {@link TelemetryJourneyStatus}, for validating a filter read from outside. */
export const TELEMETRY_JOURNEY_STATUSES = [
  "running",
  "completed",
  "failed",
  "dropped",
  "interrupted",
] as const;

/**
 * Where a journey stands. It is `running` while any of its exchanges runs or
 * is parked. After that its root decides: `completed` or `dropped` when the
 * root was, `failed` when the root failed, was refused, was denied or
 * expired, and `interrupted` when the application stopped before the root
 * ended.
 */
export type TelemetryJourneyStatus =
  (typeof TELEMETRY_JOURNEY_STATUSES)[number];

/**
 * How an exchange of a journey stands. `interrupted` is a run the application
 * stopped under: only the application's own reader can tell, since a reader
 * in another process cannot see which runs are alive and shows `started`.
 */
export type TelemetryJourneyExchangeStatus =
  TelemetryExchangeStatus | "interrupted";

/**
 * One exchange of a journey. A run that parked and was resumed in another run
 * of the application is recorded twice under one id; it is one exchange here,
 * with the start and the cause of the first and the outcome of the latest.
 */
export interface TelemetryJourneyExchange extends Omit<
  TelemetryExchangeRecord,
  "status"
> {
  readonly status: TelemetryJourneyExchangeStatus;
}

/** One route's part in a journey. */
export interface TelemetryJourneyRoute {
  readonly routeId: string;
  /** When its first exchange started. */
  readonly startedAt: string;
  /** How many of its exchanges stand in each state. */
  readonly statuses: Readonly<
    Partial<Record<TelemetryJourneyExchangeStatus, number>>
  >;
}

/** Every exchange that shares a correlation id, as one row. */
export interface TelemetryJourney {
  readonly correlationId: string;
  readonly status: TelemetryJourneyStatus;
  /** The earliest exchange whose cause is not in the journey. */
  readonly root: TelemetryJourneyExchange;
  readonly exchangeCount: number;
  /** Exchanges that failed, were refused, were denied or expired. */
  readonly failedCount: number;
  readonly startedAt: string;
  /** When the last exchange ended; null while the journey runs, or when no end was recorded. */
  readonly endedAt: string | null;
  /** Whether any exchange parked at a `.defer()`, now or earlier. */
  readonly parked: boolean;
  /** The routes that ran, by when each first started. */
  readonly routes: readonly TelemetryJourneyRoute[];
}

/** A journey with its exchanges, oldest first; `causationId` says what caused each. */
export interface TelemetryJourneyDetail extends TelemetryJourney {
  readonly exchanges: readonly TelemetryJourneyExchange[];
}

/** Filters and paging for `reader.journeys()`, newest activity first. */
export interface TelemetryJourneyQuery {
  /** Only journeys that stand here, or in any of these. */
  readonly status?: TelemetryJourneyStatus | readonly TelemetryJourneyStatus[];
  /**
   * Only journeys with an exchange that started at or after this time,
   * ISO 8601. Defaults to 24 hours before `to`, or to everything stored when
   * `correlationIds` is given.
   */
  readonly from?: string;
  /** Only journeys with an exchange that started before this time, ISO 8601; defaults to now. */
  readonly to?: string;
  /** Only these journeys. */
  readonly correlationIds?: readonly string[];
  /** Journeys per page; defaults to 100, at most 1000. */
  readonly limit?: number;
  readonly cursor?: string;
}
