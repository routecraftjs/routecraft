import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { credentialStoreConformance, testContext } from "@routecraft/testing";
import {
  CREDENTIALS,
  craft,
  credentialsConfigOf,
  credentialsPlugin,
  definePlugin,
  direct,
  noop,
  createSealer,
  decodeCredentialSeed,
  encodeCredentialSeed,
  importCredentialSeed,
  MemoryCredentialStore,
  openCredentialStore,
  SqliteCredentialStore,
} from "../src/index.ts";
import { storesUnsealed } from "../src/internal.ts";
import { SQLITE_APPLICATION_IDS } from "../src/shared/sqlite/database.ts";
import { rcError } from "../src/error.ts";

const scratch = mkdtempSync(join(tmpdir(), "rc-credentials-"));
let files = 0;

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function dbPath(): string {
  files += 1;
  return join(scratch, `credentials-${files}.db`);
}

credentialStoreConformance("memory", () => new MemoryCredentialStore(), {
  describe,
  test,
  afterEach,
  expect,
});
credentialStoreConformance(
  "sqlite",
  () => SqliteCredentialStore.open({ path: dbPath() }),
  { describe, test, afterEach, expect },
);
credentialStoreConformance(
  "sqlite, sealed",
  () =>
    SqliteCredentialStore.open({
      path: dbPath(),
      sealer: createSealer("k".repeat(32)),
    }),
  { describe, test, afterEach, expect },
);

describe("sqlite credential store at rest", () => {
  /**
   * @case The database file is readable by its owner only
   * @preconditions A store opened at a fresh path
   * @expectedResult The file mode is 0600
   */
  test("creates the file owner-only", async () => {
    const path = dbPath();
    const store = await SqliteCredentialStore.open({ path });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    await store.close();
  });

  /**
   * @case A removed record's version is remembered across a restart
   * @preconditions A record at version 1 is removed, and the store is closed and opened again
   * @expectedResult The owner's next record lands at version 2 and a write naming version 1 is refused
   */
  test("does not reuse a version after a delete and a reopen", async () => {
    const path = dbPath();
    const first = await SqliteCredentialStore.open({ path });
    await first.put("mcp:mail", { n: 1 }, { ifVersion: null });
    expect(await first.delete("mcp:mail")).toBe(true);
    await first.close();
    const store = await SqliteCredentialStore.open({ path });
    expect(await store.put("mcp:mail", { n: 2 }, { ifVersion: null })).toEqual({
      written: true,
      version: 2,
    });
    expect(
      (await store.put("mcp:mail", { n: 3 }, { ifVersion: 1 })).written,
    ).toBe(false);
    await store.close();
  });

  /**
   * @case A sealed store keeps no plaintext on disk
   * @preconditions A store opened with a sealer, holding a refresh token
   * @expectedResult The file does not contain the token, and the store reads it back
   */
  test("seals values with a key", async () => {
    const path = dbPath();
    const store = await SqliteCredentialStore.open({
      path,
      sealer: createSealer("key-one-0123456789abcdef0123456789abcdef"),
    });
    await store.put(
      "mcp:mail",
      { refresh_token: "very-secret-refresh" },
      {
        ifVersion: null,
      },
    );
    await store.close();
    expect(readFileSync(path).includes("very-secret-refresh")).toBe(false);
    const reopened = await SqliteCredentialStore.open({
      path,
      sealer: createSealer("key-one-0123456789abcdef0123456789abcdef"),
    });
    expect((await reopened.get("mcp:mail"))?.value).toEqual({
      refresh_token: "very-secret-refresh",
    });
    await reopened.close();
  });

  /**
   * @case A key set on a store that already holds plain values
   * @preconditions A store written without a key, then opened with one
   * @expectedResult The earlier values are sealed at open, so the file no longer holds it, and they still read back
   */
  test("seals earlier values when a key is set", async () => {
    const path = dbPath();
    const key = "key-one-0123456789abcdef0123456789abcdef";
    const plain = await SqliteCredentialStore.open({ path });
    for (let i = 0; i < 20; i++) {
      await plain.put(
        `mcp:mail:${i}`,
        { refresh_token: `early-refresh-${i}` },
        { ifVersion: null },
      );
    }
    await plain.close();
    const sealed = await SqliteCredentialStore.open({
      path,
      sealer: createSealer(key),
    });
    expect((await sealed.get("mcp:mail:7"))?.value).toEqual({
      refresh_token: "early-refresh-7",
    });
    await sealed.close();
    expect(readFileSync(path).includes("early-refresh")).toBe(false);
  });

  /**
   * @case A sealed value read without the key, or under another key
   * @preconditions A record sealed under key-one
   * @expectedResult Both reads fail with RC5070
   */
  test("refuses a sealed value without its key", async () => {
    const path = dbPath();
    const store = await SqliteCredentialStore.open({
      path,
      sealer: createSealer("key-one-0123456789abcdef0123456789abcdef"),
    });
    await store.put("mcp:mail", { a: 1 }, { ifVersion: null });
    await store.close();
    const keyless = await SqliteCredentialStore.open({ path });
    await expect(keyless.get("mcp:mail")).rejects.toMatchObject({
      rc: "RC5070",
    });
    await keyless.close();
    const wrong = await SqliteCredentialStore.open({
      path,
      sealer: createSealer("key-two-0123456789abcdef0123456789abcdef"),
    });
    await expect(wrong.get("mcp:mail")).rejects.toMatchObject({ rc: "RC5070" });
    await wrong.close();
  });

  /**
   * @case Opening another store's database file as the credential store
   * @preconditions A file stamped as the deferral store
   * @expectedResult The open fails with RC5070 naming the owning store
   */
  test("refuses another store's file", async () => {
    const path = dbPath();
    const { Database } = await import("bun:sqlite");
    const other = new Database(path);
    other.exec(`PRAGMA application_id = ${SQLITE_APPLICATION_IDS.deferral}`);
    other.exec("CREATE TABLE deferrals (id TEXT PRIMARY KEY)");
    other.close();
    await expect(SqliteCredentialStore.open({ path })).rejects.toMatchObject({
      rc: "RC5070",
      message: expect.stringContaining("deferral"),
    });
  });

  /**
   * @case An unsealed row whose value is not JSON
   * @preconditions A store holding one row, its value overwritten with junk
   * @expectedResult The read fails with RC5070 naming the owner
   */
  test("reports a damaged row as RC5070", async () => {
    const path = dbPath();
    const store = await SqliteCredentialStore.open({ path });
    await store.put("mcp:mail", { refresh_token: "r" }, { ifVersion: null });
    await store.close();
    const { Database } = await import("bun:sqlite");
    const raw = new Database(path);
    raw.exec("UPDATE credentials SET value = '{not json'");
    raw.close();
    const reopened = await SqliteCredentialStore.open({ path });
    try {
      await expect(reopened.get("mcp:mail")).rejects.toMatchObject({
        rc: "RC5070",
        message: expect.stringContaining("mcp:mail"),
      });
    } finally {
      await reopened.close();
    }
  });

  /**
   * @case A removed owner leaves nothing behind in the file
   * @preconditions A caller's grant is written and then removed
   * @expectedResult No table in the file holds the owner key, which carries the caller's issuer and subject
   */
  test("keeps nothing about a removed owner", async () => {
    const path = dbPath();
    const store = await SqliteCredentialStore.open({ path });
    const owner = 'caller:["mcp:drive",[["https://idp.example","alice"]]]';
    await store.put(owner, { n: 1 }, { ifVersion: null });
    expect(await store.delete(owner)).toBe(true);
    await store.close();
    const { Database } = await import("bun:sqlite");
    const raw = new Database(path, { readonly: true });
    try {
      const tables = (
        raw
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as Array<{ name: string }>
      ).map((each) => each.name);
      for (const table of tables) {
        const rows = raw.prepare(`SELECT * FROM "${table}"`).all();
        expect(JSON.stringify(rows)).not.toContain("alice");
      }
    } finally {
      raw.close();
    }
  });

  /**
   * @case A store written by the schema that kept removed owners is upgraded
   * @preconditions A version 2 file holding one credential at version 3 and a removed owner retired at version 9
   * @expectedResult After opening, the removed owner is gone from the file, and the next write of either owner takes a version above 9
   */
  test("upgrades a file that kept removed owners", async () => {
    const path = dbPath();
    const { Database } = await import("bun:sqlite");
    const raw = new Database(path);
    raw.exec(`PRAGMA application_id = ${SQLITE_APPLICATION_IDS.credentials}`);
    raw.exec(`CREATE TABLE credentials (
      owner TEXT PRIMARY KEY, value TEXT NOT NULL, version INTEGER NOT NULL,
      issued_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
    raw.exec(
      "CREATE TABLE retired_versions (owner TEXT PRIMARY KEY, version INTEGER NOT NULL)",
    );
    raw.exec(`INSERT INTO credentials VALUES ('mcp:mail', '{"n":1}', 3, 1, 1)`);
    raw.exec("INSERT INTO retired_versions VALUES ('mcp:gone', 9)");
    raw.exec("PRAGMA user_version = 2");
    raw.close();
    const store = await SqliteCredentialStore.open({ path });
    try {
      const again = await store.put("mcp:gone", { n: 2 }, { ifVersion: null });
      expect(again.written && again.version > 9).toBe(true);
      const update = await store.put("mcp:mail", { n: 2 }, { ifVersion: 3 });
      expect(update.written && update.version > 9).toBe(true);
    } finally {
      await store.close();
    }
    const check = new Database(path, { readonly: true });
    try {
      const tables = (
        check
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as Array<{ name: string }>
      ).map((each) => each.name);
      expect(tables.includes("retired_versions")).toBe(false);
    } finally {
      check.close();
    }
  });
});

describe("openCredentialStore", () => {
  /**
   * @case The store named by ROUTECRAFT_CREDENTIALS_STORE
   * @preconditions The environment names "memory"; no store is configured
   * @expectedResult A memory store the caller owns
   */
  test("honours the environment variable", async () => {
    const opened = await openCredentialStore({
      env: { ROUTECRAFT_CREDENTIALS_STORE: "memory" },
    });
    expect(opened.backend).toBe("memory");
    expect(opened.owned).toBe(true);
  });

  /**
   * @case A store object passed as configuration
   * @preconditions credentials.store is a CredentialStore instance
   * @expectedResult That instance is returned, not owned by the caller
   */
  test("passes a custom store through", async () => {
    const store = new MemoryCredentialStore();
    const opened = await openCredentialStore({ store, env: {} });
    expect(opened).toMatchObject({ store, owned: false, backend: "custom" });
  });
});

describe("credential seed", () => {
  const sealer = createSealer("seed-key-0123456789abcdef0123456789abcdef");

  /**
   * @case A seed round-trips under its key
   * @preconditions One entry encoded with a sealer
   * @expectedResult Decoding with the same key returns the entry; the seed text does not contain the value
   */
  test("round-trips", () => {
    const seed = encodeCredentialSeed(
      [
        {
          owner: "mcp:mail",
          value: { refresh_token: "seed-secret-refresh" },
          issuedAt: 5,
        },
      ],
      sealer,
    );
    expect(seed.startsWith("rcseed1.")).toBe(true);
    expect(seed.includes("seed-secret-refresh")).toBe(false);
    expect(decodeCredentialSeed(seed, sealer)).toEqual([
      {
        owner: "mcp:mail",
        value: { refresh_token: "seed-secret-refresh" },
        issuedAt: 5,
      },
    ]);
  });

  /**
   * @case A seed decoded without a key, with another key, or malformed
   * @preconditions A valid seed, and a string that is not one
   * @expectedResult Each decode fails with RC5070
   */
  test("refuses without the right key", () => {
    const seed = encodeCredentialSeed([], sealer);
    expect(() => decodeCredentialSeed(seed, undefined)).toThrow(
      expect.objectContaining({ rc: "RC5070" }),
    );
    expect(() =>
      decodeCredentialSeed(
        seed,
        createSealer("other-0123456789abcdef0123456789abcdef"),
      ),
    ).toThrow(expect.objectContaining({ rc: "RC5070" }));
    expect(() => decodeCredentialSeed("not-a-seed", sealer)).toThrow(
      expect.objectContaining({ rc: "RC5070" }),
    );
  });

  /**
   * @case A seed that opens under its key but carries bad content
   * @preconditions One sealed payload that is not JSON; one whose second entry has no value
   * @expectedResult Both fail with RC5070 rather than importing part of the seed
   */
  test("refuses a damaged payload whole", () => {
    const garbage = `rcseed1.${sealer.seal("{not json", "seed")}`;
    expect(() => decodeCredentialSeed(garbage, sealer)).toThrow(
      expect.objectContaining({ rc: "RC5070" }),
    );
    const partial = `rcseed1.${sealer.seal(
      JSON.stringify({
        v: 1,
        entries: [
          { owner: "mcp:a", value: 1, issuedAt: 1 },
          { owner: "mcp:b", issuedAt: 1 },
        ],
      }),
      "seed",
    )}`;
    expect(() => decodeCredentialSeed(partial, sealer)).toThrow(
      expect.objectContaining({ rc: "RC5070" }),
    );
  });

  /**
   * @case A key too short to seal with
   * @preconditions A 16-character key
   * @expectedResult createSealer throws RC5070 naming the minimum
   */
  test("refuses a short key", () => {
    expect(() => createSealer("0123456789abcdef")).toThrow(
      expect.objectContaining({ rc: "RC5070" }),
    );
  });

  /**
   * @case Importing a seed over an empty store, a newer record, and an older one
   * @preconditions mcp:a absent; mcp:b refreshed after a login newer than the seed; mcp:c from an older login
   * @expectedResult mcp:a and mcp:c are imported; mcp:b keeps its refreshed value
   */
  test("imports only what is newer than the store", async () => {
    const store = new MemoryCredentialStore();
    await store.put("mcp:b", "refreshed", { ifVersion: null, issuedAt: 200 });
    await store.put("mcp:c", "old", { ifVersion: null, issuedAt: 50 });
    const result = await importCredentialSeed(store, [
      { owner: "mcp:a", value: "seeded-a", issuedAt: 100 },
      { owner: "mcp:b", value: "seeded-b", issuedAt: 100 },
      { owner: "mcp:c", value: "seeded-c", issuedAt: 100 },
    ]);
    expect(result).toEqual({ imported: ["mcp:a", "mcp:c"], kept: ["mcp:b"] });
    expect((await store.get("mcp:b"))?.value).toBe("refreshed");
    expect(await store.get("mcp:c")).toMatchObject({
      value: "seeded-c",
      issuedAt: 100,
    });
  });

  /**
   * @case Importing the same seed twice after a refresh
   * @preconditions A seed imported, then the record refreshed (issuedAt unchanged)
   * @expectedResult The second import keeps the refreshed record
   */
  test("never imports the same seed over a refresh", async () => {
    const store = new MemoryCredentialStore();
    const entries = [{ owner: "mcp:a", value: "seeded", issuedAt: 100 }];
    await importCredentialSeed(store, entries);
    await store.put("mcp:a", "refreshed", { ifVersion: 1 });
    expect(await importCredentialSeed(store, entries)).toEqual({
      imported: [],
      kept: ["mcp:a"],
    });
    expect((await store.get("mcp:a"))?.value).toBe("refreshed");
  });
});

describe("credentials plugin", () => {
  /**
   * @case Which configurations leave the shipped file store unsealed
   * @preconditions The default file store with and without ROUTECRAFT_CREDENTIALS_KEY; the memory store; a store of the application's own
   * @expectedResult Only the file store without the key answers true
   */
  test("tells an unsealed file store apart", async () => {
    const KEY = "k".repeat(32);
    for (const [config, unsealed] of [
      [{ env: {} }, true],
      [{ env: { ROUTECRAFT_CREDENTIALS_KEY: KEY } }, false],
      [{ store: "memory" as const, env: {} }, false],
      [{ store: new MemoryCredentialStore(), env: {} }, false],
    ] as const) {
      const t = await testContext()
        .with({ plugins: [credentialsPlugin(config)] })
        .routes([craft().id("idle").from(direct()).to(noop())])
        .build();
      try {
        expect(storesUnsealed(t.ctx.lookup(CREDENTIALS)!)).toBe(unsealed);
      } finally {
        await t.stop();
      }
    }
  });

  /**
   * @case A seed in the environment is imported as the application binds
   * @preconditions ROUTECRAFT_CREDENTIALS_SEED and ROUTECRAFT_CREDENTIALS_KEY set; an empty store
   * @expectedResult The store behind the CREDENTIALS port holds the seeded credential once the context is built
   */
  test("imports the seed at bind", async () => {
    const sealer = createSealer("boot-key-0123456789abcdef0123456789abcdef");
    const seed = encodeCredentialSeed(
      [{ owner: "mcp:mail", value: { refresh_token: "r1" }, issuedAt: 7 }],
      sealer,
    );
    const store = new MemoryCredentialStore();
    const t = await testContext()
      .with({
        plugins: [
          credentialsPlugin({
            store,
            env: {
              ROUTECRAFT_CREDENTIALS_SEED: seed,
              ROUTECRAFT_CREDENTIALS_KEY:
                "boot-key-0123456789abcdef0123456789abcdef",
            },
          }),
        ],
      })
      .routes([craft().id("idle").from(direct()).to(noop())])
      .build();
    try {
      const provided = t.ctx.lookup(CREDENTIALS);
      expect(await provided?.get("mcp:mail")).toMatchObject({
        value: { refresh_token: "r1" },
        issuedAt: 7,
      });
    } finally {
      await t.stop();
    }
  });
});

describe("credential store fallback and resolution", () => {
  /** Loaders that fail as Node does without better-sqlite3. */
  const absentDriver = {
    bun: () => Promise.reject(rcError("RC5017")),
    node: () => Promise.reject(rcError("RC5017")),
  };

  async function bound(config: Parameters<typeof credentialsPlugin>[0]) {
    const t = await testContext()
      .with({ plugins: [credentialsPlugin(config)] })
      .routes([craft().id("idle").from(direct()).to(noop())])
      .build();
    return { t, store: t.ctx.lookup(CREDENTIALS)! };
  }

  /**
   * @case The default store with no SQLite driver available
   * @preconditions No store configured; both driver loaders fail
   * @expectedResult The store falls back to memory and still reads and writes
   */
  test("the unconfigured store falls back to memory", async () => {
    const { t, store } = await bound({ loaders: absentDriver, env: {} });
    try {
      await store.put("mcp:a", 1, { ifVersion: null });
      expect((await store.get("mcp:a"))?.value).toBe(1);
    } finally {
      await t.stop();
    }
  });

  /**
   * @case A configured store path with no SQLite driver available
   * @preconditions credentials.store names a path; both driver loaders fail
   * @expectedResult The first read fails rather than silently keeping credentials in memory
   */
  test("a configured store does not fall back", async () => {
    const { t, store } = await bound({
      store: dbPath(),
      loaders: absentDriver,
      env: {},
    });
    try {
      await expect(store.get("mcp:a")).rejects.toMatchObject({ rc: "RC5017" });
    } finally {
      await t.stop();
    }
  });

  /**
   * @case Which store configuration craft connect opens
   * @preconditions A credentials key, a credentialsPlugin() in plugins, and a foreign plugin providing the port
   * @expectedResult The key is used alone; a credentialsPlugin()'s own config wins over it, also when spread or brought by another plugin's installs; a foreign provider is refused with RC5070
   */
  test("credentialsConfigOf follows what the application uses", () => {
    expect(credentialsConfigOf({ credentials: { store: "a.db" } })).toEqual({
      store: "a.db",
    });
    const plugin = credentialsPlugin({ store: "b.db" });
    expect(
      credentialsConfigOf({
        credentials: { store: "a.db" },
        plugins: [plugin],
      }),
    ).toEqual({ store: "b.db" });
    expect(credentialsConfigOf({ plugins: [{ ...plugin }] })).toEqual({
      store: "b.db",
    });
    const bundle = definePlugin({
      id: "acme.bundle",
      installs: [plugin],
      bind() {},
    });
    expect(credentialsConfigOf({ plugins: [bundle] })).toEqual({
      store: "b.db",
    });
    const vault = definePlugin({
      id: "acme.vault",
      provides: [CREDENTIALS],
      bind() {},
    });
    expect(() => credentialsConfigOf({ plugins: [vault] })).toThrow(
      expect.objectContaining({ rc: "RC5070" }),
    );
  });
});
