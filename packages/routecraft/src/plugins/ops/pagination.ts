/**
 * Paging the management API's collections.
 *
 * Keyset cursors, matching `DeferralStore.findExpired`'s idiom rather
 * than inventing a second one. The reason is not consistency for its own
 * sake: the collections this API will grow (deferrals, exchange
 * history) are live and mutating while an operator reads them, and offset
 * paging over a mutating set silently skips rows and repeats others. That
 * surfaces as "the console lost a deferred payout", never as an error.
 *
 * A cursor is valid only for the filter that produced it, exactly as the
 * deferral store's cursor is valid only against the store that produced
 * it. Replaying one under a different filter would hand back a page from a
 * different result set with no way for the caller to notice, so it is
 * refused instead.
 */

import { rcError } from "../../error";
import { compareCodeUnits } from "../../shared/compare";
import type { OpsRouteFilter } from "./types";

/**
 * Page size when the caller names none.
 *
 * Exported so an ops route's collection defaults to the same number rather
 * than picking its own: two independent defaults that happen to agree
 * drift the moment one is changed, and the collections would then page
 * differently for no reason a reader could see.
 */
export const DEFAULT_PAGE_SIZE = 50;

/**
 * Largest page a caller may ask for. A bound rather than a preference: an
 * unbounded `limit` turns one request into an out-of-memory event.
 */
const MAX_PAGE_SIZE = 200;

/** A decoded cursor: where to resume, and the filter it was minted under. */
interface DecodedCursor {
  after: string;
  filter: string;
}

/**
 * The result set a cursor pages, for a collection the mount does not own:
 * an ops route's collection renders its own filter canonically (fixed field
 * order, absent fields as `null`) and hands the string here, so its
 * cursors are bound to its filters exactly as the route listing's are.
 */
export interface CursorScope {
  readonly fingerprint: string;
}

/** What binds a cursor: the route filter, or a contributor's own scope. */
export type PageFilter = OpsRouteFilter | CursorScope;

/**
 * The one refusal for a cursor this API cannot use.
 *
 * Named once because it is thrown from three places: both arms of
 * {@link decodeCursor} and any ops route decoding a keyset of
 * its own. Three copies of the sentence meant the same failure answered
 * differently depending on which half rejected it.
 *
 * @throws RC5059 always
 */
export function malformedCursor(): never {
  throw rcError("RC5059", undefined, {
    message:
      "The cursor is malformed. Pass back the `nextCursor` from the previous page unchanged, or omit it to start from the first page.",
  });
}

/**
 * Build a cursor scope for an ops route's collection: its name,
 * then its filter fields in a fixed order.
 *
 * A function rather than a paragraph a contributor re-reads and re-types.
 * The recipe fails silently when it is got wrong: leave a filter field
 * out of the fingerprint and the cursors it mints are honoured across
 * that filter, handing back a page of a different result set with no
 * error, which is the one thing the fingerprint exists to prevent.
 */
export function cursorScope(
  resource: string,
  ...fields: ReadonlyArray<string | number | boolean | null | undefined>
): CursorScope {
  return {
    fingerprint: JSON.stringify([resource, ...fields.map((f) => f ?? null)]),
  };
}

/**
 * Canonical rendering of a filter, used to bind a cursor to it.
 *
 * Field order is fixed here rather than taken from the caller's query
 * string, so the same filter written two ways produces one fingerprint and
 * a cursor survives a client that reorders its parameters.
 */
function fingerprintFilter(filter: PageFilter): string {
  if ("fingerprint" in filter) return filter.fingerprint;
  return JSON.stringify([
    filter.dispatchable ?? null,
    filter.id ?? null,
    filter.source ?? null,
  ]);
}

/**
 * The paging arguments every ops listing takes, as `opsInput` fields.
 *
 * @internal
 */
export const PAGE_FIELDS = {
  limit: {
    type: "integer",
    minimum: 1,
    maximum: MAX_PAGE_SIZE,
    description: `Items per page, at most ${String(MAX_PAGE_SIZE)}.`,
  },
  after: {
    type: "string",
    maxLength: 1024,
    description: "The nextCursor of the previous page, passed back unchanged.",
  },
} as const;

/**
 * Read `limit` and `after` off an ops route's query: a `limit` that is not
 * a positive integer is `RC5059`, which the ops mount answers as a 400
 * naming the rule. A read whose input carries {@link PAGE_FIELDS} has
 * refused one as `RC5065` before it gets here.
 */
export function parsePageQuery(query: {
  readonly limit?: number | string | undefined;
  readonly after?: string | undefined;
}): {
  limit?: number;
  after?: string;
} {
  const raw = query.limit;
  let limit: number | undefined;
  if (raw !== undefined) {
    limit = Number(raw);
    assertPageLimit(limit);
  }
  const after = query.after;
  return {
    ...(limit !== undefined ? { limit } : {}),
    ...(after !== undefined ? { after } : {}),
  };
}

/**
 * Reject a `limit` the API would otherwise have to guess at.
 *
 * Refused rather than clamped, as `assertSweepLimit` already does for the
 * deferral store: a caller that asked for 10000 and silently received 200
 * cannot tell a bounded page from a complete answer, and will read page one
 * forever believing it has everything.
 */
function assertPageLimit(limit: number | undefined): void {
  if (limit === undefined) return;
  if (!Number.isInteger(limit) || limit <= 0) {
    throw rcError("RC5059", undefined, {
      message: `The page limit must be a positive integer; received ${String(limit)}.`,
    });
  }
  if (limit > MAX_PAGE_SIZE) {
    throw rcError("RC5059", undefined, {
      message: `The page limit must not exceed ${String(MAX_PAGE_SIZE)}; received ${String(limit)}.`,
    });
  }
}

/**
 * Mint a cursor pointing just past `key`, bound to the filter that
 * produced the page.
 *
 * Opaque to the caller by construction: base64url of a shape this module
 * owns. A client that decodes it and constructs its own is outside the
 * contract, which is the point of publishing a string rather than a key.
 *
 * The key is whatever orders the contributor's own result set strictly:
 * {@link takePage} passes a row's `id`, and a collection ordered by
 * something else renders its keyset into one string and reads it back
 * itself. The deferral listing does that, ordering by `(deferredAt, id)`
 * because a deferral id says nothing about time.
 */
export function encodeCursor(key: string, filter: PageFilter): string {
  const payload: DecodedCursor = {
    after: key,
    filter: fingerprintFilter(filter),
  };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

/**
 * Decode a cursor and check it was minted under this same filter.
 *
 * Both failure modes are the caller's, and they are deliberately one code
 * with different messages: a garbled cursor and a cursor replayed under a
 * changed filter are both "this cursor cannot be used here", and neither
 * says anything about the data behind it.
 */
export function decodeCursor(cursor: string, filter: PageFilter): string {
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    malformedCursor();
  }
  const value = decoded as Partial<DecodedCursor> | null;
  if (
    value === null ||
    typeof value !== "object" ||
    typeof value.after !== "string" ||
    typeof value.filter !== "string"
  ) {
    malformedCursor();
  }
  if (value.filter !== fingerprintFilter(filter)) {
    throw rcError("RC5059", undefined, {
      message:
        "The cursor was produced under a different filter. A cursor pages one result set, so changing a filter starts a new listing: drop the cursor, or restore the filter it was issued under.",
    });
  }
  return value.after;
}

/**
 * Take one page from an id-ordered list.
 *
 * The list must already be sorted by `id` on the same strict total order
 * the cursor assumes; `compareCodeUnits` is that order.
 */
export function takePage<T extends { id: string }>(
  sorted: readonly T[],
  filter: PageFilter,
  limit: number | undefined,
  after: string | undefined,
): { items: T[]; nextCursor?: string } {
  assertPageLimit(limit);
  const size = limit ?? DEFAULT_PAGE_SIZE;
  const start =
    after === undefined
      ? 0
      : sorted.findIndex((item) => compareCodeUnits(item.id, after) > 0);
  // A cursor whose row has since disappeared is not an error: the next row
  // in order is exactly where the caller should resume, and findIndex
  // returning -1 means every remaining row sorts at or before it.
  if (start === -1) return { items: [] };
  const items = sorted.slice(start, start + size);
  const last = items[items.length - 1];
  const more = last !== undefined && start + size < sorted.length;
  return more
    ? { items, nextCursor: encodeCursor(last.id, filter) }
    : { items };
}
