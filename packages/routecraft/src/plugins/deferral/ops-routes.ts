import type { PluginContext } from "../../kernel/plugin.ts";
import { rcError } from "../../error.ts";
import {
  DEFAULT_PAGE_SIZE,
  cursorScope,
  decodeCursor,
  encodeCursor,
  malformedCursor,
  PAGE_FIELDS,
  parsePageQuery,
} from "../ops/pagination.ts";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { opsInput } from "../ops/input.ts";
import { opsRoute } from "../ops/route.ts";
import type { CursorScope } from "../ops/pagination.ts";
import type { OpsDeferralSummary, OpsPage } from "../ops/types.ts";
import { opsItem } from "../ops/not-found.ts";
import type { DeferralRuntime } from "./index.ts";
import { summariseDeferral } from "../../kernel/continuation/types.ts";
import type {
  DeferralListCursor,
  DeferralState,
  DeferralStore,
  DeferralSummary,
} from "../../kernel/continuation/types.ts";

/**
 * The management listing of what an instance is waiting on, served as two
 * ops routes: `GET /ops/deferrals` and `GET /ops/deferrals/{id}`.
 *
 * Everything a reader needs is already on the record: what the work waits
 * for, when it was deferred, when it comes due, whether a delivery claim
 * is outstanding, how a settled one ended, the exchange that parked it and
 * who it ran as. Registered by the deferral plugin, so a context without
 * deferral has no such routes, and only while the introspection tier is on.
 */

/** The name a deferral cursor is bound to, beside its filters. */
const DEFERRALS_SCOPE = "deferrals";

/**
 * What a bare listing shows.
 *
 * Waiting, because the question an operator opens this with is what is
 * still owed an answer, and a settled deferral is history. `?state=settled`
 * asks for the history, and `?state=all` for both.
 */
const DEFAULT_STATE: DeferralState = "waiting";

/**
 * The keyset the ops cursor carries for this collection, rendered into
 * the opaque string the shared helpers page on.
 *
 * `deferredAt` is an epoch millisecond count rather than an ISO string so
 * the key cannot carry a second rendering of the same instant. The id is
 * read back as everything after the first separator, so an id may hold one.
 */
const KEY_SEPARATOR = "|";

function encodeKey(summary: DeferralSummary): string {
  return `${String(summary.deferredAt.getTime())}${KEY_SEPARATOR}${summary.id}`;
}

/**
 * Render a store's summary onto the wire.
 *
 * The one difference is the timestamps: a store answers in `Date` and the
 * wire has none, so they are rendered here rather than left for
 * `JSON.stringify` to do silently against a type that claims otherwise.
 * `by` is narrowed to the fields a listing may show; `actorSubject` is
 * part of the audit record and not part of this answer.
 */
function onWire(summary: DeferralSummary): OpsDeferralSummary {
  return {
    id: summary.id,
    routeId: summary.routeId,
    state: summary.state,
    waitingFor: summary.waitingFor,
    claimed: summary.claimed,
    deferredAt: summary.deferredAt.toISOString(),
    ...(summary.expiresAt !== undefined
      ? { expiresAt: summary.expiresAt.toISOString() }
      : {}),
    ...(summary.outcome !== undefined
      ? {
          outcome: {
            kind: summary.outcome.kind,
            at: summary.outcome.at.toISOString(),
            ...(summary.outcome.reason !== undefined
              ? { reason: summary.outcome.reason }
              : {}),
            ...(summary.outcome.by !== undefined
              ? {
                  by: {
                    subject: summary.outcome.by.subject,
                    ...(summary.outcome.by.issuer !== undefined
                      ? { issuer: summary.outcome.by.issuer }
                      : {}),
                    ...(summary.outcome.by.clientId !== undefined
                      ? { clientId: summary.outcome.by.clientId }
                      : {}),
                  },
                }
              : {}),
          },
        }
      : {}),
    ...(summary.exchangeId !== undefined
      ? { exchangeId: summary.exchangeId }
      : {}),
    ...(summary.principal !== undefined
      ? {
          principal: {
            subject: summary.principal.subject,
            ...(summary.principal.issuer !== undefined
              ? { issuer: summary.principal.issuer }
              : {}),
          },
        }
      : {}),
  };
}

/**
 * Read a cursor key back, refusing anything the store would have to guess
 * at. A malformed key is the caller's, and `RC5059` is the code the mount
 * answers as a 400 naming the rule, exactly as it does for a bad `limit`.
 */
function decodeKey(key: string): DeferralListCursor {
  const at = key.indexOf(KEY_SEPARATOR);
  const millis = at <= 0 ? Number.NaN : Number(key.slice(0, at));
  const id = at <= 0 ? "" : key.slice(at + 1);
  // Range-checked, not merely finite: JavaScript's time range stops at
  // 8.64e15 ms, so a finite value past it builds an Invalid Date that
  // sails through here and is caught one layer down by the store, whose
  // RC5044 the mount renders as a 500. A cursor a caller mangled is a
  // 400, and this is the layer that owns saying so.
  const deferredAt = new Date(millis);
  if (
    !Number.isFinite(millis) ||
    Number.isNaN(deferredAt.getTime()) ||
    id.length === 0
  ) {
    malformedCursor();
  }
  return { deferredAt, id };
}

/**
 * Bind a cursor to the filter that produced it, so a cursor minted under
 * one state or route filter is refused under another.
 */
function scopeOf(state: DeferralState | "all", routeId?: string): CursorScope {
  return cursorScope(DEFERRALS_SCOPE, state, routeId);
}

const DEFERRAL_LIST_INPUT = opsInput({
  state: {
    type: "enum",
    values: ["waiting", "settled", "all"],
    description: "Waiting (the default), settled, or all deferrals.",
  },
  route: {
    type: "string",
    maxLength: 256,
    description: "Only deferrals parked by this route id.",
  },
  ...PAGE_FIELDS,
});

type DeferralListQuery = StandardSchemaV1.InferOutput<
  typeof DEFERRAL_LIST_INPUT
>;

const DEFERRAL_ID_INPUT = opsInput(
  { id: { type: "string", maxLength: 256, description: "The deferral id." } },
  ["id"],
);

/**
 * The store's listing, or a refusal naming what is missing.
 *
 * The member is required on the interface, so this branch is unreachable
 * from typed code and exists for the consumers who do not reach it that
 * way: a JavaScript store, or an upgrade that skipped a typecheck.
 * Answering an empty page would be indistinguishable from an instance
 * with nothing deferred, which is the one answer this surface must never
 * give wrongly.
 *
 * @throws RC5066 when the configured store does not implement `list`
 */
function listingOf(store: DeferralStore): DeferralStore["list"] {
  if (typeof store.list !== "function") {
    throw rcError("RC5066", undefined, {
      message:
        'The deferral store configured on this context does not implement "list", which GET /ops/deferrals reads. Implement DeferralStore.list, or use one of the shipped backends (sqlite or memory).',
    });
  }
  return store.list.bind(store);
}

/**
 * The deferral store's reads as the ops routes answer them: one page of
 * summaries under the listing's filters, and one summary by id.
 *
 * @throws RC5066 when no runtime is bound or its store does not implement `list`
 * @throws RC5059 on a malformed cursor
 */
interface DeferralReads {
  list(query: DeferralListQuery): Promise<OpsPage<OpsDeferralSummary>>;
  get(id: string): Promise<OpsDeferralSummary | undefined>;
}

/**
 * Read deferrals through the runtime the plugin resolved, looked up per
 * call because the routes are registered before the runtime exists.
 *
 * @internal
 */
function deferralReads(
  continuations: () => DeferralRuntime | undefined,
): DeferralReads {
  return {
    async list(query) {
      const runtime = continuations();
      // Never an empty page: an empty listing is exactly the lie RC5066
      // exists to refuse, whatever the reason the store cannot answer.
      if (runtime === undefined) {
        throw rcError("RC5066", undefined, {
          message:
            "The deferral routes are registered but this context holds no deferral runtime, so there is no store to list.",
        });
      }
      const list = listingOf(runtime.store);
      const state = query.state ?? DEFAULT_STATE;
      const routeId = query.route;
      const scope = scopeOf(state, routeId);
      const page = parsePageQuery(query);
      const limit = page.limit ?? DEFAULT_PAGE_SIZE;
      const after =
        page.after === undefined
          ? undefined
          : decodeKey(decodeCursor(page.after, scope));
      // One more than the page, so "is there another page" is answered by
      // the read rather than by a count a concurrent defer would invalidate.
      const rows = await list({
        ...(state === "all" ? {} : { state }),
        ...(routeId !== undefined ? { routeId } : {}),
        limit: limit + 1,
        ...(after !== undefined ? { after } : {}),
      });
      const items = rows.slice(0, limit);
      const last = items[items.length - 1];
      return rows.length > limit && last !== undefined
        ? {
            items: items.map(onWire),
            nextCursor: encodeCursor(encodeKey(last), scope),
          }
        : { items: items.map(onWire) };
    },
    async get(id) {
      const runtime = continuations();
      if (runtime === undefined) return undefined;
      const deferral = await runtime.store.get(id);
      return deferral === undefined
        ? undefined
        : onWire(summariseDeferral(deferral));
    },
  };
}

/**
 * Register `GET /ops/deferrals` and `GET /ops/deferrals/{id}` as ops routes
 * under the introspection tier and the `ops:deferrals:read` scope.
 *
 * Called from the deferral plugin's `bind`; registers nothing without an ops
 * plugin or with the introspection tier off.
 *
 * @param c - The deferral plugin's context, which declares `optional: [OPS]`
 * @param continuations - The plugin's runtime, read per request
 * @internal
 */
export function registerDeferralRoutes(
  c: Pick<PluginContext, "lookup" | "routes">,
  continuations: () => DeferralRuntime | undefined,
): void {
  const reads = deferralReads(continuations);
  opsRoute(
    c,
    {
      id: "routecraft.ops.deferrals.list",
      tier: "introspection",
      scope: "ops:deferrals:read",
      path: "/deferrals",
      input: DEFERRAL_LIST_INPUT,
      tool: {
        name: "ops-deferrals-list",
        description:
          "List parked runs (deferrals) by state and route, a page at a time.",
      },
    },
    (route) => route.transform((query) => reads.list(query)),
  );
  opsRoute(
    c,
    {
      id: "routecraft.ops.deferrals.get",
      tier: "introspection",
      scope: "ops:deferrals:read",
      path: "/deferrals/:id",
      input: DEFERRAL_ID_INPUT,
      tool: {
        name: "ops-deferrals-get",
        description:
          "One parked run by deferral id: its route, state, what it waits for, when it expires and how it settled.",
      },
    },
    opsItem("deferral", ({ id }) => reads.get(id)),
  );
}
