import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testContext } from "@routecraft/testing";
import {
  CraftContext,
  MemoryDeferralStore,
  DEFERRAL_SECRET_ENV,
  DEFERRAL_STORE_ENV,
  craft,
  direct,
  noop,
  rcError,
  type DeferralStore,
} from "../src/index.ts";
// Engine machinery, reached through the intra-package barrel.
import {
  createDeferralRuntime,
  type ResolvedDeferral,
} from "../src/plugins/deferral/public.ts";
import { DEFAULT_DEFERRAL_DB_PATH } from "../src/plugins/deferral/sqlite-store.ts";
import type { SqliteDriverLoaders } from "../src/shared/sqlite/driver.ts";

const scratch = mkdtempSync(join(tmpdir(), "rc-deferral-runtime-"));

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/**
 * Loaders that behave like a Node process without `better-sqlite3`
 * installed, on whichever runtime the suite happens to run on. Simulating
 * the absent peer beats uninstalling it: the arm under test is the
 * framework's reaction to RC5017, not the module resolver's.
 */
const absentPeerLoaders: SqliteDriverLoaders = {
  bun: () =>
    Promise.reject(
      rcError("RC5017", undefined, { message: "bun:sqlite unavailable" }),
    ),
  node: () =>
    Promise.reject(
      rcError("RC5017", undefined, {
        message:
          'deferral store (sqlite) requires the optional peer dependency "better-sqlite3".',
      }),
    ),
};

/**
 * A store as a 0.7 application wrote it: every member that contract had,
 * delegating to a real backend, and nothing added since. Assembled by hand
 * because that is how a custom store is written, and cast because the
 * compiler rightly refuses it as a 0.8 `DeferralStore`; a JavaScript config
 * or a stale build hands it over all the same.
 */
function storeWrittenFor07(): DeferralStore {
  const backing = new MemoryDeferralStore();
  const legacy: Omit<DeferralStore, "renewClaim" | "remove"> = {
    create: (record) => backing.create(record),
    get: (id) => backing.get(id),
    markResumed: (id, resumption) => backing.markResumed(id, resumption),
    claimExpiry: (id, at) => backing.claimExpiry(id, at),
    markExpired: (id, claimId) => backing.markExpired(id, claimId),
    markDenied: (id, claimId, reason) =>
      backing.markDenied(id, claimId, reason),
    releaseClaims: (before) => backing.releaseClaims(before),
    replaceStepState: (id, expected, stepState) =>
      backing.replaceStepState(id, expected, stepState),
    recordContinuation: (id, continuation) =>
      backing.recordContinuation(id, continuation),
    findExpired: (now, limit, after) => backing.findExpired(now, limit, after),
    pending: () => backing.pending(),
    list: (query) => backing.list(query),
    listByDeadline: (query) => backing.listByDeadline(query),
    resumedWithoutContinuation: (limit) =>
      backing.resumedWithoutContinuation(limit),
    purgeSettled: (before) => backing.purgeSettled(before),
    close: () => backing.close(),
  };
  return legacy as DeferralStore;
}

// At least 32 bytes: resolveSigningSecret enforces a strength floor.
const SECRET = { secret: "runtime-test-secret-padded-to-32b" };

/**
 * Redirect a context's warn channel into an array of message strings. The
 * message is the second argument; the first is the bindings object.
 */
function captureWarnings(context: CraftContext): string[] {
  const messages: string[] = [];
  context.logger.warn = ((...args: unknown[]) => {
    messages.push(String(args[1] ?? ""));
  }) as unknown as typeof context.logger.warn;
  return messages;
}

describe("deferral runtime resolution", () => {
  let runtime: ResolvedDeferral | undefined;
  const inherited: Record<string, string | undefined> = {};

  // Every test here exercises a resolution path that reads the environment,
  // and both variables resolve ahead of the config this suite passes in. A
  // value inherited from the shell or CI would silently change which arm
  // runs: an ambient secret turns the ephemeral-key test into an env-key
  // test, and an ambient store path turns a fallback test into a real store.
  beforeEach(() => {
    for (const key of [DEFERRAL_STORE_ENV, DEFERRAL_SECRET_ENV]) {
      inherited[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(async () => {
    // Same rule the plugin's teardown follows: a store the caller supplied
    // is the caller's to close. Closing it here would contradict the
    // ownership contract this suite asserts a few tests down, and would
    // break the moment a custom backend has a close that does something.
    if (runtime?.ownsStore) await runtime.runtime.store.close();
    runtime = undefined;
    for (const [key, value] of Object.entries(inherited)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  /**
   * @case The durable backend is the default, because durability is the
   *   whole feature
   * @preconditions A context configured with a store path and a secret
   * @expectedResult The sqlite backend is selected
   */
  test("defaults to the durable sqlite backend", async () => {
    runtime = await createDeferralRuntime(new CraftContext(), {
      ...SECRET,
      store: { path: join(scratch, "default.db") },
    });

    expect(runtime.backend).toBe("sqlite");
    expect(runtime.runtime.signer.source).toBe("config");
  });

  /**
   * @case An ephemeral store is opt-in, never a silent default
   * @preconditions store: "memory"
   * @expectedResult The in-memory backend is selected
   */
  test("honours an explicit memory store", async () => {
    runtime = await createDeferralRuntime(new CraftContext(), {
      ...SECRET,
      store: "memory",
    });
    expect(runtime.backend).toBe("memory");
  });

  /**
   * @case A container deployment points the store at a mounted volume
   * @preconditions The store path arrives through the environment
   * @expectedResult The sqlite backend opens at that path
   */
  test("reads the store location from the environment", async () => {
    process.env[DEFERRAL_STORE_ENV] = join(scratch, "from-env.db");
    runtime = await createDeferralRuntime(new CraftContext(), SECRET);
    expect(runtime.backend).toBe("sqlite");
  });

  /**
   * @case A present-but-empty environment variable is not a store path
   * @preconditions The store env var set to whitespace, no explicit store
   * @expectedResult The default path is used rather than an attempt to open
   *   the working directory, which would fail startup
   */
  test("treats a blank store environment variable as unset", async () => {
    process.env[DEFERRAL_STORE_ENV] = "   ";
    runtime = await createDeferralRuntime(new CraftContext(), {
      ...SECRET,
      loaders: absentPeerLoaders,
    });
    // Falls back rather than throwing, which is what an unconfigured
    // context does; an explicit path would have rethrown.
    expect(runtime.backend).toBe("memory");
  });

  /**
   * @case A backend of your own plugs in without waiting for core
   * @preconditions A DeferralStore instance passed as the store
   * @expectedResult That instance is used verbatim
   */
  test("accepts a custom store instance", async () => {
    const custom = new MemoryDeferralStore();
    runtime = await createDeferralRuntime(new CraftContext(), {
      ...SECRET,
      store: custom,
    });
    expect(runtime.runtime.store).toBe(custom);
  });

  /**
   * @case A Node install without better-sqlite3 still starts
   * @preconditions No driver available and no explicit store configured
   * @expectedResult The context falls back to memory and warns loudly, because
   *   a route that may never defer must not be blocked by a missing peer
   */
  test("falls back to memory with a warning when no driver is available", async () => {
    const context = new CraftContext();
    const warnings = captureWarnings(context);

    runtime = await createDeferralRuntime(context, {
      ...SECRET,
      loaders: absentPeerLoaders,
    });

    expect(runtime.backend).toBe("memory");
    const message = warnings.at(-1) ?? "";
    expect(message).toMatch(/will NOT survive a restart/);
    expect(message).toMatch(/better-sqlite3/);
  });

  /**
   * @case The default store file is there and cannot be used
   * @preconditions No store configured, and a file of another application at the default path
   * @expectedResult Startup fails with the store's RC5044: only a missing driver degrades to memory, since the file may hold approvals people still wait for
   */
  test("fails rather than degrading when the default file is unusable", async () => {
    const cwd = process.cwd();
    const dir = mkdtempSync(join(scratch, "cwd-"));
    mkdirSync(join(dir, ".routecraft"));
    const { Database } = await import("bun:sqlite");
    const theirs = new Database(join(dir, DEFAULT_DEFERRAL_DB_PATH));
    theirs.exec("CREATE TABLE theirs (id TEXT)");
    theirs.close();
    process.chdir(dir);
    try {
      await expect(
        createDeferralRuntime(new CraftContext(), { ...SECRET }),
      ).rejects.toThrow(expect.objectContaining({ rc: "RC5044" }));
    } finally {
      process.chdir(cwd);
    }
  });

  /**
   * @case A deployment that asked for durability is not silently downgraded
   * @preconditions An explicitly configured store path and no available driver
   * @expectedResult Startup fails with the driver's RC5017 rather than
   *   quietly losing every deferred approval
   */
  test("fails rather than degrading when a store path was configured", async () => {
    await expect(
      createDeferralRuntime(new CraftContext(), {
        ...SECRET,
        store: { path: join(scratch, "wanted.db") },
        loaders: absentPeerLoaders,
      }),
    ).rejects.toThrow(expect.objectContaining({ rc: "RC5017" }));
  });

  /**
   * @case A missing signing secret is a startup failure, not a surprise on
   *   the first large payout
   * @preconditions No secret configured and ephemeral keys not permitted
   * @expectedResult RC5040 before any store is opened
   */
  test("refuses to build a runtime without a signing secret", async () => {
    await expect(
      createDeferralRuntime(new CraftContext(), {
        store: "memory",
        allowEphemeralSecret: false,
      }),
    ).rejects.toThrow(expect.objectContaining({ rc: "RC5040" }));
  });

  /**
   * @case A sweep interval the platform timer cannot schedule is refused at build
   * @preconditions sweepInterval: "30d", which exceeds setInterval's 2^31-1 ms ceiling
   * @expectedResult RC5003 naming the ceiling, rather than an interval coerced to 1ms that sweeps the store back to back
   */
  test("refuses a sweep interval above the timer ceiling", async () => {
    await expect(
      createDeferralRuntime(new CraftContext(), {
        ...SECRET,
        store: "memory",
        sweepInterval: "30d",
      }),
    ).rejects.toThrow(
      expect.objectContaining({
        rc: "RC5003",
        message: expect.stringContaining("deferral.sweepInterval"),
      }),
    );
  });

  /**
   * @case An expiry lease whose renewal interval a timer cannot schedule is refused at build
   * @preconditions expiryLease one millisecond past three times the 2^31-1 ms timer ceiling, and expiryLease exactly at it
   * @expectedResult The longer lease is RC5003 naming deferral.expiryLease, rather than a heartbeat coerced to 1ms that renews the claim back to back for the whole delivery; the lease at the ceiling builds
   */
  test("refuses an expiry lease above the renewal timer ceiling", async () => {
    const ceiling = 3 * 2_147_483_647;
    await expect(
      createDeferralRuntime(new CraftContext(), {
        ...SECRET,
        store: "memory",
        expiryLease: ceiling + 1,
      }),
    ).rejects.toThrow(
      expect.objectContaining({
        rc: "RC5003",
        message: expect.stringContaining("deferral.expiryLease"),
      }),
    );

    runtime = await createDeferralRuntime(new CraftContext(), {
      ...SECRET,
      store: "memory",
      expiryLease: ceiling,
    });
    expect(runtime.runtime.expiryLeaseMs).toBe(ceiling);
  });

  /**
   * @case A custom store written for the 0.7 contract is refused where it is configured
   * @preconditions A caller-supplied store implementing every 0.7 member and not renewClaim
   * @expectedResult RC5066 naming renewClaim, at build, instead of a runtime that starts clean and loses every delivery claim to a heartbeat that throws
   */
  test("refuses a supplied store missing a contract member", async () => {
    await expect(
      createDeferralRuntime(new CraftContext(), {
        ...SECRET,
        store: storeWrittenFor07(),
      }),
    ).rejects.toThrow(
      expect.objectContaining({
        rc: "RC5066",
        message: expect.stringContaining('"renewClaim"'),
      }),
    );
  });

  /**
   * @case The plugin refuses a 0.7-shaped store when the application starts
   * @preconditions deferral: { store } set to a store with no renewClaim, on an application with one route
   * @expectedResult Building the application fails with RC5066, because the plugin resolves its runtime in bind, before any route can park in the store
   */
  test("the deferral plugin refuses a 0.7-shaped store at bind", async () => {
    const outcome = await testContext()
      .with({ deferral: { ...SECRET, store: storeWrittenFor07() } })
      .routes([craft().id("work").from(direct()).to(noop())])
      .build()
      .then(
        async (t) => {
          try {
            await t.ctx.start();
            return undefined;
          } catch (err) {
            return err;
          } finally {
            await t.stop();
          }
        },
        (err: unknown) => err,
      );
    expect(outcome).toMatchObject({ rc: "RC5066" });
  });

  /**
   * @case A supplied store without the listing still runs
   * @preconditions A caller-supplied store implementing every member but list
   * @expectedResult The runtime builds: list is read only by the ops listing, which refuses such a store itself with RC5066 when asked
   */
  test("accepts a supplied store that does not implement list", async () => {
    const backing = new MemoryDeferralStore();
    const unlisted = new Proxy(backing, {
      get(target, prop) {
        if (prop === "list") return undefined;
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    runtime = await createDeferralRuntime(new CraftContext(), {
      ...SECRET,
      store: unlisted,
    });
    expect(runtime.backend).toBe("custom");
  });

  /**
   * @case A custom backend keeps its own lifecycle
   * @preconditions A caller-supplied store
   * @expectedResult The runtime reports it as custom and disclaims
   *   ownership, so teardown does not close a resource the caller may
   *   still be using or sharing with another context
   */
  test("does not claim ownership of a supplied store", async () => {
    runtime = await createDeferralRuntime(new CraftContext(), {
      ...SECRET,
      store: new MemoryDeferralStore(),
    });

    expect(runtime.backend).toBe("custom");
    expect(runtime.ownsStore).toBe(false);
  });

  /**
   * @case An ephemeral key is loud, because it silently breaks resume across
   *   a restart
   * @preconditions Ephemeral keys permitted and no secret configured
   * @expectedResult The runtime builds and warns about the restart consequence
   */
  test("warns when signing with an ephemeral key", async () => {
    const context = new CraftContext();
    const warnings = captureWarnings(context);

    runtime = await createDeferralRuntime(context, {
      store: "memory",
      allowEphemeralSecret: true,
    });

    expect(runtime.runtime.signer.source).toBe("ephemeral");
    expect(warnings.at(-1) ?? "").toMatch(new RegExp(DEFERRAL_SECRET_ENV));
  });
});
