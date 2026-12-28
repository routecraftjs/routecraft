import { safeStringify } from "../shared/safe-json.ts";
import type { TelemetryStep } from "./reader.ts";

/**
 * One thing that happened to a run's steps, as its row stores it: what
 * happened, then the values the step list is read from. `at` is a time in
 * epoch milliseconds, `duration` in milliseconds.
 */
export type RunStepEntry =
  | readonly ["started", at: number, operation: string, adapter: string | null]
  | readonly [
      "completed",
      duration: number | null,
      metadata?: Readonly<Record<string, unknown>>,
    ]
  | readonly ["failed", duration: number | null]
  | readonly ["error", at: number]
  | readonly ["retried", scope: "route" | "step", attempt: number]
  | readonly [
      "retriesEnded",
      scope: "route" | "step",
      attempt: number,
      success: boolean,
    ];

/** The events a run's steps are read from. */
export const STEP_EVENTS = [
  "route:step:started",
  "route:step:completed",
  "route:step:failed",
  "route:step:error",
  "route:retry:attempt",
  "route:retry:stopped",
] as const;

/**
 * Ordinary events of a run that its row tells by itself, so they are not
 * stored as events too. One without an exchange has no row and is stored.
 */
export const TOLD_BY_RUN: ReadonlySet<string> = new Set([
  "route:exchange:started",
  "route:exchange:completed",
  "route:step:started",
  "route:step:completed",
]);

/** An event of {@link STEP_EVENTS} as an entry; undefined when it lacks what one needs. */
export function stepEntry(
  name: (typeof STEP_EVENTS)[number],
  timestamp: string,
  details: Readonly<Record<string, unknown>>,
): RunStepEntry | undefined {
  switch (name) {
    case "route:step:started":
      return [
        "started",
        Date.parse(timestamp),
        stringOf(details["operation"]) ?? "unknown",
        stringOf(details["adapter"]) ?? null,
      ];
    case "route:step:completed": {
      const duration = numberOf(details["duration"]) ?? null;
      const metadata = details["metadata"];
      return typeof metadata === "object" && metadata !== null
        ? ["completed", duration, metadata as Record<string, unknown>]
        : ["completed", duration];
    }
    case "route:step:failed":
      return ["failed", numberOf(details["duration"]) ?? null];
    case "route:step:error":
      return ["error", Date.parse(timestamp)];
    case "route:retry:attempt":
    case "route:retry:stopped": {
      const attempt = numberOf(details["attemptNumber"]);
      const scope = details["scope"] === "route" ? "route" : "step";
      if (attempt === undefined) return undefined;
      return name === "route:retry:attempt"
        ? ["retried", scope, attempt]
        : ["retriesEnded", scope, attempt, details["success"] === true];
    }
  }
}

/**
 * An entry as the row stores it. Rendered when it is told, because an adapter
 * may still change what it reported. A report that cannot be rendered is left
 * out, and so is any payload in it.
 */
export function entryText(entry: RunStepEntry): string {
  if (entry[0] !== "completed" || entry[2] === undefined) {
    return JSON.stringify(entry);
  }
  const text = safeStringify(entry, { dropSnapshot: true });
  return text.startsWith("[") ? text : JSON.stringify(entry.slice(0, 2));
}

/** How far a run got, for the row its failure writes. */
export class RunProgress {
  /** Steps started in the current pass of the pipeline. */
  private steps = 0;
  /** The pass a route-scope retry is on, from 1. */
  private routeAttempt = 1;
  /**
   * The pass a route-scope retry scheduled, applied when its first step
   * starts. A shutdown during the backoff fails the run with the pass that
   * failed, not one that never ran.
   */
  private nextRouteAttempt: number | undefined;
  /** The attempt a step-scope retry is on for the current step, from 1. */
  private stepAttempt: number | undefined;
  /** The last step that failed in this pass, counted from 0. */
  failedStep: number | undefined;
  private failedAttempt: number | undefined;

  /** Which attempt failed, from 1. */
  get attempt(): number {
    return this.failedAttempt ?? this.routeAttempt;
  }

  add(entry: RunStepEntry): void {
    switch (entry[0]) {
      case "started":
        if (this.nextRouteAttempt !== undefined) {
          this.routeAttempt = this.nextRouteAttempt;
          this.steps = 0;
          this.nextRouteAttempt = undefined;
          this.failedStep = undefined;
          this.failedAttempt = undefined;
        }
        this.steps += 1;
        this.stepAttempt = undefined;
        break;
      case "failed":
      case "error":
        if (this.steps === 0) break;
        this.failedStep = this.steps - 1;
        this.failedAttempt = this.stepAttempt ?? this.routeAttempt;
        break;
      case "retried":
        if (entry[1] === "route") this.nextRouteAttempt = entry[2] + 1;
        else this.stepAttempt = entry[2] + 1;
        break;
      case "retriesEnded":
        if (!entry[3]) this.failedAttempt = entry[2];
        break;
    }
  }
}

type MutableStep = { -readonly [K in keyof TelemetryStep]: TelemetryStep[K] };

/**
 * Fold what happened to a run's steps, in order, into its steps. A thrown
 * step reports its error without a duration, so that is measured between the
 * two times.
 */
export function foldSteps(
  entries: Iterable<RunStepEntry>,
  startedAt: number,
): TelemetryStep[] {
  const steps: MutableStep[] = [];
  let current: MutableStep | undefined;
  let next = 0;
  let routeAttempt = 1;
  for (const entry of entries) {
    switch (entry[0]) {
      case "started": {
        const offset = entry[1] - startedAt;
        current = {
          index: next++,
          operation: entry[2],
          adapter: entry[3],
          offsetMs: Number.isNaN(offset) ? 0 : offset,
          durationMs: null,
          attempt: routeAttempt,
          outcome: "running",
          metadata: null,
        };
        steps.push(current);
        break;
      }
      case "completed":
        if (current?.outcome === "running") {
          current.outcome = "completed";
          current.durationMs = entry[1];
          current.metadata = entry[2] ?? null;
        }
        break;
      case "failed":
        if (current?.outcome === "running") {
          current.outcome = "failed";
          current.durationMs = entry[1];
        }
        break;
      case "error":
        if (current?.outcome === "running") {
          current.outcome = "failed";
          const elapsed = entry[1] - (startedAt + current.offsetMs);
          current.durationMs = Number.isNaN(elapsed)
            ? null
            : Math.max(0, elapsed);
        }
        break;
      case "retried":
        if (entry[1] === "route") {
          routeAttempt = entry[2] + 1;
          next = 0;
        } else if (current) {
          current.attempt = entry[2] + 1;
        }
        break;
      case "retriesEnded":
        if (entry[1] === "step" && current) current.attempt = entry[2];
        break;
    }
  }
  return steps;
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}
