import { afterEach, describe, expect, mock, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  MemoryDeferralStore,
  craft,
  direct,
  noop,
  type CraftConfig,
} from "@routecraft/routecraft";
import { testContext, type TestContext } from "@routecraft/testing";
import { agent, agentPlugin, llmPlugin } from "../src/index.ts";
import { MemorySessionStore } from "../src/agent/session/index.ts";
import { scriptedLlm } from "./helpers/scripted-llm.ts";
import { MODEL } from "./helpers/defer-fixtures.ts";

const llm = scriptedLlm([]);
mock.module("../src/llm/providers/index.ts", () => ({
  callLlm: llm.callLlm,
  streamLlm: llm.streamLlm,
}));

/**
 * What the `/ops/agent-sessions` resource answers, pinned on the wire before
 * `/ops` became an http mount. A diff here is a regression or a break the
 * ticket names; regenerate with UPDATE_OPS_PARITY=1 only for the latter.
 */
const SNAPSHOT = join(
  import.meta.dir,
  "agent-session-ops-parity.snapshot.json",
);
const HEADERS = ["content-type", "cache-control", "allow", "www-authenticate"];
const ChatMessage = z.object({ session: z.string(), message: z.string() });
type ChatMessage = z.infer<typeof ChatMessage>;

function normalise(text: string): string {
  return text
    .replaceAll(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, "<time>")
    .replaceAll(/"nextCursor":"[^"]+"/g, '"nextCursor":"<cursor>"');
}

describe("agent-sessions wire parity", () => {
  let t: TestContext | undefined;

  afterEach(async () => {
    await t?.stop();
    t = undefined;
  });

  /**
   * @case Every agent-sessions path and refusal answers as it did before /ops became an http mount
   * @preconditions The introspection tier open, a deferral store, and three sessions that each had one turn
   * @expectedResult Status, body and client-relevant headers equal the committed snapshot
   */
  test("the agent-sessions resource answers as pinned", async () => {
    llm.reset();
    llm.script.push({ text: "a" }, { text: "b" }, { text: "c" });
    t = await testContext()
      .with({
        servers: { default: { port: 0, host: "127.0.0.1" } },
        sessions: { store: new MemorySessionStore() },
        deferral: { store: new MemoryDeferralStore() },
        ops: { tiers: { introspection: true } },
        plugins: [
          llmPlugin({ providers: { anthropic: { apiKey: "sk-test" } } }),
          agentPlugin({
            agents: {
              max: {
                description: "Max",
                model: MODEL,
                system: "x",
                user: (ex) => (ex.body as { message: string }).message,
              },
            },
          }),
        ],
      } as CraftConfig)
      .routes([
        craft()
          .id("chat")
          .input({ body: ChatMessage })
          .from(direct())
          .to(agent<ChatMessage>("max", { session: (ex) => ex.body.session }))
          .to(noop()),
      ])
      .build();
    let port: number | undefined;
    t.ctx.on("server:listening", ({ details }) => {
      port = details.port;
    });
    await t.startAndWaitReady();
    for (const session of ["s1", "s2", "s3"]) {
      await t.client.sendDirect("chat", { session, message: "hi" });
    }
    const base = `http://127.0.0.1:${String(port)}`;

    const observed: Record<string, unknown> = {};
    async function observe(name: string, path: string, init?: RequestInit) {
      const res = await fetch(`${base}${path}`, init);
      const headers: Record<string, string> = {};
      for (const header of HEADERS) {
        const value = res.headers.get(header);
        if (value !== null) headers[header] = value;
      }
      const text = normalise(await res.text());
      observed[name] = {
        status: res.status,
        headers,
        body: text === "" ? null : (JSON.parse(text) as unknown),
      };
    }

    await observe("list", "/ops/agent-sessions");
    await observe("first page", "/ops/agent-sessions?limit=2");
    const cursor = encodeURIComponent(
      (
        (await (await fetch(`${base}/ops/agent-sessions?limit=2`)).json()) as {
          nextCursor: string;
        }
      ).nextCursor,
    );
    await observe("second page", `/ops/agent-sessions?limit=2&after=${cursor}`);
    await observe(
      "cursor under another filter",
      `/ops/agent-sessions?agent=other&after=${cursor}`,
    );
    await observe("bad limit", "/ops/agent-sessions?limit=0");
    await observe("by agent", "/ops/agent-sessions?agent=other");
    await observe("one", "/ops/agent-sessions/s1");
    await observe(
      "unknown id needing encoding",
      `/ops/agent-sessions/${encodeURIComponent("a/b#c%d")}`,
    );
    await observe("pair path", "/ops/agent-sessions/max/s1");
    await observe("post", "/ops/agent-sessions", { method: "POST" });

    if (process.env["UPDATE_OPS_PARITY"] === "1") {
      writeFileSync(SNAPSHOT, `${JSON.stringify(observed, null, 2)}\n`);
    }
    expect(existsSync(SNAPSHOT)).toBe(true);
    expect(observed).toEqual(
      JSON.parse(readFileSync(SNAPSHOT, "utf8")) as Record<string, unknown>,
    );
  }, 30_000);
});
