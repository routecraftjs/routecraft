/**
 * Start measuring: the returned function answers the whole milliseconds since.
 *
 * Reads the monotonic clock. A difference between two `Date.now()` readings
 * is wrong, and can be negative, when the system clock is set in between.
 *
 * Works inside one process only. A moment another process has to understand,
 * such as an expiry or a stored timestamp, is a wall clock reading.
 *
 * @internal
 */
export function startTimer(): () => number {
  const started = performance.now();
  return () => Math.round(performance.now() - started);
}
