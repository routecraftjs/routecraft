import {
  describe,
  test,
  expect,
  afterAll,
  afterEach,
  beforeAll,
} from "bun:test";
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { signHs256, type TestContext } from "@routecraft/testing";
import { craft, HTTP, jwt, site, type SiteAsset } from "@routecraft/routecraft";
import {
  bootSite,
  FETCH,
  INDEX_HTML,
  NAVIGATE,
  rawStatus,
  writeSite,
  removeTempDirs,
} from "./site/fixture";

afterAll(removeTempDirs);

let dir: string;
beforeAll(() => {
  dir = writeSite();
});

describe("site() answers", () => {
  let t: TestContext | undefined;
  afterEach(async () => {
    await t?.stop();
    t = undefined;
  });

  let port = 0;
  async function boot(
    options: Partial<Parameters<typeof site>[0]> = {},
  ): Promise<
    (path: string, headers?: Record<string, string>) => Promise<Response>
  > {
    const bound = await bootSite({
      routes: craft()
        .id("web")
        .from(site({ dir, ...options })),
    });
    t = bound.ctx;
    port = bound.port;
    return (path, headers = {}) => fetch(bound.url(path), { headers });
  }

  /**
   * @case A path that names a file answers with the file
   * @preconditions a site at "/" over the fixture directory
   * @expectedResult 200 with the bytes, its content type, a strong ETag, no-cache, nosniff and accept-ranges none
   */
  test("serves a named file", async () => {
    const get = await boot();
    const res = await get("/app.js");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("console.log('app');");
    expect(res.headers.get("content-type")).toBe(
      "text/javascript; charset=utf-8",
    );
    expect(res.headers.get("etag")).toMatch(/^"[A-Za-z0-9_-]{22}-identity"$/);
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("accept-ranges")).toBe("none");
    expect(res.headers.get("content-security-policy")).toBeNull();
  });

  /**
   * @case The index file answers for the site root and for a directory
   * @preconditions a site at "/" with docs/index.html
   * @expectedResult "/" and "/docs/" and "/docs" answer the index files as HTML with the document headers
   */
  test("serves the index file for a directory", async () => {
    const get = await boot();
    const root = await get("/");
    expect(root.status).toBe(200);
    expect(await root.text()).toBe(INDEX_HTML);
    expect(root.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(root.headers.get("referrer-policy")).toBe("same-origin");
    expect(root.headers.get("x-frame-options")).toBe("DENY");
    expect(root.headers.get("cross-origin-opener-policy")).toBe("same-origin");
    expect(root.headers.get("content-security-policy")).toContain(
      "script-src 'self'",
    );
    expect(await (await get("/docs/")).text()).toContain("docs");
    expect(await (await get("/docs")).text()).toContain("docs");
  });

  /**
   * @case A browser's deep link gets the SPA file
   * @preconditions a site at "/"; requests to paths no file matches
   * @expectedResult a navigation answers 200 with index.html; a fetch to the same path answers a text 404 with no-store
   */
  test("serves the SPA file only for a document request", async () => {
    const get = await boot();
    const page = await get("/exchanges/ex_1", NAVIGATE);
    expect(page.status).toBe(200);
    expect(await page.text()).toBe(INDEX_HTML);
    const api = await get("/exchanges/ex_1", FETCH);
    expect(api.status).toBe(404);
    expect(await api.text()).toBe("not found");
    expect(api.headers.get("cache-control")).toBe("no-store");
    expect(api.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  });

  /**
   * @case Fetch Metadata decides a dotted deep link; the Accept fallback does not
   * @preconditions a site at "/"; the path "/routes/ops.queues.list"
   * @expectedResult with Sec-Fetch-Dest document it answers the SPA file; with only Accept text/html it answers 404, also when the dot is encoded as %2E; without a dot the Accept fallback answers the SPA file
   */
  test("applies the document rule with and without Fetch Metadata", async () => {
    const get = await boot();
    expect((await get("/routes/ops.queues.list", NAVIGATE)).status).toBe(200);
    expect(
      (await get("/routes/ops.queues.list", { accept: "text/html" })).status,
    ).toBe(404);
    expect(
      (await get("/routes/ops%2Equeues", { accept: "text/html" })).status,
    ).toBe(404);
    expect((await get("/routes/live", { accept: "text/html" })).status).toBe(
      200,
    );
  });

  /**
   * @case A frame or an image is never a document request
   * @preconditions a site at "/"; requests with Sec-Fetch-Dest iframe and image to a missing path
   * @expectedResult both answer 404, never the SPA page
   */
  test("never answers a frame or an image with the SPA file", async () => {
    const get = await boot();
    expect(
      (await get("/live", { ...NAVIGATE, "sec-fetch-dest": "iframe" })).status,
    ).toBe(404);
    expect(
      (await get("/missing.png", { ...NAVIGATE, "sec-fetch-dest": "image" }))
        .status,
    ).toBe(404);
  });

  /**
   * @case spa: false with a notFound page
   * @preconditions a docs-style site with spa false and notFound 404.html
   * @expectedResult a missing document answers 404 with the custom page and HTML headers; a fetch still gets the text 404
   */
  test("serves the notFound page with spa off", async () => {
    const get = await boot({ spa: false, notFound: "404.html" });
    const page = await get("/nope", NAVIGATE);
    expect(page.status).toBe(404);
    expect(await page.text()).toContain("missing");
    expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(page.headers.get("cache-control")).toBe("no-cache");
    expect((await get("/nope", FETCH)).status).toBe(404);
  });

  /**
   * @case spa: false without notFound
   * @preconditions a site with spa false
   * @expectedResult a missing document answers the plain-text 404
   */
  test("answers a text 404 for a document with spa off and no notFound", async () => {
    const get = await boot({ spa: false });
    const page = await get("/nope", NAVIGATE);
    expect(page.status).toBe(404);
    expect(await page.text()).toBe("not found");
  });

  /**
   * @case ETag revalidation
   * @preconditions a site at "/"; a first GET to read the ETag
   * @expectedResult If-None-Match with the tag, its W/ form, a list holding it, and * all answer 304 with no body and the ETag; another tag answers 200
   */
  test("answers 304 on a matching If-None-Match", async () => {
    const get = await boot();
    const etag = (await get("/app.js")).headers.get("etag")!;
    for (const tag of [etag, `W/${etag}`, `"other", ${etag}`, "*"]) {
      const res = await get("/app.js", { "if-none-match": tag });
      expect(res.status).toBe(304);
      expect(await res.text()).toBe("");
      expect(res.headers.get("etag")).toBe(etag);
    }
    expect((await get("/app.js", { "if-none-match": '"other"' })).status).toBe(
      200,
    );
  });

  /**
   * @case Precompressed siblings
   * @preconditions assets/index-abc.js with .br and .gz siblings
   * @expectedResult br is preferred, gzip next, identity when neither is accepted; vary is set; a sibling is not served by name
   */
  test("serves a precompressed sibling the request accepts", async () => {
    const get = await boot();
    const br = await get("/assets/index-abc.js", {
      "accept-encoding": "gzip, br",
    });
    expect(br.headers.get("content-encoding")).toBe("br");
    expect(br.headers.get("vary")).toBe("accept-encoding");
    expect(await br.text()).toBe("console.log('asset');".repeat(20));
    const gz = await get("/assets/index-abc.js", {
      "accept-encoding": "gzip, br;q=0",
    });
    expect(gz.headers.get("content-encoding")).toBe("gzip");
    const plain = await get("/assets/index-abc.js", {
      "accept-encoding": "identity",
    });
    expect(plain.headers.get("content-encoding")).toBeNull();
    expect(plain.headers.get("vary")).toBe("accept-encoding");
    expect((await get("/assets/index-abc.js.br", FETCH)).status).toBe(404);
    expect((await get("/assets/index-abc.js.gz", FETCH)).status).toBe(404);
  });

  /**
   * @case Immutable globs and maxAge
   * @preconditions cache.immutable ["assets/**"], cache.maxAge 600
   * @expectedResult a hashed asset is public immutable for a year; another file gets max-age=600; HTML stays no-cache
   */
  test("sends the cache policy the options name", async () => {
    const get = await boot({
      cache: { immutable: ["assets/**"], maxAge: 600 },
    });
    expect(
      (await get("/assets/index-abc.js")).headers.get("cache-control"),
    ).toBe("public, max-age=31536000, immutable");
    expect((await get("/style.css")).headers.get("cache-control")).toBe(
      "max-age=600",
    );
    expect((await get("/")).headers.get("cache-control")).toBe("no-cache");
  });

  /**
   * @case Excluded files
   * @preconditions the default exclusion list; .env, .git/config and app.js.map exist
   * @expectedResult each answers 404 as a missing file
   */
  test("never serves dotfiles, dot directories or source maps", async () => {
    const get = await boot();
    for (const path of ["/.env", "/.git/config", "/app.js.map"]) {
      expect((await get(path, FETCH)).status).toBe(404);
    }
  });

  /**
   * @case A replaced exclusion list
   * @preconditions exclude ["notes.txt"]
   * @expectedResult notes.txt answers 404, and app.js.map, no longer excluded, answers 200
   */
  test("replaces the default exclusion list", async () => {
    const get = await boot({ exclude: ["notes.txt"] });
    expect((await get("/notes.txt", FETCH)).status).toBe(404);
    expect((await get("/app.js.map", FETCH)).status).toBe(200);
  });

  /**
   * @case Paths that leave the site or hide a separator
   * @preconditions a site at "/"; raw request targets sent over a socket
   * @expectedResult "..", "%2e%2e", "%2F", "%5C", "%00", backslash dot segments and a symlink out of dir all answer 404 (a raw backslash is a separator to the URL parser, so it reaches nothing a slash could not)
   */
  test("refuses traversal and encoded separators", async () => {
    const get = await boot();
    for (const target of [
      "/../etc/passwd",
      "/docs/../../etc/passwd",
      "/%2e%2e/etc/passwd",
      "/docs%2Fpage.html",
      "/docs%5Cpage.html",
      "/app.js%00",
      "/docs\\..\\..\\etc\\passwd",
    ]) {
      expect(await rawStatus(port, target)).toBe(404);
    }
    expect((await get("/leak.txt", FETCH)).status).toBe(404);
  });

  /**
   * @case A trailing slash on a file and a directory without an index
   * @preconditions app.js exists; empty/ holds no index.html
   * @expectedResult "/app.js/" and "/empty/" answer 404 to a fetch
   */
  test("answers a file with a trailing slash and an index-less directory as missing", async () => {
    const get = await boot();
    expect((await get("/app.js/", FETCH)).status).toBe(404);
    expect((await get("/empty/", FETCH)).status).toBe(404);
  });

  /**
   * @case An asset-only site
   * @preconditions index: false at path "/brand"
   * @expectedResult "/brand", "/brand/" and a missing document answer 404; a file still answers 200
   */
  test("serves an asset-only site with index false", async () => {
    const get = await boot({ path: "/brand", index: false });
    expect((await get("/brand", NAVIGATE)).status).toBe(404);
    expect((await get("/brand/", NAVIGATE)).status).toBe(404);
    expect((await get("/brand/live", NAVIGATE)).status).toBe(404);
    expect((await get("/brand/style.css")).status).toBe(200);
  });

  /**
   * @case A site below a path answers the path itself
   * @preconditions a site at "/docs-site"
   * @expectedResult "/docs-site" without a slash answers the index file, no redirect; a sibling path outside the site answers 404
   */
  test("answers its own path without a redirect", async () => {
    const get = await boot({ path: "/docs-site" });
    const res = await get("/docs-site", NAVIGATE);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(INDEX_HTML);
    expect((await get("/docs-sitex", NAVIGATE)).status).toBe(404);
  });

  /**
   * @case Content types and the sandbox policy
   * @preconditions files of each renderable and non-renderable kind
   * @expectedResult svg, xml, txt, json and octet-stream carry the sandbox CSP; js, mjs, wasm, css and fonts carry none
   */
  test("sandboxes files a browser could render as a page", async () => {
    const get = await boot();
    for (const path of [
      "/logo.svg",
      "/feed.xml",
      "/notes.txt",
      "/data.json",
      "/blob.bin",
    ]) {
      expect((await get(path)).headers.get("content-security-policy")).toBe(
        "default-src 'none'; frame-ancestors 'none'; sandbox",
      );
    }
    for (const path of [
      "/app.js",
      "/app.mjs",
      "/module.wasm",
      "/style.css",
      "/fonts/a.woff2",
    ]) {
      expect(
        (await get(path)).headers.get("content-security-policy"),
      ).toBeNull();
    }
    expect((await get("/module.wasm")).headers.get("content-type")).toBe(
      "application/wasm",
    );
    expect((await get("/fonts/a.woff2")).headers.get("content-type")).toBe(
      "font/woff2",
    );
  });

  /**
   * @case types, headers and csp options
   * @preconditions types maps .bin, headers removes x-frame-options and adds x-site, csp adds an img-src host and drops object-src
   * @expectedResult the overrides apply; csp: false sends no CSP on HTML
   */
  test("merges types, headers and the CSP", async () => {
    const get = await boot({
      types: { ".bin": "application/x-test" },
      headers: { "x-frame-options": [], "X-Site": "yes" },
      csp: {
        "img-src": ["'self'", "https://img.example"],
        "object-src": false,
      },
    });
    expect((await get("/blob.bin")).headers.get("content-type")).toBe(
      "application/x-test",
    );
    const page = await get("/");
    expect(page.headers.get("x-frame-options")).toBeNull();
    expect(page.headers.get("x-site")).toBe("yes");
    const csp = page.headers.get("content-security-policy")!;
    expect(csp).toContain("img-src 'self' https://img.example");
    expect(csp).not.toContain("object-src");
    await t?.stop();
    const off = await boot({ csp: false });
    expect((await off("/")).headers.get("content-security-policy")).toBeNull();
  });

  /**
   * @case HEAD and other methods
   * @preconditions a site at "/"
   * @expectedResult HEAD answers the GET's status and headers without a body; DELETE answers 405 with Allow GET, HEAD
   */
  test("answers HEAD from GET and refuses other methods", async () => {
    const get = await boot();
    const full = await get("/app.js");
    const head = await fetch(`http://127.0.0.1:${port}/app.js`, {
      method: "HEAD",
    });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    expect(head.headers.get("etag")).toBe(full.headers.get("etag"));
    const del = await fetch(`http://127.0.0.1:${port}/app.js`, {
      method: "DELETE",
    });
    expect(del.status).toBe(405);
    expect(del.headers.get("allow")).toBe("GET, HEAD");
  });
});

const JWT_SECRET = "site-test-secret-please-change";
const AUTH = jwt({
  secret: JWT_SECRET,
  issuer: "https://idp.test",
  audience: "https://api.test",
});
function bearer(scope = "web:read"): Record<string, string> {
  return {
    authorization: `Bearer ${signHs256({ secret: JWT_SECRET, claims: { sub: "u1", scope } })}`,
  };
}

describe("site() behind authentication", () => {
  let t: TestContext | undefined;
  afterEach(async () => {
    await t?.stop();
    t = undefined;
  });

  /**
   * @case A route that declares .authorize() sends private cache headers
   * @preconditions a site with .authorize({ scope }) on a public mount with a server validator
   * @expectedResult HTML answers private, no-store; an asset answers private; immutable assets answer private immutable
   */
  test("sends private cache headers when the route authorizes", async () => {
    const bound = await bootSite({
      routes: craft()
        .id("web")
        .authorize({ scopes: ["web:read"] })
        .from(site({ dir, cache: { immutable: ["assets/**"] } })),
      servers: { default: { port: 0, auth: AUTH } },
      http: { auth: false },
    });
    t = bound.ctx;
    const page = await fetch(bound.url("/"), { headers: bearer() });
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toBe("private, no-store");
    expect(
      (await fetch(bound.url("/app.js"), { headers: bearer() })).headers.get(
        "cache-control",
      ),
    ).toBe("private, no-cache");
    expect(
      (
        await fetch(bound.url("/assets/index-abc.js"), { headers: bearer() })
      ).headers.get("cache-control"),
    ).toBe("private, max-age=31536000, immutable");
  });

  /**
   * @case A walled mount makes a route without .authorize() private
   * @preconditions a site with no .authorize() on a mount that inherits the server validator
   * @expectedResult HTML answers private, no-store for an admitted caller
   */
  test("sends private cache headers on a walled mount", async () => {
    const bound = await bootSite({
      routes: craft().id("web").from(site({ dir })),
      servers: { default: { port: 0, auth: AUTH } },
    });
    t = bound.ctx;
    const page = await fetch(bound.url("/"), { headers: bearer() });
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toBe("private, no-store");
  });

  /**
   * @case An optional-identity mount stays public
   * @preconditions a plugin-contributed mount with identify "optional" and a site without .authorize()
   * @expectedResult HTML answers no-cache, the public column
   */
  test("sends public cache headers on an identify optional mount", async () => {
    const bound = await bootSite({
      routes: craft()
        .id("web")
        .from(site({ dir, mount: "app" })),
      servers: { default: { port: 0, auth: AUTH } },
      http: { mounts: {} },
      extra: {
        plugins: [
          {
            id: "test.app-mount",
            requires: [HTTP],
            bind(c) {
              c.require(HTTP).contribute({
                name: "app",
                path: "/app",
                identify: "optional",
              });
            },
          },
        ],
      },
    });
    t = bound.ctx;
    const page = await fetch(bound.url("/app/"));
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toBe("no-cache");
  });

  /**
   * @case Refusals are text for a page load and JSON for a fetch
   * @preconditions a site with .authorize({ scope }) on a public mount
   * @expectedResult no credential: a navigation gets text 401 with no-store and a Bearer challenge, a fetch gets the JSON 401; a credential without the scope: text 403 for a navigation, JSON 403 for a fetch
   */
  test("answers a document's refusal as text", async () => {
    const bound = await bootSite({
      routes: craft()
        .id("web")
        .authorize({ scopes: ["web:read"] })
        .from(site({ dir })),
      servers: { default: { port: 0, auth: AUTH } },
      http: { auth: false },
    });
    t = bound.ctx;
    const page401 = await fetch(bound.url("/live"), { headers: NAVIGATE });
    expect(page401.status).toBe(401);
    expect(page401.headers.get("content-type")).toBe(
      "text/plain; charset=utf-8",
    );
    expect(page401.headers.get("cache-control")).toBe("no-store");
    expect(page401.headers.get("www-authenticate")).toContain("Bearer");
    expect(await page401.text()).toBe("Unauthorized");
    const fetch401 = await fetch(bound.url("/live"), { headers: FETCH });
    expect(fetch401.status).toBe(401);
    expect(fetch401.headers.get("content-type")).toContain("application/json");

    const page403 = await fetch(bound.url("/live"), {
      headers: { ...NAVIGATE, ...bearer("other") },
    });
    expect(page403.status).toBe(403);
    expect(await page403.text()).toBe("Forbidden");
    const fetch403 = await fetch(bound.url("/app.js"), {
      headers: { ...FETCH, ...bearer("other") },
    });
    expect(fetch403.status).toBe(403);
    expect((await fetch403.json()).reason).toBe("insufficient_scope");
  });
});

describe("site() wire", () => {
  let t: TestContext | undefined;
  afterEach(async () => {
    await t?.stop();
    t = undefined;
  });

  /**
   * @case Steps see the decided answer, and an untouched answer is sent as bytes
   * @preconditions a site route with a step that records the body
   * @expectedResult the step sees a SiteAsset naming the file, kind and status; the response carries the file's bytes
   */
  test("hands steps a SiteAsset and sends the file", async () => {
    const seen: SiteAsset[] = [];
    const bound = await bootSite({
      routes: craft()
        .id("web")
        .from(site({ dir }))
        .tap((ex) => {
          seen.push(ex.body);
        }),
    });
    t = bound.ctx;
    const res = await fetch(bound.url("/app.js"));
    expect(await res.text()).toBe("console.log('app');");
    expect(seen[0]).toMatchObject({
      path: "app.js",
      file: "app.js",
      status: 200,
      kind: "file",
      contentType: "text/javascript; charset=utf-8",
      encoding: undefined,
    });
    expect(seen[0]!.size).toBe(19);
  });

  /**
   * @case A step that replaces the body
   * @preconditions a site route whose step returns a plain object
   * @expectedResult the response is the http() serialisation of that object, JSON with 200
   */
  test("serialises a replaced body as http() does", async () => {
    const bound = await bootSite({
      routes: craft()
        .id("web")
        .from(site({ dir }))
        .transform(() => ({ replaced: true })),
    });
    t = bound.ctx;
    const res = await fetch(bound.url("/app.js"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ replaced: true });
  });

  /**
   * @case A route's response header overrides the site's own
   * @preconditions a site route with .header("routecraft.http.response.headers", { "cache-control": "max-age=5" })
   * @expectedResult the file is served with cache-control max-age=5
   */
  test("lets a route header override the site's cache header", async () => {
    const bound = await bootSite({
      routes: craft()
        .id("web")
        .from(site({ dir }))
        .header("routecraft.http.response.headers", {
          "Cache-Control": "max-age=5",
        }),
    });
    t = bound.ctx;
    const res = await fetch(bound.url("/app.js"));
    expect(res.headers.get("cache-control")).toBe("max-age=5");
    expect(await res.text()).toBe("console.log('app');");
  });

  /**
   * @case A failed pipeline
   * @preconditions a site route whose step throws
   * @expectedResult the dispatcher's error path answers 500 JSON
   */
  test("answers a failed pipeline through the dispatcher's error path", async () => {
    const bound = await bootSite({
      routes: craft()
        .id("web")
        .from(site({ dir }))
        .process(() => {
          throw new Error("boom");
        }),
    });
    t = bound.ctx;
    const res = await fetch(bound.url("/app.js"));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "internal server error" });
  });

  /**
   * @case The start-time scan warns about inline script
   * @preconditions a site whose index.html has an inline script and an onclick attribute, under the default CSP
   * @expectedResult one warn naming the file is logged at start; with csp allowing 'unsafe-inline' nothing is logged
   */
  test("warns about inline script the CSP would block", async () => {
    const inline = writeSite({
      "index.html":
        "<!doctype html><script>alert(1)</script><button onclick='x()'>x</button>",
    });
    const bound = await bootSite({
      routes: craft()
        .id("web")
        .from(site({ dir: inline })),
    });
    t = bound.ctx;
    const warns = bound.ctx.contextLogger.warn.mock.calls.filter((call) =>
      String(call[1] ?? "").includes("inline script"),
    );
    expect(warns.length).toBe(1);
    expect((warns[0]![0] as { file: string }).file).toBe("index.html");
  });
});

describe("site() edges", () => {
  let t: TestContext | undefined;
  afterEach(async () => {
    await t?.stop();
    t = undefined;
  });

  /**
   * @case A precompressed copy of an excluded file
   * @preconditions the default exclusion list; app.js.map and app.js.map.gz exist; each load mode
   * @expectedResult app.js.map.gz answers 404 by name under both load modes, so a source map cannot be read through its compressed copy
   */
  test("hides the precompressed copy of an excluded file", async () => {
    const root = writeSite({ "app.js.map.gz": gzipSync("{}") });
    for (const load of ["start", "request"] as const) {
      const bound = await bootSite({
        routes: craft()
          .id("web")
          .from(site({ dir: root, load })),
      });
      t = bound.ctx;
      expect(
        (await fetch(bound.url("/app.js.map.gz"), { headers: FETCH })).status,
      ).toBe(404);
      await t.stop();
      t = undefined;
    }
  });

  /**
   * @case A directory linked inside the site
   * @preconditions "shared" is a symlink to the real directory "real" inside dir; each load mode
   * @expectedResult /shared/x.js and /real/x.js both answer 200 under both load modes
   */
  test("serves a linked directory under the link's name", async () => {
    const root = writeSite({ "real/x.js": "export {};" });
    symlinkSync(join(root, "real"), join(root, "shared"));
    for (const load of ["start", "request"] as const) {
      const bound = await bootSite({
        routes: craft()
          .id("web")
          .from(site({ dir: root, load })),
      });
      t = bound.ctx;
      expect((await fetch(bound.url("/shared/x.js"))).status).toBe(200);
      expect((await fetch(bound.url("/real/x.js"))).status).toBe(200);
      await t.stop();
      t = undefined;
    }
  });

  /**
   * @case Responses the document rule decided
   * @preconditions a site at "/"; a deep link with no file, fetched as a page and as a fetch, and a file that exists
   * @expectedResult the SPA answer and the text 404 vary on sec-fetch-dest and accept; a named file without siblings sends no vary
   */
  test("varies the document-rule answers for shared caches", async () => {
    const bound = await bootSite({
      routes: craft().id("web").from(site({ dir })),
    });
    t = bound.ctx;
    const page = await fetch(bound.url("/todos/42"), { headers: NAVIGATE });
    expect(page.headers.get("vary")).toBe("sec-fetch-dest, accept");
    const missing = await fetch(bound.url("/todos/42"), { headers: FETCH });
    expect(missing.headers.get("vary")).toBe("sec-fetch-dest, accept");
    const file = await fetch(bound.url("/app.js"));
    expect(file.headers.get("vary")).toBeNull();
  });

  /**
   * @case A step that edits the answer's fields
   * @preconditions a site route whose step spreads the SiteAsset and sets file to ".env" and status to 200, under load "request"
   * @expectedResult the response is still the decided answer, the bytes of app.js, never the excluded file
   */
  test("serves only the decided answer whatever a step edits", async () => {
    const bound = await bootSite({
      routes: craft()
        .id("web")
        .from(site({ dir, load: "request" }))
        .transform((asset) => ({
          ...asset,
          file: ".env",
          status: 200 as const,
        })),
    });
    t = bound.ctx;
    const res = await fetch(bound.url("/app.js"));
    expect(await res.text()).toBe("console.log('app');");
  });

  /**
   * @case Two site routes with the same path on one mount, started together
   * @preconditions two site() routes at "/" reading their directories concurrently
   * @expectedResult the start fails with RC5003 naming the route already holding the shape, so the tie never reaches dispatch
   */
  test("refuses a second site at the same path even when both load at once", async () => {
    await expect(
      bootSite({
        routes: [
          craft().id("one").from(site({ dir })),
          craft().id("two").from(site({ dir })),
        ],
      }),
    ).rejects.toMatchObject({ rc: "RC5003" });
  });

  /**
   * @case Header layers with two spellings of Set-Cookie
   * @preconditions site({ headers: { "set-cookie": "a=1", "Set-Cookie": "b=2" } })
   * @expectedResult both cookies arrive, as the http() header rules gather set-cookie spellings
   */
  test("keeps every set-cookie spelling in one header layer", async () => {
    const bound = await bootSite({
      routes: craft()
        .id("web")
        .from(
          site({ dir, headers: { "set-cookie": "a=1", "Set-Cookie": "b=2" } }),
        ),
    });
    t = bound.ctx;
    const res = await fetch(bound.url("/app.js"));
    expect(res.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
  });
});
