import { randomUUID } from "node:crypto";

let lastMs = 0;
let count = 0;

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
  if (now > lastMs) {
    lastMs = now;
    count = 0;
  } else if (++count > 0xfff) {
    lastMs++;
    count = 0;
  }
  const time = lastMs.toString(16).padStart(12, "0");
  // The last two groups of a version 4 UUID are the same variant and random
  // bits, and randomUUID() serves them from a cache.
  return `${time.slice(0, 8)}-${time.slice(8)}-${(0x7000 | count).toString(16)}-${randomUUID().slice(19)}`;
}
