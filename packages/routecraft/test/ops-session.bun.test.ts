import { describe, test, expect, afterEach } from "bun:test";
import type { TestContext } from "@routecraft/testing";
import {
  anyOf,
  apiKey,
  craft,
  direct,
  HTTP,
  http,
  noop,
  opsPlugin,
} from "@routecraft/routecraft";
import { bootSite } from "./site/fixture";
import {
  CROSS_SITE,
  ORIGIN,
  SAME_ORIGIN,
  cookie,
  memorySessions,
} from "./session/fixture";

const worker = craft().id("worker").from(direct()).to(noop());

describe("ops tiers with a session", () => {
  let t: TestContext | undefined;
  afterEach(async () => {
    await t?.stop();
    t = undefined;
  });

  /**
   * @case Scope-gated tiers admit a session principal that holds the scope
   * @preconditions ops.auth is the session; introspection and dispatch need scopes
   * @expectedResult the listing answers 200 and a dispatch 2xx with the scopes; a session without them gets 403 insufficient_scope and no Bearer challenge; resolve saw document false
   */
  test("admits a session principal per tier", async () => {
    const sessions = memorySessions();
    const bound = await bootSite({
      routes: worker,
      extra: {
        plugins: [
          opsPlugin({
            auth: sessions.auth,
            tiers: { introspection: "ops:read", dispatch: "ops:dispatch" },
          }),
        ],
      },
    });
    t = bound.ctx;
    const operator = cookie(
      sessions.mint("op", { scopes: ["ops:read", "ops:dispatch"] }),
    );
    const listing = await fetch(bound.url("/ops/routes"), {
      headers: { ...SAME_ORIGIN, ...operator },
    });
    expect(listing.status).toBe(200);
    const dispatched = await fetch(bound.url("/ops/routes/worker/exchanges"), {
      method: "POST",
      headers: { origin: ORIGIN, ...operator },
      body: JSON.stringify({}),
    });
    expect(dispatched.status).toBeLessThan(300);

    const reader = cookie(sessions.mint("reader"));
    const refused = await fetch(bound.url("/ops/routes"), {
      headers: { ...SAME_ORIGIN, ...reader },
    });
    expect(refused.status).toBe(403);
    expect((await refused.json()).reason).toBe("insufficient_scope");
    expect(refused.headers.get("www-authenticate")).toBeNull();
    expect(sessions.contexts.every((c) => c.document === false)).toBe(true);
  });

  /**
   * @case An open tier serves a refused cookie as anonymous
   * @preconditions introspection true; a live cookie sent cross-site
   * @expectedResult 200: the cookie contributes no principal, and an open tier never refuses
   */
  test("serves a cross-site cookie anonymously on an open tier", async () => {
    const sessions = memorySessions();
    const bound = await bootSite({
      routes: worker,
      extra: {
        plugins: [
          opsPlugin({ auth: sessions.auth, tiers: { introspection: true } }),
        ],
      },
    });
    t = bound.ctx;
    const res = await fetch(bound.url("/ops/routes"), {
      headers: { ...CROSS_SITE, ...cookie(sessions.mint("op")) },
    });
    expect(res.status).toBe(200);
    expect(sessions.contexts).toHaveLength(0);
  });

  /**
   * @case anyOf counts as a validator in scope for the health details gate
   * @preconditions ops.auth anyOf(apiKey, session) with health.details "when-authenticated"
   * @expectedResult the context boots without RC5053 and without the "serves statuses only" warning
   */
  test("anyOf satisfies the health details gate", async () => {
    const sessions = memorySessions();
    const bound = await bootSite({
      routes: worker,
      extra: {
        plugins: [
          opsPlugin({
            auth: anyOf(apiKey({ keys: ["k1"] }), sessions.auth),
            health: { details: "when-authenticated" },
          }),
        ],
      },
    });
    t = bound.ctx;
    expect(JSON.stringify(t.contextLogger.warn.mock.calls)).not.toContain(
      "serves statuses only",
    );
  });

  /**
   * @case A session counts as a validator for .authorize() on an unwalled mount
   * @preconditions a contributed identify "optional" mount whose auth is a session, hosting an .authorize() route
   * @expectedResult the context binds (no RC5003 "no validator is in scope"); the route refuses no cookie with 401 and admits a live one
   */
  test("accepts an .authorize() route on an unwalled session mount", async () => {
    const sessions = memorySessions();
    const bound = await bootSite({
      routes: craft()
        .id("guarded")
        .authorize()
        .from(http({ path: "/guarded", method: "GET", mount: "app" }))
        .to(noop()),
      http: { mounts: {} },
      extra: {
        plugins: [
          {
            id: "test.app",
            requires: [HTTP],
            bind(c) {
              c.require(HTTP).contribute({
                name: "app",
                path: "/app",
                identify: "optional",
                auth: sessions.auth,
              });
            },
          },
        ],
      },
    });
    t = bound.ctx;
    const none = await fetch(bound.url("/app/guarded"), {
      headers: SAME_ORIGIN,
    });
    expect(none.status).toBe(401);
    const res = await fetch(bound.url("/app/guarded"), {
      headers: { ...SAME_ORIGIN, ...cookie(sessions.mint("u1")) },
    });
    expect(res.status).toBeLessThan(300);
  });
});
