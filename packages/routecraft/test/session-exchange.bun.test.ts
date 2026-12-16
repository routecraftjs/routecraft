import { describe, test, expect, afterEach } from "bun:test";
import type { TestContext } from "@routecraft/testing";
import {
  anyOf,
  apiKey,
  craft,
  DefaultExchange,
  HTTP,
  http,
  noop,
} from "@routecraft/routecraft";
import { bootSite } from "./site/fixture";
import { COOKIE, SAME_ORIGIN, cookie, memorySessions } from "./session/fixture";

/** What a step sees of the request's cookies and session. */
const reflect = (id: string, path: string) =>
  craft()
    .id(id)
    .from(http({ path, method: "GET" }))
    .process(async (ex) =>
      DefaultExchange.rewrap(ex, {
        body: {
          cookies: { ...ex.headers["routecraft.http.cookies"] },
          raw: ex.headers["routecraft.http.rawHeaders"]?.["cookie"] ?? null,
          session: ex.headers["routecraft.http.session"] ?? null,
        },
      }),
    )
    .to(noop());

describe("the session cookie stays off the exchange", () => {
  let t: TestContext | undefined;
  afterEach(async () => {
    await t?.stop();
    t = undefined;
  });

  /**
   * @case A step on a session mount never sees the credential
   * @preconditions a walled session mount; a request with the session cookie and another cookie
   * @expectedResult cookies and rawHeaders.cookie keep only the other cookie; routecraft.http.session carries the handle
   */
  test("strips the cookie and sets the handle", async () => {
    const sessions = memorySessions();
    const bound = await bootSite({
      routes: reflect("me", "/me"),
      http: { auth: sessions.auth },
    });
    t = bound.ctx;
    const value = sessions.mint("u1");
    const res = await fetch(bound.url("/me"), {
      headers: { ...SAME_ORIGIN, ...cookie(value) },
    });
    const body = (await res.json()) as {
      cookies: Record<string, string>;
      raw: string | null;
      session: string | null;
    };
    expect(body.cookies).toEqual({ theme: "dark" });
    expect(body.raw).toBe("theme=dark");
    expect(body.session).toBe(`row-${value.slice(-4)}`);
    expect(JSON.stringify(body)).not.toContain(value);
  });

  /**
   * @case A responder on a session mount never sees the credential
   * @preconditions an http() route with respond(), reading request.cookies and request.headers
   * @expectedResult neither holds the session cookie
   */
  test("strips the cookie from the responder's request", async () => {
    const sessions = memorySessions();
    let seen = "";
    const bound = await bootSite({
      routes: craft()
        .id("hook")
        .from(
          http({
            path: "/hook",
            method: "GET",
            respond: ({ request }) => {
              seen = JSON.stringify({
                cookies: { ...request.cookies },
                headers: request.headers,
              });
              return { status: 204 };
            },
          }),
        )
        .to(noop()),
      http: { auth: sessions.auth },
    });
    t = bound.ctx;
    const value = sessions.mint("u1");
    const res = await fetch(bound.url("/hook"), {
      headers: { ...SAME_ORIGIN, ...cookie(value) },
    });
    expect(res.status).toBe(204);
    expect(seen).toContain("theme");
    expect(seen).not.toContain(value);
  });

  /**
   * @case A mount without a session member keeps the cookie
   * @preconditions an auth false mount at /access and a request carrying the session cookie
   * @expectedResult the /access route sees the session cookie; the session header is absent
   */
  test("keeps the cookie on a mount that does not read it", async () => {
    const sessions = memorySessions();
    const bound = await bootSite({
      routes: [
        craft()
          .id("access")
          .from(http({ path: "/me", method: "GET", mount: "access" }))
          .process(async (ex) =>
            DefaultExchange.rewrap(ex, {
              body: {
                cookies: { ...ex.headers["routecraft.http.cookies"] },
                session: ex.headers["routecraft.http.session"] ?? null,
              },
            }),
          )
          .to(noop()),
      ],
      http: { mounts: {} },
      extra: {
        plugins: [
          {
            id: "test.mounts",
            requires: [HTTP],
            bind(c) {
              c.require(HTTP).contribute({
                name: "access",
                path: "/access",
                auth: false,
              });
            },
          },
        ],
      },
    });
    t = bound.ctx;
    const value = sessions.mint("u1");
    const res = await fetch(bound.url("/access/me"), {
      headers: cookie(value),
    });
    const body = (await res.json()) as {
      cookies: Record<string, string>;
      session: string | null;
    };
    expect(body.cookies[COOKIE]).toBe(value);
    expect(body.session).toBeNull();
  });

  /**
   * @case An API key inside anyOf stays off the exchange, wherever it is read
   * @preconditions a mount with anyOf(apiKey in query "k", apiKey in header "x-key", session); one request per key location
   * @expectedResult the query key is absent from routecraft.http.query and routecraft.http.url; the header key is absent from rawHeaders
   */
  test("strips every API key member of anyOf", async () => {
    const sessions = memorySessions();
    const bound = await bootSite({
      routes: craft()
        .id("keys")
        .from(http({ path: "/keys", method: "GET" }))
        .process(async (ex) =>
          DefaultExchange.rewrap(ex, {
            body: {
              query: { ...ex.headers["routecraft.http.query"] },
              url: ex.headers["routecraft.http.url"] ?? null,
              raw: { ...ex.headers["routecraft.http.rawHeaders"] },
            },
          }),
        )
        .to(noop()),
      http: {
        auth: anyOf(
          apiKey({ in: "query", name: "k", keys: ["query-secret-1"] }),
          apiKey({ name: "X-Key", keys: ["header-secret-2"] }),
          sessions.auth,
        ),
      },
    });
    t = bound.ctx;

    const byQuery = await fetch(bound.url("/keys?k=query-secret-1&page=2"));
    expect(byQuery.status).toBe(200);
    const queried = (await byQuery.json()) as {
      query: Record<string, string>;
      url: string | null;
    };
    expect(queried.query).toEqual({ page: "2" });
    expect(JSON.stringify(queried)).not.toContain("query-secret-1");

    const byHeader = await fetch(bound.url("/keys"), {
      headers: { "x-key": "header-secret-2" },
    });
    expect(byHeader.status).toBe(200);
    const headed = (await byHeader.json()) as { raw: Record<string, string> };
    expect(headed.raw["x-key"]).toBeUndefined();
    expect(JSON.stringify(headed)).not.toContain("header-secret-2");
  });
});
