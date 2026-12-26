import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { z } from "zod";
import { asDeferred, testContext, type TestContext } from "@routecraft/testing";
import {
  DEFERS,
  TELEMETRY,
  craft,
  definePlugin,
  direct,
  noop,
  openTelemetryReader,
  rcCodeOf,
  simple,
  telemetryPlugin,
  type DeferringAdapter,
  type Enricher,
  type Exchange,
  type StepSignalContext,
  type TelemetryExchangeFilter,
  type TelemetryExchangeGroup,
  type TelemetryExchangeStatus,
  type TelemetryJourney,
  type TelemetryJourneyQuery,
  type TelemetryQueries,
  type TelemetryReader,
} from "@routecraft/routecraft";
import { SqliteConnection } from "../src/telemetry/sqlite-connection.ts";
import {
  countExchanges,
  exchangeWhere,
} from "../src/telemetry/exchange-rows.ts";
import { readJourney, readJourneys } from "../src/telemetry/journeys.ts";

const NOW = Date.now();
const FULL_SHAPE = {
  exchangeCausation: true,
  exchangeCaller: true,
  exchangeClient: true,
  exchangeTags: true,
  sortKeys: { events: true, logs: true, exchanges: true },
};

let testDir: string;
let dbPath: string;
let t: TestContext | undefined;
let reader: TelemetryReader | undefined;
let conn: SqliteConnection | undefined;

beforeEach(() => {
  testDir = resolve(tmpdir(), `routecraft-telemetry-journeys-${randomUUID()}`);
  mkdirSync(testDir, { recursive: true });
  dbPath = resolve(testDir, "telemetry.db");
});

afterEach(async () => {
  reader?.close();
  reader = undefined;
  conn?.close();
  conn = undefined;
  await t?.stop();
  t = undefined;
  rmSync(testDir, { recursive: true, force: true });
});

/** A time that many seconds after an hour ago, so every row is in the default range. */
function at(seconds: number): string {
  return new Date(NOW - 3_600_000 + seconds * 1_000).toISOString();
}

interface Row {
  id: string;
  /** Seconds from the start of the test's hour. */
  start: number;
  end?: number;
  status?: TelemetryExchangeStatus;
  route?: string;
  context?: string;
  journey?: string;
  cause?: string;
  deferral?: string;
  code?: string;
  subject?: string;
  issuer?: string;
  actor?: string;
  client?: string;
  tags?: string[];
}

/** Write rows straight to the store, in the order given. */
async function store(rows: readonly Row[]): Promise<void> {
  conn ??= (await SqliteConnection.open({ dbPath }))!;
  const insert = conn.db.prepare(
    `INSERT INTO exchanges (id, route_id, context_id, correlation_id, causation_id, status,
       started_at, completed_at, deferral_id, error_code,
       principal_subject, principal_issuer, actor_subject, client_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const tag = conn.db.prepare(
    "INSERT INTO exchange_tags (tag, exchange_id, context_id, position) SELECT value, ?, ?, key FROM json_each(?)",
  );
  conn.db.exec("BEGIN");
  for (const row of rows) {
    const context = row.context ?? "c";
    insert.run(
      row.id,
      row.route ?? "r",
      context,
      row.journey ?? "j",
      row.cause ?? null,
      row.status ?? "completed",
      at(row.start),
      row.end === undefined ? null : at(row.end),
      row.deferral ?? null,
      row.code ?? null,
      row.subject ?? null,
      row.issuer ?? null,
      row.actor ?? null,
      row.client ?? null,
    );
    if (row.tags) tag.run(row.id, context, JSON.stringify(row.tags));
  }
  conn.db.exec("COMMIT");
  reader ??= await openTelemetryReader({ dbPath });
}

/** The writer's connection as the reads take it. */
function openStore(closed: () => boolean = () => false) {
  return { db: conn!.db, shape: FULL_SHAPE, isLive: undefined, closed };
}

/** Every page of a journey list, as correlation ids. */
async function pages(query: TelemetryJourneyQuery): Promise<string[][]> {
  const found: string[][] = [];
  let cursor: string | undefined;
  do {
    const page = await reader!.journeys({
      ...query,
      ...(cursor !== undefined ? { cursor } : {}),
    });
    found.push(page.items.map((journey) => journey.correlationId));
    cursor = page.next;
  } while (cursor !== undefined);
  return found;
}

async function codeOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error: unknown) {
    return String(rcCodeOf(error));
  }
  return "no error";
}

describe("exchange filters and counts", () => {
  const ROWS: Row[] = [
    {
      id: "a",
      start: 1,
      route: "in",
      subject: "ana",
      issuer: "i1",
      client: "portal",
      tags: ["mail", "vip"],
    },
    {
      id: "b",
      start: 2,
      route: "in",
      status: "failed",
      code: "RC5001",
      subject: "ana",
      issuer: "i2",
      actor: "agent:max",
      client: "cli",
      tags: ["mail"],
    },
    {
      id: "c",
      start: 3,
      route: "out",
      status: "refused",
      code: "RC5021",
      subject: "bob",
    },
    { id: "d", start: 4, route: "out", status: "started", journey: "other" },
    { id: "e", start: 5, route: "out", journey: "other", tags: ["vip"] },
  ];

  /**
   * @case Each new filter, alone and combined
   * @preconditions Five exchanges that differ in status, actor, client and tags
   * @expectedResult Every filter returns exactly the rows that carry the value, newest first
   */
  test("filters by status list, actor, client and tag", async () => {
    await store(ROWS);
    const cases: Array<[TelemetryExchangeFilter, string[]]> = [
      [{ status: "failed" }, ["b"]],
      [{ status: ["failed", "refused"] }, ["c", "b"]],
      [{ status: [] }, []],
      [{ actor: "agent:max" }, ["b"]],
      [{ clientId: "portal" }, ["a"]],
      [{ tag: "mail" }, ["b", "a"]],
      [{ tag: "vip" }, ["e", "a"]],
      [{ tag: "mail", status: ["completed"] }, ["a"]],
      [{ tag: "absent" }, []],
    ];
    for (const [filter, ids] of cases) {
      const page = reader!.exchanges(filter);
      expect([filter, page.items.map((row) => row.id)]).toEqual([filter, ids]);
      expect(page.total).toBe(ids.length);
    }
    expect(reader!.exchange("a")).toMatchObject({
      tags: ["mail", "vip"],
      principal: { subject: "ana", clientId: "portal" },
    });
    expect(reader!.exchange("d")!.tags).toEqual([]);
  });

  /**
   * @case A cursor belongs to the filter that made it
   * @preconditions A first page of one row under a tag filter
   * @expectedResult The cursor reads the next row under the same filter and is refused under another tag, client, actor or status list
   */
  test("binds a cursor to the new filters", async () => {
    await store(ROWS);
    const first = reader!.exchanges({ tag: "mail", limit: 1 });
    const cursor = first.next!;
    expect(
      reader!.exchanges({ tag: "mail", limit: 1, cursor }).items[0]!.id,
    ).toBe("a");
    for (const other of [
      { tag: "vip" },
      { tag: "mail", clientId: "cli" },
      { tag: "mail", actor: "agent:max" },
      { tag: "mail", status: ["failed"] as const },
    ]) {
      expect(() => reader!.exchanges({ ...other, cursor })).toThrow(
        expect.objectContaining({ rc: "RC5059" }),
      );
    }
  });

  /**
   * @case Counting the same exchanges by each group
   * @preconditions The five exchanges; two subjects "ana" of different issuers
   * @expectedResult Each group adds up to the matching rows, largest first, with null for exchanges that have no value and the issuer beside a subject
   */
  test("counts by every group", async () => {
    await store(ROWS);
    const counted = async (
      by: TelemetryExchangeGroup,
      filter: TelemetryExchangeFilter = {},
    ) =>
      (await reader!.exchangeCounts(filter, by)).map(
        ({ value, count }) => [value, count] as const,
      );
    expect(await counted("route")).toEqual([
      ["out", 3],
      ["in", 2],
    ]);
    expect(await counted("status")).toEqual([
      ["completed", 2],
      ["failed", 1],
      ["refused", 1],
      ["started", 1],
    ]);
    expect(await counted("errorCode")).toEqual([
      [null, 3],
      ["RC5001", 1],
      ["RC5021", 1],
    ]);
    expect(await counted("actor")).toEqual([
      [null, 4],
      ["agent:max", 1],
    ]);
    expect(await counted("client")).toEqual([
      [null, 3],
      ["cli", 1],
      ["portal", 1],
    ]);
    expect(await reader!.exchangeCounts({}, "principal")).toEqual([
      { value: null, issuer: null, count: 2 },
      { value: "ana", issuer: "i1", count: 1 },
      { value: "ana", issuer: "i2", count: 1 },
      { value: "bob", issuer: null, count: 1 },
    ]);
    expect(await counted("status", { tag: "mail" })).toEqual([
      ["completed", 1],
      ["failed", 1],
    ]);
    expect(await counted("route", { correlationId: "other" })).toEqual([
      ["out", 2],
    ]);
    expect(await counted("route", { ids: ["a", "e"] })).toEqual([
      ["in", 1],
      ["out", 1],
    ]);
    expect(await counted("route", { ids: [] })).toEqual([]);
  });

  /**
   * @case Equal counts, one of them for a missing subject and one for a subject named "null"
   * @preconditions One exchange each for "ana", "null" and nobody
   * @expectedResult The missing subject comes first and the others follow in text order
   */
  test("orders equal counts with the missing value first", async () => {
    await store([
      { id: "a", start: 1, subject: "null" },
      { id: "b", start: 2 },
      { id: "c", start: 3, subject: "ana" },
    ]);
    expect(
      (await reader!.exchangeCounts({}, "principal")).map((row) => row.value),
    ).toEqual([null, "ana", "null"]);
  });

  /**
   * @case A count over more rows than one slice, with many starting at the same instant
   * @preconditions 25,000 exchanges, 5 to each instant, and one from two days ago
   * @expectedResult The count is exact, leaves the old one out by default and finds it when `from` reaches it
   */
  test("counts across slices exactly", async () => {
    await store(
      Array.from({ length: 25_000 }, (_, i) => ({
        id: `x${String(i)}`,
        start: Math.trunc(i / 5) / 10,
        route: i % 2 === 0 ? "even" : "odd",
      })),
    );
    await store([{ id: "old", start: -2 * 86_400, route: "old" }]);
    expect(await reader!.exchangeCounts({}, "route")).toEqual([
      { value: "even", count: 12_500 },
      { value: "odd", count: 12_500 },
    ]);
    expect(
      await reader!.exchangeCounts({ from: at(-3 * 86_400) }, "status"),
    ).toEqual([{ value: "completed", count: 25_001 }]);
    expect(
      await reader!.exchangeCounts({ from: at(10), to: at(20) }, "status"),
    ).toEqual([{ value: "completed", count: 500 }]);
  });

  /**
   * @case A store written before the client column and the tag table existed
   * @preconditions A store with both removed, opened read only
   * @expectedResult Rows read with no client and no tags, the filters find nothing, and counting by client finds only null
   */
  test("reads a store without clients and tags", async () => {
    await store(ROWS);
    reader!.close();
    conn!.close();
    conn = undefined;
    const db = new Database(dbPath);
    db.exec(
      "DROP TABLE exchange_tags; DROP INDEX idx_exchanges_client_order; ALTER TABLE exchanges DROP COLUMN client_id",
    );
    db.close();
    reader = await openTelemetryReader({ dbPath });
    expect(reader.exchange("a")).toMatchObject({
      tags: [],
      principal: { subject: "ana", clientId: null },
    });
    expect(reader.exchanges({ tag: "mail" }).items).toEqual([]);
    expect(reader.exchanges({ clientId: "portal" }).items).toEqual([]);
    expect(await reader.exchangeCounts({ tag: "mail" }, "route")).toEqual([]);
    expect(await reader.exchangeCounts({}, "client")).toEqual([
      { value: null, count: 5 },
    ]);
    expect((await reader.journeys()).items).toHaveLength(2);
  });

  /**
   * @case The caller asks for something the reader does not know
   * @preconditions An unknown status in a list, an unknown group, a bad time and an unknown journey status
   * @expectedResult RC5003 each time
   */
  test("refuses unknown values", async () => {
    await store(ROWS);
    const nope = ["completed", "nope"] as unknown as TelemetryExchangeStatus[];
    expect(() => reader!.exchanges({ status: nope })).toThrow(
      expect.objectContaining({ rc: "RC5003" }),
    );
    const refused: Array<() => Promise<unknown>> = [
      () => reader!.exchangeCounts({}, "nope" as TelemetryExchangeGroup),
      () => reader!.exchangeCounts({ status: nope }, "route"),
      () => reader!.exchangeCounts({ from: "yesterday" }, "route"),
      () => reader!.journeys({ status: "nope" as "running" }),
      () => reader!.journeys({ to: "tomorrow" }),
    ];
    for (const run of refused) expect(await codeOf(run)).toBe("RC5003");
  });

  /**
   * @case An exchange leaves the store with its tags
   * @preconditions An old tagged exchange and a recent one, with an exchange age of one day
   * @expectedResult After pruning, only the recent exchange's tags are left
   */
  test("prunes tags with their exchange", async () => {
    await store([
      { id: "old", start: -3 * 86_400, end: -3 * 86_400, tags: ["mail"] },
      { id: "new", start: 1, end: 2, tags: ["mail"] },
    ]);
    conn!.prune({ exchanges: 86_400_000 }, NOW);
    const held = conn!.db.prepare(
      "SELECT exchange_id AS id FROM exchange_tags",
    );
    expect(held.all()).toEqual([{ id: "new" }]);
  });
});

describe("journeys", () => {
  /**
   * @case A journey of three routes, one of which failed after the root completed
   * @preconditions A root, a child on another route that ran twice, once failed, and a cause that is not stored on the root
   * @expectedResult One row: root by its dangling cause, completed by its root, one failure, the span of its times, and each route's states in order of first start
   */
  test("folds a journey into one row", async () => {
    await store([
      { id: "root", start: 1, end: 9, cause: "gone", route: "in" },
      { id: "k1", start: 2, end: 3, cause: "root", route: "out" },
      {
        id: "k2",
        start: 4,
        end: 12,
        cause: "root",
        route: "out",
        status: "failed",
      },
      { id: "else", start: 5, end: 6, journey: "other" },
    ]);
    const { items } = await reader!.journeys();
    expect(items.map((j) => j.correlationId)).toEqual(["other", "j"]);
    const { root, ...rest } = items[1]!;
    expect(root).toMatchObject({ id: "root", causationId: "gone" });
    expect(rest).toEqual({
      correlationId: "j",
      status: "completed",
      exchangeCount: 3,
      failedCount: 1,
      startedAt: at(1),
      endedAt: at(12),
      parked: false,
      routes: [
        { routeId: "in", startedAt: at(1), statuses: { completed: 1 } },
        {
          routeId: "out",
          startedAt: at(2),
          statuses: { completed: 1, failed: 1 },
        },
      ],
    });
    const detail = await reader!.journey("j");
    const { exchanges, ...summary } = detail!;
    expect(summary).toEqual(items[1]!);
    expect(exchanges.map((e) => [e.id, e.causationId])).toEqual([
      ["root", "gone"],
      ["k1", "root"],
      ["k2", "root"],
    ]);
    expect(await reader!.journey("absent")).toBeNull();
  });

  /**
   * @case What a journey's exchanges make of its status
   * @preconditions One journey per state its root can end in, some with a child in another state
   * @expectedResult Running while any exchange runs or is parked, otherwise what the root ended as; every failure kind reads as failed
   */
  test("derives a journey's status", async () => {
    const cases: Array<
      [
        root: TelemetryExchangeStatus,
        child: TelemetryExchangeStatus,
        journey: TelemetryJourney["status"],
      ]
    > = [
      ["completed", "completed", "completed"],
      ["completed", "failed", "completed"],
      ["completed", "started", "running"],
      ["completed", "deferred", "running"],
      ["started", "completed", "running"],
      ["dropped", "completed", "dropped"],
      ["failed", "completed", "failed"],
      ["refused", "completed", "failed"],
      ["denied", "completed", "failed"],
      ["expired", "completed", "failed"],
    ];
    await store(
      cases.flatMap(([root, child], i) => {
        const journey = `j${String(i)}`;
        const id = `${journey}-root`;
        return [
          { id, start: i * 10, end: i * 10 + 1, status: root, journey },
          {
            id: `${journey}-child`,
            start: i * 10 + 2,
            end: i * 10 + 3,
            status: child,
            journey,
            cause: id,
          },
        ];
      }),
    );
    const { items } = await reader!.journeys();
    const byId = new Map(items.map((j) => [j.correlationId, j]));
    for (const [i, [root, child, status]] of cases.entries()) {
      const journey = byId.get(`j${String(i)}`)!;
      expect([root, child, journey.status]).toEqual([root, child, status]);
      expect(journey.endedAt === null).toBe(status === "running");
    }
    const some = await reader!.journeys({ status: ["dropped", "completed"] });
    expect(some.items.map((j) => j.correlationId)).toEqual(["j5", "j1", "j0"]);
  });

  /**
   * @case A run that parked in one run of the application and was resumed in the next
   * @preconditions Two rows under one exchange id in two contexts: the first resumed, with a cause, a caller and tags; the second completed, naming the resume door as its cause
   * @expectedResult One exchange: start and cause of the first, outcome of the second, the caller and tags kept, and the journey counted as parked
   */
  test("counts a resumed run once", async () => {
    await store([
      { id: "root", start: 0, end: 1 },
      {
        id: "x",
        start: 1,
        end: 2,
        status: "resumed",
        context: "before",
        cause: "root",
        deferral: "d1",
        subject: "ana",
        tags: ["mail"],
      },
      { id: "x", start: 50, end: 60, context: "after", cause: "door" },
    ]);
    const journey = (await reader!.journey("j"))!;
    expect(journey).toMatchObject({
      status: "completed",
      exchangeCount: 2,
      parked: true,
      endedAt: at(60),
    });
    expect(journey.exchanges[1]).toMatchObject({
      id: "x",
      contextId: "after",
      status: "completed",
      startedAt: at(1),
      causationId: "root",
      deferralId: "d1",
      principal: { subject: "ana" },
      tags: ["mail"],
    });
    expect((await reader!.journeys()).items).toHaveLength(1);
  });

  /**
   * @case An application that died, read by the application that runs now
   * @preconditions A started row of a context that is gone and one of a running context, read once by the application's own reader and once by a standalone one
   * @expectedResult The application reads the first as interrupted and the second as running; the standalone reader cannot tell and reads both as running
   */
  test("reads a crashed run as interrupted", async () => {
    await store([
      { id: "crashed", start: 1, status: "started", journey: "dead" },
      { id: "after", start: 2, end: 3, cause: "crashed", journey: "dead" },
    ]);
    const seen: { queries?: TelemetryQueries | undefined } = {};
    const release = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    t = await testContext()
      .with({
        plugins: [
          telemetryPlugin({ sqlite: { dbPath, eventFlushInterval: 20 } }),
          definePlugin({
            id: "test.journeys",
            requires: [TELEMETRY],
            bind(c) {
              seen.queries = c.require(TELEMETRY).reader;
            },
          }),
        ],
      })
      .routes(
        craft()
          .id("slow")
          .from(direct())
          .process(async (ex) => {
            entered.resolve();
            await release.promise;
            return ex;
          }),
      )
      .build();
    await t.startAndWaitReady();
    const sent = t.client.sendDirect("slow", "x");
    await entered.promise;

    const own = (await seen.queries!.journeys()).items;
    const slow = own.find((j) => j.root.routeId === "slow")!;
    const dead = own.find((j) => j.correlationId === "dead")!;
    expect(slow.status).toBe("running");
    expect(dead).toMatchObject({
      status: "interrupted",
      endedAt: at(3),
      root: { status: "interrupted" },
      routes: [{ statuses: { interrupted: 1, completed: 1 } }],
    });
    expect((await reader!.journey("dead"))!.status).toBe("running");
    release.resolve();
    await sent;
  });

  /**
   * @case Paging through journeys whose exchanges interleave
   * @preconditions 30 journeys of 4 exchanges each, started round robin so every journey spans the whole range, some at the same instant
   * @expectedResult Every journey appears exactly once across pages, whole, by its newest exchange
   */
  test("pages without repeating or cutting a journey", async () => {
    const rows = Array.from({ length: 120 }, (_, i) => ({
      id: `x${String(i)}`,
      start: Math.trunc(i / 3),
      end: 200,
      journey: `j${String(i % 30)}`,
    }));
    await store(rows);
    const found = await pages({ limit: 7 });
    expect(found.flat()).toEqual(
      Array.from({ length: 30 }, (_, i) => `j${String(29 - i)}`),
    );
    expect(found.map((page) => page.length)).toEqual([7, 7, 7, 7, 2]);
    const all = await reader!.journeys({ limit: 100 });
    expect(all.next).toBeUndefined();
    expect(all.items.every((j) => j.exchangeCount === 4)).toBe(true);
  });

  /**
   * @case A journey that moves on while its list is being paged
   * @preconditions A first page of one journey; then the journey of that page and one still to come each start another exchange
   * @expectedResult The rest of the pages hold every other journey once and the first one not again
   */
  test("keeps its place while journeys move on", async () => {
    await store(
      ["a", "b", "c"].map((journey, i) => ({ id: journey, start: i, journey })),
    );
    const first = await reader!.journeys({ limit: 1 });
    expect(first.items[0]!.correlationId).toBe("c");
    const later = (Date.now() - NOW) / 1_000 + 3_600 + 5;
    await store([
      { id: "c2", start: later, journey: "c" },
      { id: "a2", start: later, journey: "a" },
    ]);
    const rest = await reader!.journeys({ cursor: first.next! });
    expect(rest.items.map((j) => [j.correlationId, j.exchangeCount])).toEqual([
      ["b", 1],
      ["a", 2],
    ]);
  });

  /**
   * @case Which journeys a range and a set of correlation ids name
   * @preconditions A journey from two days ago, one that started then and is still active today, and one from today
   * @expectedResult The default range finds the last two, whole; naming ids reaches the old one; `from` and `to` pick by any exchange in the range; an empty set finds none
   */
  test("reads a range or a set of journeys", async () => {
    const OLD = -2 * 86_400;
    await store([
      { id: "old", start: OLD, journey: "old" },
      { id: "long1", start: OLD + 5, journey: "long" },
      { id: "long2", start: 5, journey: "long", cause: "long1" },
      { id: "new", start: 1, journey: "new" },
    ]);
    const recent = (await reader!.journeys()).items;
    expect(recent.map((j) => [j.correlationId, j.exchangeCount])).toEqual([
      ["long", 2],
      ["new", 1],
    ]);
    expect(recent[0]!.root.id).toBe("long1");
    const cases: Array<[TelemetryJourneyQuery, string[]]> = [
      [{ correlationIds: ["old", "new", "nope", "old"] }, ["new", "old"]],
      [{ correlationIds: ["old", "new"], from: at(0) }, ["new"]],
      [{ correlationIds: [] }, []],
      [{ from: at(OLD - 1), to: at(OLD + 10) }, ["long", "old"]],
      [{ from: at(OLD - 1) }, ["long", "new", "old"]],
      [{ to: at(OLD + 1) }, ["old"]],
    ];
    for (const [query, ids] of cases) {
      expect([query, (await pages(query)).flat()]).toEqual([query, ids]);
      expect([query, (await pages({ ...query, limit: 1 })).flat()]).toEqual([
        query,
        ids,
      ]);
    }
  });

  /**
   * @case A read that runs out of time before it finds anything
   * @preconditions 40 completed journeys, a search for a failed one that is the oldest, and a time budget of 0
   * @expectedResult Each page moves on by at least one journey and names the next, and the failed journey is found in the end
   */
  test("stops at its time budget with a cursor", async () => {
    await store([
      { id: "bad", start: 0, journey: "bad", status: "failed" },
      ...Array.from({ length: 40 }, (_, i) => ({
        id: `x${String(i)}`,
        start: i + 1,
        journey: `j${String(i)}`,
      })),
    ]);
    const live = openStore();
    const found: string[] = [];
    let cursor: string | undefined;
    let reads = 0;
    do {
      const page = await readJourneys(
        live,
        { status: "failed", ...(cursor !== undefined ? { cursor } : {}) },
        0,
      );
      found.push(...page.items.map((j) => j.correlationId));
      cursor = page.next;
      reads += 1;
    } while (cursor !== undefined && reads < 100);
    expect(found).toEqual(["bad"]);
    expect(reads).toBeGreaterThan(10);
  });

  /**
   * @case One journey with more exchanges than a slice holds
   * @preconditions 12,000 exchanges of one journey, several at each instant
   * @expectedResult Every exchange is read once, and other work runs while it is read
   */
  test("reads a long journey whole without blocking", async () => {
    await store(
      Array.from({ length: 12_000 }, (_, i) => ({
        id: `x${String(i)}`,
        start: Math.trunc(i / 7) / 10,
        ...(i > 0 ? { cause: "x0" } : {}),
      })),
    );
    let turns = 0;
    let reading = true;
    const other = (): void => {
      turns += 1;
      if (reading) setImmediate(other);
    };
    setImmediate(other);
    const journey = (await reader!.journey("j"))!;
    reading = false;
    expect(journey.exchangeCount).toBe(12_000);
    expect(journey.root.id).toBe("x0");
    expect(turns).toBeGreaterThan(0);
  });

  /**
   * @case The rest of a long journey's rows do not hold the event loop
   * @preconditions One journey of 60,000 exchanges, more rows than a scan reads at once, and an older journey behind it
   * @expectedResult Other work runs again and again after the long journey was read, and both are listed
   */
  test("gives way while it skips a journey's other rows", async () => {
    await store([
      { id: "older", start: -1, journey: "older" },
      ...Array.from({ length: 60_000 }, (_, i) => ({
        id: `x${String(i)}`,
        start: i / 100,
      })),
    ]);
    let looks = 0;
    const page = await readJourneys(
      openStore(() => {
        looks += 1;
        return false;
      }),
      {},
      60_000,
    );
    expect(page.items.map((j) => [j.correlationId, j.exchangeCount])).toEqual([
      ["j", 60_000],
      ["older", 1],
    ]);
    expect(looks).toBeGreaterThan(60_000);
  });

  /**
   * @case The reader is closed while a read lets other work run
   * @preconditions A journey and a range of more rows than one slice; a store that reports closed at the first look
   * @expectedResult The list ends with a cursor from which the unread journey is found; the single journey and the count reject with RC5010 instead of a partial answer
   */
  test("ends its reads when the reader closes", async () => {
    await store(
      Array.from({ length: 30_000 }, (_, i) => ({
        id: `x${String(i)}`,
        start: i / 100,
      })),
    );
    const closing = openStore(() => true);
    const page = await readJourneys(closing, {});
    expect(page.items).toEqual([]);
    const rest = await reader!.journeys({ cursor: page.next! });
    expect(rest.items.map((j) => j.exchangeCount)).toEqual([30_000]);
    expect(await codeOf(() => readJourney(closing, "j"))).toBe("RC5010");
    expect(await codeOf(() => countExchanges(closing, {}, "route"))).toBe(
      "RC5010",
    );
  });

  /**
   * @case A cursor that is not one of this list's
   * @preconditions A garbage cursor, and a real one replayed with another status, range or set of ids
   * @expectedResult RC5059 each time
   */
  test("refuses a foreign cursor", async () => {
    await store([
      { id: "a", start: 1, journey: "a" },
      { id: "b", start: 2, journey: "b" },
    ]);
    const cursor = (await reader!.journeys({ limit: 1 })).next!;
    const queries: TelemetryJourneyQuery[] = [
      { cursor: "garbage" },
      { cursor, status: "failed" },
      { cursor, from: at(0) },
      { cursor, correlationIds: ["a"] },
    ];
    for (const query of queries) {
      expect(await codeOf(() => reader!.journeys(query))).toBe("RC5059");
    }
  });

  /**
   * @case Every read of the exchange lists goes through an index
   * @preconditions The writer's schema
   * @expectedResult No query plan scans the exchanges table for a filter by tag, client, actor or journey
   */
  test("filters through indexes", async () => {
    await store([{ id: "a", start: 1 }]);
    for (const filter of [
      { tag: "mail" },
      { clientId: "portal" },
      { actor: "agent" },
      { correlationId: "j" },
    ]) {
      const { where, params } = exchangeWhere(filter, FULL_SHAPE)!;
      const plan = conn!.db
        .prepare(
          `EXPLAIN QUERY PLAN SELECT id FROM exchanges WHERE ${where.join(" AND ")}`,
        )
        .all(...params) as Array<{ detail: string }>;
      const scans = plan.filter((step) => step.detail === "SCAN exchanges");
      expect([filter, scans]).toEqual([filter, []]);
    }
  });
});

describe("recording clients and tags", () => {
  const Approval = z.object({ approved: z.boolean() });

  /**
   * @case A tagged exchange of a caller that came through an OAuth client
   * @preconditions A route that authenticates with a client id, adds two tags and completes; one that drops and one that fails after tagging; a route tag that is not an exchange tag
   * @expectedResult Each row carries its client and its own tags, and each ending event names the tags; an untagged exchange's event has none
   */
  test("stores the client and the tags of an ended run", async () => {
    const events: Array<[string, unknown]> = [];
    const note = (name: string) => (e: { details: { tags?: unknown } }) => {
      events.push([name, e.details.tags]);
    };
    t = await testContext()
      .with({
        plugins: [
          telemetryPlugin({ sqlite: { dbPath, eventFlushInterval: 20 } }),
        ],
      })
      .on("route:exchange:completed", note("completed"))
      .on("route:exchange:dropped", note("dropped"))
      .on("route:exchange:failed", note("failed"))
      .routes([
        craft()
          .id("done")
          .tag("route.tag")
          .from(simple(["a"]))
          .authenticate(() => ({
            scheme: "test",
            subject: "ana",
            clientId: "portal",
          }))
          .tag(["mail", "vip"])
          .to(noop()),
        craft()
          .id("gone")
          .from(simple(["a"]))
          .tag("dropped")
          .filter(() => false)
          .to(noop()),
        craft()
          .id("broke")
          .from(simple(["a"]))
          .tag("broken")
          .process(() => {
            throw new Error("no");
          }),
        craft()
          .id("plain")
          .from(simple(["a"]))
          .to(noop()),
      ])
      .build();
    await t.test().catch(() => undefined);
    await t.stop();
    t = undefined;

    reader = await openTelemetryReader({ dbPath });
    const row = (routeId: string) => reader!.exchanges({ routeId }).items[0]!;
    expect(row("done")).toMatchObject({
      status: "completed",
      principal: { subject: "ana", clientId: "portal" },
      tags: ["mail", "vip"],
    });
    expect(row("gone")).toMatchObject({ status: "dropped", tags: ["dropped"] });
    expect(row("broke")).toMatchObject({ status: "failed", tags: ["broken"] });
    expect(row("plain").tags).toEqual([]);
    const tagged = events.filter(([, tags]) => tags !== undefined);
    expect(tagged).toHaveLength(3);
    expect(tagged).toEqual(
      expect.arrayContaining([
        ["completed", ["mail", "vip"]],
        ["dropped", ["dropped"]],
        ["failed", ["broken"]],
      ]),
    );
  });

  /**
   * @case Tags across a park and a resume in one run of the application
   * @preconditions A route that tags, parks at a .defer() site and tags again after it resumed
   * @expectedResult The parked row already carries the first tag; the completed row carries both, in order, and the journey counts as parked
   */
  test("stores tags at the park and adds the later ones", async () => {
    const parks: Enricher<unknown, unknown> & DeferringAdapter = {
      [DEFERS]: () => ({ revival: "this-step" }),
      fetch: (_ex: Exchange<unknown>, ctx?: StepSignalContext) =>
        ctx?.defer?.revived !== undefined
          ? "resumed"
          : ctx!.defer!({ input: Approval, ttl: "1h" }),
    };
    t = await testContext()
      .with({
        deferral: {},
        plugins: [
          telemetryPlugin({ sqlite: { dbPath, eventFlushInterval: 20 } }),
        ],
      })
      .routes([
        craft()
          .id("parks")
          .from(direct())
          .tag("asked")
          .enrich(parks)
          .tag("answered")
          .to(noop()),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();
    const deferred = asDeferred(await t.client.sendDirect("parks", "work"));
    reader = await openTelemetryReader({ dbPath });
    const parked = reader.exchanges({ routeId: "parks" }).items[0]!;
    expect(parked).toMatchObject({ status: "deferred", tags: ["asked"] });
    expect((await reader.journey(parked.correlationId))!.status).toBe(
      "running",
    );
    await t.client.sendDirect("answers", {
      token: deferred.token,
      input: { approved: true },
    });
    await t.stop();
    t = undefined;
    expect(reader.exchange(parked.id)).toMatchObject({
      status: "completed",
      tags: ["asked", "answered"],
    });
    expect(await reader.journey(parked.correlationId)).toMatchObject({
      status: "completed",
      parked: true,
    });
  });
});
