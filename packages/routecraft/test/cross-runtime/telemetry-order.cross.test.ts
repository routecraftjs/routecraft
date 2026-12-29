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

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** One run of an application that logs inside its only step. */
async function run(dbPath: string, line: string): Promise<void> {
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
   * @case Two runs of an application on one store
   * @preconditions Each run logs one line inside its step
   * @expectedResult Both runs are listed, the second first, with its line between the start and the stop of its route
   */
  test("lists two runs in order", async () => {
    const dbPath = join(scratch, "order.db");
    await run(dbPath, "first");
    await run(dbPath, "second");

    const reader = await openTelemetryReader({ dbPath });
    try {
      expect(reader.exchanges().items).toHaveLength(2);
      const { items } = await reader.records({ limit: 1_000 });
      const bodies = items.map(({ body }) => body);
      const line = bodies.indexOf("second");
      expect(line).toBeLessThan(bodies.indexOf("first"));
      expect(bodies[line + 1]).toBe("route:started");
      expect(bodies.slice(0, line)).toContain("route:stopped");
    } finally {
      reader.close();
    }
  });

  /**
   * @case An application opens the store of a version from before stores had one
   * @preconditions One run, then the version and identity taken off the file and the steps column with it, then a second run
   * @expectedResult Only the second run is listed, and its events are numbered after the ones that are gone
   */
  test("starts an unversioned store again", async () => {
    const dbPath = join(scratch, "unversioned.db");
    await run(dbPath, "first");
    let reader = await openTelemetryReader({ dbPath });
    const last = reader.lastEventId();
    reader.close();
    const { Database } = await resolveSqliteDriver("test");
    const db = new Database(dbPath);
    db.exec(
      "ALTER TABLE exchanges DROP COLUMN steps; PRAGMA user_version = 0; PRAGMA application_id = 0",
    );
    db.close();
    await run(dbPath, "second");

    reader = await openTelemetryReader({ dbPath });
    try {
      expect(reader.exchanges().items).toHaveLength(1);
      const events = reader.events({ order: "asc" }).items;
      expect(events[0]!.id).toBe(last + 1);
    } finally {
      reader.close();
    }
  });
});
