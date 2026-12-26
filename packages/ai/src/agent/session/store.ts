import { randomUUID } from "node:crypto";
import {
  rcError,
  type Deferral,
  type DeferralStore,
} from "@routecraft/routecraft";
import type { SessionStore } from "./port.ts";
import {
  SESSION_RECORD_VERSION,
  type AgentSessionKey,
  type AgentSessionDeferral,
  type AgentSessionRecord,
  type AgentSessionRecordRef,
} from "./types.ts";
// Registers AI1010, thrown from the record checks below.
import "../../errors.ts";

const CAS_ATTEMPTS = 20;

/**
 * The typed layer over the two stores a session touches.
 *
 * Session records live in the {@link SessionStore} the context resolved
 * through `sessions: { store }`: one slot per session id, written under a
 * compare-and-swap and validated on every read, since the value crossed a
 * process boundary. The continuation a turn stores between turns is a
 * deferred exchange, so it lives in the deferral store beside every other
 * one, and releasing it goes through that store's own transitions.
 */
export class AgentSessionStore {
  constructor(
    private readonly records: SessionStore,
    private readonly defers: DeferralStore,
  ) {}

  /** The stored record, or `undefined` for a session the store has never seen. */
  async load(key: AgentSessionKey): Promise<AgentSessionRecord | undefined> {
    const stored = await this.records.get(key);
    if (!stored) return undefined;
    return parseSessionRecord(stored.value, key);
  }

  /**
   * Settle a stored continuation nothing will revive: a deferral whose work
   * another turn consumed. Denied rather than left, so the store does not
   * hold a live continuation for a turn that already happened.
   *
   * @returns The record as it was, when this call denied it
   */
  async releaseDeferral(
    deferralId: string,
    reason: string,
  ): Promise<Deferral | undefined> {
    // Claim first: `markDenied` only settles a claimed record, and a record
    // nothing revives is still waiting and unclaimed. Losing the claim means
    // another party settled it already, and that outcome stands.
    const claim = await this.defers.claimExpiry(deferralId, new Date());
    if (!claim.won) return undefined;
    const denied = await this.defers.markDenied(
      deferralId,
      claim.claim.id,
      reason,
    );
    return denied.won ? claim.deferral : undefined;
  }

  /**
   * Delete a continuation of the session's own that is over: denied or
   * expired, or resumed with the outcome of that run recorded. One still
   * waiting, or resumed by a run that has not finished, is left as it is.
   */
  async discardDeferral(deferralId: string): Promise<void> {
    const outcome = await this.defers.get(deferralId);
    if (outcome?.state !== "settled") return;
    if (
      outcome.outcome?.kind === "resumed" &&
      outcome.continuation === undefined
    ) {
      return;
    }
    await this.defers.remove(deferralId);
  }

  /** Every session the store holds. */
  async list(): Promise<AgentSessionKey[]> {
    return this.records.keys();
  }

  /**
   * Remove a session's record, and settle every deferral it names first: the
   * session's own continuation, and the approval each background call waits
   * for. {@link AgentSessionRuntime.remove} is the door; it also announces
   * what was denied and forgets what the process remembers.
   *
   * The names are read out of the raw stored value rather than through
   * {@link load}: a record that fails validation is exactly the one an
   * operator has been told to remove (`AI1010` says so).
   *
   * The record goes only at the version its names were read from, so a turn
   * that stores a continuation meanwhile sends this round again. A round that
   * finds another record than the first one did stops: the conversation this
   * was asked to remove is gone, and the one there now was opened after.
   *
   * @param onDenied - Told of every background approval this call denied,
   *   also when the removal then fails
   * @returns What was removed, or `undefined` when there was nothing to
   * @throws AI1010 when another writer kept winning
   */
  async remove(
    key: AgentSessionKey,
    onDenied: (deferral: Deferral) => void,
  ): Promise<RemovedSession | undefined> {
    let first: AgentSessionRecordRef | undefined;
    const continuations = new Set<string>();
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
      const stored = await this.records.get(key);
      if (!stored) return undefined;
      const names = namesIn(stored.value);
      first ??= { id: names.id };
      if (first.id !== names.id) return undefined;
      for (const deferralId of names.continuations) {
        continuations.add(deferralId);
        await this.releaseDeferral(deferralId, SESSION_REMOVED);
      }
      for (const deferralId of names.parks) {
        const denied = await this.releaseDeferral(deferralId, SESSION_REMOVED);
        if (denied) onDenied(denied);
      }
      if (await this.records.remove(key, { ifVersion: stored.version })) {
        return { record: first, continuations: [...continuations] };
      }
    }
    throw unwritable(key, "removed");
  }

  /**
   * Read the session, apply `mutate` and write the result back. Retried on
   * a lost compare-and-swap with the state that landed, so two writers
   * never overwrite each other: an inbox append and a transcript write
   * race to the same record from different exchanges. A mutation that
   * returns its input unchanged is not written, so a no-op costs one read.
   *
   * `mutate` is handed `undefined` for a session the store does not hold
   * and answers with the record to create, or with `undefined` to write
   * nothing: a write that belongs to a conversation must not bring one back
   * after it was removed.
   */
  async update<R extends AgentSessionRecord | undefined>(
    key: AgentSessionKey,
    mutate: (record: AgentSessionRecord | undefined) => R,
  ): Promise<R> {
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
      const stored = await this.records.get(key);
      if (!stored) {
        const first = mutate(undefined);
        if (first === undefined) return first;
        const value = stamped(first);
        // A create that loses to a concurrent first write reads that write
        // back on the next attempt.
        if ((await this.records.create(key, value)).won) return value as R;
        continue;
      }
      const current = parseSessionRecord(stored.value, key);
      const next = mutate(current);
      if (next === undefined || next === current) return next;
      const value = stamped(next);
      if ((await this.records.replace(key, stored.version, value)).won) {
        return value as R;
      }
    }
    throw unwritable(key, "written");
  }
}

/** What {@link AgentSessionStore.remove} removed. */
export interface RemovedSession {
  readonly record: AgentSessionRecordRef;
  /** The session's own continuations, settled, whose rows are left to delete. */
  readonly continuations: readonly string[];
}

/** Why a removed session's deferrals were denied, on the record and on the event. */
export const SESSION_REMOVED = "agent session removed";

function unwritable(key: AgentSessionKey, what: "written" | "removed"): Error {
  return rcError("AI1010", undefined, {
    message: `Agent session "${key}" could not be ${what} after ${CAS_ATTEMPTS} attempts: another writer kept winning the compare-and-swap.`,
  });
}

/**
 * The record a conversation starts life as, for a caller that has decided
 * to create one. The agent is supplied here because a record must name
 * one from the moment it exists, and only the caller knows which.
 */
export function emptyAgentSession(
  key: AgentSessionKey,
  agent: string,
): AgentSessionRecord {
  const now = new Date().toISOString();
  return {
    kind: "agent-session",
    version: SESSION_RECORD_VERSION,
    id: randomUUID(),
    agent,
    session: key,
    messages: [],
    inbox: [],
    background: [],
    turns: 0,
    createdAt: now,
    updatedAt: now,
  };
}

function stamped(record: AgentSessionRecord): AgentSessionRecord {
  return { ...record, updatedAt: new Date().toISOString() };
}

/**
 * Validate a value read back off the store. It crossed a process boundary,
 * so nothing about its shape is assumed.
 *
 * @throws AI1010 when the value is not a session record for `key`
 */
export function parseSessionRecord(
  value: unknown,
  key: AgentSessionKey,
): AgentSessionRecord {
  const record = value as Partial<AgentSessionRecord> | null | undefined;
  if (
    record === null ||
    typeof record !== "object" ||
    record.kind !== "agent-session" ||
    record.session !== key ||
    // Checked on its own now that it is not compared against anything: a
    // record whose agent crossed the boundary as something other than a
    // name would reach the executor lookup as one.
    typeof record.agent !== "string" ||
    (record.id !== undefined && typeof record.id !== "string") ||
    !Array.isArray(record.messages) ||
    !Array.isArray(record.inbox) ||
    !Array.isArray(record.background) ||
    typeof record.turns !== "number"
  ) {
    throw rcError("AI1010", undefined, {
      message: `The stored record for agent session "${key}" is not the { kind: "agent-session", messages, inbox, background, turns } shape the runtime writes.`,
    });
  }
  if (
    !isDeferralOrAbsent(record.deferral) ||
    !isDeferralOrAbsent(record.deferring)
  ) {
    throw rcError("AI1010", undefined, {
      message: `The stored record for agent session "${key}" names a continuation that is not a { deferralId, routeId } pair, so the boot that would release it cannot read it.`,
    });
  }
  if (record.version !== SESSION_RECORD_VERSION) {
    throw rcError("AI1010", undefined, {
      message: `The stored record for agent session "${key}" was written at version ${String(record.version)} and this build reads version ${String(SESSION_RECORD_VERSION)}: two releases of @routecraft/ai share one store, or the record predates this one.`,
    });
  }
  return record as AgentSessionRecord;
}

/**
 * Both continuation fields are dereferenced by the boot walk, so a record
 * that crossed a process boundary carrying something else fails here, at
 * the documented boundary, rather than as a TypeError mid-walk.
 */
function isDeferralOrAbsent(
  value: unknown,
): value is AgentSessionDeferral | undefined {
  if (value === undefined) return true;
  const deferral = value as Partial<AgentSessionDeferral> | null;
  return (
    deferral !== null &&
    typeof deferral === "object" &&
    typeof deferral.deferralId === "string" &&
    typeof deferral.routeId === "string"
  );
}

/** What a stored value names that a removal has to settle. */
interface StoredNames extends AgentSessionRecordRef {
  /** The session's own continuations. */
  readonly continuations: readonly string[];
  /** The deferrals its background calls parked on. */
  readonly parks: readonly string[];
}

/**
 * The record id and the deferral ids a stored value names, read without
 * validating it.
 *
 * Structural, one field at a time, because the caller is deleting a record
 * whose shape may be exactly what is wrong with it. Anything unreadable
 * yields nothing rather than throwing: an unreleased deferral is a leak, and a
 * delete that cannot proceed is a conversation nobody can get rid of.
 */
function namesIn(value: unknown): StoredNames {
  const record = fieldsOf(value);
  const background = Array.isArray(record.background) ? record.background : [];
  return {
    ...(typeof record.id === "string" ? { id: record.id } : {}),
    continuations: deferralIdsIn([record.deferral, record.deferring]),
    parks: deferralIdsIn(background),
  };
}

function deferralIdsIn(holders: readonly unknown[]): string[] {
  const ids = new Set<string>();
  for (const holder of holders) {
    const { deferralId } = fieldsOf(holder);
    if (typeof deferralId === "string" && deferralId !== "") {
      ids.add(deferralId);
    }
  }
  return [...ids];
}

/** The fields read here, each of them anything at all. */
interface UncheckedFields {
  readonly id?: unknown;
  readonly deferral?: unknown;
  readonly deferring?: unknown;
  readonly background?: unknown;
  readonly deferralId?: unknown;
}

function fieldsOf(value: unknown): UncheckedFields {
  return value !== null && typeof value === "object" ? value : {};
}
