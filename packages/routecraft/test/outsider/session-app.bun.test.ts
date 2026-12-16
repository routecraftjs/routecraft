import { afterEach, describe, expect, test } from "bun:test";
import { craft, http, session, site } from "@routecraft/routecraft";
import { bootServer, type TestContext } from "@routecraft/testing";

/** A built UI the app ships beside its code. */
const UI = new URL("./fixtures/ui/", import.meta.url);

const ORIGIN = "http://shop.test";

/**
 * An app with its own session store: a sign-in mount that sets and clears
 * the cookie, and the app itself behind `session()` at the root.
 */
function sessionStore() {
  const live = new Map<string, string>();
  let next = 0;
  return {
    live,
    auth: session({
      cookie: "sid",
      origin: ORIGIN,
      async resolve(value) {
        const subject = live.get(value);
        if (subject === undefined) return null;
        return {
          principal: {
            kind: "custom",
            scheme: "custom",
            subject,
            expiresAt: Math.floor(Date.now() / 1000) + 600,
          },
        };
      },
      signIn: (next) => `/auth/login?next=${encodeURIComponent(next)}`,
    }),
    mint(subject: string): string {
      const value = `s-${++next}-${subject}`;
      live.set(value, subject);
      return value;
    },
  };
}

const PAGE = {
  "sec-fetch-dest": "document",
  "sec-fetch-mode": "navigate",
  "sec-fetch-site": "same-origin",
  accept: "text/html",
};

describe("outsider: an app signs people in with its own session store", () => {
  let t: TestContext | undefined;
  afterEach(async () => {
    await t?.stop();
    t = undefined;
  });

  /**
   * @case Sign in, browse, sign out
   * @preconditions an auth false mount with login and logout responders; the app's site() at "/" behind session()
   * @expectedResult a page load before sign-in redirects to the login; signing in sets the cookie; the page then serves; signing out clears it and the next page load redirects again
   */
  test("signs in, browses and signs out", async () => {
    const store = sessionStore();
    const booted = await bootServer((builder) =>
      builder
        .routes([
          craft()
            .id("login")
            .from(
              http({
                mount: "auth",
                path: "/login",
                method: "POST",
                respond: () => ({
                  status: 303,
                  headers: {
                    location: "/",
                    "set-cookie": `sid=${store.mint("ada")}; Path=/; HttpOnly; SameSite=Lax`,
                  },
                }),
              }),
            ),
          craft()
            .id("logout")
            .from(
              http({
                mount: "auth",
                path: "/logout",
                method: "POST",
                respond: ({ request }) => {
                  store.live.delete(request.cookies["sid"] ?? "");
                  return {
                    status: 303,
                    headers: {
                      location: "/auth/login",
                      "set-cookie": "sid=; Path=/; Max-Age=0",
                    },
                  };
                },
              }),
            ),
          craft()
            .id("web")
            .from(site({ mount: "app", dir: UI })),
        ])
        .with({
          servers: { default: { port: 0, host: "127.0.0.1" } },
          http: {
            mounts: {
              app: { path: "/", auth: store.auth },
              auth: { path: "/auth", auth: false },
            },
          },
        }),
    );
    t = booted.ctx;
    const base = `http://127.0.0.1:${String(booted.port)}`;

    const before = await fetch(`${base}/orders`, {
      headers: PAGE,
      redirect: "manual",
    });
    expect(before.status).toBe(302);
    expect(before.headers.get("location")).toBe("/auth/login?next=%2Forders");

    const login = await fetch(`${base}/auth/login`, {
      method: "POST",
      headers: { origin: ORIGIN },
      redirect: "manual",
    });
    expect(login.status).toBe(303);
    const sid = /sid=([^;]+)/.exec(login.headers.get("set-cookie") ?? "")![1]!;

    const page = await fetch(`${base}/orders`, {
      headers: { ...PAGE, cookie: `sid=${sid}` },
      redirect: "manual",
    });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('<div id="root"></div>');

    const logout = await fetch(`${base}/auth/logout`, {
      method: "POST",
      headers: { origin: ORIGIN, cookie: `sid=${sid}` },
      redirect: "manual",
    });
    expect(logout.status).toBe(303);

    const after = await fetch(`${base}/orders`, {
      headers: { ...PAGE, cookie: `sid=${sid}` },
      redirect: "manual",
    });
    expect(after.status).toBe(302);
    expect(after.headers.get("set-cookie")).toContain("Max-Age=0");
  });
});
