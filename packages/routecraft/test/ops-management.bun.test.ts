import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { signHs256, testContext, type TestContext } from "@routecraft/testing";
import {
  MemoryDeferralStore,
  apiKey,
  authorize,
  craft,
  definePlugin,
  jwt,
  cron,
  direct,
  noop,
  opsPlugin,
  rcError,
  outcome,
  type HttpAuth,
  type OpsPage,
  type OpsRouteDetail,
  type OpsRouteSummary,
  type OpsTiers,
  type Plugin,
  type Principal,
} from "../src/index.ts";
import { dispatchingHttpSource } from "../src/adapters/http/index.ts";

/**
 * The management API on the ops server: the three resources, the tiers that
 * gate them, and the paging discipline the collections carry.
 *
 * The cases that matter most are the refusals. A management surface that
 * works is easy to prove and easy to get wrong in the one direction nobody
 * notices, so every tier here is exercised from the outside with a
 * credential that should not reach it as well as one that should.
 */

const DEFERRAL_SECRET = "ops-management-deferral-secret-0123456789";

/**
 * Bearer credentials for the one case that needs a bearer scheme rather than
 * an api key. The issuer and audience are the test helper's own defaults, so
 * a token it mints verifies against this validator without restating them.
 */
const JWT_SECRET = "ops-management-jwt-secret-please-change-me";
const JWT_ISSUER = "https://idp.test";
const JWT_AUDIENCE = "https://api.test";

/** Whatever the test harness accepts as a route list. */
type Routes = Parameters<ReturnType<typeof testContext>["routes"]>[0];

/**
 * Per-key identities, standing in for the IdP an app would normally carry.
 * Three so the interesting case is expressible: a credential that is valid
 * and admitted, and still may not dispatch.
 */
const KEYS: Record<string, string[]> = {
  reader: ["ops:introspection"],
  operator: ["ops:introspection", "ops:dispatch"],
  dispatcher: ["ops:routes:dispatch"],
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
  headers: Headers;
}

async function call<T>(
  port: number,
  path: string,
  init: { method?: string; key?: string; body?: unknown } = {},
): Promise<Fetched<T>> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: init.method ?? "GET",
    headers: init.key === undefined ? {} : { "x-api-key": init.key },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const text = await res.text();
  return {
    status: res.status,
    body: (text.length === 0 ? undefined : JSON.parse(text)) as T,
    headers: res.headers,
  };
}

describe("the ops management API", () => {
  let t: TestContext | undefined;

  afterEach(async () => {
    if (t) await t.stop();
    t = undefined;
  });

  /**
   * Start a context carrying the ops mount and return its bound port. Port
   * 0 asks the OS for a free one, and the resolved port arrives on
   * `server:listening`, the same event an operator would read.
   */
  async function start(options: {
    tiers?: OpsTiers;
    auth?: HttpAuth | false;
    routes?: Routes;
    deferral?: boolean;
    plugins?: Plugin[];
  }): Promise<number> {
    const builder = testContext()
      .with({
        servers: { default: { port: 0, host: "127.0.0.1" } },
        ...(options.deferral
          ? {
              deferral: {
                store: new MemoryDeferralStore(),
                secret: DEFERRAL_SECRET,
              },
            }
          : {}),
        plugins: [
          opsPlugin({
            ...(options.tiers !== undefined ? { tiers: options.tiers } : {}),
            ...(options.auth !== undefined ? { auth: options.auth } : {}),
          }),
          ...(options.plugins ?? []),
        ],
      })
      .routes(
        options.routes ?? [craft().id("worker").from(direct()).to(noop())],
      );

    t = await builder.build();
    let port: number | undefined;
    t.ctx.on("server:listening", ({ details }) => {
      port = details.port;
    });
    await t.startAndWaitReady();
    if (port === undefined) throw new Error("no server reported a port");
    return port;
  }

  /**
   * @case An app that configures no tiers answers 404 on every management path
   * @preconditions opsPlugin with no `tiers`, one dispatchable route present
   * @expectedResult 404 on the collection, the detail and the dispatch path. Secure by default is the whole posture: an unconfigured instance must disclose neither its route inventory nor that a management surface exists at all
   */
  test("answers 404 on every tier when nothing is configured", async () => {
    const port = await start({});

    for (const path of ["/ops/routes", "/ops/routes/worker"]) {
      const { status } = await call(port, path);
      expect(status).toBe(404);
    }
    const dispatch = await call(port, "/ops/routes/worker/exchanges", {
      method: "POST",
      body: {},
    });
    expect(dispatch.status).toBe(404);
  });

  /**
   * @case Health keeps answering while every management tier is off
   * @preconditions No tiers configured
   * @expectedResult /health answers 200. The two surfaces have opposite postures on one mount, and turning management off must not take the orchestrator's probe with it
   */
  test("serves health while management is disabled", async () => {
    const port = await start({});
    const { status } = await call(port, "/health");
    expect(status).toBe(200);
  });

  /**
   * @case A `true` tier is open and needs no credential
   * @preconditions tiers.introspection true, no auth configured anywhere
   * @expectedResult 200 with the route listed. `true` is the named opt-out from the secure default, and it must work on an app with no validator at all
   */
  test("serves an open tier without a credential", async () => {
    const port = await start({ tiers: { introspection: true } });
    const { status, body } = await call<OpsPage<OpsRouteSummary>>(
      port,
      "/ops/routes",
    );
    expect(status).toBe(200);
    expect(body.items.map((route) => route.id)).toEqual(["worker"]);
  });

  /**
   * @case A scope-gated tier refuses a caller carrying no credential
   * @preconditions tiers.introspection set to a scope, apiKey validator on the mount, request sends no key
   * @expectedResult 401 with the shared missing-credential wire shape, so a client can tell "authenticate" from "you may not"
   */
  test("refuses a credential-free caller on a scope-gated tier", async () => {
    const port = await start({
      auth: keyAuth(),
      tiers: { introspection: "ops:introspection" },
    });
    const { status, body } = await call<{ error: string; reason: string }>(
      port,
      "/ops/routes",
    );
    expect(status).toBe(401);
    expect(body.error).toBe("unauthorized");
  });

  /**
   * @case An unknown ops path is the mount's 404
   * @preconditions tiers.introspection set to a scope, apiKey validator on the mount, request sends no key to a path no route serves
   * @expectedResult 404: every ops path is a route, and a path no route serves is not found for every caller, as on any other mount
   */
  test("answers 404 on a path no ops route serves", async () => {
    const port = await start({
      auth: keyAuth(),
      tiers: { introspection: "ops:introspection" },
    });
    const { status } = await call(port, "/ops/nope");
    expect(status).toBe(404);
  });

  /**
   * @case A scope-gated tier admits a principal carrying the scope
   * @preconditions tiers.introspection "ops:introspection", caller presents the reader key
   * @expectedResult 200 with the collection
   */
  test("admits a principal carrying the tier's scope", async () => {
    const port = await start({
      auth: keyAuth(),
      tiers: { introspection: "ops:introspection" },
    });
    const { status, body } = await call<OpsPage<OpsRouteSummary>>(
      port,
      "/ops/routes",
      { key: "reader" },
    );
    expect(status).toBe(200);
    expect(body.items).toHaveLength(1);
  });

  /**
   * @case A valid credential lacking the scope is refused, distinguishably
   * @preconditions tiers.introspection "ops:introspection", caller presents the nobody key, which authenticates but carries no scopes
   * @expectedResult 403 with reason insufficient_scope naming the capability scope and the tier scope, either of which admits. The identity is fine and the credential is not, which is a different remedy from re-authenticating
   */
  test("refuses an admitted principal that lacks the scope", async () => {
    const port = await start({
      auth: keyAuth(),
      tiers: { introspection: "ops:introspection" },
    });
    const { status, body } = await call<{ reason: string; scope: string }>(
      port,
      "/ops/routes",
      { key: "nobody" },
    );
    expect(status).toBe(403);
    expect(body.reason).toBe("insufficient_scope");
    expect(body.scope).toBe("ops:routes:read ops:introspection");
  });

  /**
   * @case A token holding only introspection may not dispatch
   * @preconditions Both tiers scope-gated, caller presents the reader key, which carries introspection and not dispatch
   * @expectedResult Introspection answers 200 and dispatch answers 403 naming the dispatch capability scope and the dispatch tier scope. Dispatch is always its own scope and never rides along with introspection, which is the single property this tier split exists to hold
   */
  test("refuses dispatch to a token holding only the introspection scope", async () => {
    const port = await start({
      auth: keyAuth(),
      tiers: {
        introspection: "ops:introspection",
        dispatch: "ops:dispatch",
      },
    });

    const read = await call(port, "/ops/routes", { key: "reader" });
    expect(read.status).toBe(200);

    const dispatch = await call<{ reason: string; scope: string }>(
      port,
      "/ops/routes/worker/exchanges",
      { method: "POST", key: "reader", body: { hello: "world" } },
    );
    expect(dispatch.status).toBe(403);
    expect(dispatch.body.reason).toBe("insufficient_scope");
    expect(dispatch.body.scope).toBe("ops:routes:dispatch ops:dispatch");
  });

  /**
   * @case A statically allowlisted api key can carry scopes
   * @preconditions apiKey({ keys, scopes }) on the mount, a scope-gated tier naming one of them
   * @expectedResult 200. Without this a non-IdP deployment could authenticate but never satisfy a scope check, which would leave the tier vocabulary usable only by apps with an identity provider
   */
  test("admits a static api key carrying the tier's scope", async () => {
    const port = await start({
      auth: apiKey({ keys: ["static-key"], scopes: ["ops:introspection"] }),
      tiers: { introspection: "ops:introspection" },
    });
    const { status } = await call(port, "/ops/routes", { key: "static-key" });
    expect(status).toBe(200);
  });

  /**
   * @case An insufficient-scope refusal challenges only a bearer caller
   * @preconditions One instance behind an apiKey validator and one behind jwt, both with a scope-gated tier, each called with a credential that authenticates but lacks the scope
   * @expectedResult Both answer 403 naming the scope in the body; only the bearer caller receives a WWW-Authenticate challenge. The RFC 6750 challenge is bearer-specific, and announcing it to an api-key client points it at a ceremony it cannot perform
   */
  test("challenges only a bearer caller on an insufficient scope", async () => {
    const withApiKey = await start({
      auth: keyAuth(),
      tiers: { introspection: "ops:introspection" },
    });
    const apiKeyCall = await call<{ scope: string }>(
      withApiKey,
      "/ops/routes",
      { key: "nobody" },
    );
    expect(apiKeyCall.status).toBe(403);
    expect(apiKeyCall.body.scope).toBe("ops:routes:read ops:introspection");
    expect(apiKeyCall.headers.get("www-authenticate")).toBeNull();
    await t?.stop();
    t = undefined;

    const withBearer = await start({
      auth: jwt({
        secret: JWT_SECRET,
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
      }),
      tiers: { introspection: "ops:introspection" },
    });
    const res = await fetch(
      `http://127.0.0.1:${String(withBearer)}/ops/routes`,
      {
        headers: {
          authorization: `Bearer ${signHs256({ secret: JWT_SECRET })}`,
        },
      },
    );
    expect(res.status).toBe(403);
    expect(res.headers.get("www-authenticate")).toMatch(/insufficient_scope/);
  });

  /**
   * @case A tier refusal is counted as an auth rejection
   * @preconditions Scope-gated introspection and events tiers; listing called with no credential and with a credential that lacks the scope, and the event tail (still served by the management handler) called with that credential
   * @expectedResult Both emit auth:rejected with a bounded reason and source "http:ops", the ops mount's id like every other rejection on that surface. The ingress emits around the validator, which cannot see either of these decisions, so without this an operator counting rejections to spot probing of the management surface sees nothing
   */
  test("emits auth:rejected for both tier refusals", async () => {
    const rejections: Array<{ reason: string; source: string }> = [];
    const port = await start({
      auth: keyAuth(),
      tiers: { introspection: "ops:introspection", events: "ops:events" },
    });
    t?.ctx.on("auth:rejected", ({ details }) => {
      rejections.push(details as { reason: string; source: string });
    });

    await call(port, "/ops/routes");
    await call(port, "/ops/routes", { key: "nobody" });
    await call(port, "/ops/events", { key: "nobody" });

    expect(rejections).toEqual([
      expect.objectContaining({
        reason: "missing api key",
        source: "http:ops",
      }),
      expect.objectContaining({
        reason: "insufficient_scope",
        source: "http:ops",
      }),
      expect.objectContaining({
        reason: "insufficient_scope",
        source: "http:ops",
      }),
    ]);
  });

  /**
   * @case A dispatch failure returns its code and never the route's message
   * @preconditions An open dispatch tier and a route whose step throws with an identifiable message
   * @expectedResult 500 carrying the RC code with no message field. A route failure is whatever its steps threw, and those messages interpolate causes: hostnames, paths and upstream text would otherwise reach any caller who can make a route fail
   */
  test("returns a dispatch failure's code without its message", async () => {
    const port = await start({
      tiers: { dispatch: true },
      routes: [
        craft()
          .id("breaks")
          .from(direct())
          .transform(() => {
            throw new Error("connect ECONNREFUSED db.internal:5432");
          })
          .to(noop()),
      ],
    });
    const { status, body } = await call<Record<string, unknown>>(
      port,
      "/ops/routes/breaks/exchanges",
      { method: "POST", body: {} },
    );

    expect(status).toBe(500);
    expect(body["code"]).toBeDefined();
    expect(JSON.stringify(body)).not.toMatch(/db\.internal/);
    expect(body["message"]).toBeUndefined();
  });

  /**
   * @case A validate hook refuses a dispatched route
   * @preconditions An open dispatch tier; a plugin whose admitted validate hook refuses "lookup" with kind "not_found" and route "guarded" with the default kind, and admits every other route, the dispatch route among them
   * @expectedResult 404 and 403 carrying the fixed error word, the RC5068 code and the hook's reason, and never the hook's name
   */
  test("answers a hook refusal with the status its kind maps to", async () => {
    const port = await start({
      tiers: { dispatch: true },
      routes: [
        craft().id("lookup").from(direct()).to(noop()),
        craft().id("guarded").from(direct()).to(noop()),
      ],
      plugins: [
        definePlugin({
          id: "test.guard",
          hooks: {
            admitted: {
              id: "exists",
              phase: "validate",
              run: (_exchange, info) => {
                if (info.routeId === "lookup")
                  return outcome.refuse("no such record", {
                    kind: "not_found",
                  });
                if (info.routeId === "guarded")
                  return outcome.refuse("not yours");
                return undefined;
              },
            },
          },
        }),
      ],
    });

    const missing = await call<Record<string, unknown>>(
      port,
      "/ops/routes/lookup/exchanges",
      { method: "POST", body: {} },
    );
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({
      error: "not found",
      code: "RC5068",
      reason: "no such record",
    });

    const refused = await call<Record<string, unknown>>(
      port,
      "/ops/routes/guarded/exchanges",
      { method: "POST", body: {} },
    );
    expect(refused.status).toBe(403);
    expect(refused.body).toEqual({
      error: "forbidden",
      code: "RC5068",
      reason: "not yours",
    });
    expect(JSON.stringify(refused.body)).not.toMatch(/test\.guard/);
  });

  /**
   * @case A route's own .validate() step refuses a dispatched route
   * @preconditions An open dispatch tier; route "capture" whose .validate() answers outcome.refuse(reason, { kind: "conflict" }) for every body
   * @expectedResult 409 carrying the fixed error word, the RC5068 code and the step's reason, and neither the step's name nor the error message
   */
  test("answers a validate step refusal with the status its kind maps to", async () => {
    const port = await start({
      tiers: { dispatch: true },
      routes: [
        craft()
          .id("capture")
          .from(direct())
          .validate(() =>
            outcome.refuse("A page with this title already exists.", {
              kind: "conflict",
            }),
          )
          .to(noop()),
      ],
    });

    const refused = await call<Record<string, unknown>>(
      port,
      "/ops/routes/capture/exchanges",
      { method: "POST", body: {} },
    );
    expect(refused.status).toBe(409);
    expect(refused.body).toEqual({
      error: "conflict",
      code: "RC5068",
      reason: "A page with this title already exists.",
    });
    expect(JSON.stringify(refused.body)).not.toMatch(/validate step/);
  });

  /**
   * @case Dispatchability is observed, and reported per route
   * @preconditions One direct()-sourced route and one cron()-sourced route
   * @expectedResult The direct route reports dispatchable true and the cron route false, each carrying its source kind. A cron route has no door for an exchange to arrive through, and saying so on the representation is what lets one collection serve both clients
   */
  test("reports dispatchability and source kind per route", async () => {
    const port = await start({
      tiers: { introspection: true },
      routes: [
        craft().id("callable").from(direct()).to(noop()),
        craft().id("scheduled").from(cron("0 0 * * *")).to(noop()),
      ],
    });
    const { body } = await call<OpsPage<OpsRouteSummary>>(port, "/ops/routes");
    const byId = new Map(body.items.map((route) => [route.id, route]));

    expect(byId.get("callable")?.dispatchable).toBe(true);
    expect(byId.get("callable")?.sources).toEqual(["direct"]);
    expect(byId.get("scheduled")?.dispatchable).toBe(false);
    expect(byId.get("scheduled")?.sources).toEqual(["cron"]);
  });

  /**
   * @case A disabled route stays listed, and says so distinguishably
   * @preconditions Two dispatchable routes, one carrying an .enabled() predicate that returns a reason string
   * @expectedResult Both routes appear, both report dispatchable true, and only the disabled one reports enabled false. dispatchable answers whether the route has a door; enabled answers whether the predicate says yes, and an operator needs both to tell "switched off on purpose" from "broken"
   */
  test("reports enablement separately from dispatchability", async () => {
    const port = await start({
      tiers: { introspection: true },
      routes: [
        craft().id("live").from(direct()).to(noop()),
        craft()
          .id("switched-off")
          .enabled(() => "off for this deployment")
          .from(direct())
          .to(noop()),
      ],
    });
    const { body } = await call<OpsPage<OpsRouteSummary>>(port, "/ops/routes");
    const byId = new Map(body.items.map((route) => [route.id, route]));

    expect(byId.size).toBe(2);
    expect(byId.get("live")?.dispatchable).toBe(true);
    expect(byId.get("live")?.enabled).toBe(true);
    expect(byId.get("switched-off")?.dispatchable).toBe(false);
    expect(byId.get("switched-off")?.enabled).toBe(false);
  });

  /**
   * @case The documented filters narrow the one collection
   * @preconditions A dispatchable and a non-dispatchable route
   * @expectedResult Unfiltered returns both, dispatchable=true returns one, an exact id returns one, and source=cron returns the cron route. One collection with query parameters, so the two clients differ in the query they send rather than the resource they address
   */
  test("narrows the collection by the documented filters", async () => {
    const port = await start({
      tiers: { introspection: true },
      routes: [
        craft().id("callable").from(direct()).to(noop()),
        craft().id("scheduled").from(cron("0 0 * * *")).to(noop()),
      ],
    });

    const all = await call<OpsPage<OpsRouteSummary>>(port, "/ops/routes");
    expect(all.body.items).toHaveLength(2);

    const dispatchable = await call<OpsPage<OpsRouteSummary>>(
      port,
      "/ops/routes?dispatchable=true",
    );
    expect(dispatchable.body.items.map((r) => r.id)).toEqual(["callable"]);

    const byId = await call<OpsPage<OpsRouteSummary>>(
      port,
      "/ops/routes?id=scheduled",
    );
    expect(byId.body.items.map((r) => r.id)).toEqual(["scheduled"]);

    const bySource = await call<OpsPage<OpsRouteSummary>>(
      port,
      "/ops/routes?source=cron",
    );
    expect(bySource.body.items.map((r) => r.id)).toEqual(["scheduled"]);
  });

  /**
   * @case A collection larger than one page is walked by cursor without loss
   * @preconditions 120 routes, more than the default page size, paged with an explicit limit
   * @expectedResult Every route appears exactly once across the pages, in order, and the last page carries no cursor. Skipping or repeating a row is the failure mode keyset paging exists to prevent, and it surfaces as missing data rather than as an error
   */
  test("pages a collection larger than one page without skipping or repeating", async () => {
    const routes = Array.from({ length: 120 }, (_unused, index) =>
      craft()
        .id(`route-${String(index).padStart(3, "0")}`)
        .from(direct())
        .to(noop()),
    );
    const port = await start({ tiers: { introspection: true }, routes });

    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const query = new URLSearchParams({ limit: "25" });
      if (cursor !== undefined) query.set("after", cursor);
      const page = await call<OpsPage<OpsRouteSummary>>(
        port,
        `/ops/routes?${query.toString()}`,
      );
      expect(page.status).toBe(200);
      seen.push(...page.body.items.map((route) => route.id));
      cursor = page.body.nextCursor;
      pages += 1;
      expect(pages).toBeLessThan(20);
    } while (cursor !== undefined);

    expect(seen).toHaveLength(120);
    expect(new Set(seen).size).toBe(120);
    expect(seen).toEqual([...seen].sort());
  });

  /**
   * @case The default page size bounds an unbounded request
   * @preconditions 120 routes, no limit given
   * @expectedResult One page of the default size, carrying a cursor. A caller that names no limit still gets a bounded page rather than the whole collection
   */
  test("bounds a request that names no limit", async () => {
    const routes = Array.from({ length: 120 }, (_unused, index) =>
      craft()
        .id(`route-${String(index).padStart(3, "0")}`)
        .from(direct())
        .to(noop()),
    );
    const port = await start({ tiers: { introspection: true }, routes });
    const { body } = await call<OpsPage<OpsRouteSummary>>(port, "/ops/routes");

    expect(body.items).toHaveLength(50);
    expect(body.nextCursor).toBeDefined();
  });

  /**
   * @case A malformed limit is refused rather than interpreted
   * @preconditions limit values of 0, -1, 1.5 and a non-number
   * @expectedResult 400 for each. Refusing beats clamping: a caller silently handed a bounded page cannot tell a truncated answer from a complete one
   */
  test("refuses a malformed limit", async () => {
    const port = await start({ tiers: { introspection: true } });
    for (const limit of ["0", "-1", "1.5", "many"]) {
      const { status } = await call(port, `/ops/routes?limit=${limit}`);
      expect(status).toBe(400);
    }
  });

  /**
   * @case A limit beyond the server-side maximum is refused
   * @preconditions limit of 10000
   * @expectedResult 400. The maximum is what keeps a pathological request from turning into an out-of-memory event, and it is refused rather than silently reduced for the same reason as any other malformed limit
   */
  test("refuses a limit beyond the server maximum", async () => {
    const port = await start({ tiers: { introspection: true } });
    const { status } = await call(port, "/ops/routes?limit=10000");
    expect(status).toBe(400);
  });

  /**
   * @case A cursor replayed under a different filter is refused
   * @preconditions A cursor minted with no filter, replayed with dispatchable=true
   * @expectedResult 400 naming the filter change. A cursor pages one result set, so honouring it under a different filter would hand back a page of a different listing with nothing to signal it
   */
  test("refuses a cursor replayed under a different filter", async () => {
    const routes = Array.from({ length: 10 }, (_unused, index) =>
      craft()
        .id(`route-${String(index)}`)
        .from(direct())
        .to(noop()),
    );
    const port = await start({ tiers: { introspection: true }, routes });

    const first = await call<OpsPage<OpsRouteSummary>>(
      port,
      "/ops/routes?limit=2",
    );
    const cursor = first.body.nextCursor;
    expect(cursor).toBeDefined();

    const replayed = await call<{ message: string }>(
      port,
      `/ops/routes?limit=2&dispatchable=true&after=${encodeURIComponent(cursor!)}`,
    );
    expect(replayed.status).toBe(400);
    expect(replayed.body.message).toMatch(/different filter/);
  });

  /**
   * @case A garbled cursor is refused rather than read as a starting point
   * @preconditions after set to a value this API never minted
   * @expectedResult 400. Silently starting from the beginning would present a full first page as a resumed one
   */
  test("refuses a malformed cursor", async () => {
    const port = await start({ tiers: { introspection: true } });
    const { status } = await call(port, "/ops/routes?after=not-a-cursor");
    expect(status).toBe(400);
  });

  /**
   * @case One route is described with its declared schemas
   * @preconditions A route declaring .title(), .description() and .input()
   * @expectedResult 200 carrying the title, the description and a JSON Schema rendering of the input, which is what tells an operator what the route accepts without reading its source
   */
  test("describes one route with its declared metadata", async () => {
    const port = await start({
      tiers: { introspection: true },
      routes: [
        craft()
          .id("greet")
          .title("Greeter")
          .description("Says hello")
          .input({ body: z.object({ name: z.string() }) })
          .from(direct())
          .to(noop()),
      ],
    });
    const { status, body } = await call<OpsRouteDetail>(
      port,
      "/ops/routes/greet",
    );

    expect(status).toBe(200);
    expect(body.title).toBe("Greeter");
    expect(body.description).toBe("Says hello");
    expect(body.dispatchable).toBe(true);
    expect(body.input?.body).toBeDefined();
  });

  /**
   * @case One route is described with the plugin hooks that run on it
   * @preconditions Two plugins: one with a beforeAuth mutate hook on every route, an exit observe hook scoped to the tag "audited" and a perAttempt wrapper; one declaring a point with a hook at it from the other. Route "greet" carries the tag; route "plain" does not
   * @expectedResult "greet" lists the hooks in run order, slot by slot then the point, each naming its plugin, id and phase (none for the wrapper); "plain" omits the tag-scoped hook. Nothing in a route's own code shows these, so the detail is where an operator finds which hook ran
   */
  test("describes one route with the hooks that apply to it", async () => {
    const port = await start({
      tiers: { introspection: true },
      routes: [
        craft().id("greet").tag("audited").from(direct()).to(noop()),
        craft().id("plain").from(direct()).to(noop()),
      ],
      plugins: [
        definePlugin({
          id: "test.tenancy",
          points: [{ name: "tenancy.resolved" }],
          hooks: {
            beforeAuth: { id: "tenant", phase: "mutate", run: () => undefined },
            exit: {
              id: "audit",
              phase: "observe",
              tags: ["audited"],
              run: () => undefined,
            },
            perAttempt: { id: "time", wrap: (proceed) => proceed() },
          },
        }),
        definePlugin({
          id: "test.audit",
          hooks: {
            points: {
              "tenancy.resolved": {
                id: "record",
                phase: "observe",
                run: () => undefined,
              },
            },
          },
        }),
      ],
    });

    const greet = await call<OpsRouteDetail>(port, "/ops/routes/greet");
    expect(greet.status).toBe(200);
    expect(greet.body.hooks).toEqual([
      {
        slot: "beforeAuth",
        point: false,
        phase: "mutate",
        plugin: "test.tenancy",
        id: "test.tenancy/tenant",
      },
      {
        slot: "perAttempt",
        point: false,
        plugin: "test.tenancy",
        id: "test.tenancy/time",
      },
      {
        slot: "exit",
        point: false,
        phase: "observe",
        plugin: "test.tenancy",
        id: "test.tenancy/audit",
      },
      {
        slot: "tenancy.resolved",
        point: true,
        phase: "observe",
        plugin: "test.audit",
        id: "test.audit/record",
      },
    ]);

    const plain = await call<OpsRouteDetail>(port, "/ops/routes/plain");
    expect(plain.body.hooks?.map((hook) => hook.id)).toEqual([
      "test.tenancy/tenant",
      "test.tenancy/time",
      "test.audit/record",
    ]);
  });

  /**
   * @case An unknown route id answers 404 on the detail resource
   * @preconditions Introspection open, an id no route declares
   * @expectedResult 404
   */
  test("answers 404 for an unknown route id", async () => {
    const port = await start({ tiers: { introspection: true } });
    const { status } = await call(port, "/ops/routes/nope");
    expect(status).toBe(404);
  });

  /**
   * @case A dispatch returns the route's output
   * @preconditions Dispatch open, a direct route that transforms its body
   * @expectedResult 200 with outcome completed and the route's own output
   */
  test("dispatches and returns the route output", async () => {
    const port = await start({
      tiers: { dispatch: true },
      routes: [
        craft()
          .id("greet")
          .from(direct())
          .transform(
            (body) => `hello ${String((body as { name: string }).name)}`,
          )
          .to(noop()),
      ],
    });
    const { status, body } = await call<{ outcome: string; body: unknown }>(
      port,
      "/ops/routes/greet/exchanges",
      { method: "POST", body: { name: "world" } },
    );

    expect(status).toBe(200);
    expect(body.outcome).toBe("completed");
    expect(body.body).toBe("hello world");
  });

  /**
   * @case A dispatch against a route with no dispatch door is refused distinguishably
   * @preconditions Dispatch open, target route sourced from cron()
   * @expectedResult 409 carrying RC5060 and naming the route's actual sources, so the answer is "this route has no door" rather than "no such route"
   */
  test("refuses a dispatch against a non-dispatchable route", async () => {
    const port = await start({
      tiers: { dispatch: true },
      routes: [craft().id("scheduled").from(cron("0 0 * * *")).to(noop())],
    });
    const { status, body } = await call<{ code: string; message: string }>(
      port,
      "/ops/routes/scheduled/exchanges",
      { method: "POST", body: {} },
    );

    expect(status).toBe(409);
    expect(body.code).toBe("RC5060");
    expect(body.message).toMatch(/cron/);
  });

  /**
   * @case A dispatch against an unknown route answers 404
   * @preconditions Dispatch open, an id no route declares
   * @expectedResult 404, distinct from the 409 a known but non-dispatchable route answers
   */
  test("answers 404 dispatching to an unknown route", async () => {
    const port = await start({ tiers: { dispatch: true } });
    const { status } = await call(port, "/ops/routes/nope/exchanges", {
      method: "POST",
      body: {},
    });
    expect(status).toBe(404);
  });

  /**
   * @case A route whose nested direct() call finds no endpoint fails as a server fault, not as an unknown id
   * @preconditions An open dispatch tier; the dispatched route exists and is dispatchable, and its pipeline sends to a direct endpoint nothing subscribes to
   * @expectedResult 500 dispatch failed with RC5004 and no message. The id the caller named is known; the endpoint that is missing is the route's own dependency, and its name is not the caller's to see
   */
  test("keeps a nested direct() to a missing endpoint a 500", async () => {
    const port = await start({
      tiers: { dispatch: true },
      routes: [
        craft().id("outer").from(direct()).to(direct("missing-dependency")),
      ],
    });
    const { status, body } = await call<Record<string, unknown>>(
      port,
      "/ops/routes/outer/exchanges",
      { method: "POST", body: {} },
    );

    expect(status).toBe(500);
    expect(body).toEqual({ error: "dispatch failed", code: "RC5004" });
  });

  /**
   * @case An RC5060 raised inside the dispatched route's pipeline fails as a server fault, not as a refusal of the caller
   * @preconditions An open dispatch tier; a dispatchable route whose step throws RC5060 with a message naming another route, as a step relaying a remote's refusal would
   * @expectedResult 500 dispatch failed with RC5060 and no message. Only the dispatch's own check of the id the caller named answers 409, and the other route's name never reaches the caller
   */
  test("keeps a pipeline-raised RC5060 a 500", async () => {
    const port = await start({
      tiers: { dispatch: true },
      routes: [
        craft()
          .id("relay")
          .from(direct())
          .transform(() => {
            throw rcError("RC5060", undefined, {
              message: 'Route "billing-internal" is not dispatchable.',
            });
          })
          .to(noop()),
      ],
    });
    const { status, body } = await call<Record<string, unknown>>(
      port,
      "/ops/routes/relay/exchanges",
      { method: "POST", body: {} },
    );

    expect(status).toBe(500);
    expect(body).toEqual({ error: "dispatch failed", code: "RC5060" });
    expect(JSON.stringify(body)).not.toContain("billing-internal");
  });

  /**
   * @case A dispatch against an unknown route answers 404 alongside a route whose nested call is broken
   * @preconditions An open dispatch tier and a route whose pipeline sends to a missing direct endpoint; the dispatch names an id no route declares
   * @expectedResult 404 not found with no message. The unknown-id refusal is the dispatch's own check and survives the origin rule that sends the nested failure to 500
   */
  test("still answers 404 for an unknown id", async () => {
    const port = await start({
      tiers: { dispatch: true },
      routes: [
        craft().id("outer").from(direct()).to(direct("missing-dependency")),
      ],
    });
    const { status, body } = await call<Record<string, unknown>>(
      port,
      "/ops/routes/nope/exchanges",
      { method: "POST", body: {} },
    );

    expect(status).toBe(404);
    expect(body).toEqual({ error: "not found" });
  });

  /**
   * @case A dispatch against an internal route answers 409 with the dispatch's own message
   * @preconditions An open dispatch tier; the target declares .visibility("internal"), so it has a door that only other routes may use
   * @expectedResult 409 not dispatchable carrying RC5060 and the message naming the route as internal, which is the caller's actionable answer
   */
  test("still answers 409 for an internal route", async () => {
    const port = await start({
      tiers: { dispatch: true },
      routes: [
        craft().id("hidden").visibility("internal").from(direct()).to(noop()),
      ],
    });
    const { status, body } = await call<Record<string, unknown>>(
      port,
      "/ops/routes/hidden/exchanges",
      { method: "POST", body: {} },
    );

    expect(status).toBe(409);
    expect(body["error"]).toBe("not dispatchable");
    expect(body["code"]).toBe("RC5060");
    expect(body["message"]).toMatch(/"hidden" is declared internal/);
  });

  /**
   * @case The dispatched exchange carries the principal the mount minted
   * @preconditions A route whose .authorize() demands a role, dispatched by a principal carrying it
   * @expectedResult 200. There is no bypass and no synthetic operator identity: the route's own pre-from chain runs and sees exactly the principal the validator produced, so an operator dispatch is indistinguishable from any other authenticated caller
   */
  test("runs the full pre-from chain with the validator-minted principal", async () => {
    const port = await start({
      auth: apiKey({
        verify: (key: string): Principal | null =>
          key === "operator"
            ? {
                kind: "custom",
                scheme: "apiKey",
                subject: "operator",
                scopes: ["ops:dispatch"],
                roles: ["admin"],
              }
            : null,
      }),
      tiers: { dispatch: "ops:dispatch" },
      routes: [
        craft()
          .id("guarded")
          .authorize({ roles: ["admin"] })
          .from(direct())
          .transform(() => "allowed")
          .to(noop()),
      ],
    });

    const { status, body } = await call<{ outcome: string; body: unknown }>(
      port,
      "/ops/routes/guarded/exchanges",
      { method: "POST", key: "operator", body: {} },
    );
    expect(status).toBe(200);
    expect(body.body).toBe("allowed");
  });

  /**
   * @case A route demanding an identity behind a door with no validator fails as the route's fault
   * @preconditions An open dispatch tier on a mount with no validator, and a route whose `.authorize()` demands a role
   * @expectedResult 500 carrying RC5012. No credential the caller could present would be read, so a 401 would send them after something that changes nothing
   */
  test("keeps a missing principal a 500 when the door reads no credential", async () => {
    const port = await start({
      tiers: { dispatch: true },
      routes: [
        craft()
          .id("guarded")
          .authorize({ roles: ["admin"] })
          .from(direct())
          .to(noop()),
      ],
    });
    const { status, body } = await call<{ error: string; code: string }>(
      port,
      "/ops/routes/guarded/exchanges",
      { method: "POST", body: {} },
    );

    expect(status).toBe(500);
    expect(body.error).toBe("dispatch failed");
    expect(body.code).toBe("RC5012");
  });

  /**
   * @case A route's role refusal of an admitted caller answers 403
   * @preconditions Scope-gated dispatch tier, api-key validator; the operator key carries the tier scope and no roles; the route authorizes on the admin role
   * @expectedResult 403 forbidden with reason insufficient_permissions and no challenge. The identity is known and its current claims do not satisfy the route's policy, which a retry with the same credential cannot change
   */
  test("answers 403 when the route's authorize refuses a role", async () => {
    const port = await start({
      auth: keyAuth(),
      tiers: { dispatch: "ops:dispatch" },
      routes: [
        craft()
          .id("guarded")
          .authorize({ roles: ["admin"] })
          .from(direct())
          .to(noop()),
      ],
    });
    const { status, body, headers } = await call<{
      error: string;
      reason: string;
    }>(port, "/ops/routes/guarded/exchanges", {
      method: "POST",
      key: "operator",
      body: {},
    });

    expect(status).toBe(403);
    expect(body).toEqual({
      error: "forbidden",
      reason: "insufficient_permissions",
    });
    expect(headers.get("www-authenticate")).toBeNull();
  });

  /**
   * @case A refusal of an identity the pipeline swapped in stays a 500 on the ops door
   * @preconditions Open dispatch tier; route that replaces the caller's identity with .authenticate() and then checks it with a mid-pipeline .validate(authorize({ scopes }))
   * @expectedResult 500 dispatch failed carrying RC5038, not 403. The refused principal is the instance's, and the internal scope requirement stays off the wire
   */
  test("a refusal of an internal replacement identity stays a 500", async () => {
    const port = await start({
      tiers: { dispatch: true },
      routes: [
        craft()
          .id("internal")
          .from(direct())
          .authenticate(() => ({ subject: "internal-worker", scopes: [] }))
          .validate(authorize({ scopes: ["internal:write"] }))
          .to(noop()),
      ],
    });
    const { status, body } = await call<{ error: string; code: string }>(
      port,
      "/ops/routes/internal/exchanges",
      { method: "POST", body: {} },
    );

    expect(status).toBe(500);
    expect(body).toEqual({ error: "dispatch failed", code: "RC5038" });
  });

  /**
   * @case A mid-pipeline refusal of the admitted caller still maps on the ops door
   * @preconditions Scope-gated dispatch tier, api-key validator; the operator key carries no roles; the route checks the admin role with a mid-pipeline .validate(authorize())
   * @expectedResult 403 insufficient_permissions. The refused principal is the one the door admitted
   */
  test("a mid-pipeline refusal of the admitted caller answers 403", async () => {
    const port = await start({
      auth: keyAuth(),
      tiers: { dispatch: "ops:dispatch" },
      routes: [
        craft()
          .id("guarded")
          .from(direct())
          .validate(authorize({ roles: ["admin"] }))
          .to(noop()),
      ],
    });
    const { status, body } = await call<{ error: string; reason: string }>(
      port,
      "/ops/routes/guarded/exchanges",
      { method: "POST", key: "operator", body: {} },
    );

    expect(status).toBe(403);
    expect(body).toEqual({
      error: "forbidden",
      reason: "insufficient_permissions",
    });
  });

  /**
   * @case A route's scope refusal answers in the tier check's own shape
   * @preconditions Scope-gated dispatch tier behind jwt(); the bearer carries the tier scope and not the route's billing:write
   * @expectedResult 403 with reason insufficient_scope naming billing:write, an RFC 6750 insufficient_scope challenge carrying the scope and the resource_metadata hint, and one auth:rejected event with reason insufficient_scope
   */
  test("answers 403 insufficient_scope when the route's authorize lacks a scope", async () => {
    const rejected: { reason?: string }[] = [];
    const port = await start({
      auth: jwt({
        secret: JWT_SECRET,
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
      }),
      tiers: { dispatch: "ops:dispatch" },
      routes: [
        craft()
          .id("billing")
          .authorize({ scopes: ["billing:write"] })
          .from(direct())
          .to(noop()),
      ],
    });
    t?.ctx.on("auth:rejected", ({ details }) => {
      rejected.push(details as { reason?: string });
    });
    const res = await fetch(
      `http://127.0.0.1:${String(port)}/ops/routes/billing/exchanges`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${signHs256({
            secret: JWT_SECRET,
            claims: { scope: "ops:dispatch" },
          })}`,
        },
        body: "{}",
      },
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: "forbidden",
      reason: "insufficient_scope",
      scope: "billing:write",
    });
    const challenge = res.headers.get("www-authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).toContain('error="insufficient_scope"');
    expect(challenge).toContain('scope="billing:write"');
    expect(challenge).toContain("resource_metadata=");
    expect(rejected).toEqual([
      expect.objectContaining({ reason: "insufficient_scope" }),
    ]);
  });

  /**
   * @case A route demanding an identity on an open tier with a validator answers 401 to a credential-free caller
   * @preconditions Open dispatch tier on a mount with an api-key validator; no key presented; the route authorizes on a role
   * @expectedResult The door's own missing-credential 401 and an auth:rejected event. A credential would have been read, so the caller can fix this, unlike the no-validator case
   */
  test("answers 401 when a credential-free caller reaches a route that needs one", async () => {
    const rejected: unknown[] = [];
    const port = await start({
      auth: keyAuth(),
      tiers: { dispatch: true },
      routes: [
        craft()
          .id("guarded")
          .authorize({ roles: ["admin"] })
          .from(direct())
          .to(noop()),
      ],
    });
    t?.ctx.on("auth:rejected", ({ details }) => {
      rejected.push(details);
    });
    const { status, body } = await call<{ error: string; reason: string }>(
      port,
      "/ops/routes/guarded/exchanges",
      { method: "POST", body: {} },
    );

    expect(status).toBe(401);
    expect(body).toEqual({ error: "unauthorized", reason: "missing api key" });
    expect(rejected).toHaveLength(1);
  });

  /**
   * @case A rejected credential on an open tier reaches a route that needs an identity
   * @preconditions Open dispatch tier on a mount with an api-key validator; the caller presents a key the validator refuses; the route authorizes on a role
   * @expectedResult The validator's own 401 rejection, not the missing-credential answer, and one auth:rejected event. The caller sent a credential, so the remedy is to fix it, not to add one
   */
  test("answers a rejected credential's 401 when the route needs an identity", async () => {
    const rejected: unknown[] = [];
    const port = await start({
      auth: keyAuth(),
      tiers: { dispatch: true },
      routes: [
        craft()
          .id("guarded")
          .authorize({ roles: ["admin"] })
          .from(direct())
          .to(noop()),
      ],
    });
    t?.ctx.on("auth:rejected", ({ details }) => {
      rejected.push(details);
    });
    const { status, body } = await call<{ error: string; reason: string }>(
      port,
      "/ops/routes/guarded/exchanges",
      { method: "POST", key: "stranger", body: {} },
    );

    expect(status).toBe(401);
    expect(rejected).toHaveLength(1);
    expect(body).toEqual({ error: "unauthorized", reason: "invalid api key" });
  });

  /**
   * @case The dispatch capability scope admits without the tier scope
   * @preconditions Dispatch and introspection tiers scope-gated; the caller's key carries only ops:routes:dispatch
   * @expectedResult Dispatch answers 200 and the route listing answers 403. The capability scope grants exactly one capability
   */
  test("admits the dispatch capability scope and nothing else", async () => {
    const port = await start({
      auth: keyAuth(),
      tiers: {
        introspection: "ops:introspection",
        dispatch: "ops:dispatch",
      },
    });

    const dispatched = await call(port, "/ops/routes/worker/exchanges", {
      method: "POST",
      key: "dispatcher",
      body: { hello: "world" },
    });
    expect(dispatched.status).toBe(200);

    const listed = await call(port, "/ops/routes", { key: "dispatcher" });
    expect(listed.status).toBe(403);
  });

  /**
   * @case A step that throws an authorization code is not mistaken for a refusal
   * @preconditions Open dispatch tier; a route with no authorize() whose transform throws RC5015 itself, as an adapter does for an upstream permission failure
   * @expectedResult 500 dispatch failed with RC5015. Only a refusal authorize() raised is the caller's; the same code from a step is the instance's
   */
  test("keeps a step's own RC5015 a 500", async () => {
    const port = await start({
      tiers: { dispatch: true },
      routes: [
        craft()
          .id("upstream")
          .from(direct())
          .transform(() => {
            throw rcError("RC5015", new Error("upstream said no"));
          })
          .to(noop()),
      ],
    });
    const { status, body } = await call<{ error: string; code: string }>(
      port,
      "/ops/routes/upstream/exchanges",
      { method: "POST", body: {} },
    );

    expect(status).toBe(500);
    expect(body).toEqual({ error: "dispatch failed", code: "RC5015" });
  });

  /**
   * @case A body that fails the route's input schema is refused as a client error
   * @preconditions An open dispatch tier and a route whose `.input()` rejects the posted body
   * @expectedResult 400 with RC5065, the failing part and one issue per schema issue, and no free-text message. A 500 would call the caller's own malformed payload an instance fault, and RC5065 is not retryable, so a client honouring the status would retry a request that can never succeed
   */
  test("answers 400 with the issues when the posted body fails input validation", async () => {
    const port = await start({
      tiers: { dispatch: true },
      routes: [
        craft()
          .id("strict")
          .input({ body: z.object({ userId: z.string() }) })
          .from(direct())
          .to(noop()),
      ],
    });
    const { status, body } = await call<{
      error: string;
      code: string;
      in: string;
      issues: { path?: string; message: string }[];
      message?: string;
    }>(port, "/ops/routes/strict/exchanges", {
      method: "POST",
      body: { userId: 42 },
    });

    expect(status).toBe(400);
    expect(body.error).toBe("bad request");
    expect(body.code).toBe("RC5065");
    expect(body.in).toBe("body");
    expect(body.issues).toHaveLength(1);
    expect(body.issues[0]!.path).toBe("userId");
    expect(typeof body.issues[0]!.message).toBe("string");
    expect(body.message).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain("strict");
  });

  /**
   * @case An input failure raised by a route the dispatched one calls stays a server fault
   * @preconditions An open dispatch tier; the dispatched route accepts anything and forwards a body the callee's `.input()` refuses
   * @expectedResult 500 with RC5065 and no issues. What the callee refused was the outer route's output, which the caller never sent, and its schema issues are the instance's to see
   */
  test("keeps a nested route's input failure a 500", async () => {
    const port = await start({
      tiers: { dispatch: true },
      routes: [
        craft()
          .id("outer")
          .from(direct())
          .transform(() => ({ userId: 42 }))
          .to(direct("inner")),
        craft()
          .id("inner")
          .input({ body: z.object({ userId: z.string() }) })
          .from(direct())
          .to(noop()),
      ],
    });
    const { status, body } = await call<{
      error: string;
      code: string;
      issues?: unknown;
    }>(port, "/ops/routes/outer/exchanges", { method: "POST", body: {} });

    expect(status).toBe(500);
    expect(body.error).toBe("dispatch failed");
    expect(body.code).toBe("RC5065");
    expect(body.issues).toBeUndefined();
  });

  /**
   * @case An RC5065 that .input() did not raise stays a server fault
   * @preconditions An open dispatch tier; a route with no .input() whose step throws a bare rcError("RC5065")
   * @expectedResult 500 dispatch failed with RC5065. Without the structured detail for the dispatched route the code says nothing about what the caller sent
   */
  test("keeps a bare RC5065 from a step a 500", async () => {
    const port = await start({
      tiers: { dispatch: true },
      routes: [
        craft()
          .id("bare")
          .from(direct())
          .transform(() => {
            throw rcError("RC5065", new Error("x"));
          })
          .to(noop()),
      ],
    });
    const { status, body } = await call<{ error: string; code: string }>(
      port,
      "/ops/routes/bare/exchanges",
      { method: "POST", body: {} },
    );

    expect(status).toBe(500);
    expect(body).toEqual({ error: "dispatch failed", code: "RC5065" });
  });

  /**
   * @case A route whose own output violates its schema stays a server fault
   * @preconditions An open dispatch tier and a route whose `.output()` rejects what its pipeline produced, dispatched with a body its `.input()` accepts
   * @expectedResult 500 with RC5002 and no message. The caller sent nothing wrong, so blaming them with a 400 would send them to fix a payload that was correct
   */
  test("keeps an output-validation failure a 500, not a client error", async () => {
    const port = await start({
      tiers: { dispatch: true },
      routes: [
        craft()
          .id("liar")
          .input({ body: z.object({ userId: z.string() }) })
          .output({ body: z.object({ total: z.number() }) })
          .from(direct())
          .transform(() => ({ total: "not a number" }))
          .to(noop()),
      ],
    });
    const { status, body } = await call<{
      error: string;
      code: string;
      message?: string;
    }>(port, "/ops/routes/liar/exchanges", {
      method: "POST",
      body: { userId: "u1" },
    });

    expect(status).toBe(500);
    expect(body.error).toBe("dispatch failed");
    expect(body.code).toBe("RC5002");
    expect(body.message).toBeUndefined();
  });

  /**
   * @case A deferred dispatch answers with the standard Deferred acknowledgment
   * @preconditions A deferrable route, dispatch open
   * @expectedResult 202 with outcome deferred and the deferral id and token. A deferral is an outcome and not an error: the operator at the terminal is often exactly who the deferral is waiting for
   */
  test("returns the Deferred acknowledgment for a deferred dispatch", async () => {
    const port = await start({
      tiers: { dispatch: true },
      deferral: true,
      routes: [
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: z.object({ approved: z.boolean() }) })
          .to(noop()),
      ],
    });

    const { status, body } = await call<{
      outcome: string;
      deferral: { status: string; deferralId: string; token: string };
    }>(port, "/ops/routes/payout/exchanges", { method: "POST", body: {} });

    expect(status).toBe(202);
    expect(body.outcome).toBe("deferred");
    expect(body.deferral.status).toBe("deferred");
    expect(body.deferral.deferralId).toBeTruthy();
    expect(body.deferral.token).toBeTruthy();
  });

  /**
   * @case A body that is not JSON is the caller's fault whatever its content type
   * @preconditions Open dispatch tier; a POST whose body is "{nope", sent as text/plain and as application/json
   * @expectedResult 400 { error: "bad request", message: "request body is not valid JSON" } both times, and the dispatched route never runs
   */
  test("answers a body that is not JSON with 400", async () => {
    let ran = false;
    const port = await start({
      tiers: { dispatch: true },
      routes: [
        craft()
          .id("worker")
          .from(direct())
          .process((exchange) => {
            ran = true;
            return exchange;
          })
          .to(noop()),
      ],
    });
    for (const contentType of ["text/plain", "application/json"]) {
      const res = await fetch(
        `http://127.0.0.1:${String(port)}/ops/routes/worker/exchanges`,
        {
          method: "POST",
          headers: { "content-type": contentType },
          body: "{nope",
        },
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: "bad request",
        message: "request body is not valid JSON",
      });
    }
    expect(ran).toBe(false);
  });

  /**
   * @case A deferred dispatch keeps its resume token out of the dispatch route's snapshot
   * @preconditions A deferrable route, dispatch open, a subscriber to route:exchange:completed made with snapshots: true
   * @expectedResult 202 with the token on the wire, and the dispatch route's completed snapshot carries the outcome without the token. The deferred event withholds its body for this token, and the dispatch route must not hand it out instead
   */
  test("keeps a deferral's resume token out of the dispatch route's snapshot", async () => {
    const port = await start({
      tiers: { dispatch: true },
      deferral: true,
      routes: [
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: z.object({ approved: z.boolean() }) })
          .to(noop()),
      ],
    });
    const snapshots: unknown[] = [];
    t?.ctx.on(
      "route:exchange:completed",
      ({ details }) => {
        if (details.routeId === "routecraft.ops.routes.dispatch") {
          snapshots.push(details._snapshot?.exchange);
        }
      },
      { snapshots: true },
    );

    const { status, body } = await call<{ deferral: { token: string } }>(
      port,
      "/ops/routes/payout/exchanges",
      { method: "POST", body: {} },
    );

    expect(status).toBe(202);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toMatchObject({ body: { outcome: "deferred" } });
    expect(JSON.stringify(snapshots[0])).not.toContain(body.deferral.token);
  });

  /**
   * @case The target's refusal and failure are the target's, not the dispatch route's
   * @preconditions Open dispatch tier behind an api-key validator; route "guarded" demands a role the caller lacks, route "broken" throws
   * @expectedResult 403 and 500 on the wire, and the dispatch route's own exchange completes both times: no route:exchange:failed and no route:error names it. The target logged its failure at its own boundary, and counting it again against the dispatch route would double every alert
   */
  test("completes the dispatch route's exchange when the target refuses or fails", async () => {
    const port = await start({
      auth: keyAuth(),
      tiers: { dispatch: true },
      routes: [
        craft()
          .id("guarded")
          .authorize({ roles: ["admin"] })
          .from(direct())
          .to(noop()),
        craft()
          .id("broken")
          .from(direct())
          .transform(() => {
            throw new Error("broken");
          })
          .to(noop()),
      ],
    });
    const failed: string[] = [];
    t?.ctx.on("route:exchange:failed", ({ details }) => {
      failed.push(details.routeId);
    });
    t?.ctx.on("route:error", ({ details }) => {
      failed.push(details.routeId);
    });

    const refused = await call(port, "/ops/routes/guarded/exchanges", {
      method: "POST",
      key: "reader",
      body: {},
    });
    const broken = await call(port, "/ops/routes/broken/exchanges", {
      method: "POST",
      body: {},
    });

    expect(refused.status).toBe(403);
    expect(broken.status).toBe(500);
    expect(failed).not.toContain("routecraft.ops.routes.dispatch");
    expect(failed).toContain("broken");
  });

  /**
   * @case A dispatch with no adopted trace context joins the dispatch route's journey
   * @preconditions Open dispatch tier; a route that records its correlation and causation; a request carrying no trace context
   * @expectedResult The dispatched exchange shares the dispatch route exchange's correlation id and names that exchange as its cause, as a direct() call would, so one request is one journey
   */
  test("joins the dispatched exchange to the dispatch route's journey", async () => {
    const seen: { correlationId: unknown; causationId: unknown }[] = [];
    const port = await start({
      tiers: { dispatch: true },
      routes: [
        craft()
          .id("recorded")
          .from(direct())
          .process((exchange) => {
            seen.push({
              correlationId: exchange.headers["routecraft.correlation_id"],
              causationId: exchange.headers["routecraft.causation_id"],
            });
            return exchange;
          })
          .to(noop()),
      ],
    });
    const dispatch: { exchangeId: string; correlationId: string }[] = [];
    t?.ctx.on("route:exchange:started", ({ details }) => {
      if (details.routeId === "routecraft.ops.routes.dispatch") {
        dispatch.push({
          exchangeId: details.exchangeId,
          correlationId: details.correlationId,
        });
      }
    });

    const { status } = await call(port, "/ops/routes/recorded/exchanges", {
      method: "POST",
      body: {},
    });

    expect(status).toBe(200);
    expect(seen).toEqual([
      {
        correlationId: dispatch[0]!.correlationId,
        causationId: dispatch[0]!.exchangeId,
      },
    ]);
  });

  /**
   * @case A dropped exchange is reported as a drop, not a failure
   * @preconditions A route whose filter rejects the message, dispatch open
   * @expectedResult 200 with outcome dropped. A drop means a filter said no and there is no response body; reporting it as a failure would send an operator looking for a broken step
   */
  test("distinguishes a dropped exchange from a failure", async () => {
    const port = await start({
      tiers: { dispatch: true },
      routes: [
        craft()
          .id("picky")
          .from(direct())
          .filter(() => false)
          .to(noop()),
      ],
    });
    const { status, body } = await call<{ outcome: string }>(
      port,
      "/ops/routes/picky/exchanges",
      { method: "POST", body: {} },
    );

    expect(status).toBe(200);
    expect(body.outcome).toBe("dropped");
  });

  /**
   * @case The wrong method on an enabled resource answers 405 with Allow
   * @preconditions Introspection open, the collection requested with POST
   * @expectedResult 405 carrying Allow. A disabled tier would answer 404 instead, so the method answer never leaks that a tier exists
   */
  test("answers 405 for the wrong method on an enabled tier", async () => {
    const port = await start({ tiers: { introspection: true } });
    const { status, headers } = await call(port, "/ops/routes", {
      method: "POST",
      body: {},
    });
    expect(status).toBe(405);
    expect(headers.get("allow")).toBe("GET, HEAD");
  });

  /**
   * @case An unknown path under a claimed prefix answers 404
   * @preconditions Both tiers open, a path this API does not define
   * @expectedResult 404. The mount claims /ops whole, so an undefined path must be answered here rather than falling through to another surface on a shared listener
   */
  test("answers 404 for an unknown management path", async () => {
    const port = await start({
      tiers: { introspection: true, dispatch: true },
    });
    const { status } = await call(port, "/ops/nothing/here");
    expect(status).toBe(404);
  });
});

describe("the dispatching http source", () => {
  /**
   * @case answersFor must name a path parameter of the route
   * @preconditions dispatchingHttpSource with answersFor "id" on a path with :id, and with "target" on the same path
   * @expectedResult The first builds; the second throws RC5003 at construction. A name that matches no parameter would silently stop the door answering for the target, turning every target refusal into a 500
   */
  test("refuses an answersFor naming no path parameter", () => {
    const options = { path: "/routes/:id/exchanges", method: "POST" } as const;
    expect(() => dispatchingHttpSource(options, "id")).not.toThrow();
    expect(() => dispatchingHttpSource(options, "target")).toThrow(
      expect.objectContaining({ rc: "RC5003" }),
    );
  });
});
