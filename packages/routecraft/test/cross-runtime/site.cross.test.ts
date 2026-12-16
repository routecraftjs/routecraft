import { describe, test, expect, afterAll, afterEach, beforeAll } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync } from "node:zlib";
import type { TestContext } from "@routecraft/testing";
import { craft, site } from "@routecraft/routecraft";
import { bootSite, rawStatus } from "../site/fixture";

/**
 * Cross-runtime contract for `site()`: the same answers from `Bun.serve` and
 * from the node:http shim, which copies headers and bodies differently
 * (bytes, a 304 without a body, HEAD, content coding).
 */

const INDEX = "<!doctype html><div id=root></div>";
const SCRIPT = "console.log('a');".repeat(10);
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "rc-site-cross-"));
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "index.html"), INDEX);
  writeFileSync(join(dir, "assets", "a.js"), SCRIPT);
  writeFileSync(join(dir, "assets", "a.js.br"), brotliCompressSync(SCRIPT));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function boot(): Promise<{
  ctx: TestContext;
  base: string;
  port: number;
}> {
  const { ctx, port, url } = await bootSite({
    routes: craft()
      .id("web")
      .from(site({ dir, cache: { immutable: ["assets/**"] } })),
    servers: { default: { host: "127.0.0.1", port: 0 } },
  });
  return { ctx, base: url(""), port };
}

describe("site() (cross-runtime contract)", () => {
  let t: TestContext | undefined;
  afterEach(async () => {
    await t?.stop();
    t = undefined;
  });

  /**
   * @case Files, deep links, revalidation, content coding and HEAD
   * @preconditions a site with an index, a hashed script and its br sibling
   * @expectedResult the same statuses, headers and bodies on either server
   */
  test("answers the same on both servers", async () => {
    const { ctx, base, port } = await boot();
    t = ctx;
    const page = await fetch(`${base}/live`, {
      headers: { "sec-fetch-dest": "document", accept: "text/html" },
    });
    expect(page.status).toBe(200);
    expect(await page.text()).toBe(INDEX);
    expect(page.headers.get("content-security-policy")).toContain(
      "default-src 'none'",
    );

    const script = await fetch(`${base}/assets/a.js`, {
      headers: { "accept-encoding": "br" },
    });
    expect(script.headers.get("content-encoding")).toBe("br");
    expect(script.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(await script.text()).toBe(SCRIPT);

    const etag = script.headers.get("etag")!;
    const revalidated = await fetch(`${base}/assets/a.js`, {
      headers: { "accept-encoding": "br", "if-none-match": etag },
    });
    expect(revalidated.status).toBe(304);
    expect(await revalidated.text()).toBe("");

    const head = await fetch(`${base}/`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await head.text()).toBe("");

    const missing = await fetch(`${base}/missing.js`);
    expect(missing.status).toBe(404);
    expect(await missing.text()).toBe("not found");
    expect(await rawStatus(port, "/%2e%2e/etc/passwd")).toBe(404);
  });
});
