import { describe, test, expect, afterEach, beforeAll } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import type { TestContext } from "@routecraft/testing";
import {
  craft,
  direct,
  http,
  noop,
  openTelemetryReader,
  opsPlugin,
  site,
  telemetryPlugin,
  type Source,
  type SiteAsset,
} from "@routecraft/routecraft";
import { bootSite, FETCH, writeSite } from "./site/fixture";

let dir: string;
beforeAll(() => {
  dir = writeSite();
});

/** Wrap `site()` the way a plugin would, to show its traits travel with it. */
function wrappedSite(): Source<SiteAsset> {
  return site({ dir, cache: { immutable: ["assets/**"] } });
}

describe("site() beside the other doors", () => {
  let t: TestContext | undefined;
  afterEach(async () => {
    await t?.stop();
    t = undefined;
  });

  /**
   * @case Built-ins are not shadowed by a site at "/"
   * @preconditions a site at the root of the default mount
   * @expectedResult /health answers the built-in JSON, /openapi.json the document without the site route
   */
  test("leaves the built-ins to the http plugin", async () => {
    const bound = await bootSite({
      routes: [
        craft().id("web").from(site({ dir })),
        craft()
          .id("todos")
          .from(http({ path: "/api/todos" }))
          .transform(() => []),
      ],
    });
    t = bound.ctx;
    const health = await fetch(bound.url("/health"));
    expect(await health.json()).toEqual({ status: "ok" });
    const doc = (await (await fetch(bound.url("/openapi.json"))).json()) as {
      paths: Record<string, unknown>;
    };
    expect(Object.keys(doc.paths)).toEqual(["/api/todos"]);
  });

  /**
   * @case The ops mount wins over a site at "/"
   * @preconditions the ops plugin with introspection beside a site at "/"
   * @expectedResult /ops/routes is answered by ops and lists the site route tagged "site"
   */
  test("yields /ops to the ops mount and is listed with its tag", async () => {
    const bound = await bootSite({
      routes: craft().id("web").from(wrappedSite()),
      extra: { plugins: [opsPlugin({ tiers: { introspection: true } })] },
    });
    t = bound.ctx;
    const res = await fetch(bound.url("/ops/routes"), { headers: FETCH });
    expect(res.status).toBe(200);
    const listing = (await res.json()) as {
      items: Array<{ id: string; tags?: string[] }>;
    };
    const web = listing.items.find((route) => route.id === "web");
    expect(web?.tags).toContain("site");
  });

  /**
   * @case A site is the only source of its route
   * @preconditions site() beside direct() in one .from()
   * @expectedResult RC2001 at .from()
   */
  test("refuses another source in the same .from()", () => {
    expect(() => craft().id("web").from(site({ dir }), direct())).toThrow(
      expect.objectContaining({ rc: "RC2001" }),
    );
  });

  /**
   * @case A route-scope cache cannot sit on a site route
   * @preconditions .cache() staged before .from(site())
   * @expectedResult RC2001 at .from() naming the reason
   */
  test("refuses a route-scope cache", () => {
    expect(() => craft().id("web").cache().from(site({ dir }))).toThrow(
      /a cached copy loses the site answer/,
    );
  });

  /**
   * @case A site cannot batch
   * @preconditions .batch() before .from(site())
   * @expectedResult the route fails to start with RC5003
   */
  test("refuses .batch()", async () => {
    await expect(
      bootSite({
        routes: craft().id("web").batch().from(site({ dir })).to(noop()),
      }),
    ).rejects.toThrow(/cannot batch/);
  });
});

describe("site() and telemetry", () => {
  let t: TestContext | undefined;
  let dbPath: string;
  afterEach(async () => {
    await t?.stop();
    t = undefined;
  });

  async function serve(
    sqlite: Record<string, unknown>,
    provider?: BasicTracerProvider,
  ): Promise<void> {
    const folder = resolve(tmpdir(), `rc-site-tel-${randomUUID()}`);
    if (!existsSync(folder)) mkdirSync(folder, { recursive: true });
    dbPath = resolve(folder, "telemetry.db");
    const bound = await bootSite({
      routes: [
        craft().id("web").from(wrappedSite()),
        craft()
          .id("api")
          .from(http({ path: "/api/ping" }))
          .transform(() => "pong"),
      ],
      extra: {
        plugins: [
          telemetryPlugin({
            sqlite: { dbPath, eventFlushInterval: 20, ...sqlite },
            ...(provider !== undefined ? { tracerProvider: provider } : {}),
          }),
        ],
      },
    });
    t = bound.ctx;
    await fetch(bound.url("/app.js"));
    await fetch(bound.url("/style.css"));
    await fetch(bound.url("/api/ping"));
    await t.stop();
    t = undefined;
  }

  /**
   * @case Site exchanges stay out of the SQLite store by default, and spans still see them
   * @preconditions telemetry with its SQLite sink and an in-memory span exporter; two asset requests and one API request
   * @expectedResult the store holds only the API exchange; the exporter has an exchange span for the site route
   */
  test("leaves site exchanges out of the store by default", async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    await serve({}, provider);
    const reader = await openTelemetryReader({ dbPath });
    expect(reader.exchanges().items.map((e) => e.routeId)).toEqual(["api"]);
    reader.close();
    expect(
      exporter
        .getFinishedSpans()
        .some((span) => span.attributes["routecraft.route.id"] === "web"),
    ).toBe(true);
    rmSync(dbPath, { force: true });
  });

  /**
   * @case An explicit tags list records site exchanges again
   * @preconditions telemetry with exclude.tags []
   * @expectedResult the store holds the two site exchanges and the API exchange
   */
  test("records site exchanges with exclude.tags empty", async () => {
    await serve({ exclude: { tags: [] } });
    const reader = await openTelemetryReader({ dbPath });
    expect(
      reader
        .exchanges()
        .items.map((e) => e.routeId)
        .sort(),
    ).toEqual(["api", "web", "web"]);
    reader.close();
    rmSync(dbPath, { force: true });
  });
});
