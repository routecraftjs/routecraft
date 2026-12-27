import type { Exchange } from "../exchange.ts";
import type { EndingAnswer } from "../kernel/outcome.ts";

/**
 * How one run of the pipeline ended. At most one of `failed`, `dropped`,
 * `deferred` and `refused` is set; none is a run that completed.
 *
 * @internal
 */
export interface RunResult {
  exchange: Exchange;
  failed: boolean;
  dropped: boolean;
  /** Parked; the exchange carries the acknowledgment. */
  deferred: boolean;
  /** Its own route refused the caller; `error` is what the door maps. */
  refused?: boolean;
  error?: unknown;
  /**
   * A handler ended the run with `outcome.fail`: no outer handler is asked,
   * and `answer` is what it prescribed for the caller.
   */
  decided?: { readonly answer?: EndingAnswer | undefined };
}

/** Whether the run has a result to hand its caller. */
export function hasCompleted(result: RunResult): boolean {
  return !(
    result.failed ||
    result.dropped ||
    result.deferred ||
    result.refused
  );
}
