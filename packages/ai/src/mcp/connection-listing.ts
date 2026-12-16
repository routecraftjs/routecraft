import { createHash } from "node:crypto";
import {
  callerCredentialPrefix,
  parseCallerCredentialOwner,
  type Principal,
} from "@routecraft/routecraft";
import type {
  McpBrowserPerson,
  McpConnectionParty,
  McpConnectionRow,
} from "./browser-identity.ts";
import {
  callerOwner,
  chooseCaller,
  connectOwner,
  isKeyAuth,
  storedAccount,
  asConnectCredential,
  grantedScopes,
} from "./connect.ts";
import {
  mayConnect,
  principalOf,
  reasonOf,
  requireStore,
  type CallerGrantsHost,
} from "./grant-support.ts";
import type { PendingSignIns } from "./pending-sign-ins.ts";

/** A vendor account a person holds or may connect, with the store owner behind it. */
export interface Held {
  readonly serverId: string;
  readonly owner: string;
  readonly holder: Principal;
  readonly connected: boolean | undefined;
  readonly account?: string;
  readonly scopes?: readonly string[];
}

/** How a client's callers connect, as a row names it. */
export function methodOf(auth: unknown): "oauth" | "secret" {
  return isKeyAuth(auth) ? "secret" : "oauth";
}

/**
 * The rows a person's connections screen shows: their own account at each
 * per-caller client, the accounts agents hold for them, and the holders a
 * client's `mayConnect` admits them for, each found by owner key alone.
 *
 * @internal
 */
export class ConnectionListing {
  readonly #host: CallerGrantsHost;
  readonly #pending: PendingSignIns;

  constructor(host: CallerGrantsHost, pending: PendingSignIns) {
    this.#host = host;
    this.#pending = pending;
  }

  /** The person's rows, each with the vendor account kept beside a stored one. */
  async rows(person: McpBrowserPerson): Promise<McpConnectionRow[]> {
    const rows: McpConnectionRow[] = [];
    for (const held of await this.heldBy(person)) {
      rows.push(
        rowOf(
          held.connected === true &&
            held.account === undefined &&
            held.scopes === undefined
            ? await this.#withDetails(held)
            : held,
          methodOf(this.#host.client(held.serverId)?.auth),
        ),
      );
    }
    return rows;
  }

  /** The row `rowId` names, when the person holds or may connect it. */
  async find(
    person: McpBrowserPerson,
    rowId: string,
  ): Promise<Held | undefined> {
    return (await this.heldBy(person)).find(
      (candidate) => rowId === rowIdOf(candidate.owner),
    );
  }

  /**
   * Everything `person` holds or may connect: their own account at each
   * client, the accounts agents hold for them, and the accounts and pending
   * sign-ins of holders the client's `mayConnect` admits them for.
   *
   * Only the person's own records are listed, and a client's other holders
   * only when it has a `mayConnect` rule. No value is read here: the
   * account a row names is read by {@link rows}, for the rows it shows.
   */
  async heldBy(person: McpBrowserPerson): Promise<Held[]> {
    const found = new Map<string, Held>();
    const principal = principalOf(this.#host, person);
    for (const serverId of this.#host.callerClients()) {
      const own = await this.own(serverId, principal);
      if (
        own !== undefined &&
        (await mayConnect(
          this.#host,

          person,
          own.holder,
          this.#host.client(serverId)!.auth,
        ))
      ) {
        found.set(own.owner, own);
      }
    }
    const candidates = await this.#storedFor(person);
    for (const flow of this.#pending.waiting()) {
      candidates.push({
        serverId: flow.serverId,
        owner: flow.owner,
        holder: flow.holder,
        connected: false,
      });
    }
    // Asked at once, so a slow rule holds the screen for one rule time, not one per row.
    const admitted = await Promise.all(
      candidates.map(async (candidate) => {
        if (found.get(candidate.owner)?.connected === true) return false;
        const client = this.#host.client(candidate.serverId);
        return (
          client !== undefined &&
          this.#host.callerClients().includes(candidate.serverId) &&
          (await mayConnect(this.#host, person, candidate.holder, client.auth))
        );
      }),
    );
    candidates.forEach((candidate, index) => {
      if (admitted[index] === true) found.set(candidate.owner, candidate);
    });
    return [...found.values()];
  }

  /**
   * The stored grants `person` could be shown, by owner key alone: their
   * own at each client, and every holder's at a client with a `mayConnect`
   * rule, the one way another holder could be admitted.
   */
  async #storedFor(person: McpBrowserPerson): Promise<Held[]> {
    const store = this.#host.store();
    if (store === undefined) return [];
    const principal = principalOf(this.#host, person);
    const stored: Held[] = [];
    try {
      for (const serverId of this.#host.callerClients()) {
        const others =
          this.#host.client(serverId)?.auth.options.mayConnect !== undefined;
        const prefix = callerCredentialPrefix(
          connectOwner(serverId),
          others ? undefined : person,
        );
        for (const { owner } of await store.list({ prefix })) {
          const parsed = parseCallerCredentialOwner(owner);
          if (parsed === undefined) continue;
          stored.push({
            serverId,
            owner,
            holder: asPerson(principalOfChain(parsed.chain), principal),
            connected: true,
          });
        }
      }
    } catch (error) {
      this.#host.logger.warn({ err: error, phase: "read" }, reasonOf(error));
    }
    return stored;
  }

  /** A stored row with the vendor account and scopes kept beside its credential. */
  async #withDetails(held: Held): Promise<Held> {
    try {
      const stored = await requireStore(this.#host, held.serverId).get(
        held.owner,
      );
      if (stored === undefined) return held;
      return { ...held, ...detailsOf(stored.value) };
    } catch (error) {
      this.#host.logger.warn(
        { err: error, serverId: held.serverId, phase: "read" },
        reasonOf(error),
      );
      return held;
    }
  }

  /**
   * A caller's own account at one client. A client whose `owner` cannot be
   * worked out for this caller yields nothing; a store that cannot be read
   * leaves `connected` unknown.
   */
  async own(serverId: string, caller: Principal): Promise<Held | undefined> {
    const client = this.#host.client(serverId);
    if (client === undefined) return undefined;
    let holder: Principal;
    let owner: string;
    try {
      holder = chooseCaller(serverId, client.auth, caller);
      owner = callerOwner(serverId, holder);
    } catch (error) {
      this.#host.logger.warn(
        { err: error, serverId, phase: "owner" },
        reasonOf(error),
      );
      return undefined;
    }
    try {
      const stored = await requireStore(this.#host, serverId).get(owner);
      return {
        serverId,
        owner,
        holder,
        connected: stored !== undefined,
        ...detailsOf(stored?.value),
      };
    } catch (error) {
      this.#host.logger.warn(
        { err: error, serverId, phase: "read" },
        reasonOf(error),
      );
      return { serverId, owner, holder, connected: undefined };
    }
  }
}

/** A row's id: the store owner behind it, unreadable and of fixed length. */
export function rowIdOf(owner: string): string {
  return createHash("sha256").update(owner).digest("base64url");
}

function rowOf(held: Held, method: string): McpConnectionRow {
  const [holder, ...via] = partiesOf(held.holder);
  return {
    id: rowIdOf(held.owner),
    serverId: held.serverId,
    method,
    connected: held.connected,
    holder: holder!,
    via,
    ...(held.account !== undefined ? { account: held.account } : {}),
    ...(held.scopes !== undefined ? { scopes: held.scopes } : {}),
  };
}

/** The vendor account and the scopes kept beside a stored credential. */
function detailsOf(value: unknown): Pick<Held, "account" | "scopes"> {
  const account = storedAccount(value);
  const credential = asConnectCredential(value);
  const scopes =
    credential === undefined ? undefined : grantedScopes(credential);
  return {
    ...(account !== undefined ? { account } : {}),
    ...(scopes !== undefined ? { scopes } : {}),
  };
}

/** A holder and each of its actor hops, as a screen names them. */
export function partiesOf(holder: Principal): McpConnectionParty[] {
  const parties: McpConnectionParty[] = [];
  const seen = new Set<Principal>();
  for (let hop: Principal | undefined = holder; hop; hop = hop.actor) {
    if (seen.has(hop)) break;
    seen.add(hop);
    parties.push({
      issuer: hop.issuer ?? "",
      subject: hop.subject,
      ...(typeof hop.email === "string" && hop.email !== ""
        ? { email: hop.email }
        : {}),
    });
  }
  return parties;
}

/** The holder an owner key was built from, with nothing but its identity. */
function principalOfChain(
  chain: ReadonlyArray<readonly [string, string]>,
): Principal {
  let actor: Principal | undefined;
  for (let index = chain.length - 1; index >= 0; index--) {
    const [issuer, subject] = chain[index]!;
    actor = {
      kind: "custom",
      scheme: "bearer",
      issuer,
      subject,
      ...(actor !== undefined ? { actor } : {}),
    };
  }
  return actor!;
}

/**
 * An owner key keeps an issuer and subject only, and an account rule reads
 * the person's email. So a holder whose first hop is `person` is returned
 * as `person` (who has no actor of their own), keeping its actor; another
 * holder keeps its bare identity.
 */
function asPerson(holder: Principal, person: Principal): Principal {
  if (holder.issuer !== person.issuer || holder.subject !== person.subject) {
    return holder;
  }
  return holder.actor === undefined
    ? person
    : { ...person, actor: holder.actor };
}
