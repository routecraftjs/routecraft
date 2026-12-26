import { describe, expect, test } from "bun:test";
import {
  assertBetterSqliteLoads,
  assertBetterSqliteRuns,
  type SqliteDatabaseConstructor,
} from "../src/shared/sqlite/driver.ts";

describe("assertBetterSqliteRuns", () => {
  /**
   * @case better-sqlite3 13 on a Node without Node-API 10 (Node 22.12 and 22.13)
   * @preconditions version "13.0.3", nodeApi "9"
   * @expectedResult Throws RC5017 naming the consumer, the Node 22.14 floor and the better-sqlite3@12 fallback, instead of letting the addon segfault the process
   */
  test("refuses 13 below Node-API 10", () => {
    let caught: unknown;
    try {
      assertBetterSqliteRuns("deferral store (sqlite)", "13.0.3", "9");
    } catch (error) {
      caught = error;
    }
    expect((caught as { rc?: string }).rc).toBe("RC5017");
    const message = (caught as Error).message;
    expect(message).toContain("deferral store (sqlite)");
    expect(message).toContain("22.14");
    expect(message).toContain("better-sqlite3@12");
  });

  /**
   * @case better-sqlite3 13 on Node 22.14 or later
   * @preconditions version "13.0.3", nodeApi "10"
   * @expectedResult Does not throw
   */
  test("accepts 13 at Node-API 10", () => {
    expect(() =>
      assertBetterSqliteRuns("deferral store (sqlite)", "13.0.3", "10"),
    ).not.toThrow();
  });

  /**
   * @case better-sqlite3 11 or 12 on older Node, whose per-ABI binaries load there
   * @preconditions versions "11.10.0" and "12.11.1", nodeApi "9"
   * @expectedResult Does not throw
   */
  test("accepts 11 and 12 below Node-API 10", () => {
    for (const version of ["11.10.0", "12.11.1"]) {
      expect(() =>
        assertBetterSqliteRuns("deferral store (sqlite)", version, "9"),
      ).not.toThrow();
    }
  });
});

describe("assertBetterSqliteLoads", () => {
  /**
   * @case better-sqlite3 is installed without a native binary this Node can load
   * @preconditions A constructor that throws as the package does when its binary is absent, and one that opens
   * @expectedResult RC5017 naming the consumer and the install script, with the package's error as cause, so the stores treat it as a missing driver; the one that opens is closed again and passes
   */
  test("refuses a package that cannot open a database", () => {
    const reason = new Error("Could not locate the bindings file.");
    const broken = class {
      constructor() {
        throw reason;
      }
    } as unknown as SqliteDatabaseConstructor;
    let caught: unknown;
    try {
      assertBetterSqliteLoads("deferral store (sqlite)", broken);
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ rc: "RC5017", cause: reason });
    expect((caught as Error).message).toContain("deferral store (sqlite)");
    expect((caught as Error).message).toContain("install script");

    let closed = 0;
    const working = class {
      close() {
        closed++;
      }
    } as unknown as SqliteDatabaseConstructor;
    assertBetterSqliteLoads("deferral store (sqlite)", working);
    expect(closed).toBe(1);
  });
});
