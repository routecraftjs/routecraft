import { afterEach, describe, expect, test } from "bun:test";
import {
  byPeerAddress,
  craft,
  definePlugin,
  http,
  HTTP,
  jwt,
  site,
} from "@routecraft/routecraft";
import { bootServer, signHs256, type TestContext } from "@routecraft/testing";

const SECRET = "outsider-site-secret-please-change";

/** A built UI the plugin ships beside its code; `Bun.write` creates the folders. */
async function builtUi(): Promise<string> {
  const dir = `${process.env["TMPDIR"] ?? "/tmp"}/rc-outsider-ui-${crypto.randomUUID()}`;
  await Bun.write(`${dir}/index.html`, "<!doctype html><div id=root></div>");
  await Bun.write(`${dir}/assets/app-1a2b.js`, "export {};");
  return dir;
}

/**
 * A third-party plugin that contributes its own mount and serves a signed-in
 * UI from it beside an API route, as a console plugin would.
 */
function consolePlugin(dir: string) {
  return definePlugin({
    id: "acme.console",
    requires: [HTTP],
    bind(c) {
      c.require(HTTP).contribute({
        name: "console",
        path: "/console",
        identify: "optional",
      });
      c.routes.register(
        craft()
          .id("console-ui")
          .authorize({ scopes: ["console:read"] })
          .throttle({
            rate: 2,
            per: "minute",
            mode: "reject",
            key: byPeerAddress,
          })
          .from(
            site({
              mount: "console",
              dir,
              cache: { immutable: ["assets/**"] },
            }),
          )
          .build()[0]!,
        craft()
          .id("console-api")
          .authorize({ scopes: ["console:read"] })
          .from(http({ mount: "console", path: "/api/status" }))
          .transform(() => ({ ok: true }))
          .build()[0]!,
      );
    },
  });
}

const NAVIGATE = {
  "sec-fetch-dest": "document",
  "sec-fetch-mode": "navigate",
  "sec-fetch-site": "none",
  accept: "text/html",
};
const FETCH = { "sec-fetch-dest": "empty", accept: "application/json" };
const token = (scope: string) => ({
  authorization: `Bearer ${signHs256({ secret: SECRET, claims: { sub: "op", scope } })}`,
});

describe("outsider: a plugin serves a UI from a site route", () => {
  let t: TestContext | undefined;
  afterEach(async () => {
    await t?.stop();
    t = undefined;
  });

  async function boot(): Promise<string> {
    const ui = await builtUi();
    const booted = await bootServer((builder) =>
      builder.with({
        servers: {
          default: {
            port: 0,
            host: "127.0.0.1",
            auth: jwt({
              secret: SECRET,
              issuer: "https://idp.test",
              audience: "https://api.test",
            }),
          },
        },
        http: { mounts: {} },
        plugins: [consolePlugin(ui)],
      }),
    );
    t = booted.ctx;
    return `http://127.0.0.1:${String(booted.port)}`;
  }

  /**
   * @case Authorization refuses a page as text and a fetch as JSON
   * @preconditions the plugin's site route and API route with .authorize({ scopes }); no credential, then a credential without the scope
   * @expectedResult a page load gets text 401 then text 403; a fetch gets JSON 401 then JSON 403
   */
  test("refuses documents as text and fetches as JSON", async () => {
    const base = await boot();
    const page = await fetch(`${base}/console/exchanges/ex_1`, {
      headers: NAVIGATE,
    });
    expect(page.status).toBe(401);
    expect(page.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    const api = await fetch(`${base}/console/api/status`, { headers: FETCH });
    expect(api.status).toBe(401);
    expect(api.headers.get("content-type")).toContain("application/json");
    const forbiddenPage = await fetch(`${base}/console/`, {
      headers: { ...NAVIGATE, ...token("other") },
    });
    expect(forbiddenPage.status).toBe(403);
    expect(await forbiddenPage.text()).toBe("Forbidden");
    const forbiddenAsset = await fetch(`${base}/console/assets/app-1a2b.js`, {
      headers: { ...FETCH, ...token("other") },
    });
    expect(forbiddenAsset.status).toBe(403);
    expect((await forbiddenAsset.json()).reason).toBe("insufficient_scope");
  });

  /**
   * @case The throttle answers 429 as text for a page and JSON for an asset fetch
   * @preconditions a throttle of 2 per minute per peer on the site route; an admitted operator
   * @expectedResult the first two requests answer 200 from the site, the API route is unaffected, the third page load answers text 429 with Retry-After and the fourth, a fetch, JSON 429
   */
  test("throttles pages as text and fetches as JSON", async () => {
    const base = await boot();
    const ok = token("console:read");
    const deepLink = await fetch(`${base}/console/live`, {
      headers: { ...NAVIGATE, ...ok },
    });
    expect(deepLink.status).toBe(200);
    expect(deepLink.headers.get("cache-control")).toBe("private, no-store");
    const asset = await fetch(`${base}/console/assets/app-1a2b.js`, {
      headers: ok,
    });
    expect(asset.headers.get("cache-control")).toBe(
      "private, max-age=31536000, immutable",
    );
    expect(
      (await fetch(`${base}/console/api/status`, { headers: ok })).status,
    ).toBe(200);
    const limited = await fetch(`${base}/console/`, {
      headers: { ...NAVIGATE, ...ok },
    });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("content-type")).toBe(
      "text/plain; charset=utf-8",
    );
    expect(limited.headers.get("retry-after")).not.toBeNull();
    const limitedFetch = await fetch(`${base}/console/app.js`, {
      headers: { ...FETCH, ...ok },
    });
    expect(limitedFetch.status).toBe(429);
    expect((await limitedFetch.json()).code).toBe("RC5013");
  });
});
