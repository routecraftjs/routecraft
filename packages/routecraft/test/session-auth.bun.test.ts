import { describe, test, expect, afterEach } from "bun:test";
import type { TestContext } from "@routecraft/testing";
import {
  craft,
  DefaultExchange,
  http,
  noop,
  session,
  type HttpAuth,
} from "@routecraft/routecraft";
import { bootSite } from "./site/fixture";
import {
  COOKIE,
  CROSS_SITE,
  ORIGIN,
  SAME_ORIGIN,
  cookie,
  memorySessions,
} from "./session/fixture";

/** A GET and a POST at /me that answer who the caller is. */
function whoami() {
  return (["GET", "POST"] as const).map((method) =>
    craft()
      .id(`me-${method.toLowerCase()}`)
      .from(http({ path: "/me", method }))
      .process(async (ex) =>
        DefaultExchange.rewrap(ex, {
          body: {
            subject: ex.auth.principal?.subject ?? null,
            scheme: ex.auth.principal?.scheme ?? null,
          },
        }),
      )
      .to(noop()),
  );
}

async function boot(
  auth: HttpAuth,
  events: Array<{ name: string; details: unknown }> = [],
) {
  return bootSite({
    routes: whoami(),
    http: { auth },
    events: {
      "auth:success": (ev) => events.push({ name: "success", ...ev }),
      "auth:rejected": (ev) => events.push({ name: "rejected", ...ev }),
    },
  });
}

describe("session() construction", () => {
  const resolve = async () => null;

  /**
   * @case A hand-written session literal gets the same checks as session()
   * @preconditions an https origin with a plain cookie name, written as { kind: "session" } and handed to a mount
   * @expectedResult booting the mount throws RC5003
   */
  test("checks a hand-written literal when the mount is built", async () => {
    await expect(
      boot({
        kind: "session",
        cookie: "sid",
        origin: "https://app.example",
        resolve,
      }),
    ).rejects.toThrow(/__Host-/);
  });

  /**
   * @case The built options cannot be changed after the checks ran
   * @preconditions a session() result
   * @expectedResult it is frozen
   */
  test("freezes what it builds", () => {
    expect(
      Object.isFrozen(session({ cookie: COOKIE, origin: ORIGIN, resolve })),
    ).toBe(true);
  });

  /**
   * @case An http origin is a development convenience only
   * @preconditions NODE_ENV production, then unset; session() with an http origin on a public host and on each loopback spelling
   * @expectedResult the public host throws RC5003 in both environments; localhost, 127.0.0.1 and [::1] construct
   */
  test("refuses an http origin outside development", () => {
    const before = process.env["NODE_ENV"];
    try {
      for (const env of ["production", undefined]) {
        if (env === undefined) delete process.env["NODE_ENV"];
        else process.env["NODE_ENV"] = env;
        expect(() =>
          session({ cookie: "sid", origin: "http://app.example", resolve }),
        ).toThrow(expect.objectContaining({ rc: "RC5003" }));
        for (const origin of [
          "http://localhost:3000",
          "http://127.0.0.1:3000",
          "http://[::1]:3000",
        ]) {
          expect(session({ cookie: "sid", origin, resolve }).origin).toBe(
            origin,
          );
        }
      }
    } finally {
      if (before === undefined) delete process.env["NODE_ENV"];
      else process.env["NODE_ENV"] = before;
    }
  });

  /**
   * @case The __Host- prefix follows the origin's scheme
   * @preconditions session() with an https origin and a plain name, and an http origin with a __Host- name
   * @expectedResult both throw RC5003; the matching pairs construct
   */
  test("requires __Host- exactly on https", () => {
    expect(() =>
      session({ cookie: "sid", origin: "https://a.test", resolve }),
    ).toThrow(expect.objectContaining({ rc: "RC5003" }));
    expect(() =>
      session({ cookie: "__Host-sid", origin: "http://a.test", resolve }),
    ).toThrow(expect.objectContaining({ rc: "RC5003" }));
    expect(
      session({ cookie: "__Host-sid", origin: "https://a.test", resolve }).kind,
    ).toBe("session");
    expect(
      session({ cookie: "sid", origin: "http://a.test", resolve }).kind,
    ).toBe("session");
  });

  /**
   * @case origin must be an origin
   * @preconditions origins with a path, a query, a fragment, a trailing slash and a non-http scheme
   * @expectedResult every one throws RC5003
   */
  test("refuses anything but an origin", () => {
    for (const origin of [
      "https://a.test/app",
      "https://a.test?x=1",
      "https://a.test#x",
      "https://a.test/",
      "ftp://a.test",
      "not a url",
    ]) {
      expect(() => session({ cookie: "__Host-sid", origin, resolve })).toThrow(
        expect.objectContaining({ rc: "RC5003" }),
      );
    }
  });

  /**
   * @case Session auth is refused where a cookie must never admit
   * @preconditions servers.default.auth set to a session() value
   * @expectedResult the context fails to build with RC5003 naming servers.default.auth
   */
  test("is refused on servers.<name>.auth", async () => {
    const sessions = memorySessions();
    await expect(
      bootSite({
        routes: whoami(),
        servers: {
          default: { port: 0, auth: sessions.auth as never },
        },
      }),
    ).rejects.toThrow(/servers\.default\.auth/);
  });
});

describe("session() cross-site rule", () => {
  let t: TestContext | undefined;
  afterEach(async () => {
    await t?.stop();
    t = undefined;
  });

  /**
   * @case S1: Fetch Metadata decides when present
   * @preconditions a walled session mount; a live cookie
   * @expectedResult same-origin admits with scheme "session"; cross-site and same-site answer 403 cross_site_request
   */
  test("S1 admits same-origin only", async () => {
    const sessions = memorySessions();
    const bound = await boot(sessions.auth);
    t = bound.ctx;
    const value = sessions.mint("u1");
    const ok = await fetch(bound.url("/me"), {
      headers: { ...SAME_ORIGIN, ...cookie(value) },
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ subject: "u1", scheme: "session" });
    for (const site of ["cross-site", "same-site", "none"]) {
      const refused = await fetch(bound.url("/me"), {
        headers: { ...CROSS_SITE, "sec-fetch-site": site, ...cookie(value) },
      });
      expect(refused.status).toBe(403);
      expect((await refused.json()).reason).toBe("cross_site_request");
    }
  });

  /**
   * @case S2: an unsafe method without Fetch Metadata needs the exact Origin
   * @preconditions POST with a live cookie and no Sec-Fetch-Site
   * @expectedResult the matching Origin admits; another Origin and no Origin answer 403 (fail closed)
   */
  test("S2 needs the exact origin and fails closed", async () => {
    const sessions = memorySessions();
    const bound = await boot(sessions.auth);
    t = bound.ctx;
    const value = sessions.mint("u1");
    const post = (headers: Record<string, string>) =>
      fetch(bound.url("/me"), {
        method: "POST",
        headers: { ...cookie(value), ...headers },
      });
    expect((await post({ origin: ORIGIN })).status).toBe(200);
    expect((await post({ origin: "http://evil.test" })).status).toBe(403);
    const neither = await post({});
    expect(neither.status).toBe(403);
    expect((await neither.json()).reason).toBe("cross_site_request");
  });

  /**
   * @case S3: a safe method without Fetch Metadata accepts no Origin or the exact one
   * @preconditions GET with a live cookie and no Sec-Fetch-Site
   * @expectedResult no Origin and the matching Origin admit; another Origin answers 403
   */
  test("S3 accepts an absent or matching origin", async () => {
    const sessions = memorySessions();
    const bound = await boot(sessions.auth);
    t = bound.ctx;
    const value = sessions.mint("u1");
    const get = (headers: Record<string, string>) =>
      fetch(bound.url("/me"), { headers: { ...cookie(value), ...headers } });
    expect((await get({})).status).toBe(200);
    expect((await get({ origin: ORIGIN })).status).toBe(200);
    expect((await get({ origin: "http://evil.test" })).status).toBe(403);
  });

  /**
   * @case Row N never applies to a route that does not serve documents
   * @preconditions a cross-site top-level navigation to an http() route with a live cookie
   * @expectedResult 403 cross_site_request: only a document route admits navigations from anywhere
   */
  test("N needs a document route", async () => {
    const sessions = memorySessions();
    const bound = await boot(sessions.auth);
    t = bound.ctx;
    const res = await fetch(bound.url("/me"), {
      headers: {
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
        ...cookie(sessions.mint("u1")),
      },
    });
    expect(res.status).toBe(403);
  });
});

describe("session() resolution", () => {
  let t: TestContext | undefined;
  afterEach(async () => {
    await t?.stop();
    t = undefined;
  });

  /**
   * @case An unknown cookie is an invalid session
   * @preconditions resolve returns null
   * @expectedResult 401 invalid_session with no Set-Cookie and no WWW-Authenticate
   */
  test("null is invalid_session without clearing the cookie", async () => {
    const sessions = memorySessions();
    const bound = await boot(sessions.auth);
    t = bound.ctx;
    const res = await fetch(bound.url("/me"), {
      headers: { ...SAME_ORIGIN, ...cookie("unknown") },
    });
    expect(res.status).toBe(401);
    expect((await res.json()).reason).toBe("invalid_session");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("www-authenticate")).toBeNull();
  });

  /**
   * @case A provider failure is a server fault
   * @preconditions resolve throws
   * @expectedResult 500 authentication_unavailable, auth:rejected reason infrastructure, and an error log naming the failure
   */
  test("a throwing resolve answers 500", async () => {
    const events: Array<{ name: string; details: unknown }> = [];
    const auth = session({
      cookie: COOKIE,
      origin: ORIGIN,
      resolve: async () => {
        throw new Error("store down");
      },
    });
    const bound = await boot(auth, events);
    t = bound.ctx;
    const res = await fetch(bound.url("/me"), {
      headers: { ...SAME_ORIGIN, ...cookie("anything") },
    });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "authentication_unavailable" });
    expect(JSON.stringify(t.contextLogger.error.mock.calls)).toContain(
      "resolve threw",
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        name: "rejected",
        details: expect.objectContaining({
          reason: "infrastructure",
          scheme: "session",
        }),
      }),
    );
  });

  /**
   * @case A principal without expiresAt is refused and logged
   * @preconditions resolve returns a principal with no expiresAt
   * @expectedResult 401 invalid_session and an error log carrying RC5003
   */
  test("a principal without expiresAt is invalid_session", async () => {
    const auth = session({
      cookie: COOKIE,
      origin: ORIGIN,
      resolve: async () => ({
        principal: { kind: "custom", scheme: "custom", subject: "u1" },
      }),
    });
    const bound = await boot(auth);
    t = bound.ctx;
    const res = await fetch(bound.url("/me"), {
      headers: { ...SAME_ORIGIN, ...cookie("anything") },
    });
    expect(res.status).toBe(401);
    expect((await res.json()).reason).toBe("invalid_session");
    const errors = JSON.stringify(t.contextLogger.error.mock.calls);
    expect(errors).toContain("RC5003");
  });

  /**
   * @case The cookie value never reaches an event or a log line
   * @preconditions admit, reject and resolve-failure requests with known cookie values
   * @expectedResult no auth event payload and no log call holds any of the values
   */
  test("never emits or logs the credential", async () => {
    const events: Array<{ name: string; details: unknown }> = [];
    const sessions = memorySessions();
    const bound = await boot(sessions.auth, events);
    t = bound.ctx;
    const live = sessions.mint("u1");
    await fetch(bound.url("/me"), {
      headers: { ...SAME_ORIGIN, ...cookie(live) },
    });
    await fetch(bound.url("/me"), {
      headers: { ...SAME_ORIGIN, ...cookie("dead-cookie-value-xyz") },
    });
    await fetch(bound.url("/me"), {
      headers: { ...CROSS_SITE, ...cookie(live) },
    });
    expect(events.map((e) => e.name)).toEqual([
      "success",
      "rejected",
      "rejected",
    ]);
    const logged = JSON.stringify(
      ["debug", "info", "warn", "error"].flatMap((level) => [
        ...(
          t!.contextLogger as unknown as Record<
            string,
            { mock: { calls: unknown[] } }
          >
        )[level]!.mock.calls,
        ...(
          t!.logger as unknown as Record<string, { mock: { calls: unknown[] } }>
        )[level]!.mock.calls,
      ]),
    );
    const emitted = JSON.stringify(events);
    for (const secret of [live, "dead-cookie-value-xyz"]) {
      expect(logged).not.toContain(secret);
      expect(emitted).not.toContain(secret);
    }
  });
});
