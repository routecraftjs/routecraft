import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { expect } from "bun:test";

/**
 * Wire-parity helpers for the ops surface: observe a response as a client
 * sees it, and compare a set of observations with a committed snapshot.
 *
 * A snapshot is regenerated with `UPDATE_OPS_PARITY=1`, and only for a break
 * the ticket names.
 */

const HEADERS = [
  "content-type",
  "cache-control",
  "allow",
  "www-authenticate",
  "retry-after",
];

/** A response reduced to what a client can depend on. */
export interface Observed {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

/** Replace what differs per run (ids, times, ports, cursors) with placeholders. */
export function normalise(text: string, base: string): string {
  return text
    .replaceAll(base, "<base>")
    .replaceAll(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g,
      "<uuid>",
    )
    .replaceAll(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, "<time>")
    .replaceAll(/"uptime":[0-9.]+/g, '"uptime":"<n>"')
    .replaceAll(/"(next|nextCursor|cursor|after)":"[^"]+"/g, '"$1":"<cursor>"');
}

/** Fetch `path` under `base` and reduce the response to an {@link Observed}. */
export async function observeWire(
  base: string,
  path: string,
  init: RequestInit = {},
): Promise<Observed> {
  const res = await fetch(`${base}${path}`, init);
  const headers: Record<string, string> = {};
  for (const name of HEADERS) {
    const value = res.headers.get(name);
    if (value !== null) headers[name] = normalise(value, base);
  }
  const text = normalise(await res.text(), base);
  let body: unknown = text;
  try {
    body = text === "" ? null : JSON.parse(text);
  } catch {
    // A non-JSON body is pinned as text.
  }
  return { status: res.status, headers, body };
}

/** Assert `observed` equals the snapshot file, rewriting it first under `UPDATE_OPS_PARITY=1`. */
export function expectWireSnapshot(
  snapshot: string,
  observed: Record<string, unknown>,
): void {
  if (process.env["UPDATE_OPS_PARITY"] === "1") {
    writeFileSync(snapshot, `${JSON.stringify(observed, null, 2)}\n`);
  }
  expect(existsSync(snapshot)).toBe(true);
  expect(observed).toEqual(
    JSON.parse(readFileSync(snapshot, "utf8")) as Record<string, unknown>,
  );
}
