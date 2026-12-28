import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { testContext, type TestContext } from "@routecraft/testing";
import {
  apiKey,
  craft,
  definePlugin,
  direct,
  METER,
  noop,
  opsPlugin,
  telemetryPlugin,
  type HttpAuth,
  type OpsTiers,
  type Principal,
} from "../src/index.ts";
import {
  AGENT_RUNS_INSTRUMENT,
  MODEL_CALLS_INSTRUMENT,
  MODEL_COST_INSTRUMENT,
  MODEL_TOKEN_INSTRUMENTS,
} from "../src/telemetry/usage-instruments.ts";

/**
 * The telemetry store's reads on the ops mount: exchanges, one exchange
 * with its steps, its stored snapshot, the event history, and the metrics.
 *
 * The cases that matter most are the walls: the snapshot read is the one
 * read the tier's scope does not open, and a store that is off answers 503
 * rather than an empty page that would read as "nothing happened".
 */

const KEYS: Record<string, string[]> = {
  reader: ["ops:read"],
  exchanges: ["ops:exchanges:read"],
  snapshots: ["ops:snapshots:read"],
  usage: ["ops:usage:read"],
  nobody: [],
};

function keyAuth(): HttpAuth {
  return apiKey({
    verify: (key: string): Principal | null => {
      const scopes = KEYS[key];
      if (scopes === undefined) return null;
      return { kind: "custom", scheme: "apiKey", subject: key, scopes };
    },
  });
}

interface Fetched<T> {
  status: number;
  body: T;
}

describe("the telemetry ops reads", () => {
  let t: TestContext | undefined;
  let dir: string;
  let port: number;

  beforeEach(() => {
    dir = resolve(tmpdir(), `routecraft-ops-telemetry-${randomUUID()}`);
    mkdirSync(dir, { recursive: true });
  });

  afterEach(async () => {
    if (t) await t.stop();
    t = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  async function start(
    options: {
      tiers?: OpsTiers;
      sqlite?: boolean;
      plugins?: ReturnType<typeof definePlugin>[];
    } = {},
  ): Promise<void> {
    const builder = testContext()
      .with({
        servers: { default: { port: 0, host: "127.0.0.1" } },
        plugins: [
          opsPlugin({
            auth: keyAuth(),
            tiers: options.tiers ?? {
              introspection: "ops:read",
              events: "ops:read",
            },
          }),
          options.sqlite === false
            ? telemetryPlugin({ disableSqlite: true })
            : telemetryPlugin({
                sqlite: {
                  dbPath: resolve(dir, "telemetry.db"),
                  eventFlushInterval: 20,
                  captureSnapshots: true,
                },
              }),
          ...(options.plugins ?? []),
        ],
      })
      .routes([
        craft()
          .id("greet")
          .from(direct<{ name: string }>())
          .transform((body) => ({ greeting: `hello ${body.name}` }))
          .to(noop()),
        craft()
          .id("broken")
          .from(direct())
          .transform(() => {
            throw new Error("card 4242 declined");
          }),
      ]);
    t = await builder.build();
    let bound: number | undefined;
    t.ctx.on("server:listening", ({ details }) => {
      bound = details.port;
    });
    await t.startAndWaitReady();
    if (bound === undefined) throw new Error("no server reported a port");
    port = bound;
  }

  async function call<T>(path: string, key?: string): Promise<Fetched<T>> {
    const res = await fetch(`http://127.0.0.1:${String(port)}${path}`, {
      headers: key === undefined ? {} : { "x-api-key": key },
    });
    return { status: res.status, body: (await res.json()) as T };
  }

  /** Run both routes once and wait until the store holds both exchanges and the failure's events. */
  async function record(): Promise<void> {
    await t!.client.sendDirect("greet", { name: "ada" });
    await t!.client.sendDirect("broken", {}).catch(() => undefined);
    for (let i = 0; i < 100; i++) {
      const page = await call<{ items: unknown[] }>("/ops/exchanges", "reader");
      const events = await call<{ items: unknown[] }>(
        "/ops/events/history?name=route:exchange:failed",
        "reader",
      );
      if (page.body.items.length >= 2 && events.body.items.length >= 1) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error("the store never recorded both exchanges");
  }

  type Exchange = {
    id: string;
    routeId: string;
    status: string;
    error: string | null;
    errorCode: string | null;
  };

  /**
   * @case The exchange list reads the store, newest first, with its total
   * @preconditions Telemetry with SQLite, one completed and one failed exchange, a caller with the tier scope
   * @expectedResult 200 with both rows and a total of 2 on the first page; ?status=failed answers the failure with its error text and code, so an operator reads why it failed without the snapshot
   */
  test("lists recorded exchanges and filters them", async () => {
    await start();
    await record();

    const all = await call<{ items: Exchange[]; total: number }>(
      "/ops/exchanges",
      "reader",
    );
    expect(all.status).toBe(200);
    expect(all.body.total).toBe(2);
    expect(all.body.items.map((e) => e.routeId).sort()).toEqual([
      "broken",
      "greet",
    ]);

    const failed = await call<{ items: Exchange[] }>(
      "/ops/exchanges?status=failed&route=broken",
      "exchanges",
    );
    expect(failed.status).toBe(200);
    expect(failed.body.items).toHaveLength(1);
    expect(failed.body.items[0]!.error).toContain("card 4242 declined");
  });

  /**
   * @case Pages carry a cursor bound to their filter
   * @preconditions Two recorded exchanges, limit=1
   * @expectedResult The first page has one row and a nextCursor; passing it as after reads the other row; a mangled cursor is 400, the caller's fault rather than the instance's
   */
  test("pages with an opaque cursor", async () => {
    await start();
    await record();

    const first = await call<{ items: Exchange[]; nextCursor?: string }>(
      "/ops/exchanges?limit=1",
      "reader",
    );
    expect(first.body.items).toHaveLength(1);
    expect(first.body.nextCursor).toBeDefined();
    const second = await call<{ items: Exchange[]; nextCursor?: string }>(
      `/ops/exchanges?limit=1&after=${encodeURIComponent(first.body.nextCursor!)}`,
      "reader",
    );
    expect(second.body.items).toHaveLength(1);
    expect(second.body.items[0]!.id).not.toBe(first.body.items[0]!.id);

    const bad = await call("/ops/exchanges?after=garbage", "reader");
    expect(bad.status).toBe(400);
  });

  /**
   * @case Bad filters are the caller's 400, never the instance's 500
   * @preconditions A started store; a time without a zone, impossible dates and hours, an issuer without a subject, an unknown status and an unknown argument
   * @expectedResult Each answers 400 from the input schema, before the store sees it, so the store's own RC5003 for a bad time cannot reach the caller as a server fault
   */
  test("refuses bad filters as the caller's fault", async () => {
    await start();
    for (const query of [
      "from=yesterday",
      "from=2026-13-45T00:00:00Z",
      "issuer=https://idp.test",
      "from=2026-02-30T00:00:00Z",
      "from=2026-01-01T24:00:00Z",
      "status=lost",
      "errorCode=5001",
      "text=x",
    ]) {
      const res = await call(`/ops/exchanges?${query}`, "reader");
      expect({ query, status: res.status }).toEqual({ query, status: 400 });
    }
  });

  /**
   * @case One exchange reads with its steps, and an unknown id is 404
   * @preconditions A recorded completed exchange with snapshot capture on
   * @expectedResult 200 with the row, its steps in order without what their adapters reported, and hasSnapshot true; an id the store never saw answers 404 with RC5068
   */
  test("reads one exchange with its steps", async () => {
    await start();
    await record();
    const { body } = await call<{ items: Exchange[] }>(
      "/ops/exchanges?route=greet",
      "reader",
    );
    const id = body.items[0]!.id;

    const one = await call<
      Exchange & { steps: { operation: string }[]; hasSnapshot: boolean }
    >(`/ops/exchanges/${id}`, "reader");
    expect(one.status).toBe(200);
    expect(one.body.id).toBe(id);
    expect(one.body.steps.length).toBeGreaterThan(0);
    expect(one.body.steps[0]).not.toHaveProperty("metadata");
    expect(one.body.hasSnapshot).toBe(true);

    const missing = await call<{ code: string }>(
      "/ops/exchanges/nope",
      "reader",
    );
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe("RC5068");
  });

  /**
   * @case The snapshot read opens only to its own scope
   * @preconditions A recorded exchange with its snapshot; callers with the tier scope, the exchanges scope, the snapshots scope, and none
   * @expectedResult The tier scope and the exchanges scope are 403, no credential is 401, and only ops:snapshots:read reads the stored body. Headers and bodies hold what callers sent, which the tier does not hand out wholesale
   */
  test("opens the snapshot only to ops:snapshots:read", async () => {
    await start();
    await record();
    const { body } = await call<{ items: Exchange[] }>(
      "/ops/exchanges?route=greet",
      "reader",
    );
    const path = `/ops/exchanges/${body.items[0]!.id}/snapshot`;

    expect((await call(path, "reader")).status).toBe(403);
    expect((await call(path, "exchanges")).status).toBe(403);
    expect((await call(path)).status).toBe(401);
    const snap = await call<{ body: unknown; truncated: boolean }>(
      path,
      "snapshots",
    );
    expect(snap.status).toBe(200);
    expect(JSON.stringify(snap.body.body)).toContain("ada");
    expect(snap.body.truncated).toBe(false);
  });

  /**
   * @case What an exchange's events carried opens only to the snapshot scope
   * @preconditions A tool result with a payload on a recorded exchange, and one with none; callers with the tier scope, the snapshots scope and none
   * @expectedResult 403 for the tier, 401 without a credential; the snapshots scope reads the payload parsed, under the event id the history answers, whose own details leave it out; the exchange with none answers an empty page
   */
  test("opens event payloads only to ops:snapshots:read", async () => {
    await start();
    t!.ctx.emit(
      "route:agent:tool:result" as never,
      {
        routeId: "greet",
        exchangeId: "x1",
        _snapshot: { output: "42" },
      } as never,
    );
    await record();
    const path = "/ops/exchanges/x1/snapshot/events";
    expect((await call(`${path}?limit=101`, "snapshots")).status).toBe(400);
    expect((await call(path, "reader")).status).toBe(403);
    expect((await call(path)).status).toBe(401);

    type Item = { id: number; snapshot: unknown; details: unknown };
    const page = await call<{ items: Item[] }>(path, "snapshots");
    const history = await call<{ items: Item[] }>(
      "/ops/events/history?exchangeId=x1",
      "reader",
    );
    expect(page.status).toBe(200);
    expect(page.body.items).toMatchObject([
      { eventName: "route:agent:tool:result", snapshot: { output: "42" } },
    ]);
    expect(page.body.items[0]!.id).toBe(history.body.items[0]!.id);
    expect(JSON.stringify(history.body)).not.toContain("_snapshot");
    expect(
      (await call("/ops/exchanges/none/snapshot/events", "snapshots")).body,
    ).toEqual({ items: [] });
  });

  /**
   * @case An open tier still keeps the snapshot behind its scope
   * @preconditions tiers.introspection true (anonymous), a validator on the mount
   * @expectedResult The exchange list answers an anonymous caller; the snapshot refuses it with 401 and admits ops:snapshots:read
   */
  test("keeps the snapshot closed on an open tier", async () => {
    await start({ tiers: { introspection: true, events: "ops:read" } });
    await record();
    const list = await call<{ items: Exchange[] }>(
      "/ops/exchanges?route=greet",
    );
    expect(list.status).toBe(200);
    const path = `/ops/exchanges/${list.body.items[0]!.id}/snapshot`;
    expect((await call(path)).status).toBe(401);
    expect((await call(path, "snapshots")).status).toBe(200);
  });

  /**
   * @case The event history polls from pollAfterId without skipping a burst
   * @preconditions Recorded events; a poll from the first event's id with limit=1, then a new exchange after a complete read
   * @expectedResult A truncated asc page hands back its own last id, so the next poll reads the rest; after a complete read the next poll returns only the events written since. History ids never run ahead of what was returned
   */
  test("polls the event history without skipping", async () => {
    await start();
    await record();

    const first = await call<{
      items: { id: number; details: unknown }[];
      nextCursor?: string;
      pollAfterId?: number;
    }>("/ops/events/history?order=asc&limit=1", "reader");
    expect(first.status).toBe(200);
    expect(first.body.nextCursor).toBeDefined();
    expect(first.body.pollAfterId).toBe(first.body.items[0]!.id);
    expect(typeof first.body.items[0]!.details).toBe("object");

    const desc = await call<{ pollAfterId?: number }>(
      "/ops/events/history?limit=1",
      "reader",
    );
    expect(desc.body.pollAfterId).toBeUndefined();

    const all = await call<{ items: { id: number }[]; pollAfterId: number }>(
      "/ops/events/history?order=asc&limit=200",
      "reader",
    );
    const mark = all.body.pollAfterId;
    expect(mark).toBe(all.body.items[all.body.items.length - 1]!.id);

    await t!.client.sendDirect("broken", {}).catch(() => undefined);
    let fresh: { id: number }[] = [];
    for (let i = 0; i < 100 && fresh.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
      fresh = (
        await call<{ items: { id: number }[] }>(
          `/ops/events/history?order=asc&afterId=${String(mark)}`,
          "reader",
        )
      ).body.items;
    }
    expect(fresh.length).toBeGreaterThan(0);
    expect(fresh.every((e) => e.id > mark)).toBe(true);
  });

  /**
   * @case The event history never carries a stored payload
   * @preconditions A stored event whose details hold a _snapshot payload at the top and nested, read by a holder of ops:events:read scope through the tier
   * @expectedResult The event is served with every _snapshot key removed and its other details kept, so the snapshot wall cannot be walked around through the history
   */
  test("leaves stored payloads out of the event history", async () => {
    await start();
    await record();
    const db = new Database(resolve(dir, "telemetry.db"));
    db.prepare(
      "INSERT INTO events (timestamp, context_id, event_name, details) VALUES (?, ?, ?, ?)",
    ).run(
      new Date().toISOString(),
      "c1",
      "route:agent:tool:completed",
      JSON.stringify({
        tool: "charge",
        _snapshot: { input: { card: "4242-SECRET" } },
        nested: { _snapshot: { output: "4242-SECRET" }, kept: true },
      }),
    );
    db.close();

    const res = await fetch(
      `http://127.0.0.1:${String(port)}/ops/events/history?name=route:agent:tool:completed`,
      { headers: { "x-api-key": "reader" } },
    );
    const raw = await res.text();
    expect(res.status).toBe(200);
    expect(raw).not.toContain("4242-SECRET");
    const { items } = JSON.parse(raw) as {
      items: { details: Record<string, unknown> }[];
    };
    expect(items[0]!.details).toEqual({
      tool: "charge",
      nested: { kept: true },
    });
  });

  /**
   * @case The metrics reads answer from the store
   * @preconditions Two recorded exchanges, one failed
   * @expectedResult /ops/metrics counts both and one failure, /ops/metrics/routes lists both routes, /ops/metrics/traffic answers the requested number of buckets
   */
  test("reads metrics, route stats and traffic", async () => {
    await start();
    await record();

    const metrics = await call<{
      totalExchanges: number;
      failedExchanges: number;
    }>("/ops/metrics", "reader");
    expect(metrics.status).toBe(200);
    expect(metrics.body.totalExchanges).toBe(2);
    expect(metrics.body.failedExchanges).toBe(1);

    const routes = await call<{ items: { id: string }[] }>(
      "/ops/metrics/routes?windowSeconds=60",
      "reader",
    );
    expect(routes.body.items.map((r) => r.id).sort()).toEqual([
      "broken",
      "greet",
    ]);

    const traffic = await call<{ counts: number[]; failed: number }>(
      "/ops/metrics/traffic?buckets=10&bucketSeconds=60",
      "reader",
    );
    expect(traffic.body.counts).toHaveLength(10);
    expect(traffic.body.failed).toBe(1);
  });

  /**
   * @case The event history sits behind the events tier, beside the live tail
   * @preconditions introspection on "ops:read", events on "ops:events"; a caller holding only the introspection scope
   * @expectedResult The exchange list answers it and the event history refuses it with 403: stored events carry failures and auth decisions, which the introspection tier does not open
   */
  test("keeps the event history behind the events tier", async () => {
    await start({ tiers: { introspection: "ops:read", events: "ops:events" } });
    expect((await call("/ops/exchanges", "reader")).status).toBe(200);
    expect((await call("/ops/events/history", "reader")).status).toBe(403);
  });

  /**
   * @case A store that is off answers 503, not an empty page
   * @preconditions telemetryPlugin({ disableSqlite: true }) beside the ops plugin
   * @expectedResult Every telemetry read answers 503 naming RC5068, so "nothing is recorded" never reads as "nothing happened"
   */
  test("answers 503 when the store is off", async () => {
    await start({ sqlite: false });
    for (const path of [
      "/ops/exchanges",
      "/ops/exchanges/x",
      "/ops/events/history",
      "/ops/metrics",
      "/ops/metrics/routes",
      "/ops/metrics/traffic",
      "/ops/usage",
    ]) {
      const res = await call<{ code: string }>(path, "reader");
      expect({ path, status: res.status }).toEqual({ path, status: 503 });
      expect(res.body.code).toBe("RC5068");
    }
    expect((await call("/ops/exchanges/x/snapshot", "snapshots")).status).toBe(
      503,
    );
  });

  /**
   * A plugin standing in for the AI package: it feeds the run and model
   * instruments `/ops/usage` reads, so the core suite needs no AI package.
   */
  function agentRuns(): {
    plugin: ReturnType<typeof definePlugin>;
    run: (
      labels: Record<string, string>,
      input: number,
      output: number,
      cost?: readonly [number, string],
    ) => void;
  } {
    let run: (
      labels: Record<string, string>,
      input: number,
      output: number,
      cost?: readonly [number, string],
    ) => void = () => undefined;
    const plugin = definePlugin({
      id: "acme.agents",
      optional: [METER],
      bind(c) {
        const meter = c.lookup(METER);
        const runs = meter?.counter(AGENT_RUNS_INSTRUMENT);
        const input = meter?.counter(MODEL_TOKEN_INSTRUMENTS.inputTokens);
        const output = meter?.counter(MODEL_TOKEN_INSTRUMENTS.outputTokens);
        const calls = meter?.counter(MODEL_CALLS_INSTRUMENT);
        const costs = meter?.counter(MODEL_COST_INSTRUMENT);
        run = (labels, inputTokens, outputTokens, cost) => {
          runs?.add(1, labels);
          calls?.add(1, labels);
          if (cost !== undefined) {
            costs?.add(cost[0], { ...labels, currency: cost[1] });
          }
          input?.add(inputTokens, labels);
          output?.add(outputTokens, labels);
        };
      },
    });
    return { plugin, run: (...args) => run(...args) };
  }

  async function usageOf<T>(path: string, key = "usage"): Promise<Fetched<T>> {
    for (let i = 0; i < 100; i++) {
      const res = await call<{ buckets?: unknown[] }>(path, key);
      if (res.status !== 200 || (res.body.buckets?.length ?? 0) > 0) {
        return res as Fetched<T>;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    return call<T>(path, key);
  }

  /**
   * @case Agent usage read from the rollups, grouped
   * @preconditions Three runs: ada from two issuers on one model, bob on another; a caller holding only ops:usage:read
   * @expectedResult One day bucket per model and caller, the same subject from two issuers kept apart, with runs and token sums; ungrouped, one bucket with every run
   */
  test("reads agent usage per model and caller", async () => {
    const agents = agentRuns();
    await start({ plugins: [agents.plugin] });
    const base = { agent: "helper", route: "ask" };
    agents.run({ ...base, model: "m1", subject: "ada", issuer: "a" }, 100, 10);
    agents.run({ ...base, model: "m1", subject: "ada", issuer: "b" }, 50, 5);
    agents.run({ ...base, model: "m2", subject: "bob", issuer: "a" }, 7, 1);

    type Usage = {
      bucket: string;
      buckets: Array<{
        group: Record<string, string>;
        runs: number;
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens: number;
      }>;
    };
    const grouped = await usageOf<Usage>(
      "/ops/usage?groupBy=model&groupBy=subject",
    );
    expect(grouped.status).toBe(200);
    // Summed per group across buckets, so a run on either side of midnight
    // or the hour still lands in the same total.
    const totals = (usage: Usage) => {
      const byGroup = new Map<string, Usage["buckets"][number]>();
      for (const b of usage.buckets) {
        const id = JSON.stringify(b.group);
        const held = byGroup.get(id);
        if (held === undefined) {
          byGroup.set(id, { ...b });
          continue;
        }
        held.runs += b.runs;
        held.inputTokens += b.inputTokens;
        held.outputTokens += b.outputTokens;
        held.cacheReadTokens += b.cacheReadTokens;
      }
      return [...byGroup.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, b]) => ({
          group: b.group,
          runs: b.runs,
          inputTokens: b.inputTokens,
          outputTokens: b.outputTokens,
          cacheReadTokens: b.cacheReadTokens,
        }));
    };
    expect(grouped.body.bucket).toBe("1d");
    expect(totals(grouped.body)).toEqual([
      {
        group: { model: "m1", subject: "ada", issuer: "a" },
        runs: 1,
        inputTokens: 100,
        outputTokens: 10,
        cacheReadTokens: 0,
      },
      {
        group: { model: "m1", subject: "ada", issuer: "b" },
        runs: 1,
        inputTokens: 50,
        outputTokens: 5,
        cacheReadTokens: 0,
      },
      {
        group: { model: "m2", subject: "bob", issuer: "a" },
        runs: 1,
        inputTokens: 7,
        outputTokens: 1,
        cacheReadTokens: 0,
      },
    ]);

    const all = await usageOf<Usage>("/ops/usage?bucket=1h");
    expect(totals(all.body)).toEqual([
      {
        group: {},
        runs: 3,
        inputTokens: 157,
        outputTokens: 16,
        cacheReadTokens: 0,
      },
    ]);
    expect((await call("/ops/exchanges", "usage")).status).toBe(403);
  });

  /**
   * @case Reported costs read from the rollups
   * @preconditions Two calls charged in USD and one in EUR on one model, and a model that reports no cost
   * @expectedResult Each currency has its own sum, and the model without a cost has no cost field rather than zero
   */
  test("keeps currencies apart and an unknown cost absent", async () => {
    const agents = agentRuns();
    await start({ plugins: [agents.plugin] });
    agents.run({ model: "paid" }, 1, 1, [0.25, "USD"]);
    agents.run({ model: "paid" }, 1, 1, [0.5, "USD"]);
    agents.run({ model: "paid" }, 1, 1, [2, "EUR"]);
    agents.run({ model: "local" }, 1, 1);

    const usage = await usageOf<{
      buckets: Array<{
        group: Record<string, string>;
        calls: number;
        cost?: Array<{ amount: number; currency?: string }>;
      }>;
    }>("/ops/usage?groupBy=model");
    const of = (model: string) =>
      usage.body.buckets.filter((b) => b.group["model"] === model);
    const sum = (currency: string) =>
      of("paid")
        .flatMap((b) => b.cost ?? [])
        .filter((c) => c.currency === currency)
        .reduce((n, c) => n + c.amount, 0);
    expect(of("paid").reduce((n, b) => n + b.calls, 0)).toBe(3);
    expect([sum("USD"), sum("EUR")]).toEqual([0.75, 2]);
    expect(of("local")).toHaveLength(1);
    expect(of("local")[0]).not.toHaveProperty("cost");
  });

  /**
   * @case Usage reads the store cannot answer
   * @preconditions A store with no usage; a group that is not offered, and an hour read wider than hour rows are kept
   * @expectedResult The unknown group and the over-wide hour window answer 400; an empty store answers an empty list
   */
  test("refuses usage windows it cannot answer", async () => {
    await start();
    expect((await call("/ops/usage?groupBy=caller", "usage")).status).toBe(400);
    const wide = await call<{ code: string }>(
      "/ops/usage?bucket=1h&from=2026-01-01T00:00:00Z&to=2026-03-01T00:00:00Z",
      "usage",
    );
    expect(wide.status).toBe(400);
    const empty = await call<{ buckets: unknown[]; bucket: string }>(
      "/ops/usage",
      "usage",
    );
    expect(empty.status).toBe(200);
    expect(empty.body).toMatchObject({ bucket: "1d", buckets: [] });
  });

  /**
   * @case Usage past the meter's series cap
   * @preconditions 2,001 distinct callers on one model; a read grouped by subject
   * @expectedResult 2,000 callers keep their own group and the last run counts under group { overflow: "true" } with its tokens, never as a run with no caller
   */
  test("marks usage past the series cap as overflow", async () => {
    const agents = agentRuns();
    await start({ plugins: [agents.plugin] });
    for (let i = 0; i <= 2_000; i++) {
      agents.run({ model: "m1", route: "ask", subject: `u${i}` }, 3, 1);
    }
    type Usage = {
      buckets: Array<{
        group: Record<string, string>;
        runs: number;
        inputTokens: number;
      }>;
    };
    let usage: Usage = { buckets: [] };
    for (let i = 0; i < 100; i++) {
      usage = (await call<Usage>("/ops/usage?groupBy=subject", "usage")).body;
      if (usage.buckets.some((b) => b.group["overflow"] === "true")) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const overflow = usage.buckets.filter(
      (b) => b.group["overflow"] === "true",
    );
    expect(overflow.reduce((n, b) => n + b.runs, 0)).toBe(1);
    expect(overflow.reduce((n, b) => n + b.inputTokens, 0)).toBe(3);
    expect(usage.buckets.some((b) => Object.keys(b.group).length === 0)).toBe(
      false,
    );
  });
});
