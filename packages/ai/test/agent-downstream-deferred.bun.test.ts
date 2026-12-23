import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { z } from "zod";
import { craft, direct, MemoryDeferralStore } from "@routecraft/routecraft";
import { testContext, type TestContext } from "@routecraft/testing";
import {
  agent,
  agentPlugin,
  directTool,
  llmPlugin,
  tools,
} from "../src/index.ts";
import { DEFERRED_TOOL_PLACEHOLDER } from "../src/agent/deferral-state.ts";
import { downstreamDeferred } from "../src/agent/downstream-deferred.ts";
import { recordsFor } from "./helpers/session-stores.ts";
import { scriptedLlm } from "./helpers/scripted-llm.ts";
import { MODEL } from "./helpers/defer-fixtures.ts";
import { sessionsOf } from "./helpers/hosts.ts";

const llm = scriptedLlm([]);
mock.module("../src/llm/providers/index.ts", () => ({
  callLlm: llm.callLlm,
  streamLlm: llm.streamLlm,
}));

/** Capture every session write, including inbox values consumed before inspection. */
function observedSessions(store: MemoryDeferralStore, writes: string[]) {
  return new Proxy(recordsFor(store), {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key === "create" || key === "replace") {
        return (...args: unknown[]) => {
          writes.push(JSON.stringify(args));
          return Reflect.apply(value, target, args);
        };
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** Bound a wait for an autonomous inbox turn so a missing delivery fails. */
async function waitForCalls(count: number): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (llm.calls.length < count && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(llm.calls).toHaveLength(count);
}

const NOTICE = {
  message: "This waits for a person's approval.",
  url: "https://harness.example/policy/approvals/42",
};

/** The forms in which a tool result carries a route's acknowledgment. */
const FORMS: Record<string, (receipt: unknown) => unknown> = {
  "as received": (receipt) => receipt,
  "JSON round trip": (receipt) => JSON.parse(JSON.stringify(receipt)),
  "unknown key": (receipt) => ({ ...(receipt as object), later: true }),
  "2025 envelope": (receipt) => ({
    result: JSON.parse(JSON.stringify(receipt)),
  }),
  "JSON text": (receipt) => JSON.stringify(receipt),
  "JSON text of the envelope": (receipt) => JSON.stringify({ result: receipt }),
};

describe("downstream deferral token boundary", () => {
  let t: TestContext | undefined;
  beforeEach(() => llm.reset());
  afterEach(async () => {
    if (t) await t.stop();
    t = undefined;
  });

  /**
   * @case A downstream receipt is replaced before model results and snapshots are recorded
   * @preconditions A session tool's own handler calls a static defer route that gives a message and a url, and returns the acknowledgment in each form a tool result carries one: as received, after a JSON round trip, with a key this release does not know, in the 2025 MCP result envelope, and as JSON text
   * @expectedResult The model receives only a pending marker with the message and the url; no prompt, session write, or tool snapshot contains the real token, and the action stays waiting
   */
  test.each(Object.keys(FORMS))(
    "ordinary result hides the token (%s)",
    async (form) => {
      const store = new MemoryDeferralStore();
      const writes: string[] = [];
      const snapshots: unknown[] = [];
      let token = "";
      let actionRuns = 0;
      t = await testContext()
        .with({
          deferral: { store },
          sessions: { store: observedSessions(store, writes) },
          plugins: [
            llmPlugin({ providers: { anthropic: { apiKey: "sk-test" } } }),
            agentPlugin({
              functions: {
                park: {
                  description: "A transport-returned acknowledgment",
                  input: z.object({}),
                  handler: async () => {
                    const receipt = await t!.client.sendDirect("park", {});
                    return FORMS[form]!(receipt);
                  },
                },
              },
              agents: {
                reviewer: {
                  description: "Review",
                  model: MODEL,
                  system: "test",
                  tools: tools(["park"]),
                },
              },
            }),
          ],
        })
        .routes([
          craft()
            .id("park")
            .description("Ask approval")
            .input({ body: z.object({}) })
            .from(direct())
            .process((ex) => {
              token = ex.deferral.token;
              return ex;
            })
            .defer({ ttl: "1h", ...NOTICE })
            .process((ex) => {
              actionRuns++;
              return ex;
            }),
          craft()
            .id("chat")
            .from(direct())
            .to(agent("reviewer", { session: () => "review-session" })),
        ])
        .build();
      t.ctx.on(
        "route:agent:tool:result",
        ({ details }) => {
          snapshots.push(details._snapshot);
        },
        { snapshots: true },
      );
      await t.startAndWaitReady();
      llm.script.push(
        { toolCalls: [{ toolName: "park", input: {} }] },
        { text: "Waiting for approval." },
      );
      const reply = await t.client.sendDirect("chat", "ask");
      expect(token.length).toBeGreaterThan(0);
      expect(snapshots).toEqual([
        { output: { ...DEFERRED_TOOL_PLACEHOLDER, ...NOTICE } },
      ]);
      for (const captured of [
        JSON.stringify(llm.calls),
        JSON.stringify(reply),
        JSON.stringify(snapshots),
        writes.join("\n"),
      ]) {
        expect(captured).not.toContain(token);
      }
      expect(actionRuns).toBe(0);
      expect(
        await store.list({ state: "waiting", routeId: "park", limit: 10 }),
      ).toHaveLength(1);
    },
  );

  /**
   * @case A result that is no acknowledgment is left alone
   * @preconditions Values that share a part of its shape: no token, another status, an envelope with a second key, text that mentions the key but is not JSON, and null
   * @expectedResult None is read as a downstream park
   */
  test.each([
    { status: "deferred", deferralId: "d-1" },
    { status: "paid", deferralId: "d-1", token: "t-1" },
    { result: { status: "deferred", deferralId: "d", token: "t" }, more: 1 },
    'The field "deferralId" names the deferral.',
    null,
  ])("%j is not an acknowledgment", (value) => {
    expect(downstreamDeferred(value)).toBeUndefined();
  });

  /**
   * @case A background route that completes with another route's park acknowledgment cannot hand its token to the session
   * @preconditions A background tool over a route that does not park itself but forwards to one that does, so execution one completes with the Deferred as its body; the first turn ends before that route finishes
   * @expectedResult Delivery fails explicitly with AI1006, the handle settles, no model or persisted session sees the token, and the downstream approval remains pending without executing its action
   */
  test("a proxied park fails delivery safely without leaking or completing the pending action", async () => {
    const store = new MemoryDeferralStore();
    const writes: string[] = [];
    const snapshots: unknown[] = [];
    const failures: unknown[] = [];
    let token = "";
    let actionRuns = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    t = await testContext()
      .with({
        deferral: { store },
        sessions: { store: observedSessions(store, writes) },
        shutdown: { timeout: 500 },
        plugins: [
          llmPlugin({ providers: { anthropic: { apiKey: "sk-test" } } }),
          agentPlugin({
            functions: { park: directTool("proxy", { background: true }) },
            agents: {
              reviewer: {
                description: "Review",
                model: MODEL,
                system: "test",
                tools: tools(["park"]),
              },
            },
          }),
        ],
      })
      .routes([
        craft()
          .id("park")
          .description("Ask approval")
          .input({ body: z.object({}) })
          .from(direct())
          .process(async (ex) => {
            await gate;
            token = ex.deferral.token;
            return ex;
          })
          .defer({ ttl: "1h" })
          .process((ex) => {
            actionRuns++;
            return ex;
          }),
        craft()
          .id("proxy")
          .description("Answers with the approval route's acknowledgment")
          .input({ body: z.object({}) })
          .from(direct())
          .transform(() => t!.client.sendDirect("park", {})),
        craft()
          .id("chat")
          .from(direct())
          .to(agent("reviewer", { session: () => "review-session" })),
      ])
      .build();
    t.ctx.on("route:agent:tool:result", ({ details }) => {
      snapshots.push(details._snapshot);
    });
    t.ctx.on("route:agent:session:background:failed", ({ details }) => {
      failures.push(details);
    });
    try {
      await t.startAndWaitReady();
      llm.script.push(
        { toolCalls: [{ toolName: "park", input: {} }] },
        { text: "Waiting." },
      );
      await t.client.sendDirect("chat", "ask");
      llm.script.push({
        text: "The application must handle this pending approval.",
      });
      release();
      await waitForCalls(2);
      await t.ctx.getRouteById("chat")!.drain();
      expect(token.length).toBeGreaterThan(0);
      expect(failures).toHaveLength(1);
      expect(JSON.stringify(llm.calls[1])).toContain("AI1006");
      expect(JSON.stringify(llm.calls[1])).toContain("still awaiting approval");
      for (const captured of [
        JSON.stringify(llm.calls),
        JSON.stringify(snapshots),
        JSON.stringify(failures),
        writes.join("\n"),
      ]) {
        expect(captured).not.toContain(token);
      }
      expect(
        (await sessionsOf(t.ctx).summary("review-session", "operator"))
          ?.background,
      ).toBe(0);
      expect(actionRuns).toBe(0);
      expect(
        await store.list({ state: "waiting", routeId: "park", limit: 10 }),
      ).toHaveLength(1);
    } finally {
      release();
    }
  });
});
