import { randomBytes } from "node:crypto";
import { isBun } from "./runtime-env.ts";

interface BunIds {
  randomUUIDv7(): string;
}

let lastMs = 0;
let count = 0;

/**
 * UUID version 7 (RFC 9562): the time, a count within that millisecond, then
 * 62 random bits. A clock that steps back keeps the last time, so ids never
 * go back either.
 */
export function uuidV7(now = Date.now()): string {
  if (now > lastMs) {
    lastMs = now;
    count = 0;
  } else if (++count > 0xfff) {
    lastMs++;
    count = 0;
  }
  const time = lastMs.toString(16).padStart(12, "0");
  const random = randomBytes(8);
  random[0] = (random[0]! & 0x3f) | 0x80;
  const rest = random.toString("hex");
  const third = (0x7000 | count).toString(16);
  return `${time.slice(0, 8)}-${time.slice(8)}-${third}-${rest.slice(0, 4)}-${rest.slice(4)}`;
}

/**
 * An id for an exchange or a journey. Later ids sort after earlier ones, so a
 * store appends to its indexes instead of writing all over them. It tells when
 * it was made and holds fewer random bits than `randomUUID()`: never use it
 * where knowing an id gives access.
 */
export const runId: () => string = isBun()
  ? (globalThis as unknown as { Bun: BunIds }).Bun.randomUUIDv7
  : () => uuidV7();
