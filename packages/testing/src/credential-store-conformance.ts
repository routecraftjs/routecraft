import {
  callerCredentialOwner,
  callerCredentialPrefix,
  type CredentialStore,
  type Principal,
} from "@routecraft/routecraft";
import type { ConformanceRunner } from "./deferral-store-conformance";

/** A caller as a credential owner key reads it: an issuer and a subject. */
function caller(subject: string, actor?: Principal): Principal {
  return {
    kind: "jwt",
    scheme: "bearer",
    issuer: "https://idp.example",
    subject,
    ...(actor !== undefined ? { actor } : {}),
  };
}

/**
 * The contract every `CredentialStore` meets, as a suite a backend runs
 * against itself. The shipped memory and sqlite stores run it, so a store
 * that passes is interchangeable with them: one winner per write, a version
 * never issued twice for one owner, also after a delete, values returned as
 * the JSON they were written as, and listings that carry no value.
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
 * import { credentialStoreConformance } from "@routecraft/testing"
 *
 * credentialStoreConformance("vault", () => VaultCredentialStore.open(url), {
 *   describe,
 *   test,
 *   afterEach,
 *   expect,
 * })
 * ```
 */
export function credentialStoreConformance(
  name: string,
  open: () => CredentialStore | Promise<CredentialStore>,
  runner: ConformanceRunner,
): void {
  const { describe, test, afterEach, expect } = runner;
  describe(`CredentialStore contract: ${name}`, () => {
    let store: CredentialStore | undefined;

    afterEach(async () => {
      if (store) await store.close();
      store = undefined;
    });

    const fresh = async (): Promise<CredentialStore> => {
      store = await open();
      return store;
    };

    /**
     * @case A first write creates the record and reads back as written
     * @preconditions An empty store
     * @expectedResult The write reports a version, and the record reads back with that version, its value and its issue time
     */
    test("creates a record and reads it back", async () => {
      const s = await fresh();
      const value = { tokens: { access_token: "a" }, scopes: ["read"] };
      const write = await s.put("mcp:mail", value, {
        ifVersion: null,
        issuedAt: 1_000,
      });
      expect(write.written).toBe(true);
      const version = write.written ? write.version : -1;
      expect(await s.get("mcp:mail")).toMatchObject({
        value,
        version,
        issuedAt: 1_000,
      });
    });

    /**
     * @case An owner that holds nothing reads as undefined
     * @preconditions An empty store
     * @expectedResult get returns undefined and delete reports nothing removed
     */
    test("reads nothing for an unknown owner", async () => {
      const s = await fresh();
      expect(await s.get("mcp:none")).toBeUndefined();
      expect(await s.delete("mcp:none")).toBe(false);
    });

    /**
     * @case A write against a stale version is refused and reports the current record
     * @preconditions A record updated by another writer after this one read it
     * @expectedResult The stale write is not applied and carries the record that won
     */
    test("refuses a write against a stale version", async () => {
      const s = await fresh();
      const first = await s.put("mcp:mail", { n: 1 }, { ifVersion: null });
      const read = first.written ? first.version : -1;
      const second = await s.put("mcp:mail", { n: 2 }, { ifVersion: read });
      expect(second.written).toBe(true);
      const stale = await s.put("mcp:mail", { n: 3 }, { ifVersion: read });
      expect(stale.written).toBe(false);
      expect(stale.written ? undefined : stale.current).toMatchObject({
        value: { n: 2 },
        version: second.written ? second.version : -1,
      });
      expect((await s.get("mcp:mail"))?.value).toEqual({ n: 2 });
    });

    /**
     * @case A create races an existing record
     * @preconditions A record exists; a second writer believes there is none
     * @expectedResult The create is refused and the existing record stays
     */
    test("refuses a create over an existing record", async () => {
      const s = await fresh();
      await s.put("mcp:mail", { first: true }, { ifVersion: null });
      const second = await s.put(
        "mcp:mail",
        { first: false },
        { ifVersion: null },
      );
      expect(second.written).toBe(false);
      expect((await s.get("mcp:mail"))?.value).toEqual({ first: true });
    });

    /**
     * @case An update without an issue time keeps the record's
     * @preconditions A record issued at 1000, written again without an issue time
     * @expectedResult issuedAt stays 1000 while the version changes
     */
    test("a refresh keeps the issue time", async () => {
      const s = await fresh();
      const first = await s.put(
        "mcp:mail",
        { n: 1 },
        { ifVersion: null, issuedAt: 1_000 },
      );
      const from = first.written ? first.version : -1;
      const second = await s.put("mcp:mail", { n: 2 }, { ifVersion: from });
      expect(second.written).toBe(true);
      const stored = await s.get("mcp:mail");
      expect(stored?.issuedAt).toBe(1_000);
      expect(stored?.version === from).toBe(false);
    });

    /**
     * @case A conditional delete removes only the version it names
     * @preconditions A record written twice
     * @expectedResult A delete naming the first version removes nothing; one naming the current version removes it
     */
    test("deletes only the version it names", async () => {
      const s = await fresh();
      const first = await s.put("mcp:mail", { n: 1 }, { ifVersion: null });
      const v1 = first.written ? first.version : -1;
      const second = await s.put("mcp:mail", { n: 2 }, { ifVersion: v1 });
      const v2 = second.written ? second.version : -1;
      expect(await s.delete("mcp:mail", { ifVersion: v1 })).toBe(false);
      expect(await s.get("mcp:mail")).toBeDefined();
      expect(await s.delete("mcp:mail", { ifVersion: v2 })).toBe(true);
      expect(await s.get("mcp:mail")).toBeUndefined();
    });

    /**
     * @case A version is never issued twice for one owner, also after a delete
     * @preconditions An owner is written, updated, removed and written again, while stale writers hold every earlier version
     * @expectedResult Every version differs, and a write or delete naming any earlier version is refused against the new record
     */
    test("never issues a version twice for one owner", async () => {
      const s = await fresh();
      const seen: number[] = [];
      let at: number | null = null;
      for (const n of [1, 2, 3]) {
        const write = await s.put("mcp:mail", { n }, { ifVersion: at });
        expect(write.written).toBe(true);
        at = write.written ? write.version : -1;
        seen.push(at);
      }
      // Another owner's writes in between must not hand the same numbers back.
      await s.put("mcp:other", { n: 0 }, { ifVersion: null });
      expect(await s.delete("mcp:mail")).toBe(true);
      const again = await s.put("mcp:mail", { n: 4 }, { ifVersion: null });
      expect(again.written).toBe(true);
      const latest = again.written ? again.version : -1;
      expect(seen.includes(latest)).toBe(false);
      expect(new Set(seen).size).toBe(seen.length);
      for (const stale of seen) {
        expect(
          (await s.put("mcp:mail", { n: 5 }, { ifVersion: stale })).written,
        ).toBe(false);
        expect(await s.delete("mcp:mail", { ifVersion: stale })).toBe(false);
      }
      expect((await s.get("mcp:mail"))?.value).toEqual({ n: 4 });
    });

    /**
     * @case A value comes back as the JSON it was written as, and editing it changes nothing stored
     * @preconditions A nested value is written, read, and the read copy is edited
     * @expectedResult A second read returns the original value
     */
    test("returns values as plain JSON copies", async () => {
      const s = await fresh();
      const value = { tokens: { a: "1" }, list: [1, 2, { b: null }] };
      await s.put("mcp:mail", value, { ifVersion: null });
      const read = await s.get("mcp:mail");
      expect(read?.value).toEqual(value);
      (read!.value as { tokens: { a: string } }).tokens.a = "changed";
      value.tokens.a = "changed too";
      expect((await s.get("mcp:mail"))?.value).toEqual({
        tokens: { a: "1" },
        list: [1, 2, { b: null }],
      });
    });

    /**
     * @case A listing names every owner in owner order and carries no value
     * @preconditions Two records
     * @expectedResult Both owners are listed in order, each with its version and times and without its value
     */
    test("lists owners without their values", async () => {
      const s = await fresh();
      await s.put("mcp:b", { secret: "b" }, { ifVersion: null });
      await s.put("mcp:a", { secret: "a" }, { ifVersion: null, issuedAt: 5 });
      const listed = await s.list();
      expect(listed.map((each) => each.owner)).toEqual(["mcp:a", "mcp:b"]);
      const [a] = listed;
      expect(a).toMatchObject({
        owner: "mcp:a",
        version: (await s.get("mcp:a"))?.version,
        issuedAt: 5,
      });
      for (const each of listed) {
        expect(Object.keys(each).sort()).toEqual([
          "issuedAt",
          "owner",
          "updatedAt",
          "version",
        ]);
      }
    });

    /**
     * @case A prefix lists one client's callers, or one holder's, and nothing else
     * @preconditions Grants of two callers at one client, one of them through an agent, a grant at another client, and a shared credential
     * @expectedResult The client prefix lists the three grants of that client; the holder prefix lists only that holder's two
     */
    test("lists by prefix", async () => {
      const s = await fresh();
      const alice = caller("alice");
      const bob = caller("bob");
      const viaAgent = caller("alice", caller("agent"));
      const owners = [
        callerCredentialOwner("mcp:drive", alice),
        callerCredentialOwner("mcp:drive", bob),
        callerCredentialOwner("mcp:drive", viaAgent),
        callerCredentialOwner("mcp:drive-two", alice),
        "mcp:drive",
        // An owner holding LIKE wildcards must not widen a prefix.
        "caller:%",
      ];
      for (const owner of owners) {
        await s.put(owner, { owner }, { ifVersion: null });
      }
      const client = (
        await s.list({ prefix: callerCredentialPrefix("mcp:drive") })
      )
        .map((each) => each.owner)
        .sort();
      expect(client).toEqual(owners.slice(0, 3).sort());
      const mine = (
        await s.list({
          prefix: callerCredentialPrefix("mcp:drive", {
            issuer: "https://idp.example",
            subject: "alice",
          }),
        })
      )
        .map((each) => each.owner)
        .sort();
      expect(mine).toEqual([owners[0], owners[2]].sort());
      expect(await s.list({ prefix: "nothing:" })).toEqual([]);
    });
  });
}
