import { afterEach, describe, expect, test } from "vitest";
import {
  craft,
  definePlugin,
  direct,
  METER,
  simple,
  type Meter,
} from "@routecraft/routecraft";
import {
  asDeferred,
  spy,
  testContext,
  type TestContext,
} from "@routecraft/testing";
import { APICallError, simulateReadableStream, stepCountIs, tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";
import {
  agent,
  agentPlugin,
  llm,
  LLM,
  llmPlugin,
  tools,
} from "../src/index.ts";
import {
  reportModelCalls,
  type ModelCall,
  type ModelText,
} from "../src/llm/model-calls.ts";
import { callLlm } from "../src/llm/providers/index.ts";
import type { CallLlmParams } from "../src/llm/providers/llm-utils.ts";
import { streamLlm } from "../src/llm/providers/stream-llm.ts";
import { askFn } from "./helpers/defer-fixtures.ts";

/**
 * One report per model request, driven through the real SDK loop: it is what
 * decides when a request is made again and what a failure looks like. Vitest
 * for the reason the sibling SDK tests give.
 */

const usage = (input: number, output = 1) => ({
  inputTokens: { total: input, noCache: input, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: output, text: output, reasoning: 0 },
});

const costing = (cost: number) => ({ openrouter: { usage: { cost } } });

const refusal = () =>
  new APICallError({
    message: "busy",
    url: "https://provider.test",
    requestBodyValues: { prompt: "SECRET" },
    statusCode: 429,
    responseHeaders: { "retry-after-ms": "1" },
  });

type Answer = "tool" | "text" | "refuse";

/** A model that gives these answers in order, the n-th with n * 10 input tokens. */
function scripted(...answers: Answer[]): MockLanguageModelV3 {
  let made = 0;
  const next = () => {
    const answer = answers[made] ?? "text";
    made += 1;
    if (answer === "refuse") throw refusal();
    const body =
      answer === "tool"
        ? {
            type: "tool-call" as const,
            toolCallId: `call-${String(made)}`,
            toolName: "slow",
            input: "{}",
          }
        : undefined;
    return {
      body,
      ending: {
        finishReason:
          answer === "tool"
            ? { unified: "tool-calls" as const, raw: "tool_calls" }
            : { unified: "stop" as const, raw: "stop" },
        usage: usage(made * 10),
        providerMetadata: costing(made / 1000),
      },
    };
  };
  return new MockLanguageModelV3({
    doGenerate: async () => {
      const { body, ending } = next();
      return {
        ...ending,
        content: [body ?? { type: "text" as const, text: "done" }],
        warnings: [],
      };
    },
    doStream: async () => {
      const { body, ending } = next();
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start" as const, warnings: [] },
            ...(body !== undefined
              ? [body]
              : [
                  { type: "text-start" as const, id: "t" },
                  { type: "text-delta" as const, id: "t", delta: "done" },
                  { type: "text-end" as const, id: "t" },
                ]),
            { type: "finish" as const, ...ending },
          ],
        }),
      };
    },
  });
}

const slow = tool({
  description: "Takes a while",
  inputSchema: z.object({}),
  execute: async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
    return "ok";
  },
});

function params(model: unknown, calls: ModelCall[]): CallLlmParams {
  return {
    config: { provider: "custom", model: model as never },
    modelId: "mock",
    options: { temperature: 0, maxTokens: 16 },
    system: "",
    user: "go",
    tools: { slow },
    stopWhen: stepCountIs(5),
    onModelCall: (call) => calls.push(call),
  };
}

const paths = [
  ["generate", (p: CallLlmParams) => callLlm(p)],
  ["stream", (p: CallLlmParams) => streamLlm({ ...p, onDelta: () => {} })],
] as const;

describe("reporting model requests", () => {
  /**
   * @case A tool loop makes several requests in one call
   * @preconditions A model that calls a 150 ms tool, then answers, reporting a cost each time; generated and streamed
   * @expectedResult One report per request with its own turn, tokens, finish reason and cost, and a duration without the tool
   */
  test.each(paths)("reports each request of a loop: %s", async (_, run) => {
    const calls: ModelCall[] = [];
    const result = await run(params(scripted("tool", "text"), calls));
    expect(result.text).toBe("done");
    expect(calls).toMatchObject([
      {
        turn: 1,
        outcome: "completed",
        finishReason: "tool-calls",
        usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 },
        cost: { amount: 0.001, currency: "USD" },
      },
      {
        turn: 2,
        outcome: "completed",
        finishReason: "stop",
        usage: { inputTokens: 20, outputTokens: 1, totalTokens: 21 },
        cost: { amount: 0.002, currency: "USD" },
      },
    ]);
    for (const { duration } of calls) expect(duration).toBeLessThan(100);
  });

  /**
   * @case The SDK retries a refused request
   * @preconditions A provider that refuses the second turn once, then answers
   * @expectedResult The refused and the repeated request both report turn 2; the failed one has no tokens, cost or error text
   */
  test.each(paths)("repeats the turn on a retry: %s", async (_, run) => {
    const calls: ModelCall[] = [];
    await run(params(scripted("tool", "refuse", "text"), calls));
    expect(calls.map((c) => [c.turn, c.outcome])).toEqual([
      [1, "completed"],
      [2, "failed"],
      [2, "completed"],
    ]);
    expect(calls[1]).toEqual({
      turn: 2,
      outcome: "failed",
      usage: {},
      duration: expect.any(Number),
    });
    expect(JSON.stringify(calls)).not.toContain("SECRET");
  });

  /**
   * @case A model ignores the abort and answers anyway
   * @preconditions The signal aborts before the answer, which has tokens and a cost
   * @expectedResult One report with the tokens and cost the provider charged for
   */
  test("keeps the tokens of an answer that beats the abort", async () => {
    const calls: ModelCall[] = [];
    const controller = new AbortController();
    const deaf = new MockLanguageModelV3({
      doGenerate: async () => {
        controller.abort(new Error("stop"));
        return {
          content: [{ type: "text", text: "late" }],
          finishReason: { unified: "stop", raw: "stop" },
          usage: usage(10),
          providerMetadata: costing(0.5),
          warnings: [],
        };
      },
    });
    await callLlm({
      ...params(deaf, calls),
      abortSignal: controller.signal,
    }).catch(() => undefined);
    expect(calls).toMatchObject([
      {
        outcome: "completed",
        usage: { inputTokens: 10 },
        cost: { amount: 0.5, currency: "USD" },
      },
    ]);
  });

  /**
   * @case A request is cancelled while the model works
   * @preconditions A model that answers only when aborted, and a stream that stops after its first part; the signal aborts
   * @expectedResult One cancelled report each
   */
  test("reports a cancelled request", async () => {
    const hanging = new MockLanguageModelV3({
      doGenerate: ({ abortSignal }) =>
        new Promise((_, reject) => {
          abortSignal?.addEventListener("abort", () =>
            reject(abortSignal.reason as Error),
          );
        }),
      doStream: async ({ abortSignal }) => ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            abortSignal?.addEventListener("abort", () =>
              controller.error(abortSignal.reason),
            );
          },
        }),
      }),
    });
    for (const [, run] of paths) {
      const calls: ModelCall[] = [];
      const controller = new AbortController();
      const running = Promise.resolve(
        run({ ...params(hanging, calls), abortSignal: controller.signal }),
      ).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 20));
      controller.abort(new Error("stop"));
      await running;
      expect(calls).toEqual([
        {
          turn: 1,
          outcome: "cancelled",
          usage: {},
          duration: expect.any(Number),
        },
      ]);
    }
  });

  /**
   * @case The model's text and reasoning come beside the report
   * @preconditions An answer of two reasoning blocks and a text split over two blocks; generated, and streamed in pieces with the blocks interleaved; a stream cancelled half way; a turn of tool calls only
   * @expectedResult Text joined as written and reasoning blocks apart; the half that arrived for the cancelled one; nothing for the tool turn; and no text on the report itself
   */
  test("hands over what the model wrote", async () => {
    const heard: unknown[] = [];
    const listen = (call: ModelCall, said?: ModelText): void => {
      expect(JSON.stringify(call)).not.toContain("think");
      heard.push([call.outcome, said]);
    };
    const stream = (parts: object[], end: boolean) =>
      new ReadableStream({
        start(controller) {
          for (const part of parts) controller.enqueue(part);
          if (end) controller.enqueue({ type: "finish", usage: usage(1) });
          if (end) controller.close();
        },
      });
    const answers = [
      [{ type: "tool-call", toolCallId: "1", toolName: "slow", input: "{}" }],
      [
        { type: "reasoning", text: "think one" },
        { type: "reasoning", text: "" },
        { type: "reasoning", text: "think two" },
        { type: "text", text: "Hel" },
        { type: "text", text: "lo" },
      ],
    ];
    const streams = [
      stream(
        [
          { type: "reasoning-delta", id: "r1", delta: "think " },
          { type: "reasoning-delta", id: "r2", delta: "think two" },
          { type: "reasoning-delta", id: "r1", delta: "one" },
          { type: "text-delta", id: "t", delta: "Hel" },
          { type: "text-delta", id: "t", delta: "lo" },
        ],
        true,
      ),
      stream([{ type: "text-delta", id: "t", delta: "Hel" }], false),
    ];
    const model = reportModelCalls(
      {
        doGenerate: async () => ({ content: answers.shift() }),
        doStream: async () => ({ stream: streams.shift() }),
      },
      listen,
    ) as {
      doGenerate(o: object): Promise<unknown>;
      doStream(o: object): Promise<{ stream: ReadableStream<unknown> }>;
    };
    await model.doGenerate({});
    await model.doGenerate({});
    const whole = (await model.doStream({})).stream.getReader();
    while (!(await whole.read()).done);
    const abort = new AbortController();
    const cut = (
      await model.doStream({ abortSignal: abort.signal })
    ).stream.getReader();
    await cut.read();
    abort.abort();

    const said = { text: "Hello", reasoning: "think one\n\nthink two" };
    expect(heard).toEqual([
      ["completed", undefined],
      ["completed", said],
      ["completed", said],
      ["cancelled", { text: "Hel" }],
    ]);
  });

  /**
   * @case A stream ends badly
   * @preconditions A stream with an error part before its finish, one that breaks, and one that ends without a finish
   * @expectedResult Each reports once as failed, the first with the tokens its finish names
   */
  test("reports a stream that fails", async () => {
    const broken = new ReadableStream({
      pull: (controller) => controller.error(new Error("reset")),
    });
    const streams = [
      simulateReadableStream({
        chunks: [
          { type: "error", error: new Error("no") },
          {
            type: "finish",
            finishReason: { unified: "error", raw: "error" },
            usage: usage(7),
          },
        ],
      }),
      broken,
      simulateReadableStream({ chunks: [{ type: "stream-start" }] }),
    ];
    const seen: ModelCall[][] = [];
    for (const stream of streams) {
      const calls: ModelCall[] = [];
      const model = reportModelCalls(
        { doGenerate: () => null, doStream: async () => ({ stream }) },
        (call) => calls.push(call),
      ) as {
        doStream(o: object): Promise<{ stream: ReadableStream<unknown> }>;
      };
      const reader = (await model.doStream({})).stream.getReader();
      try {
        while (!(await reader.read()).done);
      } catch {
        // The broken stream still breaks for its reader.
      }
      seen.push(calls);
    }
    expect(seen.map((calls) => calls.map((c) => c.outcome))).toEqual([
      ["failed"],
      ["failed"],
      ["failed"],
    ]);
    expect(seen[0]![0]).toMatchObject({
      finishReason: "error",
      usage: { inputTokens: 7 },
    });
  });

  /**
   * @case Models of other shapes keep working when reported on
   * @preconditions A frozen v2 model with plain token numbers, and a class whose getter and method read private state
   * @expectedResult Both answer, the v2 tokens are read, and a missing or unusable cost is absent
   */
  test("wraps any model the SDK takes", async () => {
    const answer = {
      content: [{ type: "text", text: "hi" }],
      finishReason: "stop",
      usage: {
        inputTokens: 5,
        outputTokens: 2,
        totalTokens: 9,
        cachedInputTokens: 3,
      },
      warnings: [],
    };
    const v2 = Object.freeze({
      specificationVersion: "v2",
      provider: "old",
      modelId: "m",
      supportedUrls: {},
      doGenerate: async () => ({
        ...answer,
        providerMetadata: costing(Number.NaN),
      }),
      doStream: async () => ({}),
    });
    class Private {
      readonly #urls = {};
      readonly specificationVersion = "v2";
      readonly provider = "old";
      readonly modelId = "m";
      get supportedUrls() {
        return this.#urls;
      }
      async doGenerate() {
        return { ...answer, extra: this.#urls };
      }
      async doStream() {
        return {};
      }
    }
    for (const model of [v2, new Private()]) {
      const calls: ModelCall[] = [];
      const { tools, stopWhen, ...rest } = params(model, calls);
      void [tools, stopWhen];
      expect((await callLlm(rest)).text).toBe("hi");
      expect(calls).toEqual([
        {
          turn: 1,
          outcome: "completed",
          finishReason: "stop",
          usage: {
            inputTokens: 5,
            outputTokens: 2,
            totalTokens: 9,
            cacheReadTokens: 3,
          },
          duration: expect.any(Number),
        },
      ]);
    }
  });
});

describe("route:model:called", () => {
  let t: TestContext | undefined;

  afterEach(async () => {
    await t?.stop();
    t = undefined;
  });

  /** Counters by instrument name, summed over labels. */
  function counting() {
    const sums = new Map<string, number>();
    const meter: Meter = {
      counter: (name) => ({
        add: (value) => sums.set(name, (sums.get(name) ?? 0) + value),
      }),
      histogram: () => ({ record: () => undefined }),
    };
    return {
      sums,
      plugin: {
        id: "test.meter",
        provides: [METER],
        bind(c: { provide(port: typeof METER, value: Meter): void }) {
          c.provide(METER, meter);
        },
      },
    };
  }

  type Called = {
    routeId: string;
    exchangeId: string;
    turn: number;
    outcome: string;
    model: string;
    provider: string;
    agentName?: string;
    usage: { inputTokens?: number };
    cost?: { amount: number };
  };

  async function run(
    model: MockLanguageModelV3,
    step: ReturnType<typeof llm> | ReturnType<typeof agent>,
    validate?: () => string | undefined,
  ) {
    const events: Called[] = [];
    const { sums, plugin } = counting();
    const downstream = spy();
    t = await testContext()
      .with({
        plugins: [
          plugin as never,
          llmPlugin({ providers: { custom: { model } } }),
          agentPlugin({
            agents: {
              helper: {
                description: "Helps",
                model: "custom:mock",
                system: "Help",
                ...(validate !== undefined && { validate }),
              },
            },
          }),
        ],
      })
      .routes(
        craft()
          .id("ask")
          .from(simple("go"))
          .enrich(step as ReturnType<typeof llm>)
          .to(downstream),
      )
      .build();
    t.ctx.on("route:model:called", ({ details }) => {
      events.push(details as Called);
    });
    const texts: unknown[] = [];
    t.ctx.on(
      "route:model:called",
      ({ details }) => {
        texts.push(details._snapshot);
      },
      { snapshots: true },
    );
    await t.test();
    return { events, texts, sums, received: downstream.received };
  }

  /**
   * @case An `llm()` step calls a model
   * @preconditions A model that is refused once and then answers with a cost, in an application with the agent plugin too
   * @expectedResult Two events naming the route, exchange, provider and model; the counters equal their sum, with each call counted once and no agent run; the answer's text reaches only the subscription that asked for snapshots
   */
  test("covers llm()", async () => {
    const { events, texts, sums, received } = await run(
      scripted("refuse", "text"),
      llm("custom:mock"),
    );
    expect(received).toHaveLength(1);
    expect(events).toMatchObject([
      { turn: 1, outcome: "failed" },
      {
        routeId: "ask",
        exchangeId: received[0]!.id,
        turn: 1,
        outcome: "completed",
        provider: "custom",
        model: "custom:mock",
        usage: { inputTokens: 20 },
        cost: { amount: 0.002, currency: "USD" },
      },
    ]);
    expect(events[1]).not.toHaveProperty("agentName");
    expect(events[1]).not.toHaveProperty("_snapshot");
    expect(texts).toEqual([undefined, { modelText: { text: "done" } }]);
    expect(sums.get("routecraft.model.calls")).toBe(2);
    expect(sums.get("routecraft.model.tokens.input")).toBe(20);
    expect(sums.get("routecraft.model.cost")).toBe(0.002);
    expect(sums.get("routecraft.agent.runs")).toBeUndefined();
  });

  /**
   * @case A `reasoning` level set on a custom provider is dropped out loud
   * @preconditions An `llm()` step and an `agent()` step, each asking a custom provider for "high"
   * @expectedResult Each run answers and logs one warning that names the model and the level
   */
  test.each([
    ["llm()", () => llm("custom:mock", { reasoning: "high" })],
    [
      "agent()",
      () => agent({ model: "custom:mock", system: "Help", reasoning: "high" }),
    ],
  ])(
    "warns that a custom provider drops reasoning, from %s",
    async (_, step) => {
      const { received } = await run(scripted("text"), step() as never);
      expect(received).toHaveLength(1);
      const dropped = t!.logger.warn.mock.calls.filter(([, message]) =>
        String(message).includes("cannot map `reasoning`"),
      );
      expect(dropped.map(([fields]) => fields)).toEqual([
        { model: "custom:mock", reasoning: "high" },
      ]);
    },
  );

  /**
   * @case A named agent's answer is refused by `validate` once
   * @preconditions Two model calls in one run
   * @expectedResult The turns count on across the retry, the events name the agent, and the counters hold one run and each token once
   */
  test("continues the turns across a validate retry", async () => {
    let asked = 0;
    const { events, sums } = await run(
      scripted("text", "text"),
      agent("helper"),
      () => (++asked === 1 ? "Again, please" : undefined),
    );
    expect(events.map((e) => [e.agentName, e.turn])).toEqual([
      ["helper", 1],
      ["helper", 2],
    ]);
    expect(sums.get("routecraft.agent.runs")).toBe(1);
    expect(sums.get("routecraft.model.calls")).toBe(2);
    expect(sums.get("routecraft.model.tokens.input")).toBe(30);
  });

  /**
   * @case An agent defers on its first turn and is resumed
   * @preconditions A tool that asks a person; the answer re-enters the run
   * @expectedResult The request after the resume is turn 2 of the same exchange
   */
  test("continues the turns across a resume", async () => {
    const events: Called[] = [];
    let made = 0;
    const model = new MockLanguageModelV3({
      doGenerate: async () => {
        made += 1;
        return {
          usage: usage(10),
          warnings: [],
          ...(made === 1
            ? {
                finishReason: { unified: "tool-calls", raw: "tool_calls" },
                content: [
                  {
                    type: "tool-call",
                    toolCallId: "call-1",
                    toolName: "ask",
                    input: '{"question":"pay?"}',
                  },
                ],
              }
            : {
                finishReason: { unified: "stop", raw: "stop" },
                content: [{ type: "text", text: "paid" }],
              }),
        };
      },
    });
    t = await testContext()
      .with({
        deferral: {},
        plugins: [
          llmPlugin({ providers: { custom: { model } } }),
          agentPlugin({ functions: { ask: askFn } }),
        ],
      })
      .routes([
        craft()
          .id("assistant")
          .from(direct())
          .to(
            agent({
              model: "custom:mock",
              system: "Help",
              tools: tools(["ask"]),
            }),
          ),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    t.ctx.on("route:model:called", ({ details }) => {
      events.push(details as Called);
    });
    await t.startAndWaitReady();
    const { token } = asDeferred(await t.client.sendDirect("assistant", "go"));
    await t.client.sendDirect("answers", { token, input: { approved: true } });
    expect(events.map((e) => e.turn)).toEqual([1, 2]);
    expect(events[1]!.exchangeId).toBe(events[0]!.exchangeId);
  });

  /**
   * @case Another plugin provides the models of `llm()`
   * @preconditions A plugin of the application's own behind the `LLM` port, and the agent plugin
   * @expectedResult The `llm()` request is still reported
   */
  test("covers llm() behind another provider plugin", async () => {
    const events: Called[] = [];
    const model = scripted("text");
    t = await testContext()
      .with({
        plugins: [
          definePlugin({
            id: "acme.llm",
            provides: [LLM],
            bind(c) {
              c.provide(LLM, {
                providers: new Map([
                  ["custom", { provider: "custom" as const, model }],
                ]),
              });
            },
          }),
          agentPlugin(),
        ],
      })
      .routes(
        craft()
          .id("ask")
          .from(simple("go"))
          .enrich(llm("custom:mock"))
          .to(spy()),
      )
      .build();
    t.ctx.on("route:model:called", ({ details }) => {
      events.push(details as Called);
    });
    await t.test();
    expect(events.map((e) => e.routeId)).toEqual(["ask"]);
  });

  /**
   * @case A `.timeout()` gives up on an `llm()` step
   * @preconditions A model that answers only when aborted
   * @expectedResult The request is aborted and reported as cancelled
   */
  test("cancels the request when the step times out", async () => {
    const events: Called[] = [];
    let aborted = false;
    const model = new MockLanguageModelV3({
      doGenerate: ({ abortSignal }) =>
        new Promise((_, reject) => {
          abortSignal?.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          });
        }),
    });
    t = await testContext()
      .with({ plugins: [llmPlugin({ providers: { custom: { model } } })] })
      .routes(
        craft()
          .id("ask")
          .from(simple("go"))
          .timeout(30)
          .enrich(llm("custom:mock"))
          .to(spy()),
      )
      .build();
    t.ctx.on("route:model:called", ({ details }) => {
      events.push(details as Called);
    });
    await t.test();
    expect(aborted).toBe(true);
    expect(events.map((e) => e.outcome)).toEqual(["cancelled"]);
  });
});
