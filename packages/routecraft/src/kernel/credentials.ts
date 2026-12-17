import { rcError } from "../error.ts";
import type { Principal } from "../principal.ts";

/**
 * A credential as the store holds it: an opaque JSON value with the version
 * a compare-and-swap writes against.
 */
export interface StoredCredential {
  /** What the owner stored. The store never reads inside it. */
  readonly value: unknown;
  /**
   * Bumped by every write. A writer passes the version it read as
   * `ifVersion`, so two writers racing on one owner cannot both win.
   */
  readonly version: number;
  /**
   * When the credential was obtained by a person (a `craft connect`), in
   * epoch milliseconds. Carried unchanged through refreshes, so an imported
   * seed replaces a stored credential only when a later login produced it.
   */
  readonly issuedAt: number;
  /** When the record was last written, in epoch milliseconds. */
  readonly updatedAt: number;
}

/**
 * What a store lists about one credential: everything but its value, so a
 * listing never reads, unseals or returns a secret.
 */
export interface CredentialRecord {
  readonly owner: string;
  readonly version: number;
  readonly issuedAt: number;
  readonly updatedAt: number;
}

/** What a compare-and-swap write reports. */
export type CredentialWrite =
  | { readonly written: true; readonly version: number }
  | {
      readonly written: false;
      /** What the store holds instead, or undefined when the owner is gone. */
      readonly current: StoredCredential | undefined;
    };

/**
 * Where upstream credentials live, by owner.
 *
 * An owner names the thing a credential authenticates, such as `mcp:billing`
 * for the named MCP client `billing`. One owner holds one credential.
 *
 * `put` is a compare-and-swap, and `delete` is one when given `ifVersion`,
 * so a process holding a stale credential cannot write it over a newer one:
 * the loser's write is refused, and it reads what the winner stored. It does
 * not stop two processes sending the same refresh token; a server that
 * rotates refresh tokens refuses the later one, and that process then reads
 * the winner's. A version is never issued twice for one owner, also after a
 * delete.
 */
export interface CredentialStore {
  /** The credential an owner holds, or undefined. */
  get(owner: string): Promise<StoredCredential | undefined>;
  /**
   * Write an owner's credential when the store still holds `ifVersion`:
   * `null` writes only when the owner holds nothing yet.
   *
   * A store must never issue the same version twice for one owner, also
   * after a {@link delete}: a writer that read a record before it was
   * removed must not pass against the record that replaced it. Drawing
   * every version from one counter for the whole store meets this without
   * remembering removed owners.
   *
   * @param value - A JSON value: the SQLite store keeps it as JSON, so a
   *   `Date`, `Map` or class instance does not come back as written
   *
   * @param options.issuedAt - When a person obtained it; defaults to the
   *   stored value's, or now for a first write
   */
  put(
    owner: string,
    value: unknown,
    options: { readonly ifVersion: number | null; readonly issuedAt?: number },
  ): Promise<CredentialWrite>;
  /**
   * Remove an owner's credential, only while it still holds `ifVersion`
   * when one is given.
   *
   * @returns Whether a record was removed
   */
  delete(
    owner: string,
    options?: { readonly ifVersion?: number },
  ): Promise<boolean>;
  /**
   * The owners held, in owner order, without their values: read one with
   * {@link get}.
   *
   * @param options.prefix - Only owners that start with it, such as
   *   {@link callerCredentialPrefix} for the callers of one client
   */
  list(options?: {
    readonly prefix?: string;
  }): Promise<readonly CredentialRecord[]>;
  /** Release the store's handle. */
  close(): Promise<void>;
}

/** Marks an owner key as one caller's grant, ahead of its JSON. */
const CALLER_OWNER_PREFIX = "caller:";

/**
 * The store owner one caller's credential for `base` is kept under, such as
 * `caller:["mcp:drive",[["https://idp.example","user_01"]]]`.
 *
 * The key holds `[issuer, subject]` for the principal and for every `actor`
 * hop, outermost first, so the same subject at two issuers, or the same
 * person reached through two different agents, never share a credential.
 * It is JSON, so no issuer or subject can forge the separator of another.
 *
 * @param base - The owner the shared credential would use, such as `mcp:drive`
 * @param principal - Whose credential it is
 * @throws RC5003 when a hop has no issuer, whose subject alone could name
 *   anyone, or the actor chain loops back on itself
 */
export function callerCredentialOwner(
  base: string,
  principal: Principal,
): string {
  const chain: Array<[string, string]> = [];
  const seen = new Set<Principal>();
  for (let hop: Principal | undefined = principal; hop; hop = hop.actor) {
    if (seen.has(hop)) {
      throw rcError("RC5003", undefined, {
        message: `The caller of "${base}" has an actor chain that loops back on itself, so no credential can be kept for it.`,
      });
    }
    seen.add(hop);
    if (typeof hop.issuer !== "string" || hop.issuer === "") {
      throw rcError("RC5003", undefined, {
        message: `The caller of "${base}" (subject "${hop.subject}") has no issuer, so a credential kept for it could be claimed by the same subject at any issuer.`,
        suggestion:
          "Admit callers through an authenticator that sets the issuer, such as jwks().",
      });
    }
    chain.push([hop.issuer, hop.subject]);
  }
  return `${CALLER_OWNER_PREFIX}${JSON.stringify([base, chain])}`;
}

/**
 * What every owner {@link callerCredentialOwner} builds for `base` starts
 * with, and no other owner does: the prefix that lists one client's callers.
 * Given `holder`, only the owners whose outermost hop is that holder, the
 * holder's own credential and those kept for it through an agent.
 */
export function callerCredentialPrefix(
  base: string,
  holder?: { readonly issuer: string; readonly subject: string },
): string {
  const prefix = `${CALLER_OWNER_PREFIX}[${JSON.stringify(base)},`;
  return holder === undefined
    ? prefix
    : `${prefix}[${JSON.stringify([holder.issuer, holder.subject])}`;
}

/**
 * The base owner and caller chain of an owner key
 * {@link callerCredentialOwner} built, or `undefined` for any other owner.
 */
export function parseCallerCredentialOwner(owner: string):
  | {
      readonly base: string;
      readonly chain: ReadonlyArray<readonly [string, string]>;
    }
  | undefined {
  if (!owner.startsWith(CALLER_OWNER_PREFIX)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(owner.slice(CALLER_OWNER_PREFIX.length));
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed) || parsed.length !== 2) return undefined;
  const [base, chain] = parsed as [unknown, unknown];
  if (typeof base !== "string" || !Array.isArray(chain) || chain.length === 0) {
    return undefined;
  }
  const hops: Array<readonly [string, string]> = [];
  for (const hop of chain) {
    if (
      !Array.isArray(hop) ||
      hop.length !== 2 ||
      typeof hop[0] !== "string" ||
      hop[0] === "" ||
      typeof hop[1] !== "string"
    ) {
      return undefined;
    }
    hops.push([hop[0], hop[1]]);
  }
  return { base, chain: hops };
}

/**
 * Remove an owner's credential and answer the value removed, for a caller
 * that acts on it afterwards (such as revoking it at its issuer). The value
 * is the one deleted, never an older one a concurrent refresh replaced. A
 * value the store cannot read is still removed, with `value` unset.
 */
export async function takeCredential(
  store: CredentialStore,
  owner: string,
): Promise<{ readonly removed: boolean; readonly value?: unknown }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    let held: StoredCredential | undefined;
    try {
      held = await store.get(owner);
    } catch {
      break;
    }
    if (held === undefined) return { removed: false };
    if (await store.delete(owner, { ifVersion: held.version })) {
      return { removed: true, value: held.value };
    }
  }
  return { removed: await store.delete(owner) };
}
