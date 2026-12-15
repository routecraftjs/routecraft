import { afterAll, afterEach, describe, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SqliteDeferralStore,
  stepStateFingerprint,
  type NewDeferral,
} from "@routecraft/routecraft";

/**
 * Cross-runtime contract for the durable deferral store.
 *
 * The store has a genuine runtime-specific driver split (`bun:sqlite` under
 * Bun, `better-sqlite3` under Node, per the decision recorded in
 * `src/shared/sqlite/driver.ts`), and the whole point of the feature is
 * that a deferred exchange survives a restart. So the properties that make
 * durability real, a record that reads back after a reopen and a
 * compare-and-swap that produces exactly one winner, are proven on both
 * runtimes rather than on whichever one CI happens to run first.
 *
 * The suite itself is runtime-agnostic: it opens a store and asserts on
 * behaviour, and the driver resolution underneath is what differs. The
 * `adapter-cross-runtime` CI jobs run this file once per runtime.
 */

const scratch = mkdtempSync(join(tmpdir(), "rc-deferral-cross-"));

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function record(overrides: Partial<NewDeferral> = {}): NewDeferral {
  return {
    id: "def-1",
    format: 3,
    routeId: "payout",
    position: 2,
    continuationHash: "c".repeat(64),
    actionFingerprint: "f".repeat(64),
    exchange: {
      body: { amountCents: 50_000 },
      headers: { "routecraft.id": "ex-1" },
    },
    schema: { hash: "e".repeat(64) },
    waitingFor: "resume",
    deferredAt: new Date("2026-08-10T09:00:00.000Z"),
    ...overrides,
  };
}

describe("deferral store (cross-runtime)", () => {
  let store: SqliteDeferralStore | undefined;

  // Closing on the last line of each test leaks a handle whenever an
  // assertion fails first, and the afterAll rmSync then fails on top of the
  // real failure.
  afterEach(async () => {
    if (store) await store.close();
    store = undefined;
  });

  /**
   * @case The runtime resolves the driver its split prescribes
   * @preconditions A store opened on the current runtime
   * @expectedResult Bun reports bun:sqlite, Node reports better-sqlite3
   */
  test("resolves the driver for this runtime", async () => {
    store = await SqliteDeferralStore.open({ path: ":memory:" });
    const expected =
      typeof process.versions["bun"] === "string"
        ? "bun:sqlite"
        : "better-sqlite3";
    expect(store.driver).toBe(expected);
  });

  /**
   * @case A deferred exchange outlives the process that deferred it
   * @preconditions A record written to an on-disk database, then reopened
   * @expectedResult Every persisted field reads back unchanged
   */
  test("a record survives a close and reopen", async () => {
    const path = join(scratch, "durability.db");
    const first = await SqliteDeferralStore.open({ path });
    await first.create(
      record({ expiresAt: new Date("2026-08-13T09:00:00.000Z") }),
    );
    await first.close();

    store = await SqliteDeferralStore.open({ path });
    const read = await store.get("def-1");

    expect(read?.state).toBe("waiting");
    expect(read?.exchange.body).toEqual({ amountCents: 50_000 });
    expect(read?.expiresAt?.toISOString()).toBe("2026-08-13T09:00:00.000Z");
  });

  /**
   * @case The resume transition is one-shot on either driver
   * @preconditions One deferred record; two markResumed calls
   * @expectedResult The first reports won and the second reports lost, and
   *   the store records a single resume.
   *
   *   This is a contract check, not a race: both drivers are synchronous, so
   *   two calls issued from one process cannot interleave here whatever
   *   `Promise.all` suggests. The genuine race, four OS processes contending
   *   on one database file, lives in `deferral-store.bun.test.ts`, where a
   *   test runner that can spawn children is available.
   */
  test("markResumed transitions exactly once", async () => {
    store = await SqliteDeferralStore.open({ path: ":memory:" });
    await store.create(record());

    const first = await store.markResumed("def-1", {
      at: new Date(),
      by: { subject: "a" },
    });
    const second = await store.markResumed("def-1", {
      at: new Date(),
      by: { subject: "b" },
    });

    expect(first.won).toBe(true);
    expect(second.won).toBe(false);
    expect((await store.get("def-1"))?.outcome?.by?.subject).toBe("a");
    expect((await store.get("def-1"))?.outcome?.kind).toBe("resumed");
  });

  /**
   * @case The step-state swap produces exactly one winner on either driver
   * @preconditions One deferred record; two swaps based on the same read
   * @expectedResult The first wins, the second is refused on the fingerprint
   *   compare, and the winner's state is what reads back
   */
  test("replaceStepState swaps exactly once", async () => {
    store = await SqliteDeferralStore.open({ path: ":memory:" });
    await store.create(record({ stepState: { turns: 1 } }));
    const expected = stepStateFingerprint(
      (await store.get("def-1"))?.stepState,
    );

    const first = await store.replaceStepState("def-1", expected, { turns: 2 });
    const second = await store.replaceStepState("def-1", expected, {
      turns: 3,
    });

    expect(first.won).toBe(true);
    expect(second.won).toBe(false);
    expect((await store.get("def-1"))?.stepState).toEqual({ turns: 2 });
  });

  /**
   * @case Clearing the slot behaves identically on both drivers
   * @preconditions A deferred record holding step state, replaced with
   *   undefined
   * @expectedResult The swap wins and the slot reads back absent, rather than
   *   one driver binding undefined as NULL and the other rejecting it
   */
  test("replaceStepState clears the slot on either driver", async () => {
    store = await SqliteDeferralStore.open({ path: ":memory:" });
    await store.create(record({ stepState: { turns: 1 } }));
    const expected = stepStateFingerprint(
      (await store.get("def-1"))?.stepState,
    );

    const result = await store.replaceStepState("def-1", expected, undefined);

    expect(result.won).toBe(true);
    expect((await store.get("def-1"))?.stepState).toBeUndefined();
  });

  /**
   * @case A swap never touches a record that left the deferred state
   * @preconditions A record that has already resumed
   * @expectedResult Refused with the record returned untouched, so a
   *   compaction cannot rewrite a run that is executing its continuation
   */
  test("replaceStepState refuses a record that already resumed", async () => {
    store = await SqliteDeferralStore.open({ path: ":memory:" });
    await store.create(record({ stepState: { turns: 1 } }));
    const expected = stepStateFingerprint(
      (await store.get("def-1"))?.stepState,
    );
    await store.markResumed("def-1", { at: new Date(), by: { subject: "a" } });

    const result = await store.replaceStepState("def-1", expected, {
      turns: 9,
    });

    expect(result.won).toBe(false);
    expect(result.deferral?.stepState).toEqual({ turns: 1 });
  });

  /**
   * @case The sweep query behaves identically on both drivers
   * @preconditions One due record and one not yet due
   * @expectedResult Only the due record is returned
   */
  test("findExpired selects only due records", async () => {
    store = await SqliteDeferralStore.open({ path: ":memory:" });
    await store.create(
      record({ id: "due", expiresAt: new Date("2026-08-11T09:00:00.000Z") }),
    );
    await store.create(
      record({ id: "later", expiresAt: new Date("2026-08-20T09:00:00.000Z") }),
    );

    const due = await store.findExpired(
      new Date("2026-08-12T09:00:00.000Z"),
      100,
    );

    expect(due.map((entry) => entry.id)).toEqual(["due"]);
  });

  /**
   * @case The management listing pages the same way on both drivers
   * @preconditions Three records deferred at distinct times, read a page at a time, then filtered by state
   * @expectedResult Oldest first, the cursor advances strictly past the last row, and the state filter narrows. The listing is served by SQL rather than by the shared TypeScript path, so its ordering, its keyset predicate and its state filter are the driver's to get right and are proven on both
   */
  test("list pages and filters identically on either driver", async () => {
    store = await SqliteDeferralStore.open({ path: ":memory:" });
    for (const [index, id] of ["l-a", "l-b", "l-c"].entries()) {
      await store.create(
        record({ id, deferredAt: new Date(Date.UTC(2026, 7, index + 1, 9)) }),
      );
    }
    await store.markResumed("l-a", { at: new Date() });

    const first = await store.list({ limit: 2 });
    const second = await store.list({
      limit: 2,
      after: { deferredAt: first[1]!.deferredAt, id: first[1]!.id },
    });
    const waiting = await store.list({ limit: 10, state: "waiting" });

    expect(first.map((row) => row.id)).toEqual(["l-a", "l-b"]);
    expect(second.map((row) => row.id)).toEqual(["l-c"]);
    expect(waiting.map((row) => row.id)).toEqual(["l-b", "l-c"]);
  });

  /**
   * @case A summary carries no payload on either driver
   * @preconditions A record whose exchange, meta and step state all carry values a listing may not show
   * @expectedResult None of them appear in the summary. The SQL names the summary's own columns, so this also proves the query was not widened to `SELECT *` on one driver
   */
  test("list never returns the stored exchange on either driver", async () => {
    store = await SqliteDeferralStore.open({ path: ":memory:" });
    await store.create(
      record({
        exchange: {
          body: { amountCents: 4242 },
          headers: { "routecraft.id": "ex-1" },
        },
        meta: { reviewers: ["alice"] },
        stepState: { thread: ["private"] },
      }),
    );

    const [summary] = await store.list({ limit: 1 });

    const rendered = JSON.stringify(summary);
    expect(rendered).not.toContain("4242");
    expect(rendered).not.toContain("alice");
    expect(rendered).not.toContain("private");
    expect(Object.keys(summary!).sort()).toEqual([
      "claimed",
      "deferredAt",
      "exchangeId",
      "id",
      "routeId",
      "state",
      "waitingFor",
    ]);
  });
});
