import { afterEach, describe, expect, test } from "bun:test";
import type {
  CredentialRecord,
  CredentialStore,
  CredentialWrite,
  StoredCredential,
} from "@routecraft/routecraft";
import { credentialStoreConformance } from "@routecraft/testing";

/**
 * A credential store written the way a third party would: a plain map,
 * nothing imported but the published types.
 */
function acmeStore(): CredentialStore {
  const records = new Map<string, StoredCredential>();
  let issued = 0;
  return {
    async get(owner) {
      const held = records.get(owner);
      return held === undefined ? undefined : structuredClone(held);
    },
    async put(owner, value, options): Promise<CredentialWrite> {
      const held = records.get(owner);
      if ((held?.version ?? null) !== options.ifVersion) {
        return {
          written: false,
          current: held === undefined ? undefined : structuredClone(held),
        };
      }
      const now = Date.now();
      const version = ++issued;
      records.set(owner, {
        value: JSON.parse(JSON.stringify(value)) as unknown,
        version,
        issuedAt: options.issuedAt ?? held?.issuedAt ?? now,
        updatedAt: now,
      });
      return { written: true, version };
    },
    async delete(owner, options) {
      const held = records.get(owner);
      if (held === undefined) return false;
      if (
        options?.ifVersion !== undefined &&
        held.version !== options.ifVersion
      ) {
        return false;
      }
      return records.delete(owner);
    },
    async list(options): Promise<readonly CredentialRecord[]> {
      return [...records]
        .filter(([owner]) => owner.startsWith(options?.prefix ?? ""))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([owner, { version, issuedAt, updatedAt }]) => ({
          owner,
          version,
          issuedAt,
          updatedAt,
        }));
    },
    async close() {
      records.clear();
    },
  };
}

credentialStoreConformance("an outsider's store", () => acmeStore(), {
  describe,
  test,
  afterEach,
  expect,
});
