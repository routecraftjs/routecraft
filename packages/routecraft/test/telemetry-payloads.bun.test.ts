import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { testContext, type TestContext } from "@routecraft/testing";
import {
  craft,
  definePlugin,
  direct,
  noop,
  openTelemetryReader,
  telemetryPlugin,
  type TelemetryReader,
  type TelemetryRetention,
  type TelemetrySqliteOptions,
} from "@routecraft/routecraft";
import { SqliteConnection } from "../src/telemetry/sqlite-connection.ts";

/**
 * What events carry in `_snapshot`: whose is stored, for how long, and how
 * it is read back. The event itself outlives it.
 */

type Capture = NonNullable<TelemetrySqliteOptions["captureSnapshots"]>;

const DAY = 86_400_000;
const NOW = Date.now();

let testDir: string;
let dbPath: string;
let t: TestContext | undefined;
let reader: TelemetryReader | undefined;
let conn: SqliteConnection | undefined;

beforeEach(() => {
  testDir = resolve(tmpdir(), `routecraft-telemetry-payloads-${randomUUID()}`);
  mkdirSync(testDir, { recursive: true });
  dbPath = resolve(testDir, "telemetry.db");
});

afterEach(async () => {
  reader?.close();
  reader = undefined;
  conn?.close();
  conn = undefined;
  await t?.stop();
  t = undefined;
  rmSync(testDir, { recursive: true, force: true });
});

const daysAgo = (days: number): string =>
  new Date(NOW - days * DAY).toISOString();

/** Write one event row; answers its id. */
function write(timestamp: string, details: unknown, exchange = "x"): number {
  const text = typeof details === "string" ? details : JSON.stringify(details);
  conn!.db
    .prepare(
      "INSERT INTO events (timestamp, context_id, event_name, details, exchange_id) VALUES (?, 'c', 'e', ?, ?)",
    )
    .run(timestamp, text, exchange);
  const { id } = conn!.db.prepare("SELECT MAX(id) AS id FROM events").get() as {
    id: number;
  };
  return id;
}

function detailsOf(id: number): string {
  const row = conn!.db
    .prepare("SELECT details FROM events WHERE id = ?")
    .get(id) as { details: string };
  return row.details;
}

describe("the age of what events carried", () => {
  /**
   * @case Payloads past their age, beside ones that are not
   * @preconditions Events 5 and 1 days old with a payload; an old one with a nested payload, one whose text does not parse, one that only mentions the name in a value, one nested 20,000 levels deep, and one dated in 2099; payload age 3 days
   * @expectedResult Every row stays. The old payloads are gone at every level, the unreadable text is `{}`, the mention is untouched, the row from the future does not stop the walk, and the 1 day old payload is kept
   */
  test("takes the payload and leaves the event", async () => {
    conn = (await SqliteConnection.open({ dbPath }))!;
    const plain = write(daysAgo(5), { tool: "a", _snapshot: { input: 1 } });
    const nested = write(daysAgo(5), { cause: { _snapshot: { a: 1 }, b: 2 } });
    const unreadable = write(daysAgo(5), '{"_snapshot": {"input"');
    const mention = { names: ["_snapshot"], text: 'say "_snapshot"' };
    const mentioned = write(daysAgo(5), mention);
    const depth = 20_000;
    const deep = write(
      daysAgo(5),
      `{"tool":"d","_snapshot":${"[".repeat(depth)}${"]".repeat(depth)}}`,
    );
    const future = write("2099-01-01T00:00:00.000Z", { _snapshot: { a: 1 } });
    const later = write(daysAgo(4), { _snapshot: { input: 2 } });
    const fresh = write(daysAgo(1), { _snapshot: { input: 3 } });

    conn.prune({ eventSnapshots: 3 * DAY }, NOW);

    expect(detailsOf(plain)).toBe('{"tool":"a"}');
    expect(detailsOf(nested)).toBe('{"cause":{"b":2}}');
    expect(detailsOf(unreadable)).toBe("{}");
    expect(detailsOf(mentioned)).toBe(JSON.stringify(mention));
    expect(detailsOf(deep)).toBe('{"tool":"d"}');
    expect(detailsOf(future)).toBe("{}");
    expect(detailsOf(later)).toBe("{}");
    expect(detailsOf(fresh)).toContain('"input":3');
  });

  /**
   * @case More aged rows than one batch, then a later pass
   * @preconditions 450 aged payloads and one 1 day old; a second pass 3 days on, with an event written late in between that is itself already past the age
   * @expectedResult The first pass clears all 450; the second clears the one that aged since and the late one
   */
  test("continues where it stopped and still sees late rows", async () => {
    conn = (await SqliteConnection.open({ dbPath }))!;
    for (let i = 0; i < 450; i++) write(daysAgo(5), { _snapshot: { i } });
    const fresh = write(daysAgo(1), { _snapshot: { input: 1 } });
    const marked = () =>
      (
        conn!.db
          .prepare(
            "SELECT COUNT(*) AS n FROM events WHERE instr(details, '_snapshot') > 0",
          )
          .get() as { n: number }
      ).n;

    conn.prune({ eventSnapshots: 3 * DAY }, NOW);
    expect(marked()).toBe(1);
    expect(detailsOf(fresh)).toContain("_snapshot");

    write(daysAgo(4), { _snapshot: { late: true } });
    conn.prune({ eventSnapshots: 3 * DAY }, NOW + 3 * DAY);
    expect(marked()).toBe(0);
  });

  /**
   * @case Events written while a long pass runs in slices
   * @preconditions 600 aged payloads, a pass whose clock was read at its start, and a fresh event written after its first batch
   * @expectedResult The aged payloads go and the fresh one stays: a row newer than the start of the pass is not one from the future
   */
  test("keeps what is written during a pass", async () => {
    conn = (await SqliteConnection.open({ dbPath }))!;
    for (let i = 0; i < 600; i++) write(daysAgo(5), { _snapshot: { i } });
    const pass = (
      conn as unknown as {
        pruneBatches(ages: object, now: number): Iterator<void>;
      }
    ).pruneBatches({ eventSnapshots: 3 * DAY }, Date.now() - 1_000);
    pass.next();
    const fresh = write(new Date().toISOString(), { _snapshot: { input: 1 } });
    while (!pass.next().done);

    expect(detailsOf(fresh)).toContain('"input":1');
    expect(detailsOf(600)).toBe("{}");
  });

  /**
   * @case Ages the store cannot honour, and the ones an unset age resolves to
   * @preconditions A payload age longer than the events age, `false` under aged events, a misspelled capture option and a misspelled fact inside its exclude; then a real store opened under each form of captureSnapshots with a payload of 10 days
   * @expectedResult The contradictions and the misspellings are RC5003. Unset, `true` keeps the payload with its event as before, and the object form takes it at the snapshots age, or at the events age when snapshots are kept for good
   */
  test("resolves an unset age by the form of captureSnapshots", async () => {
    const refused: TelemetrySqliteOptions[] = [
      { retention: { events: "5d", eventSnapshots: "6d" } },
      { retention: { eventSnapshots: false } },
      { captureSnapshots: { excludes: {} } as never },
      { captureSnapshots: { exclude: { plugin: ["sign-in"] } as never } },
    ];
    for (const sqlite of refused) {
      expect(() => telemetryPlugin({ sqlite })).toThrow(
        expect.objectContaining({ rc: "RC5003" }),
      );
    }

    const kept = async (
      captureSnapshots: Capture,
      retention: TelemetryRetention = {},
    ): Promise<boolean> => {
      rmSync(dbPath, { force: true });
      conn = (await SqliteConnection.open({ dbPath }))!;
      const id = write(daysAgo(10), { _snapshot: { input: 1 } });
      const app = await testContext()
        .with({
          plugins: [
            telemetryPlugin({
              sqlite: { dbPath, captureSnapshots, retention },
            }),
          ],
        })
        .routes(craft().id("r").from(direct()).to(noop()))
        .build();
      await app.stop();
      const stored = detailsOf(id).includes("_snapshot");
      conn.close();
      conn = undefined;
      return stored;
    };
    expect(await kept(true)).toBe(true);
    expect(await kept(true, { eventSnapshots: "3d" })).toBe(false);
    expect(await kept({})).toBe(false);
    expect(await kept({}, { snapshots: "20d" })).toBe(true);
    const forGood = { exchanges: false, snapshots: false } as const;
    expect(await kept({}, { ...forGood, events: "30d" })).toBe(true);
    expect(await kept({}, { ...forGood, events: false })).toBe(true);
  });
});

describe("whose payloads are stored", () => {
  /** Run a plugin's route and an own one, each emitting a tool result and a model call, plus events that name no known route. */
  async function run(
    captureSnapshots: Capture,
    options: Partial<TelemetrySqliteOptions> = {},
  ): Promise<{ events: Record<string, string>; bodies: string[] }> {
    const signIn = definePlugin({
      id: "sign-in",
      bind: (c) => {
        c.routes.register(
          craft().id("callback").from(direct()).to(noop()).build()[0]!,
        );
      },
    });
    t = await testContext()
      .with({
        plugins: [
          telemetryPlugin({
            sqlite: { dbPath, captureSnapshots, ...options },
          }),
          signIn,
        ],
      })
      .routes(craft().id("own").from(direct()).to(noop()))
      .build();
    await t.startAndWaitReady();
    const emit = (name: string, details: object) =>
      t!.ctx.emit(name as never, details as never);
    for (const routeId of ["own", "callback"]) {
      const ids = { routeId, exchangeId: `x-${routeId}` };
      emit("route:agent:tool:result", {
        ...ids,
        _snapshot: { output: `OUT-${routeId}` },
      });
      emit("route:model:called", {
        ...ids,
        turn: 1,
        _snapshot: { modelText: { text: "0123456789", reasoning: "why" } },
      });
      await t.client.sendDirect(routeId, `BODY-${routeId}`);
    }
    emit("plugin:mcp:tool:called", { tool: "t", _snapshot: { args: "ARGS" } });
    emit("route:agent:tool:error", {
      routeId: "gone",
      exchangeId: "x-gone",
      _snapshot: { error: "GONE" },
    });
    await t.stop();
    t = undefined;

    reader = await openTelemetryReader({ dbPath });
    const events: Record<string, string> = {};
    for (const { eventName, details } of reader!.events({ limit: 1000 })
      .items) {
      const { routeId } = JSON.parse(details) as { routeId?: string };
      events[`${eventName} ${String(routeId)}`] = details;
    }
    const bodies = reader!
      .exchanges()
      .items.map(({ id }) => reader!.snapshot(id)?.body ?? "none");
    return { events, bodies: bodies.sort() };
  }

  /**
   * @case Capture as it was before the object form
   * @preconditions captureSnapshots true
   * @expectedResult Tool payloads, MCP arguments and both bodies are stored, whatever route they name; the model's text is not, and its event has no empty `_snapshot`
   */
  test("true stores what it always did, and no model text", async () => {
    const { events, bodies } = await run(true);
    expect(events["route:agent:tool:result own"]).toContain("OUT-own");
    expect(events["route:agent:tool:result callback"]).toContain("OUT-");
    expect(events["plugin:mcp:tool:called undefined"]).toContain("ARGS");
    expect(events["route:agent:tool:error gone"]).toContain("GONE");
    expect(events["route:model:called own"]).toContain('"turn":1');
    expect(events["route:model:called own"]).not.toContain("_snapshot");
    expect(bodies).toEqual(['"BODY-callback"', '"BODY-own"']);
  });

  /**
   * @case Payloads left out for one plugin's routes
   * @preconditions The object form with modelText and exclude.plugins, and a 4 character limit
   * @expectedResult Both runs and all events are stored. The own route keeps its body, tool output and model text, cut and flagged; the plugin's route keeps none, nor do the event without a route and the one naming a route nobody registered
   */
  test("an object leaves out the payloads of excluded and unknown routes", async () => {
    const { events, bodies } = await run(
      { modelText: true, exclude: { plugins: ["sign-in"] } },
      { maxSnapshotBytes: 4 },
    );
    expect(events["route:agent:tool:result own"]).toContain("OUT-own");
    expect(
      (JSON.parse(events["route:model:called own"]!) as { _snapshot: unknown })
        ._snapshot,
    ).toEqual({
      modelText: { text: "0123", reasoning: "why", truncated: true },
    });
    for (const name of [
      "route:agent:tool:result callback",
      "route:model:called callback",
      "plugin:mcp:tool:called undefined",
      "route:agent:tool:error gone",
      "route:exchange:completed callback",
    ]) {
      expect(events[name]).toBeDefined();
      expect(events[name]).not.toContain("_snapshot");
    }
    expect(bodies).toEqual(['"BOD', "none"]);
  });
});

describe("reading what events carried", () => {
  /**
   * @case An exchange's payloads, a page at a time
   * @preconditions 25 events of one exchange with a payload among events with none, an empty one, unreadable text and another exchange's; the same exchange id in a second context
   * @expectedResult Pages of 20 and 6, oldest first, only events with a payload; one context alone when named; an exchange with none stored answers an empty page; another exchange's cursor is refused
   */
  test("pages the payloads and nothing else", async () => {
    conn = (await SqliteConnection.open({ dbPath }))!;
    for (let i = 0; i < 25; i++) {
      write(daysAgo(1), { _snapshot: { i } });
      write(daysAgo(1), { i });
    }
    write(daysAgo(1), { _snapshot: {} });
    write(daysAgo(1), '{"_snapshot"');
    write(daysAgo(1), { _snapshot: { other: 1 } }, "y");
    write(daysAgo(1), { plain: 1 }, "z");
    conn.db.exec(
      "INSERT INTO events (timestamp, context_id, event_name, details, exchange_id) VALUES ('2026-01-01T00:00:00.000Z', 'c2', 'e', '{\"_snapshot\":{\"i\":25}}', 'x')",
    );
    reader = await openTelemetryReader({ dbPath });

    const first = reader!.eventSnapshots({ exchangeId: "x" });
    const rest = reader!.eventSnapshots({
      exchangeId: "x",
      cursor: first.next!,
    });
    expect(first.items).toHaveLength(20);
    expect(rest.next).toBeUndefined();
    expect(
      [...first.items, ...rest.items].map(
        ({ snapshot }) => (JSON.parse(snapshot) as { i: number }).i,
      ),
    ).toEqual(Array.from({ length: 26 }, (_, i) => i));
    expect(
      reader!.eventSnapshots({ exchangeId: "x", contextId: "c2" }).items,
    ).toHaveLength(1);
    expect(reader!.eventSnapshots({ exchangeId: "z" })).toEqual({ items: [] });
    expect(() =>
      reader!.eventSnapshots({ exchangeId: "y", cursor: first.next! }),
    ).toThrow(expect.objectContaining({ rc: "RC5059" }));
  });
});
