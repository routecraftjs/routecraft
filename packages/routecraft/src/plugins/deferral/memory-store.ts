import { randomUUID } from "node:crypto";
import { rcError } from "../../error.ts";
import { compareCodeUnits } from "../../shared/compare.ts";
import { stepStateFingerprint } from "../../kernel/continuation/hash.ts";
import {
  claimed,
  claimedBy,
  claimResultOf,
  resumable,
  summariseDeferral,
} from "../../kernel/continuation/types.ts";
import type {
  ExpiredScanCursor,
  NewDeferral,
  PendingDeferralSummary,
  SerializedOutcome,
  Deferral,
  DeferralCasResult,
  DeferralClaimId,
  DeferralClaimResult,
  DeferralDeadlineCursor,
  DeferralDeadlineQuery,
  DeferralListCursor,
  DeferralListQuery,
  DeferralResumption,
  DeferralStore,
  DeferralSummary,
} from "../../kernel/continuation/types.ts";

/**
 * In-process deferral store.
 *
 * The default under `testContext()` and the fallback when no durable
 * backend is available. Everything it holds dies with the process, so it is
 * the right choice for tests and for a route whose deferrals are
 * genuinely ephemeral, and the wrong choice for the feature's headline
 * promise: an exchange deferred here does not survive a restart. The store
 * factory logs a warning whenever it falls back to this backend for that
 * reason.
 *
 * Records are cloned on the way in and on the way out, so a caller cannot
 * reach into stored state through a reference it kept, and the backend
 * behaves like a real one that round-trips through storage.
 *
 * The compare-and-swap methods complete within a single event-loop turn
 * (they never await between reading the status and writing it), which is
 * what makes them atomic on this backend.
 */
export class MemoryDeferralStore implements DeferralStore {
  readonly #records = new Map<string, Deferral>();

  /**
   * The live record map, bypassing the transitions and the clone-on-read
   * boundary. A test seam: the purge contract must hold for shapes the
   * public transitions cannot produce (a settled record with no outcome),
   * and proving that on this backend requires injecting one.
   * Sqlite's equivalent seam is raw SQL against the database file.
   *
   * @internal
   */
  static unsafeRecords(store: MemoryDeferralStore): Map<string, Deferral> {
    return store.#records;
  }

  async create(record: NewDeferral): Promise<void> {
    if (this.#records.has(record.id)) {
      throw rcError("RC5044", undefined, {
        message: `Deferral "${record.id}" already exists in the store.`,
      });
    }
    // Built field by field rather than spread. The sqlite backend inserts
    // only the columns it names, so anything the caller carried in beyond the
    // creation fields leaves no trace there; a spread here would keep it
    // alive on a record that reports itself deferred, and the two backends
    // would stop being substitutable. `NewDeferral` types those fields
    // away, but a store is a persistence boundary and enforces its own
    // invariants rather than trusting the caller's compiler.
    this.#records.set(
      record.id,
      clone({
        id: record.id,
        format: record.format,
        routeId: record.routeId,
        position: record.position,
        continuationHash: record.continuationHash,
        actionFingerprint: record.actionFingerprint,
        exchange: record.exchange,
        schema: record.schema,
        ...(record.callBinding !== undefined
          ? { callBinding: record.callBinding }
          : {}),
        ...(record.meta !== undefined ? { meta: record.meta } : {}),
        ...(record.errorPath !== undefined
          ? { errorPath: record.errorPath }
          : {}),
        ...(record.stepState !== undefined
          ? { stepState: record.stepState }
          : {}),
        deferredAt: record.deferredAt,
        ...(record.expiresAt !== undefined
          ? { expiresAt: record.expiresAt }
          : {}),
        state: "waiting",
        waitingFor: record.waitingFor,
      }),
    );
  }

  async get(id: string): Promise<Deferral | undefined> {
    const record = this.#records.get(id);
    return record ? clone(record) : undefined;
  }

  async markResumed(
    id: string,
    resumption: DeferralResumption,
  ): Promise<DeferralCasResult> {
    return this.#transition(id, resumable, {
      state: "settled",
      outcome: {
        kind: "resumed",
        at: resumption.at,
        ...(resumption.by ? { by: resumption.by } : {}),
      },
    });
  }

  async claimExpiry(id: string, at: Date): Promise<DeferralClaimResult> {
    return claimResultOf(
      this.#transition(id, resumable, {
        claim: { id: randomUUID() as DeferralClaimId, at, renewedAt: at },
      }),
    );
  }

  async renewClaim(
    id: string,
    claimId: DeferralClaimId,
    at: Date,
  ): Promise<DeferralCasResult> {
    return this.#transition(
      id,
      (record) => claimedBy(record, claimId),
      (record) =>
        claimed(record) ? { claim: { ...record.claim, renewedAt: at } } : {},
    );
  }

  async markExpired(
    id: string,
    claimId: DeferralClaimId,
  ): Promise<DeferralCasResult> {
    return this.#transition(id, (record) => claimedBy(record, claimId), {
      state: "settled",
      outcome: { kind: "expired", at: new Date() },
    });
  }

  async markDenied(
    id: string,
    claimId: DeferralClaimId,
    reason?: string,
  ): Promise<DeferralCasResult> {
    return this.#transition(id, (record) => claimedBy(record, claimId), {
      state: "settled",
      outcome: {
        kind: "denied",
        at: new Date(),
        ...(reason !== undefined ? { reason } : {}),
      },
    });
  }

  async releaseClaims(before: Date): Promise<number> {
    let released = 0;
    for (const [id, record] of this.#records) {
      if (!claimed(record)) continue;
      if (record.claim.renewedAt.getTime() > before.getTime()) continue;
      // eslint-disable-next-line @typescript-eslint/no-unused-vars -- destructure to omit
      const { claim: _claim, ...rest } = record;
      this.#records.set(id, clone(rest));
      released++;
    }
    return released;
  }

  async replaceStepState(
    id: string,
    expected: string,
    stepState: unknown,
  ): Promise<DeferralCasResult> {
    const record = this.#records.get(id);
    if (!record) return { won: false, deferral: undefined };
    if (
      !resumable(record) ||
      stepStateFingerprint(record.stepState) !== expected
    ) {
      return { won: false, deferral: clone(record) };
    }
    // Deleted rather than held as an undefined-valued key, so a cleared slot
    // reads back the same way it does from the durable backend, where the
    // column is NULL.
    const next = { ...record, stepState };
    if (stepState === undefined) delete next.stepState;
    const stored = clone(next);
    this.#records.set(id, stored);
    return { won: true, deferral: clone(stored) };
  }

  async recordContinuation(
    id: string,
    continuation: SerializedOutcome,
  ): Promise<void> {
    const record = this.#records.get(id);
    if (!record) return;
    this.#records.set(
      id,
      // Already in its stored form: the kernel encodes an outcome before
      // handing it over, as it serializes the exchange before `create`.
      clone({ ...record, continuation }),
    );
  }

  /**
   * The shared shape of the deferredAt-ordered queries: limit validation,
   * oldest first, an omitted limit meaning all of them, and a defensive
   * copy on the way out. The expiry scan orders by `(expiresAt, id)` for
   * its cursor and does not go through here.
   */
  #scan(matches: (record: Deferral) => boolean, limit?: number): Deferral[] {
    assertSweepLimit(limit);
    const found = [...this.#records.values()]
      .filter(matches)
      .sort((a, b) => a.deferredAt.getTime() - b.deferredAt.getTime());
    return (limit === undefined ? found : found.slice(0, limit)).map(clone);
  }

  async findExpired(
    now: Date,
    limit: number,
    after?: ExpiredScanCursor,
  ): Promise<Deferral[]> {
    assertSweepLimit(limit);
    assertScanCursor(after);
    const found = [...this.#records.values()]
      .filter(
        (record) =>
          resumable(record) &&
          record.expiresAt !== undefined &&
          record.expiresAt.getTime() <= now.getTime() &&
          (after === undefined ||
            record.expiresAt.getTime() > after.expiresAt.getTime() ||
            (record.expiresAt.getTime() === after.expiresAt.getTime() &&
              compareCodeUnits(record.id, after.id) > 0)),
      )
      .sort(
        (a, b) =>
          (a.expiresAt?.getTime() ?? 0) - (b.expiresAt?.getTime() ?? 0) ||
          compareCodeUnits(a.id, b.id),
      );
    return found.slice(0, limit).map(clone);
  }

  async resumedWithoutContinuation(limit?: number): Promise<Deferral[]> {
    return this.#scan(
      (record) =>
        record.outcome?.kind === "resumed" && record.continuation === undefined,
      limit,
    );
  }

  async pending(): Promise<PendingDeferralSummary> {
    let count = 0;
    let oldest: Date | undefined;
    for (const record of this.#records.values()) {
      if (record.state !== "waiting") continue;
      count++;
      if (!oldest || record.deferredAt.getTime() < oldest.getTime()) {
        oldest = record.deferredAt;
      }
    }
    return { count, ...(oldest ? { oldest: new Date(oldest.getTime()) } : {}) };
  }

  async list(query: DeferralListQuery): Promise<DeferralSummary[]> {
    assertSweepLimit(query.limit);
    assertListCursor(query.after);
    const after = query.after;
    return (
      [...this.#records.values()]
        .filter(
          (record) =>
            (query.state === undefined || record.state === query.state) &&
            (query.routeId === undefined || record.routeId === query.routeId) &&
            (after === undefined ||
              record.deferredAt.getTime() > after.deferredAt.getTime() ||
              (record.deferredAt.getTime() === after.deferredAt.getTime() &&
                compareCodeUnits(record.id, after.id) > 0)),
        )
        .sort(
          (a, b) =>
            a.deferredAt.getTime() - b.deferredAt.getTime() ||
            compareCodeUnits(a.id, b.id),
        )
        .slice(0, query.limit)
        // Cloned like every other read on this backend: `summariseDeferral`
        // copies field references, so an uncloned summary would alias the
        // stored record's `Date`s and its outcome object, and a caller
        // normalising a listing in place would rewrite what the sweeper and
        // the retention purge then read.
        .map((record) => summariseDeferral(clone(record)))
    );
  }

  async listByDeadline(
    query: DeferralDeadlineQuery,
  ): Promise<DeferralSummary[]> {
    assertSweepLimit(query.limit);
    assertDeadlineCursor(query.after);
    const after = query.after;
    return [...this.#records.values()]
      .filter(
        (record) =>
          (query.state === undefined || record.state === query.state) &&
          (query.routeId === undefined || record.routeId === query.routeId) &&
          (after === undefined || compareDeadline(record, after) > 0),
      )
      .sort(compareDeadline)
      .slice(0, query.limit)
      .map((record) => summariseDeferral(clone(record)));
  }

  async purgeSettled(before: Date): Promise<number> {
    let purged = 0;
    for (const [id, record] of this.#records) {
      // Settled only. A waiting record with a delivery claim outstanding is
      // still live, and purging one mid-delivery would strand the finalize
      // against a row that no longer exists.
      if (record.state !== "settled") continue;
      // A settled record without an outcome is only reachable by injection
      // around the transitions. Skipped, never dated by fallback: sqlite's
      // NULL comparison skips the same row, and refusing to delete a record
      // you cannot date beats purging it on the clock #634 removed.
      if (record.outcome === undefined) continue;
      if (record.outcome.at.getTime() >= before.getTime()) continue;
      this.#records.delete(id);
      purged++;
    }
    return purged;
  }

  async remove(id: string): Promise<boolean> {
    if (this.#records.get(id)?.state !== "settled") return false;
    return this.#records.delete(id);
  }

  /**
   * Releases nothing, because there is nothing to release. It deliberately
   * does NOT clear the records: `close()` means "release backend
   * resources" on every other backend, and a call that is a handle release
   * on sqlite but a data wipe here would make the two non-substitutable
   * for any code written against the interface. The map is collected with
   * the store. Use {@link MemoryDeferralStore.reset} to discard records.
   */
  async close(): Promise<void> {}

  /**
   * Discard every record. Not part of {@link DeferralStore}: wiping is
   * specific to this backend, and a test wanting isolation should
   * construct a fresh store rather than rely on a method an arbitrary
   * backend may not have.
   */
  reset(): void {
    this.#records.clear();
  }

  /**
   * Compare-and-swap a record `matches` accepts. Synchronous from read to
   * write so two concurrent callers cannot both observe the pre-transition
   * state.
   *
   * The compare is a predicate rather than a state value because the
   * resumable condition spans two fields: waiting, and no delivery claim
   * outstanding. Sqlite spells the same compare as its `WHERE` clause.
   */
  #transition(
    id: string,
    matches: (record: Deferral) => boolean,
    fields: Partial<Deferral> | ((record: Deferral) => Partial<Deferral>),
  ): DeferralCasResult {
    const record = this.#records.get(id);
    if (!record) return { won: false, deferral: undefined };
    if (!matches(record)) {
      return { won: false, deferral: clone(record) };
    }
    const next = typeof fields === "function" ? fields(record) : fields;
    // `fields` carries caller-owned values (a `Date`, a `PrincipalRef`), so
    // the stored copy has to be detached too, not just the returned one.
    const stored = clone({ ...record, ...next } as Deferral);
    this.#records.set(id, stored);
    return { won: true, deferral: clone(stored) };
  }
}

/**
 * Reject a `limit` the two backends would read differently. Exported so the
 * sqlite backend applies the identical rule.
 *
 * @internal
 */
export function assertSweepLimit(limit: number | undefined): void {
  if (limit === undefined) return;
  if (!Number.isInteger(limit) || limit <= 0) {
    throw rcError("RC5044", undefined, {
      message: `The scan limit must be a positive integer; received ${String(limit)}.`,
    });
  }
}

/**
 * Reject a cursor a backend would have to guess at. Exported for the same
 * reason as {@link assertSweepLimit}: both backends apply the identical
 * rule.
 *
 * @internal
 */
export function assertScanCursor(after: ExpiredScanCursor | undefined): void {
  if (after === undefined) return;
  if (
    !(after.expiresAt instanceof Date) ||
    Number.isNaN(after.expiresAt.getTime()) ||
    typeof after.id !== "string" ||
    after.id.length === 0
  ) {
    throw rcError("RC5044", undefined, {
      message:
        "findExpired() cursor must carry a valid expiresAt Date and a non-empty id.",
    });
  }
}

/**
 * Reject a listing cursor a backend would have to guess at. The mirror of
 * {@link assertScanCursor} over the other keyset, kept separate because
 * the two order by different fields and a shared check would have to be
 * told which.
 *
 * @internal
 */
export function assertListCursor(after: DeferralListCursor | undefined): void {
  if (after === undefined) return;
  // `null` only reaches here from JavaScript, where the type is not
  // enforced. Reading its fields would raise a TypeError instead of the
  // coded refusal every other malformed cursor gets.
  if (
    after === null ||
    !(after.deferredAt instanceof Date) ||
    Number.isNaN(after.deferredAt.getTime()) ||
    typeof after.id !== "string" ||
    after.id.length === 0
  ) {
    throw rcError("RC5044", undefined, {
      message:
        "list() cursor must carry a valid deferredAt Date and a non-empty id.",
    });
  }
}

/** Deadline order: earliest first, no deadline last, then by id. */
function compareDeadline(
  a: DeferralDeadlineCursor,
  b: DeferralDeadlineCursor,
): number {
  if (a.expiresAt === undefined || b.expiresAt === undefined) {
    if (a.expiresAt !== undefined) return -1;
    if (b.expiresAt !== undefined) return 1;
    return compareCodeUnits(a.id, b.id);
  }
  return (
    a.expiresAt.getTime() - b.expiresAt.getTime() ||
    compareCodeUnits(a.id, b.id)
  );
}

/**
 * Reject a deadline cursor a backend would have to guess at.
 *
 * @internal
 */
export function assertDeadlineCursor(
  after: DeferralDeadlineCursor | undefined,
): void {
  if (after === undefined) return;
  if (
    after === null ||
    (after.expiresAt !== undefined &&
      (!(after.expiresAt instanceof Date) ||
        Number.isNaN(after.expiresAt.getTime()))) ||
    typeof after.id !== "string" ||
    after.id.length === 0
  ) {
    throw rcError("RC5044", undefined, {
      message:
        "listByDeadline() cursor must carry a non-empty id and, for a record with a deadline, a valid expiresAt Date.",
    });
  }
}

/**
 * Detach a record from the caller. `structuredClone` preserves the `Date`
 * fields the record carries, which a JSON round trip would flatten to
 * strings.
 *
 * @internal
 */
function clone(record: Deferral): Deferral {
  return structuredClone(record) as Deferral;
}
