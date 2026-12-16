import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync, brotliCompressSync } from "node:zlib";
import { bootServer, testContext, type TestContext } from "@routecraft/testing";
import type { CraftConfig, EventName } from "@routecraft/routecraft";

const created: string[] = [];

/** A new temporary directory, removed by {@link removeTempDirs}. */
export function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}

/** Remove every directory {@link tempDir} and {@link writeSite} made; call from `afterAll`. */
export function removeTempDirs(): void {
  for (const dir of created.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The page every fixture site serves as its index and SPA file. */
export const INDEX_HTML =
  '<!doctype html><html><head><script type="module" src="/app.js"></script></head><body><div id="root"></div></body></html>';

/**
 * Write a built-app directory: an index, scripts, a hashed asset with
 * precompressed siblings, renderable files, excluded files, a nested docs
 * directory, a custom 404 page, and a symlink that leaves the directory.
 */
export function writeSite(
  files: Record<string, string | Uint8Array> = {},
): string {
  const root = tempDir("rc-site-");
  const outside = tempDir("rc-site-outside-");
  writeFileSync(join(outside, "secret.txt"), "outside");
  const assetJs = "console.log('asset');".repeat(20);
  const defaults: Record<string, string | Uint8Array> = {
    "index.html": INDEX_HTML,
    "app.js": "console.log('app');",
    "app.mjs": "export {};",
    "app.js.map": "{}",
    "assets/index-abc.js": assetJs,
    "assets/index-abc.js.br": brotliCompressSync(assetJs),
    "assets/index-abc.js.gz": gzipSync(assetJs),
    "style.css": "body{}",
    "logo.svg": "<svg xmlns='http://www.w3.org/2000/svg'></svg>",
    "feed.xml": "<rss/>",
    "data.json": "{}",
    "notes.txt": "notes",
    "blob.bin": new Uint8Array([1, 2, 3]),
    "module.wasm": new Uint8Array([0, 97, 115, 109]),
    "fonts/a.woff2": new Uint8Array([1]),
    ".env": "SECRET=1",
    ".git/config": "[core]",
    "docs/index.html": "<!doctype html><p>docs</p>",
    "docs/page.html": "<!doctype html><p>page</p>",
    "empty/readme.txt": "no index here",
    "404.html": "<!doctype html><p>missing</p>",
    ...files,
  };
  for (const [name, content] of Object.entries(defaults)) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  symlinkSync(join(outside, "secret.txt"), join(root, "leak.txt"));
  return root;
}

/** Boot a context with the given routes and http config on an ephemeral port. */
export async function bootSite(options: {
  routes: Parameters<ReturnType<typeof testContext>["routes"]>[0];
  http?: CraftConfig["http"];
  servers?: CraftConfig["servers"];
  extra?: Partial<CraftConfig>;
  events?: Partial<Record<EventName, (ev: { details: unknown }) => void>>;
}): Promise<{ ctx: TestContext; port: number; url: (path: string) => string }> {
  const { ctx, port } = await bootServer((builder) => {
    let b = builder.routes(options.routes).with({
      servers: options.servers ?? { default: { port: 0 } },
      http: options.http ?? {},
      ...(options.extra ?? {}),
    } as CraftConfig);
    for (const [name, handler] of Object.entries(options.events ?? {})) {
      b = b.on(
        name as EventName,
        handler as Parameters<ReturnType<typeof testContext>["on"]>[1],
      );
    }
    return b;
  });
  return { ctx, port, url: (path) => `http://127.0.0.1:${port}${path}` };
}

/** Headers a browser sends when it loads a page. */
export const NAVIGATE: Record<string, string> = {
  "sec-fetch-dest": "document",
  "sec-fetch-mode": "navigate",
  "sec-fetch-site": "none",
  accept: "text/html,application/xhtml+xml,*/*;q=0.8",
};

/** Headers a page's `fetch()` sends. */
export const FETCH: Record<string, string> = {
  "sec-fetch-dest": "empty",
  "sec-fetch-mode": "cors",
  "sec-fetch-site": "same-origin",
  accept: "application/json",
};

/**
 * Send one GET with the request target exactly as given, bypassing the URL
 * normalisation `fetch` applies (`..` segments, `%2e`), and return the
 * status code.
 */
export async function rawStatus(port: number, target: string): Promise<number> {
  const { connect } = await import("node:net");
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.write(
        `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nAccept: */*\r\nConnection: close\r\n\r\n`,
      );
    });
    let data = "";
    socket.on("data", (chunk) => {
      data += chunk.toString("latin1");
    });
    socket.on("end", () => {
      const match = /^HTTP\/1\.[01] (\d{3})/.exec(data);
      if (match) resolve(Number(match[1]));
      else
        reject(
          new Error(`no status line in ${JSON.stringify(data.slice(0, 80))}`),
        );
    });
    socket.on("error", reject);
  });
}
