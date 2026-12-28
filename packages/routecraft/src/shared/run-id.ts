import { randomUUID } from "node:crypto";

let lastMs = 0;
let count = 0;
/** `lastMs` as the first two groups of an id: many ids share a millisecond. */
let stamp = "00000000-0000";

function moveTo(ms: number): void {
  lastMs = ms;
  count = 0;
  const time = ms.toString(16).padStart(12, "0");
  stamp = `${time.slice(0, 8)}-${time.slice(8)}`;
}

/**
 * An id for an exchange or a journey: a UUID of version 7 (RFC 9562), so the
 * time, a count within that millisecond, then 62 random bits. Later ids sort
 * after earlier ones, also when the clock steps back, so a store appends to
 * its indexes instead of writing all over them.
 *
 * It tells when it was made and holds fewer random bits than `randomUUID()`:
 * never use it where knowing an id gives access.
 */
export function runId(now = Date.now()): string {
  if (now > lastMs) moveTo(now);
  else if (++count > 0xfff) moveTo(lastMs + 1);
  // The last two groups of a version 4 UUID are the same variant and random
  // bits, and randomUUID() serves them from a cache.
  return `${stamp}-${(0x7000 | count).toString(16)}-${randomUUID().slice(19)}`;
}
