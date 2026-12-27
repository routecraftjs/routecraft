import {
  stepStateFingerprint,
  type DeferralClaimId,
  type DeferralDeadlineCursor,
  type DeferralListCursor,
  type DeferralStore,
  type NewDeferral,
  type SerializedOutcome,
} from "@routecraft/routecraft";
import type { ConformanceRunner } from "./conformance-runner";

/**
 * Build a deferral record with sensible defaults. Every field the store
 * round-trips is populated by default so a backend that silently drops one
 * fails the shared suite rather than passing on a thin record.
 */
function record(overrides: Partial<NewDeferral> = {}): NewDeferral {
  return {
    id: "def-1",
    format: 7,
    routeId: "payout",
    position: 3,
    continuationHash: "c".repeat(64),
    actionFingerprint: "f".repeat(64),
    exchange: {
      body: { amountCents: 75_000, memo: "quarterly" },
      headers: { "routecraft.id": "ex-1", "routecraft.route": "payout" },
    },
    schema: { hash: "e".repeat(64), jsonSchema: { type: "object" } },
    meta: { channel: "email", reviewers: ["alice"] },
    callBinding: "call-1",
    waitingFor: "resume",
    deferredAt: new Date("2026-08-10T09:00:00.000Z"),
    errorPath: {
      origin: "step",
      handler: "acme.step-up/park",
      refusedScopes: ["payouts:approve"],
    },
    ...overrides,
  };
}

/**
 * Take the delivery claim on `id` and hand back its identity, failing the
 * test if the store refused it: every finalize below presents this id, and
 * a claim that silently did not happen would make the finalize lose for a
 * reason unrelated to what the test asserts.
 */
async function claimOn(
  store: DeferralStore,
  id: string,
  at: Date = new Date(),
): Promise<DeferralClaimId> {
  const result = await store.claimExpiry(id, at);
  if (!result.won) throw new Error(`the claim on "${id}" was refused`);
  return result.claim.id;
}

const continuation: SerializedOutcome = {
  status: "completed",
  body: { paid: true },
  at: new Date("2026-08-11T09:00:00.000Z"),
};

/**
 * The contract every `DeferralStore` meets, as a suite a backend runs
 * against itself. The shipped memory and sqlite stores run it, so a store
 * that passes is interchangeable with them: one winner per transition,
 * claims that fence a stale claimant, cursors that page in one order, and
 * every slot stored as the plain JSON it was handed.
 *
 * Run it from a test file. It registers its cases with the runner it is
 * given and opens a fresh store for each, closing it afterwards.
 *
 * @param name - Names the backend in the suite title
 * @param open - Opens an empty store
 * @param runner - The test runner's `describe`, `test`, `afterEach` and `expect`
 *
 * @example
 * ```ts
 * import { afterEach, describe, expect, test } from "bun:test"
 * import { deferralStoreConformance } from "@routecraft/testing"
 *
 * deferralStoreConformance("postgres", () => PostgresDeferralStore.open(url), {
 *   describe,
 *   test,
 *   afterEach,
 *   expect,
 * })
 * ```
 */
export function deferralStoreConformance(
  name: string,
  open: () => DeferralStore | Promise<DeferralStore>,
  runner: ConformanceRunner,
): void {
  const { describe, test, afterEach, expect } = runner;
  describe(`DeferralStore contract: ${name}`, () => {
    let store: DeferralStore | undefined;

    afterEach(async () => {
      if (store) await store.close();
      store = undefined;
    });

    /**
     * @case A stored deferral reads back field for field
     * @preconditions A fully populated record is written to a fresh store
     * @expectedResult get() returns every field, with Date fields still Dates
     */
    test("round-trips a full record", async () => {
      store = await open();
      const written = record({
        expiresAt: new Date("2026-08-13T09:00:00.000Z"),
        stepState: { messages: [{ role: "user" }], toolCallId: "call-1" },
      });
      await store.create(written);

      const read = await store.get("def-1");
      expect(read).toBeDefined();
      expect(read?.format).toBe(7);
      expect(read?.routeId).toBe("payout");
      expect(read?.position).toBe(3);
      expect(read?.continuationHash).toBe(written.continuationHash);
      expect(read?.actionFingerprint).toBe(written.actionFingerprint);
      expect(read?.exchange).toEqual(written.exchange);
      expect(read?.schema).toEqual(written.schema);
      expect(read?.stepState).toEqual(written.stepState);
      expect(read?.meta).toEqual(written.meta);
      expect(read?.callBinding).toBe(written.callBinding);
      // The resume addresses an error-path record by this, so a store that
      // drops it hands the resume to the wrong site.
      expect(read?.errorPath).toEqual(written.errorPath);
      expect(read?.state).toBe("waiting");
      expect(read?.waitingFor).toBe(written.waitingFor);
      expect(read?.deferredAt.getTime()).toBe(written.deferredAt.getTime());
      expect(read?.expiresAt?.getTime()).toBe(written.expiresAt!.getTime());
    });

    /**
     * @case An unknown id is a miss, not an error
     * @preconditions Empty store
     * @expectedResult get() resolves undefined
     */
    test("returns undefined for an unknown id", async () => {
      store = await open();
      expect(await store.get("nope")).toBeUndefined();
    });

    /**
     * @case A deferral id is minted per defer, so a collision is a bug
     * @preconditions The same id is written twice
     * @expectedResult The second create rejects with RC5044, which is not
     *   retryable, so a .retry() wrapper cannot spend its budget re-running
     *   an insert that can never succeed
     */
    test("refuses a duplicate id", async () => {
      store = await open();
      await store.create(record());
      await expect(store.create(record())).rejects.toThrow(
        expect.objectContaining({ rc: "RC5044", retryable: false }),
      );
    });

    /**
     * @case The store never hands out a reference into its own state
     * @preconditions A record is written, then the caller mutates what it wrote
     * @expectedResult The stored copy is unchanged
     */
    test("detaches stored records from the caller", async () => {
      store = await open();
      const written = record();
      await store.create(written);
      (written.exchange.body as { amountCents: number }).amountCents = 1;

      const read = await store.get("def-1");
      expect((read?.exchange.body as { amountCents: number }).amountCents).toBe(
        75_000,
      );
    });

    /**
     * @case Resuming a deferred exchange records the receipt
     * @preconditions A deferred record; markResumed with a principal ref
     * @expectedResult The caller won, and status / resumedAt / resumedBy are set
     */
    test("markResumed transitions and records who answered", async () => {
      store = await open();
      await store.create(record());
      const at = new Date("2026-08-11T08:00:00.000Z");

      const result = await store.markResumed("def-1", {
        at,
        by: { subject: "user:jaco", issuer: "https://idp.example" },
      });

      expect(result.won).toBe(true);
      expect(result.deferral?.outcome?.kind).toBe("resumed");
      expect(result.deferral?.outcome?.at?.getTime()).toBe(at.getTime());
      expect(result.deferral?.outcome?.by?.subject).toBe("user:jaco");
      expect(result.deferral?.outcome?.by?.issuer).toBe("https://idp.example");
    });

    /**
     * @case Exactly one of two concurrent resumes wins
     * @preconditions One deferred record; two markResumed calls started together
     * @expectedResult One result has won: true, the other won: false, and the
     *   record shows a single resume
     */
    test("markResumed is an atomic compare-and-swap with one winner", async () => {
      store = await open();
      await store.create(record());

      const [first, second] = await Promise.all([
        store.markResumed("def-1", {
          at: new Date("2026-08-11T08:00:00.000Z"),
          by: { subject: "first" },
        }),
        store.markResumed("def-1", {
          at: new Date("2026-08-11T08:00:01.000Z"),
          by: { subject: "second" },
        }),
      ]);

      expect([first.won, second.won].filter(Boolean)).toHaveLength(1);
      const winner = first.won ? first : second;
      const loser = first.won ? second : first;
      // The loser is told what happened instead, without a second read.
      expect(loser.deferral?.outcome?.kind).toBe("resumed");
      expect((await store.get("def-1"))?.outcome?.by?.subject).toBe(
        winner.deferral?.outcome?.by?.subject,
      );
    });

    /**
     * @case A resume racing the sweeper resolves to one outcome
     * @preconditions One deferred record; markResumed and claimExpiry started together
     * @expectedResult Exactly one wins, and the stored status matches the winner
     */
    test("a resume and an expiry cannot both win", async () => {
      store = await open();
      await store.create(
        record({ expiresAt: new Date("2026-08-10T09:00:01Z") }),
      );

      const [resumed, claimed] = await Promise.all([
        store.markResumed("def-1", { at: new Date() }),
        store.claimExpiry("def-1", new Date()),
      ]);

      expect([resumed.won, claimed.won].filter(Boolean)).toHaveLength(1);
      const stored = await store.get("def-1");
      expect(stored).toBeDefined();
      if (resumed.won) {
        expect(stored?.state).toBe("settled");
        expect(stored?.outcome?.kind).toBe("resumed");
      } else {
        // A won claim leaves the record waiting, which is the whole point of
        // the claim not being an outcome. Asserted rather than inferred from
        // `claim` alone, because a settled record keeps that field.
        expect(stored?.state).toBe("waiting");
        expect(stored?.claim).toBeDefined();
        expect(stored?.claim).toEqual(claimed.claim);
        expect(stored?.outcome).toBeUndefined();
      }
    });

    /**
     * @case A new deferral never carries settled state from its input
     * @preconditions A creation record polluted with the fields only a
     *   transition may write, as a caller re-deferring a record read back out
     *   of the store would produce
     * @expectedResult The stored record is deferred and clean. Keeping a
     *   continuation result alive on a record that reports itself waiting
     *   would let a resume answer from a cached result of a run that is not
     *   this one, and the two backends would stop being substitutable.
     */
    test("strips transition-only fields on create", async () => {
      store = await open();
      await store.create({
        ...record(),
        // The type forbids these; a store is a persistence boundary and
        // enforces its own invariants rather than trusting the caller's
        // compiler, which is what this asserts.
        state: "settled",
        outcome: {
          kind: "resumed",
          at: new Date("2026-08-10T10:00:00.000Z"),
          by: { subject: "someone-else" },
          reason: "stale",
        },
        continuation,
        claim: {
          id: "stale",
          at: new Date("2026-08-10T09:30:00.000Z"),
          renewedAt: new Date("2026-08-10T09:30:00.000Z"),
        },
      } as unknown as Parameters<DeferralStore["create"]>[0]);

      const stored = await store.get("def-1");

      expect(stored?.state).toBe("waiting");
      expect(stored?.continuation).toBeUndefined();
      expect(stored?.claim).toBeUndefined();
      // The whole field, not its members: a surviving `{ kind: "resumed" }`
      // with nothing else in it is exactly the shape a member-by-member
      // assertion would wave through.
      expect(stored?.outcome).toBeUndefined();
    });

    /**
     * @case Settling writes the state and the outcome together, on every
     *   transition that settles
     * @preconditions One record resumed, one expired, one denied
     * @expectedResult Each reads back `settled` WITH an outcome, and no
     *   waiting record carries one
     *
     *   The pairing is an invariant rather than two independent fields, and
     *   this is the one place it is asserted. Every other test in the tree
     *   reads `outcome.kind` alone, which is sound only because a backend
     *   cannot write one half here: that is what makes this the guard for an
     *   out-of-tree store, where a read-then-write implementation could
     *   plausibly land one column and not the other.
     */
    test("a settling transition writes state and outcome together", async () => {
      store = await open();
      await store.create(record({ id: "r" }));
      await store.create(record({ id: "e" }));
      await store.create(record({ id: "d" }));
      await store.create(record({ id: "w" }));

      await store.markResumed("r", { at: new Date() });
      await store.markExpired("e", await claimOn(store, "e"));
      await store.markDenied("d", await claimOn(store, "d"), "cancelled");

      for (const [id, kind] of [
        ["r", "resumed"],
        ["e", "expired"],
        ["d", "denied"],
      ] as const) {
        const settled = await store.get(id);
        expect(settled?.state).toBe("settled");
        expect(settled?.outcome?.kind).toBe(kind);
        expect(settled?.outcome?.at).toBeInstanceOf(Date);
      }

      const waiting = await store.get("w");
      expect(waiting?.state).toBe("waiting");
      expect(waiting?.outcome).toBeUndefined();
    });

    /**
     * @case A settled record is not resumable
     * @preconditions A record already marked expired
     * @expectedResult markResumed reports it lost and leaves the state alone
     */
    test("refuses to resume a deferral that already settled", async () => {
      store = await open();
      await store.create(record());
      await store.markExpired("def-1", await claimOn(store, "def-1"));

      const result = await store.markResumed("def-1", { at: new Date() });

      expect(result.won).toBe(false);
      expect(result.deferral?.outcome?.kind).toBe("expired");
    });

    /**
     * @case A record with a delivery claim outstanding is not resumable,
     *   even though it is still waiting
     * @preconditions One record whose expiry claim was taken and not settled
     * @expectedResult markResumed reports it lost, and the record is
     *   unchanged: still waiting, still claimed, with no outcome
     *
     *   The claim is a second axis rather than a state of its own, so
     *   "waiting" alone does not mean resumable. This is the case that
     *   distinguishes the two, and without it a later reader could compare
     *   on `state` and reintroduce a second notification for one expiry:
     *   the claim holder owns telling the route, and a resume let in behind
     *   it would tell the approver their answer was accepted while the
     *   sweeper tells the route to re-ask.
     */
    test("refuses to resume a deferral whose delivery is claimed", async () => {
      store = await open();
      await store.create(record());
      await store.claimExpiry("def-1", new Date("2026-08-11T08:00:00.000Z"));

      const result = await store.markResumed("def-1", { at: new Date() });

      expect(result.won).toBe(false);
      expect(result.deferral?.state).toBe("waiting");
      expect(result.deferral?.claim?.at.toISOString()).toBe(
        "2026-08-11T08:00:00.000Z",
      );
      expect(result.deferral?.outcome).toBeUndefined();
    });

    /**
     * @case Releasing a stale claim makes the record resumable again
     * @preconditions A claimed record whose claim is released by the lease
     * @expectedResult The resume that lost while the claim stood now wins
     *
     *   The other half of the claim's healing contract. `releaseClaims`
     *   asserts the fields it clears below; this asserts what clearing them
     *   is FOR, which is the behaviour a crashed deliverer must not cost.
     */
    test("a released claim is resumable again", async () => {
      store = await open();
      await store.create(record());
      await store.claimExpiry("def-1", new Date("2026-08-11T08:00:00.000Z"));
      expect((await store.markResumed("def-1", { at: new Date() })).won).toBe(
        false,
      );

      await store.releaseClaims(new Date("2026-08-11T09:00:00.000Z"));

      const result = await store.markResumed("def-1", { at: new Date() });
      expect(result.won).toBe(true);
      expect(result.deferral?.outcome?.kind).toBe("resumed");
    });

    /**
     * @case Denial is a claim first, an outcome second
     * @preconditions A deferred record; claimExpiry then markDenied presenting the claim it won
     * @expectedResult The claim records when it was taken, with its renewal time starting there and an identity the record reads back, and the finalize stores the reason. markDenied from a bare deferred record loses whatever claim is presented, because finalizing an unclaimed record would skip the delivery step the claim exists to make crash-safe
     */
    test("markDenied finalizes a claim and records the reason", async () => {
      store = await open();
      await store.create(record());

      const invented = "never-minted" as DeferralClaimId;
      const unclaimed = await store.markDenied("def-1", invented, "too eager");
      expect(unclaimed.won).toBe(false);

      const claimedAt = new Date("2026-08-11T09:00:00.000Z");
      const claim = await store.claimExpiry("def-1", claimedAt);
      expect(claim.won).toBe(true);
      if (!claim.won) return;
      expect(claim.deferral.state).toBe("waiting");
      expect(claim.claim.id).not.toBe("");
      expect(claim.claim.at.toISOString()).toBe(claimedAt.toISOString());
      expect(claim.claim.renewedAt.toISOString()).toBe(claimedAt.toISOString());
      expect(claim.deferral.claim).toEqual(claim.claim);
      expect((await store.get("def-1"))?.claim).toEqual(claim.claim);

      const result = await store.markDenied(
        "def-1",
        claim.claim.id,
        "run cancelled",
      );
      expect(result.won).toBe(true);
      expect(result.deferral?.outcome?.kind).toBe("denied");
      expect(result.deferral?.outcome?.reason).toBe("run cancelled");
    });

    /**
     * @case A stale claim is released for redelivery, a fresh one honoured
     * @preconditions Two expiring records, one claimed before the cutoff and one after
     * @expectedResult Only the stale claim flips back to deferred with its claim cleared, so the next sweep redelivers exactly the work whose deliverer died
     */
    test("releaseClaims flips back only stale claims", async () => {
      store = await open();
      await store.create(record({ id: "stale" }));
      await store.create(record({ id: "fresh" }));
      await store.claimExpiry("stale", new Date("2026-08-11T08:00:00.000Z"));
      await store.claimExpiry("fresh", new Date("2026-08-11T09:30:00.000Z"));

      const released = await store.releaseClaims(
        new Date("2026-08-11T09:00:00.000Z"),
      );

      expect(released).toBe(1);
      const stale = await store.get("stale");
      expect(stale?.state).toBe("waiting");
      expect(stale?.claim).toBeUndefined();
      const fresh = await store.get("fresh");
      expect(fresh?.state).toBe("waiting");
      expect(fresh?.claim).toBeDefined();
    });

    /**
     * @case A renewed claim is measured from its renewal, not from when it was taken
     * @preconditions A record claimed at 08:00 and renewed at 09:30 and again at 09:45 by its holder, presenting the same claim id both times
     * @expectedResult Each renewal moves only `renewedAt`: `at` and the identity stay, and a release with a cutoff before the latest renewal leaves the claim standing while a cutoff at it releases it. The second renewal winning pins that the fence compares the identity alone: the holder's copy of the claim is stale after the first renewal, and a whole-claim compare would lose the lease on the second heartbeat. This is the heartbeat the lease relies on; without it a delivery that outlives the lease is indistinguishable from a dead one, and the sweeper would redeliver a re-ask that is still being delivered
     */
    test("renewClaim extends the lease without changing the claim's identity", async () => {
      store = await open();
      await store.create(record());
      const claim = await claimOn(
        store,
        "def-1",
        new Date("2026-08-11T08:00:00.000Z"),
      );

      const renewed = await store.renewClaim(
        "def-1",
        claim,
        new Date("2026-08-11T09:30:00.000Z"),
      );
      expect(renewed.won).toBe(true);
      expect(renewed.deferral?.claim).toEqual({
        id: claim,
        at: new Date("2026-08-11T08:00:00.000Z"),
        renewedAt: new Date("2026-08-11T09:30:00.000Z"),
      });

      const again = await store.renewClaim(
        "def-1",
        claim,
        new Date("2026-08-11T09:45:00.000Z"),
      );
      expect(again.won).toBe(true);
      expect(again.deferral?.claim?.renewedAt).toEqual(
        new Date("2026-08-11T09:45:00.000Z"),
      );

      expect(
        await store.releaseClaims(new Date("2026-08-11T09:30:00.000Z")),
      ).toBe(0);
      expect((await store.get("def-1"))?.claim?.id).toBe(claim);

      expect(
        await store.releaseClaims(new Date("2026-08-11T09:45:00.000Z")),
      ).toBe(1);
      expect((await store.get("def-1"))?.claim).toBeUndefined();
    });

    /**
     * @case Renewal has nothing to extend once the claim is gone
     * @preconditions One record whose claim was released, one that settled through its claim, and an id the store has never seen
     * @expectedResult Every renewal loses: the released record stays unclaimed rather than regaining a claim nobody holds, the settled one stays settled, and the unknown id reports no record. A holder that reads `won: false` here knows to stop, because its finalize is fenced on the same identity
     */
    test("renewClaim loses on a released, settled or unknown record", async () => {
      store = await open();
      await store.create(record({ id: "released" }));
      await store.create(record({ id: "settled" }));
      const released = await claimOn(store, "released");
      await store.releaseClaims(new Date());
      const settled = await claimOn(store, "settled");
      await store.markExpired("settled", settled);

      const onReleased = await store.renewClaim(
        "released",
        released,
        new Date(),
      );
      expect(onReleased.won).toBe(false);
      expect(onReleased.deferral?.state).toBe("waiting");
      expect(onReleased.deferral?.claim).toBeUndefined();

      const onSettled = await store.renewClaim("settled", settled, new Date());
      expect(onSettled.won).toBe(false);
      expect(onSettled.deferral?.outcome?.kind).toBe("expired");

      const onUnknown = await store.renewClaim("missing", released, new Date());
      expect(onUnknown).toEqual({ won: false, deferral: undefined });
    });

    /**
     * @case A claimant that outlived its lease cannot touch the claim that replaced it
     * @preconditions Claimant A claims a record and goes quiet; its lease elapses and the record is released; claimant B reclaims it, so the record reads waiting-and-claimed exactly as A left it; A then wakes and renews, expires and denies with the claim it holds
     * @expectedResult All three of A's writes lose and leave B's claim untouched, while B's own renewal and finalize win. The record's status alone cannot tell A's incarnation of the claim from B's; only the identity can, and without it A would finalize a delivery B is still making, or renew a lease B is relying on
     */
    test("a stale claimant loses renew and both finalizes to the claimant that replaced it", async () => {
      store = await open();
      await store.create(record());
      const a = await claimOn(
        store,
        "def-1",
        new Date("2026-08-11T08:00:00.000Z"),
      );

      expect(
        await store.releaseClaims(new Date("2026-08-11T09:00:00.000Z")),
      ).toBe(1);
      const b = await claimOn(
        store,
        "def-1",
        new Date("2026-08-11T09:01:00.000Z"),
      );
      expect(b).not.toBe(a);

      const renewedByA = await store.renewClaim(
        "def-1",
        a,
        new Date("2026-08-11T09:02:00.000Z"),
      );
      expect(renewedByA.won).toBe(false);
      const expiredByA = await store.markExpired("def-1", a);
      expect(expiredByA.won).toBe(false);
      const deniedByA = await store.markDenied("def-1", a, "stale");
      expect(deniedByA.won).toBe(false);

      const standing = await store.get("def-1");
      expect(standing?.state).toBe("waiting");
      expect(standing?.outcome).toBeUndefined();
      expect(standing?.claim?.id).toBe(b);

      const renewedByB = await store.renewClaim(
        "def-1",
        b,
        new Date("2026-08-11T09:03:00.000Z"),
      );
      expect(renewedByB.won).toBe(true);
      const expiredByB = await store.markExpired("def-1", b);
      expect(expiredByB.won).toBe(true);
      expect(expiredByB.deferral?.outcome?.kind).toBe("expired");
      // History: the settled record keeps the claim it settled through.
      expect(expiredByB.deferral?.claim?.id).toBe(b);
    });

    /**
     * @case The expiry scan pages on a keyset cursor
     * @preconditions Four due records sharing deadlines so the id tiebreak matters
     * @expectedResult Pages come back in (expiresAt, id) order, each page strictly after the cursor, and a record the caller left deferred is not re-read by a later page. That is what makes an unretirable prefix unable to starve the records behind it
     */
    test("findExpired pages strictly past a cursor", async () => {
      store = await open();
      const early = new Date("2026-08-11T08:00:00.000Z");
      const late = new Date("2026-08-11T09:00:00.000Z");
      await store.create(record({ id: "b", expiresAt: early }));
      await store.create(record({ id: "a", expiresAt: early }));
      await store.create(record({ id: "d", expiresAt: late }));
      await store.create(record({ id: "c", expiresAt: late }));
      const now = new Date("2026-08-12T09:00:00.000Z");

      const first = await store.findExpired(now, 2);
      expect(first.map((entry) => entry.id)).toEqual(["a", "b"]);

      // Nothing was retired: the first page's records are still deferred.
      // The cursor, not their state, is what keeps them off the next page.
      const last = first[first.length - 1]!;
      const second = await store.findExpired(now, 2, {
        expiresAt: last.expiresAt!,
        id: last.id,
      });
      expect(second.map((entry) => entry.id)).toEqual(["c", "d"]);

      const rest = await store.findExpired(now, 2, {
        expiresAt: second[1]!.expiresAt!,
        id: second[1]!.id,
      });
      expect(rest).toEqual([]);
    });

    /**
     * @case A cursor a backend would have to guess at is refused
     * @preconditions An invalid Date and an empty id
     * @expectedResult Both reject rather than being interpreted
     */
    test("findExpired refuses a malformed cursor", async () => {
      store = await open();
      await expect(
        store.findExpired(new Date(), 10, {
          expiresAt: new Date(Number.NaN),
          id: "x",
        }),
      ).rejects.toThrow(expect.objectContaining({ rc: "RC5044" }));
      await expect(
        store.findExpired(new Date(), 10, { expiresAt: new Date(), id: "" }),
      ).rejects.toThrow(expect.objectContaining({ rc: "RC5044" }));
    });

    /**
     * @case A transition against an unknown id is a loss, not a throw
     * @preconditions Empty store
     * @expectedResult won is false and no record is reported
     */
    test("reports a loss for an unknown id", async () => {
      store = await open();
      const result = await store.markResumed("ghost", { at: new Date() });
      expect(result.won).toBe(false);
      expect(result.deferral).toBeUndefined();
    });

    /**
     * @case A duplicate resume can be answered from the cached outcome
     * @preconditions A resumed record with a recorded continuation result
     * @expectedResult The outcome reads back with its timestamp intact
     */
    test("caches the continuation result of execution two", async () => {
      store = await open();
      await store.create(record());
      await store.markResumed("def-1", { at: new Date() });
      await store.recordContinuation("def-1", continuation);

      const read = await store.get("def-1");
      expect(read?.continuation?.status).toBe("completed");
      expect(read?.continuation?.body).toEqual({ paid: true });
      expect(read?.continuation?.at.getTime()).toBe(continuation.at.getTime());
    });

    /**
     * @case An encoded terminal body is stored and read back unchanged
     * @preconditions A resumed record; a continuation result whose body the kernel already encoded, holding a Date envelope and a bytes envelope
     * @expectedResult The read-back body is the same plain JSON, envelopes intact, on every backend alike, so the kernel can revive it for a duplicate; the store neither re-encodes nor reshapes it
     */
    test("persists an encoded continuation body verbatim", async () => {
      store = await open();
      await store.create(record());
      await store.markResumed("def-1", { at: new Date() });
      const when = new Date("2026-05-01T09:00:00.000Z");
      const stored: SerializedOutcome = {
        status: "completed",
        body: {
          when: { "$routecraft.date": when.toISOString() },
          receipt: {
            "$routecraft.buffer": Buffer.from("paid").toString("base64"),
          },
        },
        at: continuation.at,
      };
      await store.recordContinuation("def-1", stored);

      const read = await store.get("def-1");
      expect(read?.continuation?.body).toEqual({
        when: { "$routecraft.date": when.toISOString() },
        receipt: {
          "$routecraft.buffer": Buffer.from("paid").toString("base64"),
        },
      });
      expect(read?.continuation?.body).toEqual(stored.body);
    });

    /**
     * @case Recording a continuation result for an unknown id is a no-op
     * @preconditions Empty store
     * @expectedResult The call resolves without throwing
     */
    test("ignores a continuation result for an unknown id", async () => {
      store = await open();
      await expect(
        store.recordContinuation("ghost", continuation),
      ).resolves.toBeUndefined();
    });

    /**
     * @case The sweeper sees only deferrals that are actually due
     * @preconditions Three records: due, not yet due, and due but already resumed
     * @expectedResult Only the due deferred one is returned
     */
    test("findExpired returns due, still-deferred records only", async () => {
      store = await open();
      const now = new Date("2026-08-13T09:00:00.000Z");
      await store.create(
        record({ id: "due", expiresAt: new Date("2026-08-12T09:00:00.000Z") }),
      );
      await store.create(
        record({
          id: "later",
          expiresAt: new Date("2026-08-14T09:00:00.000Z"),
        }),
      );
      await store.create(record({ id: "no-ttl" }));
      await store.create(
        record({
          id: "already-resumed",
          expiresAt: new Date("2026-08-12T09:00:00.000Z"),
        }),
      );
      await store.markResumed("already-resumed", { at: new Date() });

      const due = await store.findExpired(now, 100);

      expect(due.map((entry) => entry.id)).toEqual(["due"]);
    });

    /**
     * @case One sweep pass can be bounded after a long downtime
     * @preconditions Three due records sharing a deadline; findExpired called with limit 2
     * @expectedResult Two records come back in (expiresAt, id) order, which is the strict total order the cursor pages on
     */
    test("findExpired honours the limit in cursor order", async () => {
      store = await open();
      const due = new Date("2026-08-12T09:00:00.000Z");
      await store.create(
        record({
          id: "b",
          deferredAt: new Date("2026-08-10T10:00:00.000Z"),
          expiresAt: due,
        }),
      );
      await store.create(
        record({
          id: "a",
          deferredAt: new Date("2026-08-10T08:00:00.000Z"),
          expiresAt: due,
        }),
      );
      await store.create(
        record({
          id: "c",
          deferredAt: new Date("2026-08-10T12:00:00.000Z"),
          expiresAt: due,
        }),
      );

      const swept = await store.findExpired(
        new Date("2026-08-13T09:00:00.000Z"),
        2,
      );

      expect(swept.map((entry) => entry.id)).toEqual(["a", "b"]);
    });

    /**
     * @case A resume that never recorded an outcome is reported as crash residue
     * @preconditions Three records: one still waiting, one resumed and settled, one resumed with no continuation
     * @expectedResult Only the resumed-with-no-continuation record is returned. It is invisible to findExpired (it is no longer deferred) and its approval is already spent, so the boot summary is the only place it can ever surface
     */
    test("reports resumes that never recorded an outcome", async () => {
      store = await open();
      await store.create(record({ id: "still-deferred" }));
      await store.create(record({ id: "settled" }));
      await store.create(record({ id: "stranded" }));

      await store.markResumed("settled", { at: new Date() });
      await store.recordContinuation("settled", continuation);
      await store.markResumed("stranded", { at: new Date() });

      const crashResidue = await store.resumedWithoutContinuation();

      expect(crashResidue.map((entry) => entry.id)).toEqual(["stranded"]);
    });

    /**
     * @case Stranded resumes come back oldest first and honour a limit
     * @preconditions Two stranded records deferred at different times, read back with a limit of one
     * @expectedResult The older one. The boot summary reports the oldest age, so the ordering is what makes that figure mean anything
     */
    test("orders stranded resumes oldest first", async () => {
      store = await open();
      await store.create(
        record({
          id: "older",
          deferredAt: new Date("2026-08-01T09:00:00.000Z"),
        }),
      );
      await store.create(
        record({
          id: "newer",
          deferredAt: new Date("2026-08-09T09:00:00.000Z"),
        }),
      );
      await store.markResumed("older", { at: new Date() });
      await store.markResumed("newer", { at: new Date() });

      const bounded = await store.resumedWithoutContinuation(1);

      expect(bounded.map((entry) => entry.id)).toEqual(["older"]);
    });

    /**
     * @case The listing is oldest first and pages strictly forward
     * @preconditions Four records deferred at distinct times, read a page
     *   at a time
     * @expectedResult Oldest first, and each page resumes strictly past
     *   the last row of the one before, so no record is seen twice or
     *   skipped. Ordered by time rather than by id because a deferral id
     *   is `{uuid}~{sequence}` and says nothing about when it was made
     */
    test("list pages oldest first", async () => {
      store = await open();
      const ids = ["d-a", "d-b", "d-c", "d-d"];
      for (const [index, id] of ids.entries()) {
        await store.create(
          record({
            id,
            deferredAt: new Date(Date.UTC(2026, 7, index + 1, 9)),
          }),
        );
      }

      const first = await store.list({ limit: 2 });
      const second = await store.list({
        limit: 2,
        after: { deferredAt: first[1]!.deferredAt, id: first[1]!.id },
      });
      const third = await store.list({
        limit: 2,
        after: { deferredAt: second[1]!.deferredAt, id: second[1]!.id },
      });

      expect(first.map((row) => row.id)).toEqual(["d-a", "d-b"]);
      expect(second.map((row) => row.id)).toEqual(["d-c", "d-d"]);
      expect(third).toEqual([]);
    });

    /**
     * @case Two records deferred in the same millisecond still page
     * @preconditions Three records sharing one deferredAt, read one at a time
     * @expectedResult Each page advances by the id tiebreak, so a cursor
     *   over a tied timestamp cannot loop on the same row or skip its
     *   neighbour. A millisecond is coarse enough that a batch of parallel
     *   defers lands inside one
     */
    test("list breaks a tied deferredAt by id", async () => {
      store = await open();
      const tied = new Date("2026-08-04T09:00:00.000Z");
      for (const id of ["t-1", "t-2", "t-3"]) {
        await store.create(record({ id, deferredAt: tied }));
      }

      const seen: string[] = [];
      let after: { deferredAt: Date; id: string } | undefined;
      for (let page = 0; page < 4; page++) {
        const rows = await store.list({
          limit: 1,
          ...(after !== undefined ? { after } : {}),
        });
        if (rows.length === 0) break;
        seen.push(rows[0]!.id);
        after = { deferredAt: rows[0]!.deferredAt, id: rows[0]!.id };
      }

      expect(seen).toEqual(["t-1", "t-2", "t-3"]);
    });

    /**
     * @case The listing filters by state and by route
     * @preconditions One waiting record on one route, one settled on another
     * @expectedResult Each filter narrows to its own record and both
     *   together narrow to none, so a management surface can ask "what is
     *   still waiting on this route" in one read
     */
    test("list filters by state and route", async () => {
      store = await open();
      await store.create(record({ id: "waiting-1", routeId: "payout" }));
      await store.create(
        record({
          id: "settled-1",
          routeId: "refund",
          deferredAt: new Date("2026-08-11T09:00:00.000Z"),
        }),
      );
      await store.markResumed("settled-1", { at: new Date() });

      expect(
        (await store.list({ limit: 10, state: "waiting" })).map((r) => r.id),
      ).toEqual(["waiting-1"]);
      expect(
        (await store.list({ limit: 10, state: "settled" })).map((r) => r.id),
      ).toEqual(["settled-1"]);
      expect(
        (await store.list({ limit: 10, routeId: "refund" })).map((r) => r.id),
      ).toEqual(["settled-1"]);
      expect(
        await store.list({ limit: 10, state: "waiting", routeId: "refund" }),
      ).toEqual([]);
      expect((await store.list({ limit: 10 })).map((r) => r.id)).toEqual([
        "waiting-1",
        "settled-1",
      ]);
    });

    /**
     * @case A summary carries the reason and never the payload
     * @preconditions A record with meta, a stored exchange, a schema, a
     *   step state and a TTL, then a second one denied with a reason
     * @expectedResult The summary carries what a reader needs and nothing
     *   the listing may not show: no exchange, no schema, no step state,
     *   no meta. Of the exchange it names only the id and who it ran as
     *   (subject and issuer, never scopes or claims), and a record whose
     *   exchange carried no principal names none. The claim is a boolean rather than its timestamp, because
     *   the question is whether anything already owns telling the route
     */
    test("list summarises without the stored exchange", async () => {
      store = await open();
      await store.create(
        record({
          id: "waiting-1",
          expiresAt: new Date("2026-09-01T09:00:00.000Z"),
          stepState: { thread: ["hello"] },
          exchange: {
            body: { amountCents: 75_000 },
            headers: {
              "routecraft.id": "ex-1",
              "routecraft.auth.principal": {
                subject: "user-7",
                issuer: "https://idp.example",
                scopes: ["payouts:approve"],
              },
            },
          },
        }),
      );
      await store.create(
        record({
          id: "denied-1",
          deferredAt: new Date("2026-08-12T09:00:00.000Z"),
        }),
      );
      await store.markDenied(
        "denied-1",
        await claimOn(store, "denied-1"),
        "cancelled by the operator",
      );

      const [waiting, denied] = await store.list({ limit: 10 });

      expect(waiting).toEqual({
        id: "waiting-1",
        routeId: "payout",
        state: "waiting",
        waitingFor: "resume",
        claimed: false,
        deferredAt: new Date("2026-08-10T09:00:00.000Z"),
        expiresAt: new Date("2026-09-01T09:00:00.000Z"),
        exchangeId: "ex-1",
        principal: { subject: "user-7", issuer: "https://idp.example" },
      });
      expect(denied?.exchangeId).toBe("ex-1");
      expect(denied?.principal).toBeUndefined();
      expect(denied?.state).toBe("settled");
      expect(denied?.outcome?.kind).toBe("denied");
      expect(denied?.outcome?.reason).toBe("cancelled by the operator");
      // Denying goes through a claim, and settling does not clear it, so
      // the raw field is still set on this record.
      expect(denied?.claimed).toBe(false);
    });

    /**
     * @case A claimed record says so without saying when
     * @preconditions One waiting record with an expiry-delivery claim taken
     * @expectedResult Still waiting, and `claimed` is true. A claimed
     *   record is not resumable, so a reader that saw only the state would
     *   read it as available
     */
    test("list reports an outstanding delivery claim", async () => {
      store = await open();
      await store.create(record({ id: "claimed-1" }));
      await store.claimExpiry("claimed-1", new Date());

      const [row] = await store.list({ limit: 10 });

      expect(row).toMatchObject({ state: "waiting", claimed: true });
    });

    /**
     * @case A settled record is never reported as claimed
     * @preconditions One record claimed and then expired, and one claimed
     *   and then denied. Both keep `claimedAt` as history
     * @expectedResult `claimed` is false on both. The field answers whether
     *   a delivery claim is outstanding, and nothing is outstanding on a
     *   record that has already settled; reading the raw timestamp instead
     *   reported every expired and denied row as claimed
     */
    test("list does not report a settled record as claimed", async () => {
      store = await open();
      await store.create(record({ id: "expired-1" }));
      await store.markExpired("expired-1", await claimOn(store, "expired-1"));
      await store.create(record({ id: "denied-2" }));
      await store.markDenied("denied-2", await claimOn(store, "denied-2"));

      const rows = await store.list({ limit: 10, state: "settled" });

      expect(rows).toHaveLength(2);
      expect(rows.every((row) => row.claimed === false)).toBe(true);
    });

    /**
     * @case A summary cannot be mutated back into the store
     * @preconditions A record read through the listing, then its
     *   timestamps and outcome mutated in place by the caller
     * @expectedResult The stored record is unmoved. Both backends must
     *   behave as if the summary round-tripped through storage: the
     *   in-memory one holds the same `Date` objects the sweeper's expiry
     *   ordering and the retention purge read, so handing a caller a live
     *   reference is a corruption path rather than an aliasing detail
     */
    test("list returns a summary detached from the record", async () => {
      store = await open();
      await store.create(
        record({ id: "d-1", expiresAt: new Date("2026-09-01T09:00:00.000Z") }),
      );
      await store.markDenied("d-1", await claimOn(store, "d-1"), "cancelled");

      const [summary] = await store.list({ limit: 1 });
      summary!.deferredAt.setUTCFullYear(1999);
      summary!.expiresAt!.setUTCFullYear(1999);
      summary!.outcome!.at.setUTCFullYear(1999);

      const [again] = await store.list({ limit: 1 });
      expect(again!.deferredAt.getUTCFullYear()).toBe(2026);
      expect(again!.expiresAt!.getUTCFullYear()).toBe(2026);
      expect(again!.outcome!.at.getUTCFullYear()).not.toBe(1999);
    });

    /** Three deadlines, two of them equal, and two records without one. */
    async function seedDeadlines(target: DeferralStore): Promise<void> {
      const early = new Date("2026-09-01T09:00:00.000Z");
      const late = new Date("2026-09-02T09:00:00.000Z");
      for (const [id, routeId, expiresAt] of [
        ["e-none", "payout", undefined],
        ["d-late", "payout", late],
        ["c-early", "refund", early],
        ["b-none", "refund", undefined],
        ["a-early", "payout", early],
      ] as const) {
        const dated = record({ id, routeId, ...(expiresAt && { expiresAt }) });
        if (!expiresAt) delete (dated as { expiresAt?: Date }).expiresAt;
        await target.create(dated);
      }
    }

    /**
     * @case Reading waiting work by what expires first, a page at a time
     * @preconditions Five records with two equal deadlines, one later one and two without a deadline; pages of every size, so some end before, on and after the boundary to the records without a deadline
     * @expectedResult Every page size yields the same order, equal deadlines by id and records without a deadline last, with nothing repeated or skipped
     */
    test("listByDeadline pages by deadline, those without one last", async () => {
      store = await open();
      await seedDeadlines(store);

      for (const limit of [1, 2, 3, 4, 5, 6]) {
        const ids: string[] = [];
        let after: DeferralDeadlineCursor | undefined;
        for (;;) {
          const page = await store.listByDeadline({
            limit,
            ...(after ? { after } : {}),
          });
          ids.push(...page.map((row) => row.id));
          const last = page.at(-1);
          if (page.length < limit || last === undefined) break;
          after = {
            id: last.id,
            ...(last.expiresAt ? { expiresAt: last.expiresAt } : {}),
          };
        }
        expect(ids).toEqual([
          "a-early",
          "c-early",
          "d-late",
          "b-none",
          "e-none",
        ]);
      }
    });

    /**
     * @case The deadline order under the filters of the plain listing
     * @preconditions The same five records, with the earliest one settled
     * @expectedResult The state filter, the route filter and both together keep the order and leave out what they exclude
     */
    test("listByDeadline filters by state and route", async () => {
      store = await open();
      await seedDeadlines(store);
      await store.markDenied("a-early", await claimOn(store, "a-early"));
      const ids = async (filter: {
        state?: "waiting" | "settled";
        routeId?: string;
      }) =>
        (await store!.listByDeadline({ limit: 10, ...filter })).map(
          (row) => row.id,
        );

      expect(await ids({ state: "waiting" })).toEqual([
        "c-early",
        "d-late",
        "b-none",
        "e-none",
      ]);
      expect(await ids({ state: "settled" })).toEqual(["a-early"]);
      expect(await ids({ routeId: "payout" })).toEqual([
        "a-early",
        "d-late",
        "e-none",
      ]);
      expect(await ids({ state: "waiting", routeId: "refund" })).toEqual([
        "c-early",
        "b-none",
      ]);
    });

    /**
     * @case A deadline listing refuses what it would have to guess at
     * @preconditions A limit of zero, and cursors with an invalid date, an empty id, and `null` from an unchecked caller
     * @expectedResult Each rejects with RC5044, so a bad cursor never restarts the listing
     */
    test("listByDeadline refuses a bad limit or cursor", async () => {
      store = await open();
      const bad = [
        { expiresAt: new Date("nonsense"), id: "d-1" },
        { id: "" },
        // Cast: the case under test is a caller who is not type-checked.
        null as unknown as DeferralDeadlineCursor,
      ];
      await expect(store.listByDeadline({ limit: 0 })).rejects.toThrow(
        expect.objectContaining({ rc: "RC5044" }),
      );
      for (const after of bad) {
        await expect(
          store.listByDeadline({ limit: 10, after }),
        ).rejects.toThrow(expect.objectContaining({ rc: "RC5044" }));
      }
    });

    /**
     * @case The listing refuses a limit the two backends would read differently
     * @preconditions A fresh store; zero, a negative value and a fraction
     * @expectedResult Each rejects with RC5044, the same rule the sweep scan applies
     */
    test("list refuses a non-positive or non-integer limit", async () => {
      store = await open();
      for (const limit of [0, -1, 1.5]) {
        await expect(store.list({ limit })).rejects.toThrow(
          expect.objectContaining({ rc: "RC5044" }),
        );
      }
    });

    /**
     * @case The listing refuses a cursor it would have to guess at
     * @preconditions Cursors carrying an invalid date, an empty id, and
     *   `null`, which only a JavaScript caller can supply
     * @expectedResult Each rejects with RC5044 rather than being
     *   interpreted, so a malformed cursor cannot silently restart the
     *   listing from the beginning. `null` in particular is a coded
     *   refusal and not a TypeError from reading a field off it
     */
    test("list refuses a malformed cursor", async () => {
      store = await open();
      const bad = [
        { deferredAt: new Date("nonsense"), id: "d-1" },
        { deferredAt: new Date(), id: "" },
        // Cast: the case under test is a caller who is not type-checked.
        null as unknown as DeferralListCursor,
      ];
      for (const after of bad) {
        await expect(store.list({ limit: 10, after })).rejects.toThrow(
          expect.objectContaining({ rc: "RC5044" }),
        );
      }
    });

    /**
     * @case A limit the two backends would read differently is refused
     * @preconditions A fresh store; zero, a negative value and a fraction
     * @expectedResult Each rejects, so a sweep cannot silently become
     *   unbounded on sqlite while dropping records in memory
     */
    test("findExpired refuses a non-positive or non-integer limit", async () => {
      store = await open();
      for (const limit of [0, -1, 1.5]) {
        await expect(store.findExpired(new Date(), limit)).rejects.toThrow(
          expect.objectContaining({ rc: "RC5044" }),
        );
      }
    });

    /**
     * @case The startup scan reports what is still deferred
     * @preconditions Two deferred records and one resumed
     * @expectedResult Count covers only the deferred ones, oldest is the earliest deferredAt
     */
    test("pending summarises count and oldest", async () => {
      store = await open();
      await store.create(
        record({
          id: "old",
          deferredAt: new Date("2026-08-01T09:00:00.000Z"),
        }),
      );
      await store.create(
        record({
          id: "new",
          deferredAt: new Date("2026-08-09T09:00:00.000Z"),
        }),
      );
      await store.create(record({ id: "gone" }));
      await store.markResumed("gone", { at: new Date() });

      const summary = await store.pending();

      expect(summary.count).toBe(2);
      expect(summary.oldest?.toISOString()).toBe("2026-08-01T09:00:00.000Z");
    });

    /**
     * @case An empty store reports nothing pending
     * @preconditions Fresh store
     * @expectedResult Count is zero and no oldest timestamp is reported
     */
    test("pending on an empty store reports zero", async () => {
      store = await open();
      const summary = await store.pending();
      expect(summary.count).toBe(0);
      expect(summary.oldest).toBeUndefined();
    });

    /**
     * @case Closing twice during teardown must not throw
     * @preconditions An open store closed once already
     * @expectedResult The second close resolves
     */
    test("close is idempotent", async () => {
      const local = await open();
      await local.close();
      await expect(local.close()).resolves.toBeUndefined();
    });

    /**
     * @case Settled records are reclaimable, so a long-running process does
     *   not accumulate every exchange that ever deferred
     * @preconditions One record settled before the cutoff, one old
     *   still-deferred record, and one record settled after the cutoff
     * @expectedResult Only the one settled before the cutoff is purged
     */
    test("purgeSettled reclaims settled records past the cutoff", async () => {
      store = await open();
      const old = new Date("2026-07-01T09:00:00.000Z");
      const recent = new Date("2026-08-09T09:00:00.000Z");
      await store.create(record({ id: "old-settled", deferredAt: old }));
      await store.create(record({ id: "old-deferred", deferredAt: old }));
      await store.create(record({ id: "recent-settled", deferredAt: recent }));
      await store.markResumed("old-settled", {
        at: new Date("2026-07-02T09:00:00.000Z"),
      });
      await store.markDenied(
        "recent-settled",
        await claimOn(store, "recent-settled"),
        "cancelled",
      );

      const purged = await store.purgeSettled(
        new Date("2026-08-01T00:00:00.000Z"),
      );

      expect(purged).toBe(1);
      expect(await store.get("old-settled")).toBeUndefined();
      expect(await store.get("old-deferred")).toBeDefined();
      expect(await store.get("recent-settled")).toBeDefined();
    });

    /**
     * @case One settled record is deleted by id
     * @preconditions Two settled records
     * @expectedResult The named one is gone and the other stays; removing it
     *   a second time answers false
     */
    test("remove deletes one settled record", async () => {
      store = await open();
      for (const id of ["gone", "kept"]) {
        await store.create(record({ id }));
        await store.markDenied(id, await claimOn(store, id), "cancelled");
      }

      expect(await store.remove("gone")).toBe(true);

      expect(await store.get("gone")).toBeUndefined();
      expect(await store.get("kept")).toBeDefined();
      expect(await store.remove("gone")).toBe(false);
    });

    /**
     * @case A waiting record cannot be deleted, claimed or not
     * @preconditions One waiting record, one waiting record whose delivery is
     *   claimed, and an id the store never saw
     * @expectedResult All three answer false and both records stay
     */
    test("remove refuses a waiting record and an unknown id", async () => {
      store = await open();
      await store.create(record({ id: "waiting" }));
      await store.create(record({ id: "claimed" }));
      await claimOn(store, "claimed");

      expect(await store.remove("waiting")).toBe(false);
      expect(await store.remove("claimed")).toBe(false);
      expect(await store.remove("never-seen")).toBe(false);

      expect((await store.get("waiting"))?.state).toBe("waiting");
      expect((await store.get("claimed"))?.state).toBe("waiting");
    });

    /**
     * @case Retention is measured from settlement, not from the deferral
     * @preconditions A record deferred long before the cutoff that settled
     *   after it (the day-89 shape: deferred for months, resolved recently)
     * @expectedResult The record survives the purge; measuring from
     *   deferredAt would have deleted it the day after it settled
     */
    test("purgeSettled keeps a long-deferred, recently settled record", async () => {
      store = await open();
      await store.create(
        record({
          id: "deferred-in-may",
          deferredAt: new Date("2026-05-01T09:00:00.000Z"),
        }),
      );
      await store.markResumed("deferred-in-may", {
        at: new Date("2026-08-09T09:00:00.000Z"),
      });

      const purged = await store.purgeSettled(
        new Date("2026-08-01T00:00:00.000Z"),
      );

      expect(purged).toBe(0);
      const kept = await store.get("deferred-in-may");
      expect(kept?.outcome?.kind).toBe("resumed");
      expect(kept?.outcome?.at?.toISOString()).toBe("2026-08-09T09:00:00.000Z");
    });

    /**
     * @case Every settling transition stamps the retention clock
     * @preconditions One record resumed, one expired, one denied
     * @expectedResult All three read back with an `outcome.at`; the resumed
     *   one equals the resumption time, the claim-settled ones are stamped
     *   at the write
     */
    test("markExpired and markDenied stamp outcome.at at the write", async () => {
      store = await open();
      const floor = Date.now();
      await store.create(record({ id: "r" }));
      await store.create(record({ id: "e" }));
      await store.create(record({ id: "d" }));
      await store.markResumed("r", {
        at: new Date("2026-08-11T09:00:00.000Z"),
      });
      await store.markExpired("e", await claimOn(store, "e"));
      await store.markDenied("d", await claimOn(store, "d"), "cancelled");

      expect((await store.get("r"))?.outcome?.at?.toISOString()).toBe(
        "2026-08-11T09:00:00.000Z",
      );
      const expired = (await store.get("e"))?.outcome?.at;
      const denied = (await store.get("d"))?.outcome?.at;
      expect(expired?.getTime()).toBeGreaterThanOrEqual(floor);
      expect(denied?.getTime()).toBeGreaterThanOrEqual(floor);
    });

    /**
     * @case A live delivery claim is never reclaimed by retention
     * @preconditions One old record moved to expiring, its claim still held
     * @expectedResult purgeSettled leaves it alone. Purging a claim
     *   mid-delivery would strand the finalize against a row that no longer
     *   exists, and the sweeper would report a redelivery for a record that
     *   is gone
     */
    test("purgeSettled never touches an expiring claim", async () => {
      store = await open();
      const old = new Date("2026-07-01T09:00:00.000Z");
      await store.create(record({ id: "claimed", deferredAt: old }));
      await store.claimExpiry("claimed", new Date());

      const purged = await store.purgeSettled(
        new Date("2026-08-01T00:00:00.000Z"),
      );

      expect(purged).toBe(0);
      const held = await store.get("claimed");
      expect(held?.state).toBe("waiting");
      expect(held?.claim).toBeDefined();
    });

    /**
     * @case A deferred exchange is never reclaimed by retention, however old
     * @preconditions One long-deferred, still-deferred record
     * @expectedResult purgeSettled leaves it alone; only the sweeper may
     *   move it out of the deferred state
     */
    test("purgeSettled never touches a still-deferred record", async () => {
      store = await open();
      await store.create(
        record({ deferredAt: new Date("2020-01-01T00:00:00.000Z") }),
      );

      expect(await store.purgeSettled(new Date())).toBe(0);
      expect((await store.get("def-1"))?.state).toBe("waiting");
    });

    /**
     * @case replaceStepState swaps the slot of a still-deferred record
     * @preconditions A deferred record carrying a step state, replaced under its own fingerprint
     * @expectedResult The caller wins, the new state is stored, and nothing else on the record moved
     */
    test("replaceStepState swaps the slot of a deferred record", async () => {
      store = await open();
      const written = record({
        stepState: { messages: [{ role: "user" }], turnsUsed: 2 },
      });
      await store.create(written);

      const next = {
        messages: [{ role: "user" }, { role: "assistant" }],
        turnsUsed: 2,
      };
      const result = await store.replaceStepState(
        "def-1",
        stepStateFingerprint(written.stepState),
        next,
      );

      expect(result.won).toBe(true);
      expect(result.deferral?.stepState).toEqual(next);
      expect(result.deferral?.state).toBe("waiting");
      expect(result.deferral?.exchange).toEqual(written.exchange);
      expect(result.deferral?.meta).toEqual(written.meta);
      expect((await store.get("def-1"))?.stepState).toEqual(next);
    });

    /**
     * @case A stale fingerprint loses the compare-and-swap
     * @preconditions Two replacements race off the same read; the first has already landed
     * @expectedResult The second reports won: false and hands back the state that actually landed, leaving it untouched
     */
    test("replaceStepState refuses a stale fingerprint", async () => {
      store = await open();
      const written = record({ stepState: { messages: [], turnsUsed: 0 } });
      await store.create(written);
      const stale = stepStateFingerprint(written.stepState);

      const first = await store.replaceStepState("def-1", stale, {
        messages: [],
        turnsUsed: 1,
      });
      const second = await store.replaceStepState("def-1", stale, {
        messages: [],
        turnsUsed: 99,
      });

      expect(first.won).toBe(true);

      expect(second.won).toBe(false);
      expect(second.deferral?.stepState).toEqual({
        messages: [],
        turnsUsed: 1,
      });
    });

    /**
     * @case replaceStepState never edits a record that left the deferred state
     * @preconditions A record already resumed, then a replacement under the fingerprint it was deferred with
     * @expectedResult The swap is refused, so a compaction cannot rewrite the thread of a run already executing its continuation
     */
    test("replaceStepState refuses a record that is no longer deferred", async () => {
      store = await open();
      const written = record({ stepState: { messages: [], turnsUsed: 0 } });
      await store.create(written);
      await store.markResumed("def-1", { at: new Date() });

      const result = await store.replaceStepState(
        "def-1",
        stepStateFingerprint(written.stepState),
        { messages: [], turnsUsed: 5 },
      );

      expect(result.won).toBe(false);
      expect(result.deferral?.outcome?.kind).toBe("resumed");
      expect(result.deferral?.stepState).toEqual(written.stepState);
    });

    /**
     * @case replaceStepState reports a loss for an unknown id
     * @preconditions An empty store
     * @expectedResult won: false with no record, matching every other compare-and-swap on the contract
     */
    test("replaceStepState reports a loss for an unknown id", async () => {
      store = await open();
      const result = await store.replaceStepState("nope", "whatever", {});
      expect(result).toEqual({ won: false, deferral: undefined });
    });
  });
}
