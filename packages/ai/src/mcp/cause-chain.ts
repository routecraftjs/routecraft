/**
 * The first value `pick` finds on `error` or the causes it wraps, bounded
 * against a chain that points back at itself.
 *
 * @internal
 */
export function firstInCauses<T>(
  error: unknown,
  pick: (link: Error) => T | undefined,
): T | undefined {
  let current = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth++) {
    const found = pick(current);
    if (found !== undefined) return found;
    current = current.cause;
  }
  return undefined;
}
