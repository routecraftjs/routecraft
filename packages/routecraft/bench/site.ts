/**
 * Requests per second for a 50 KB immutable asset served by a `site()` route
 * against a bare `http()` route returning the same bytes, each with and
 * without a tracer provider exporting spans. Recorded in a PR description;
 * no budget, because both arms share one process and one socket and the
 * number that matters is the ratio.
 *
 * Usage, from the repo root: bun packages/routecraft/bench/site.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import {
  ContextBuilder,
  craft,
  http,
  site,
  telemetryPlugin,
} from "../src/index.ts";

const REQUESTS = 5_000;
const CONCURRENCY = 32;
const bytes = new Uint8Array(50 * 1024).fill(97);
const dir = mkdtempSync(join(tmpdir(), "rc-site-bench-"));
mkdirSync(join(dir, "assets"));
writeFileSync(join(dir, "index.html"), "<!doctype html>");
writeFileSync(join(dir, "assets", "a.js"), bytes);

async function measure(kind: "site" | "http", spans: boolean): Promise<number> {
  let port = 0;
  const exporter = new InMemorySpanExporter();
  const route =
    kind === "site"
      ? craft()
          .id("bench")
          .from(site({ dir, cache: { immutable: ["assets/**"] } }))
      : craft()
          .id("bench")
          .from(http({ path: "/assets/a.js" }))
          .transform(() => bytes);
  const { context } = await new ContextBuilder()
    .with({
      servers: { default: { port: 0, host: "127.0.0.1" } },
      http: {},
      plugins: spans
        ? [
            telemetryPlugin({
              disableSqlite: true,
              tracerProvider: new BasicTracerProvider({
                spanProcessors: [new SimpleSpanProcessor(exporter)],
              }),
            }),
          ]
        : [],
    })
    .on("server:listening", ({ details }) => {
      port = (details as { port: number }).port;
    })
    .routes(route)
    .build();
  void context.start();
  await context.whenStarted();
  const url = `http://127.0.0.1:${port}/assets/a.js`;
  try {
    const run = async (count: number) => {
      let next = 0;
      await Promise.all(
        Array.from({ length: CONCURRENCY }, async () => {
          while (next++ < count) await (await fetch(url)).arrayBuffer();
        }),
      );
    };
    await run(500);
    exporter.reset();
    const started = performance.now();
    await run(REQUESTS);
    return REQUESTS / ((performance.now() - started) / 1000);
  } finally {
    await context.stop();
  }
}

const rows: string[] = [
  "| Route | Spans exported | Requests/s |",
  "| --- | --- | --- |",
];
try {
  for (const spans of [false, true]) {
    for (const kind of ["http", "site"] as const) {
      const rps = await measure(kind, spans);
      rows.push(`| ${kind}() | ${spans ? "yes" : "no"} | ${Math.round(rps)} |`);
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
process.stdout.write(`${rows.join("\n")}\n`);
