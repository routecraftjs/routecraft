import { afterAll, describe, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  craft,
  CraftContext,
  noop,
  openTelemetryReader,
  resolveSqliteDriver,
  simple,
  telemetryPlugin,
} from "@routecraft/routecraft";

/**
 * Cross-runtime contract for the order of the stored lists. The indexes are
 * on an expression and one of them is partial, and `bun:sqlite` and
 * `better-sqlite3` each bring an SQLite of their own.
 */

const scratch = mkdtempSync(join(tmpdir(), "rc-telemetry-cross-"));
const dbPath = join(scratch, "telemetry.db");

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** One run of an application that logs inside its only step. */
async function run(line: string): Promise<void> {
  const context = new CraftContext({
    plugins: [telemetryPlugin({ sqlite: { dbPath } })],
  });
  context.registerRoutes(
    ...craft()
      .id("logs")
      .from(simple("x"))
      .process((exchange) => {
        exchange.logger.warn(line);
        return exchange;
      })
      .to(noop())
      .build(),
  );
  await context.start();
  await context.stop();
}

describe("the order of the stored lists", () => {
  /**
   * @case A store without the order is opened again by a writer
   * @preconditions One run, its sort keys and their indexes removed as an older version left them, then a second run
   * @expectedResult Both runs are listed, the second first, with its line between the start and the end of its step
   */
  test("upgrades a store and lists it in order", async () => {
    await run("first");
    const { Database } = await resolveSqliteDriver("test");
    const db = new Database(dbPath);
    const indexes = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND sql LIKE '%sort_key%'",
      )
      .all() as Array<{ name: string }>;
    for (const { name } of indexes) db.exec(`DROP INDEX ${name}`);
    for (const table of ["events", "logs", "exchanges"]) {
      db.exec(`ALTER TABLE ${table} DROP COLUMN sort_key`);
    }
    db.close();
    await run("second");

    const reader = await openTelemetryReader({ dbPath });
    try {
      expect(reader.exchanges().items).toHaveLength(2);
      const { items } = await reader.records({ limit: 1_000 });
      const bodies = items.map(({ body }) => body);
      const line = bodies.indexOf("second");
      expect(line).toBeLessThan(bodies.indexOf("first"));
      expect(bodies[line + 1]).toBe("route:step:started");
      expect(bodies.slice(0, line)).toContain("route:step:completed");
    } finally {
      reader.close();
    }
  });
});
