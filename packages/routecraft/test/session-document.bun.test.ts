import {
  describe,
  test,
  expect,
  afterAll,
  afterEach,
  beforeAll,
} from "bun:test";
import type { TestContext } from "@routecraft/testing";
import {
  anyOf,
  craft,
  DefaultExchange,
  HTTP,
  http,
  jwt,
  noop,
  site,
  type HttpAuth,
} from "@routecraft/routecraft";
import {
  bootSite,
  FETCH,
  NAVIGATE,
  removeTempDirs,
  writeSite,
} from "./site/fixture";

afterAll(removeTempDirs);
import {
  COOKIE,
  CROSS_SITE_NAVIGATE,
  SAME_ORIGIN,
  cookie,
  memorySessions,
} from "./session/fixture";

let dir: string;
beforeAll(() => {
  dir = writeSite();
});

const BEARER = jwt({
  secret: "session-document-secret-please-change",
  issuer: "https://idp.test",
  audience: "https://api.test",
});

/** A page load from a client that sends no Fetch Metadata. */
const LEGACY_PAGE: Record<string, string> = {
  accept: "text/html,application/xhtml+xml",
};

async function bootWalled(auth: HttpAuth, events: string[] = []) {
  return bootSite({
    routes: [
      craft().id("web").from(site({ dir })),
      craft()
        .id("api")
        .from(http({ path: "/api/me", method: "GET" }))
        .process(async (ex) =>
          DefaultExchange.rewrap(ex, {
            body: { subject: ex.auth.principal?.subject ?? null },
          }),
        )
        .to(noop()),
    ],
    http: { auth },
    events: {
      "auth:rejected": (ev) =>
        events.push((ev.details as { reason: string }).reason),
    },
  });
}

describe("session() sign-in redirect", () => {
  let t: TestContext | undefined;
  afterEach(async () => {
    await t?.stop();
    t = undefined;
  });

  /**
   * @case A page load without a cookie is sent to sign in
   * @preconditions a walled session mount with signIn; a navigation to /live?x=1 with no cookie
   * @expectedResult 302 to signIn("/live?x=1"), no-store, no Set-Cookie; auth:rejected missing_session fires once
   */
  test("redirects a page load without a cookie", async () => {
    const events: string[] = [];
    const sessions = memorySessions();
    const bound = await bootWalled(sessions.auth, events);
    t = bound.ctx;
    const res = await fetch(bound.url("/live?x=1"), {
      headers: NAVIGATE,
      redirect: "manual",
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(
      `/sign-in?next=${encodeURIComponent("/live?x=1")}`,
    );
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(events).toEqual(["missing_session"]);
  });

  /**
   * @case A dead cookie on a page load is cleared on the way to sign-in
   * @preconditions a navigation with an unknown cookie
   * @expectedResult 302 with Set-Cookie clearing the session cookie
   */
  test("redirects a dead cookie and clears it", async () => {
    const sessions = memorySessions();
    const bound = await bootWalled(sessions.auth);
    t = bound.ctx;
    const res = await fetch(bound.url("/live"), {
      headers: { ...NAVIGATE, ...cookie("dead") },
      redirect: "manual",
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("set-cookie")).toBe(
      `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`,
    );
  });

  /**
   * @case A fetch is never redirected
   * @preconditions a same-origin fetch to the site and to an http() route, with no cookie and with a dead cookie
   * @expectedResult 401 every time; no Set-Cookie; a session-only mount sends no WWW-Authenticate and reason missing_session
   */
  test("keeps the 401 for a fetch", async () => {
    const sessions = memorySessions();
    const bound = await bootWalled(sessions.auth);
    t = bound.ctx;
    const none = await fetch(bound.url("/api/me"), { headers: FETCH });
    expect(none.status).toBe(401);
    expect((await none.json()).reason).toBe("missing_session");
    expect(none.headers.get("www-authenticate")).toBeNull();
    const dead = await fetch(bound.url("/app.js"), {
      headers: { ...FETCH, ...cookie("dead") },
    });
    expect(dead.status).toBe(401);
    expect(dead.headers.get("set-cookie")).toBeNull();
  });

  /**
   * @case A frame is not a page load
   * @preconditions Sec-Fetch-Dest iframe, cross-site, with no cookie and with a live cookie
   * @expectedResult no redirect (401 text-free JSON path), and the live cookie is refused by S1 with 403
   */
  test("does not redirect or admit a frame", async () => {
    const sessions = memorySessions();
    const bound = await bootWalled(sessions.auth);
    t = bound.ctx;
    const frame = {
      "sec-fetch-dest": "iframe",
      "sec-fetch-mode": "navigate",
      "sec-fetch-site": "cross-site",
      accept: "text/html",
    };
    const none = await fetch(bound.url("/live"), {
      headers: frame,
      redirect: "manual",
    });
    expect(none.status).toBe(401);
    const live = await fetch(bound.url("/live"), {
      headers: { ...frame, ...cookie(sessions.mint("u1")) },
      redirect: "manual",
    });
    expect(live.status).toBe(403);
  });

  /**
   * @case anyOf with nothing present still redirects a page load
   * @preconditions anyOf(jwt, session) mount; a navigation with no credential; a fetch with none
   * @expectedResult the navigation gets 302; the fetch gets 401 with a Bearer challenge
   */
  test("redirects through anyOf", async () => {
    const sessions = memorySessions();
    const bound = await bootWalled(anyOf(BEARER, sessions.auth));
    t = bound.ctx;
    const page = await fetch(bound.url("/live"), {
      headers: NAVIGATE,
      redirect: "manual",
    });
    expect(page.status).toBe(302);
    const api = await fetch(bound.url("/api/me"), { headers: FETCH });
    expect(api.status).toBe(401);
    expect(api.headers.get("www-authenticate")).toContain("Bearer");
  });

  /**
   * @case A client without Fetch Metadata is redirected on its first visit and on a dead cookie
   * @preconditions Accept text/html and no Sec-Fetch-* headers
   * @expectedResult no cookie: 302; dead cookie (admitted to resolve by S3): 302 with the cookie cleared
   */
  test("redirects a client without Fetch Metadata", async () => {
    const sessions = memorySessions();
    const bound = await bootWalled(sessions.auth);
    t = bound.ctx;
    const first = await fetch(bound.url("/live"), {
      headers: LEGACY_PAGE,
      redirect: "manual",
    });
    expect(first.status).toBe(302);
    const dead = await fetch(bound.url("/live"), {
      headers: { ...LEGACY_PAGE, ...cookie("dead") },
      redirect: "manual",
    });
    expect(dead.status).toBe(302);
    expect(dead.headers.get("set-cookie")).toContain("Max-Age=0");
  });

  /**
   * @case A dead cookie on a same-origin fetch to a document route
   * @preconditions Sec-Fetch-Site same-origin, dest empty, unknown cookie
   * @expectedResult 401 invalid_session, no redirect (S1 is not a top-level load)
   */
  test("keeps the 401 for a dead cookie on a fetch", async () => {
    const sessions = memorySessions();
    const bound = await bootWalled(sessions.auth);
    t = bound.ctx;
    const res = await fetch(bound.url("/live"), {
      headers: { ...SAME_ORIGIN, accept: "text/html", ...cookie("dead") },
      redirect: "manual",
    });
    expect(res.status).toBe(401);
  });

  /**
   * @case resolve learns whether the request is a page load
   * @preconditions a live cookie on a navigation, a fetch to the site, and a fetch to an http() route
   * @expectedResult contexts document true, false, false
   */
  test("tells resolve whether this is a page load", async () => {
    const sessions = memorySessions();
    const bound = await bootWalled(sessions.auth);
    t = bound.ctx;
    const value = sessions.mint("u1");
    await fetch(bound.url("/live"), {
      headers: { ...NAVIGATE, ...cookie(value) },
    });
    await fetch(bound.url("/app.js"), {
      headers: { ...FETCH, ...cookie(value) },
    });
    await fetch(bound.url("/api/me"), {
      headers: { ...FETCH, ...cookie(value) },
    });
    expect(sessions.contexts).toEqual([
      { document: true },
      { document: false },
      { document: false },
    ]);
  });

  /**
   * @case A signIn off the session origin is never followed
   * @preconditions signIn returns an absolute URL on another host
   * @expectedResult the page load gets the 401 and an error log carrying RC5003
   */
  test("refuses an off-origin sign-in location", async () => {
    const sessions = memorySessions({
      signIn: () => "https://evil.test/login",
    });
    const bound = await bootWalled(sessions.auth);
    t = bound.ctx;
    const res = await fetch(bound.url("/live"), {
      headers: NAVIGATE,
      redirect: "manual",
    });
    expect(res.status).toBe(401);
    expect(JSON.stringify(t.contextLogger.error.mock.calls)).toContain(
      "RC5003",
    );
  });

  /**
   * @case A sign-in location the browser would read as another host is refused
   * @preconditions signIn returns "/\t/evil.test/login", which a browser's URL parser turns into //evil.test/login
   * @expectedResult the page load gets the 401, not a redirect
   */
  test("refuses a location that only looks same-origin", async () => {
    const sessions = memorySessions({
      signIn: () => "/\t/evil.test/login",
    });
    const bound = await bootWalled(sessions.auth);
    t = bound.ctx;
    const res = await fetch(bound.url("/live"), {
      headers: NAVIGATE,
      redirect: "manual",
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("location")).toBeNull();
  });
});

describe("session() on an identify optional mount", () => {
  let t: TestContext | undefined;
  afterEach(async () => {
    await t?.stop();
    t = undefined;
  });

  async function bootOptional() {
    const sessions = memorySessions();
    const rejected: string[] = [];
    const bound = await bootSite({
      routes: craft()
        .id("landing")
        .from(site({ dir, mount: "app" }))
        .process(async (ex) => {
          seen.push(ex.auth.principal?.subject ?? null);
          return ex;
        }),
      http: { mounts: {} },
      events: {
        "auth:rejected": (ev) =>
          rejected.push((ev.details as { reason: string }).reason),
      },
      extra: {
        plugins: [
          {
            id: "test.signin-mount",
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
    return { bound, sessions, rejected };
  }
  const seen: Array<string | null> = [];

  /**
   * @case The sign-in landing page reached cross-site with a live cookie
   * @preconditions a public site route on an identify optional session mount; a cross-site navigation
   * @expectedResult 200, the principal is set (row N), no auth:rejected
   */
  test("admits a cross-site navigation by row N", async () => {
    seen.length = 0;
    const { bound, sessions, rejected } = await bootOptional();
    t = bound.ctx;
    const res = await fetch(bound.url("/app/signed-in"), {
      headers: { ...CROSS_SITE_NAVIGATE, ...cookie(sessions.mint("u1")) },
      redirect: "manual",
    });
    expect(res.status).toBe(200);
    expect(seen).toEqual(["u1"]);
    expect(rejected).toEqual([]);
  });

  /**
   * @case The same landing page with a dead cookie
   * @preconditions a cross-site navigation with an unknown cookie
   * @expectedResult 200 served anonymously, never a redirect
   */
  test("serves a dead cookie anonymously", async () => {
    seen.length = 0;
    const { bound } = await bootOptional();
    t = bound.ctx;
    const res = await fetch(bound.url("/app/signed-in"), {
      headers: { ...CROSS_SITE_NAVIGATE, ...cookie("dead") },
      redirect: "manual",
    });
    expect(res.status).toBe(200);
    expect(seen).toEqual([null]);
  });
});
