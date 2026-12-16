import { port } from "../kernel/port.ts";
import { rcError } from "../error.ts";
import type { Logger } from "../logger.ts";

/**
 * Labels on one measurement. A label set is one series, so a label takes a
 * bounded set of values (a route id, a status, a model), never a free value
 * such as an id, an argument or error text.
 */
export type MeterLabels = Readonly<Record<string, string | number | boolean>>;

/** A count that only goes up: calls, tokens, refusals. */
export interface Counter {
  /** Adds a non-negative `value` to the series `labels` names. */
  add(value: number, labels?: MeterLabels): void;
}

/** A distribution: durations, sizes. */
export interface Histogram {
  /** Records one `value` in the series `labels` names. */
  record(value: number, labels?: MeterLabels): void;
}

/** A histogram's options. */
export interface HistogramOptions {
  /**
   * Upper bounds of its buckets, ascending; a value above the last falls in
   * an overflow bucket. Defaults to millisecond bounds from 5 ms to 60 s.
   */
  readonly bounds?: readonly number[];
}

/**
 * Declares instruments and takes their measurements. Each measurement is
 * added to a rollup as it is taken, so the totals do not depend on how long
 * raw events and exchanges are kept.
 *
 * Declaring the same name twice returns the same instrument, as long as the
 * kind and the bounds agree.
 */
export interface Meter {
  counter(name: string): Counter;
  histogram(name: string, options?: HistogramOptions): Histogram;
}

/**
 * The application's meter, provided by the telemetry plugin. A plugin that
 * measures declares `optional: [METER]` and measures nothing when the lookup
 * is undefined (no telemetry plugin). With the store off the meter is still
 * there and keeps nothing.
 */
export const METER = port<Meter>("routecraft.meter@1");

/** Bucket bounds in milliseconds, from a fast step to a slow agent turn. */
const DEFAULT_HISTOGRAM_BOUNDS: readonly number[] = [
  5, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, 30_000, 60_000,
];

/** @internal */
export const DAY_MS = 86_400_000;

/**
 * The resolutions a rollup is kept at: the bucket width in seconds and how
 * long its rows are kept. Day rows are kept for `retention.rollups`, and the
 * finer resolutions never longer than that. A read at a resolution never
 * spans more than its rows are kept, so a total is never silently short.
 */
export const ROLLUP_RESOLUTIONS = {
  "1m": { width: 60, keptMs: 2 * DAY_MS },
  "1h": { width: 3_600, keptMs: 35 * DAY_MS },
  "1d": { width: 86_400, keptMs: undefined },
} as const satisfies Record<
  string,
  { readonly width: number; readonly keptMs: number | undefined }
>;

/** A rollup resolution. */
export type RollupResolution = keyof typeof ROLLUP_RESOLUTIONS;

/** The measurements a rollup row or point adds up. */
export type RollupStats = Pick<
  RollupCell,
  "count" | "sum" | "min" | "max" | "buckets"
>;

/** One series' measurements inside one minute. */
export interface RollupCell {
  readonly instrument: string;
  readonly kind: "counter" | "histogram";
  /** The label set as canonical JSON: keys sorted, so one set is one key. */
  readonly labels: string;
  /** Start of the minute, in epoch seconds. */
  readonly minute: number;
  count: number;
  sum: number;
  min: number;
  max: number;
  /** Per-bucket counts for a histogram, the overflow bucket last. */
  buckets: number[] | undefined;
  /** The histogram's bounds, kept with the cell so the store can merge it. */
  readonly bounds: readonly number[] | undefined;
}

const NAME = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)*$/;
const LABEL_KEY = /^[a-z][a-z0-9_]*$/;

/**
 * Cells a recorder holds while its store cannot take them. Bounded so a
 * sink that stays down cannot grow memory without limit; past the cap the
 * oldest minutes go first.
 */
const MAX_PENDING_CELLS = 10_000;

/**
 * Series one instrument may have. A label fed an unbounded value (a caller,
 * an origin) would otherwise grow the store and every read with it; past the
 * cap new label sets fold into one `{ overflow: true }` series.
 */
const MAX_SERIES = 2_000;

const OVERFLOW_LABELS = canonicalLabels({ overflow: true });

interface Declared {
  readonly kind: "counter" | "histogram";
  readonly bounds: readonly number[] | undefined;
  readonly instrument: Counter | Histogram;
  readonly series: Set<string>;
}

/**
 * The meter the telemetry plugin provides: measurements gather in memory by
 * series and minute, and {@link drain} hands them to the store. With
 * `keep: false` (no store to take them) it still checks declarations, so a
 * bad instrument fails the same way with the store off, and keeps nothing.
 *
 * @internal
 */
export class MeterRecorder implements Meter {
  private readonly declared = new Map<string, Declared>();
  private pending = new Map<string, RollupCell>();
  private readonly warned = new Set<string>();

  private readonly now: () => number;
  private readonly keep: boolean;

  constructor(
    private readonly logger: Pick<Logger, "warn"> | undefined,
    options: { readonly now?: () => number; readonly keep?: boolean } = {},
  ) {
    this.now = options.now ?? Date.now;
    this.keep = options.keep ?? true;
  }

  counter(name: string): Counter {
    return this.declare(name, "counter", undefined) as Counter;
  }

  histogram(name: string, options?: HistogramOptions): Histogram {
    const bounds = options?.bounds ?? DEFAULT_HISTOGRAM_BOUNDS;
    if (
      bounds.length === 0 ||
      bounds.some(
        (b, i) => !Number.isFinite(b) || (i > 0 && b <= (bounds[i - 1] ?? b)),
      )
    ) {
      throw rcError("RC5074", undefined, {
        message: `Histogram "${name}" bounds must be finite and strictly ascending`,
      });
    }
    return this.declare(name, "histogram", [...bounds]) as Histogram;
  }

  /** The cells gathered since the last drain, which the caller now owns. */
  drain(): RollupCell[] {
    const cells = [...this.pending.values()];
    this.pending = new Map();
    return cells;
  }

  /**
   * Puts back cells the store could not take, merged with what was measured
   * since, so the next drain retries them.
   */
  restore(cells: readonly RollupCell[]): void {
    for (const cell of cells) this.merge(cell);
    if (this.pending.size <= MAX_PENDING_CELLS) return;
    const oldest = [...this.pending.entries()]
      .sort(([, a], [, b]) => a.minute - b.minute)
      .slice(0, this.pending.size - MAX_PENDING_CELLS);
    for (const [key] of oldest) this.pending.delete(key);
    this.logger?.warn(
      { dropped: oldest.length },
      "Telemetry rollups exceeded their cap while the store was failing; dropped the oldest minutes",
    );
  }

  private declare(
    name: string,
    kind: "counter" | "histogram",
    bounds: readonly number[] | undefined,
  ): Counter | Histogram {
    if (!NAME.test(name)) {
      throw rcError("RC5074", undefined, {
        message: `Instrument name "${name}" must be lowercase dotted words, such as "routecraft.agent.runs"`,
      });
    }
    const existing = this.declared.get(name);
    if (existing !== undefined) {
      if (
        existing.kind !== kind ||
        String(existing.bounds) !== String(bounds)
      ) {
        throw rcError("RC5074", undefined, {
          message: `Instrument "${name}" is already declared as a ${existing.kind}${existing.bounds ? ` with bounds ${String(existing.bounds)}` : ""}`,
        });
      }
      return existing.instrument;
    }
    const measure = (value: number, labels: MeterLabels | undefined): void =>
      this.measure(name, kind, bounds, value, labels);
    const instrument: Counter | Histogram =
      kind === "counter"
        ? { add: (value, labels) => measure(value, labels) }
        : { record: (value, labels) => measure(value, labels) };
    this.declared.set(name, { kind, bounds, instrument, series: new Set() });
    return instrument;
  }

  private measure(
    name: string,
    kind: "counter" | "histogram",
    bounds: readonly number[] | undefined,
    value: number,
    labels: MeterLabels | undefined,
  ): void {
    if (!this.keep) return;
    const refused = refusalOf(kind, value, labels);
    if (refused !== undefined) {
      this.warnOnce(name, { instrument: name, reason: refused });
      return;
    }
    const minute = Math.floor(this.now() / 60_000) * 60;
    this.merge({
      instrument: name,
      kind,
      labels: this.seriesOf(name, canonicalLabels(labels)),
      minute,
      count: 1,
      sum: value,
      min: value,
      max: value,
      buckets: bounds === undefined ? undefined : bucketed(bounds, value),
      bounds,
    });
  }

  private seriesOf(name: string, labels: string): string {
    const series = this.declared.get(name)?.series;
    if (series === undefined || series.has(labels)) return labels;
    if (series.size < MAX_SERIES) {
      series.add(labels);
      return labels;
    }
    this.warnOnce(`${name}\0series`, {
      instrument: name,
      reason: `more than ${MAX_SERIES} label sets; the rest count as { overflow: true }`,
    });
    return OVERFLOW_LABELS;
  }

  private warnOnce(key: string, details: Record<string, unknown>): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.logger?.warn(details, "Telemetry dropped a measurement");
  }

  private merge(cell: RollupCell): void {
    const key = `${cell.instrument}\0${cell.labels}\0${cell.minute}`;
    const held = this.pending.get(key);
    if (held === undefined) {
      this.pending.set(key, {
        ...cell,
        buckets: cell.buckets === undefined ? undefined : [...cell.buckets],
      });
      return;
    }
    mergeInto(held, cell);
  }
}

/**
 * Adds `cell`'s measurements to `into`.
 *
 * @internal
 */
export function mergeInto(into: RollupStats, cell: RollupStats): void {
  into.count += cell.count;
  into.sum += cell.sum;
  into.min = Math.min(into.min, cell.min);
  into.max = Math.max(into.max, cell.max);
  if (cell.buckets === undefined) return;
  into.buckets =
    into.buckets === undefined
      ? [...cell.buckets]
      : into.buckets.map((n, i) => n + (cell.buckets?.[i] ?? 0));
}

function refusalOf(
  kind: "counter" | "histogram",
  value: number,
  labels: MeterLabels | undefined,
): string | undefined {
  if (!Number.isFinite(value)) return "value is not a finite number";
  if (kind === "counter" && value < 0) return "a counter only goes up";
  for (const key of Object.keys(labels ?? {})) {
    if (!LABEL_KEY.test(key)) return `label "${key}" is not a lowercase word`;
  }
  return undefined;
}

function canonicalLabels(labels: MeterLabels | undefined): string {
  if (labels === undefined) return "{}";
  const sorted: Record<string, string | number | boolean> = {};
  for (const key of Object.keys(labels).sort()) {
    const value = labels[key];
    if (value !== undefined) sorted[key] = value;
  }
  return JSON.stringify(sorted);
}

function bucketed(bounds: readonly number[], value: number): number[] {
  const counts = new Array<number>(bounds.length + 1).fill(0);
  const index = bounds.findIndex((bound) => value <= bound);
  counts[index === -1 ? bounds.length : index] = 1;
  return counts;
}
