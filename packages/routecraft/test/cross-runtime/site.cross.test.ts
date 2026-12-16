import { describe, test, expect, afterEach, beforeAll } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync } from "node:zlib";
import { testContext, type TestContext } from "@routecraft/testing";
import {
  craft,
  site,
  type CraftConfig,
  type EventName,
} from "@routecraft/routecraft";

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

async function boot(): Promise<{
  ctx: TestContext;
  base: string;
  port: number;
}> {
  let port = 0;
  const ctx = await testContext()
    .on(
      "server:listening" as EventName,
      ((payload: { details: unknown }) => {
        port = (payload.details as { port: number }).port;
      }) as Parameters<ReturnType<typeof testContext>["on"]>[1],
    )
    .routes(
      craft()
        .id("web")
        .from(site({ dir, cache: { immutable: ["assets/**"] } })),
    )
    .with({
      servers: { default: { host: "127.0.0.1", port: 0 } },
      http: { server: "default" },
    } as CraftConfig)
    .build();
  await ctx.startAndWaitReady();
  expect(port).toBeGreaterThan(0);
  return { ctx, base: `http://127.0.0.1:${port}`, port };
}

function rawStatus(port: number, target: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.write(
        `GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`,
      );
    });
    let data = "";
    socket.on("data", (chunk) => (data += chunk.toString("latin1")));
    socket.on("end", () =>
      resolve(Number(/^HTTP\/1\.[01] (\d{3})/.exec(data)?.[1])),
    );
    socket.on("error", reject);
  });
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
