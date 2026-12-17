import { describe, expect, test } from "bun:test";
import {
  callerCredentialOwner,
  MemoryCredentialStore,
  parseCallerCredentialOwner,
  takeCredential,
  type CredentialStore,
  type Principal,
} from "../src/index.ts";

function person(subject: string, issuer = "https://idp.example"): Principal {
  return { kind: "user", subject, issuer } as Principal;
}

describe("callerCredentialOwner", () => {
  /**
   * @case The owner key holds the base and every hop of the caller
   * @preconditions An agent acting for a person, both with an issuer
   * @expectedResult The key parses back to the base and the chain, outermost first
   */
  test("keys on the base and the whole actor chain", () => {
    const caller = {
      ...person("alice"),
      actor: person("agent-1"),
    } as Principal;
    const owner = callerCredentialOwner("mcp:drive", caller);
    expect(parseCallerCredentialOwner(owner)).toEqual({
      base: "mcp:drive",
      chain: [
        ["https://idp.example", "alice"],
        ["https://idp.example", "agent-1"],
      ],
    });
  });

  /**
   * @case Callers who differ only in issuer, or only in actor, get different keys
   * @preconditions Three principals sharing a subject
   * @expectedResult Every key is distinct
   */
  test("never collides across issuers or actors", () => {
    const keys = new Set([
      callerCredentialOwner("mcp:drive", person("alice")),
      callerCredentialOwner(
        "mcp:drive",
        person("alice", "https://other.example"),
      ),
      callerCredentialOwner("mcp:drive", {
        ...person("alice"),
        actor: person("agent-1"),
      } as Principal),
      callerCredentialOwner("mcp:mail", person("alice")),
    ]);
    expect(keys.size).toBe(4);
  });

  /**
   * @case A subject containing the characters of the key's own syntax
   * @preconditions A subject made of quotes, brackets and commas
   * @expectedResult It round-trips exactly, so no subject can forge another's key
   */
  test("cannot be forged by a crafted subject", () => {
    const subject = '"],["https://idp.example","bob';
    const owner = callerCredentialOwner("mcp:drive", person(subject));
    expect(parseCallerCredentialOwner(owner)?.chain).toEqual([
      ["https://idp.example", subject],
    ]);
    expect(owner).not.toBe(callerCredentialOwner("mcp:drive", person("bob")));
  });

  /**
   * @case A hop without an issuer
   * @preconditions A principal with no issuer
   * @expectedResult RC5003, because the subject alone names no one
   */
  test("refuses a hop without an issuer", () => {
    const caller = { kind: "user", subject: "alice" } as Principal;
    expect(() => callerCredentialOwner("mcp:drive", caller)).toThrow(
      expect.objectContaining({ rc: "RC5003" }),
    );
  });

  /**
   * @case An actor chain that loops back on itself
   * @preconditions A principal whose actor is itself
   * @expectedResult RC5003 instead of an endless walk
   */
  test("refuses a looping chain", () => {
    const caller = person("alice") as Principal & { actor?: Principal };
    (caller as { actor?: Principal }).actor = caller;
    expect(() => callerCredentialOwner("mcp:drive", caller)).toThrow(
      expect.objectContaining({ rc: "RC5003" }),
    );
  });

  /**
   * @case Owners that are not caller keys
   * @preconditions A client owner and malformed caller keys
   * @expectedResult Each parses to undefined
   */
  test("parses only its own keys", () => {
    for (const owner of [
      "mcp:drive",
      "caller:",
      "caller:{}",
      'caller:["mcp:drive",[]]',
      'caller:["mcp:drive",[["a"]]]',
    ]) {
      expect(parseCallerCredentialOwner(owner)).toBeUndefined();
    }
  });
});

/** A store that forwards every call to `store`, for a test to override one. */
function delegate(store: CredentialStore): CredentialStore {
  return {
    get: (owner) => store.get(owner),
    put: (owner, value, write) => store.put(owner, value, write),
    delete: (owner, options) => store.delete(owner, options),
    list: (options) => store.list(options),
    close: () => store.close(),
  } as CredentialStore;
}

describe("takeCredential", () => {
  /**
   * @case Taking a credential that a refresh replaces between the read and the delete
   * @preconditions A store whose first delete loses a compare-and-swap to a newer write
   * @expectedResult The newer value is removed and answered, never the one read first
   */
  test("answers the value it removed", async () => {
    const store = new MemoryCredentialStore();
    await store.put("o", "old", { ifVersion: null, issuedAt: 1 });
    let raced = false;
    const racing: CredentialStore = Object.assign(delegate(store), {
      delete: async (owner: string, options?: { ifVersion?: number }) => {
        if (!raced) {
          raced = true;
          const held = await store.get(owner);
          await store.put(owner, "new", {
            ifVersion: held!.version,
            issuedAt: 2,
          });
        }
        return store.delete(owner, options);
      },
    });
    expect(await takeCredential(racing, "o")).toEqual({
      removed: true,
      value: "new",
    });
    expect(await store.get("o")).toBeUndefined();
  });

  /**
   * @case Taking a credential the store cannot read
   * @preconditions get throws, as a sealed value without its key does
   * @expectedResult It is still removed, with no value; an absent owner answers removed false
   */
  test("removes what it cannot read", async () => {
    const store = new MemoryCredentialStore();
    await store.put("o", "sealed", { ifVersion: null, issuedAt: 1 });
    const unreadable: CredentialStore = Object.assign(delegate(store), {
      get: async () => {
        throw new Error("cannot decode");
      },
    });
    expect(await takeCredential(unreadable, "o")).toEqual({ removed: true });
    expect(await takeCredential(store, "o")).toEqual({ removed: false });
  });
});
