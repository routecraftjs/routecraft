import { afterEach, describe, expect, test } from "vitest";
import {
  craft,
  direct,
  isRoutecraftError,
  simple,
} from "@routecraft/routecraft";
import {
  asDeferred,
  spy,
  testContext,
  type TestContext,
} from "@routecraft/testing";
import { APICallError, simulateReadableStream } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";
import {
  agent,
  agentPlugin,
  llm,
  llmPlugin,
  ModelCallStopCause,
  tools,
  type BeforeModelCall,
  type LlmUsage,
  type PendingModelCall,
} from "../src/index.ts";
import { askFn } from "./helpers/defer-fixtures.ts";

/**
 * `llmPlugin({ beforeModelCall })` (#1102), driven through the real SDK loop:
 * the loop is what decides when the next request goes out.
 */

type Answer = "tool" | "ask" | "text" | "busy";

/** A model that gives these answers in order, the n-th with n * 10 input tokens. */
function scripted(...answers: Answer[]) {
  let made = 0;
  const next = () => {
    const answer = answers[made] ?? "text";
    made += 1;
    if (answer === "busy") {
      throw new APICallError({
        message: "busy",
        url: "https://provider.test",
        requestBodyValues: {},
        statusCode: 429,
        responseHeaders: { "retry-after-ms": "1" },
      });
    }
    const calls = answer === "tool" || answer === "ask";
    return {
      content: calls
        ? {
            type: "tool-call" as const,
            toolCallId: `call-${made}`,
            toolName: answer === "ask" ? "ask" : "look",
            input: answer === "ask" ? '{"question":"pay?"}' : "{}",
          }
        : undefined,
      finishReason: calls
        ? { unified: "tool-calls" as const, raw: "tool_calls" }
        : { unified: "stop" as const, raw: "stop" },
      usage: {
        inputTokens: {
          total: made * 10,
          noCache: made * 10 - 2,
          cacheRead: 2,
          cacheWrite: 0,
        },
        outputTokens: { total: 1, text: 1, reasoning: 0 },
      },
    };
  };
  const model = new MockLanguageModelV3({
    doGenerate: async () => {
      const { content, ...ending } = next();
      return {
        ...ending,
        content: [content ?? { type: "text" as const, text: "done" }],
        warnings: [],
      };
    },
    doStream: async () => {
      const { content, ...ending } = next();
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start" as const, warnings: [] },
            ...(content !== undefined
              ? [content]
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
  return { model, made: () => made };
}

const helper = (extra: object = {}) =>
  agent({
    model: "custom:mock",
    system: "Help",
    tools: tools(["look"]),
    ...extra,
  });

const codeOf = (err: unknown): string | undefined =>
  isRoutecraftError(err) ? err.rc : undefined;

describe("llmPlugin({ beforeModelCall })", () => {
  let t: TestContext | undefined;

  afterEach(async () => {
    if (t) await t.stop();
    t = undefined;
  });

  /** One run of `step`, with what the hook saw, what was spent and how it ended. */
  async function run(
    model: MockLanguageModelV3,
    step: unknown,
    hook: BeforeModelCall,
    timeoutMs = 10_000,
  ) {
    const asked: PendingModelCall[] = [];
    const reported: LlmUsage[] = [];
    const failures: unknown[] = [];
    const answers = spy();
    t = await testContext()
      .with({
        plugins: [
          llmPlugin({
            providers: { custom: { model } },
            beforeModelCall: (call) => {
              asked.push(call);
              return hook(call);
            },
          }),
          agentPlugin({
            agents: {
              helper: {
                description: "Helps",
                model: "custom:mock",
                system: "Help",
              },
            },
            functions: {
              look: {
                description: "Look something up",
                input: z.object({}),
                handler: () => "found",
              },
            },
          }),
        ],
      })
      .routes(
        craft()
          .id("ask")
          .error((err) => {
            failures.push(err);
            return "handled";
          })
          .timeout(timeoutMs)
          .from(simple("go"))
          .enrich(step as ReturnType<typeof llm>)
          .to(answers),
      )
      .build();
    t.ctx.on("route:model:called", ({ details }) => {
      reported.push(details.usage);
    });
    await t.test();
    return { asked, reported, failures, answered: answers.received.length };
  }

  const inputOf = (usage: LlmUsage[]): number =>
    usage.reduce((sum, each) => sum + (each.inputTokens ?? 0), 0);

  /**
   * @case An application stops an agent between two turns
   * @preconditions A model that would call a tool for ever; the hook stops the third turn; answers whole and streamed
   * @expectedResult Two requests are made, the hook saw exactly their usage, and the run fails with AI1021 carrying the reason and the request that was not made
   */
  test.each([
    ["whole", {}],
    ["streamed", { onDelta: () => undefined }],
  ])("stops an agent before its next request, %s", async (_, extra) => {
    const { model, made } = scripted("tool", "tool", "tool", "tool");
    const { asked, reported, failures, answered } = await run(
      model,
      helper(extra),
      ({ turn }) => (turn === 3 ? { stop: "Enough for today" } : undefined),
    );
    expect(made()).toBe(2);
    expect(answered).toBe(0);
    expect(asked.map((call) => call.turn)).toEqual([1, 2, 3]);
    expect(asked[0]!.usage).toEqual({});
    expect(asked[2]!.usage).toEqual({
      inputTokens: 30,
      outputTokens: 2,
      totalTokens: 32,
      cacheReadTokens: 4,
      cacheWriteTokens: 0,
    });
    expect(inputOf(reported)).toBe(30);
    expect(failures).toHaveLength(1);
    const [failure] = failures;
    expect(codeOf(failure)).toBe("AI1021");
    const cause = (failure as Error).cause as ModelCallStopCause;
    expect(cause).toBeInstanceOf(ModelCallStopCause);
    expect(cause.reason).toBe("Enough for today");
    expect(cause.call).toEqual(asked[2]);
  });

  /**
   * @case An `llm()` step is put to the hook and stopped
   * @preconditions One step on a route; the hook always stops
   * @expectedResult No request is made or reported, and the hook saw the route, provider and model without an agent
   */
  test("stops llm() before its only request", async () => {
    const { model, made } = scripted("text");
    const { asked, reported, failures } = await run(
      model,
      llm("custom:mock"),
      async () => ({ stop: "No" }),
    );
    expect(made()).toBe(0);
    expect(reported).toEqual([]);
    expect(asked).toEqual([
      {
        routeId: "ask",
        exchangeId: expect.any(String),
        correlationId: expect.any(String),
        provider: "custom",
        model: "custom:mock",
        turn: 1,
        usage: {},
      },
    ]);
    expect(codeOf(failures[0])).toBe("AI1021");
  });

  /**
   * @case A hook that returns nothing changes nothing
   * @preconditions A registered agent that answers at once
   * @expectedResult The run answers and the hook was told which agent it is
   */
  test("lets a request go", async () => {
    const { asked, failures, answered } = await run(
      scripted("text").model,
      agent("helper"),
      () => undefined,
    );
    expect(failures).toEqual([]);
    expect(answered).toBe(1);
    expect(asked.map((call) => call.agentName)).toEqual(["helper"]);
  });

  /**
   * @case A hook that cannot decide stops the run
   * @preconditions A hook that throws, one that rejects, and one whose answer cannot be read, and three that answer with something else
   * @expectedResult No request is made and the run fails with AI1022, with what was thrown as the cause
   */
  test("fails closed", async () => {
    const down = new Error("store is down");
    const hooks: Array<[BeforeModelCall, unknown]> = [
      [
        () => {
          throw down;
        },
        down,
      ],
      [() => Promise.reject(down), down],
      [
        () => ({
          get stop(): string {
            throw down;
          },
        }),
        down,
      ],
      [(() => false) as never, undefined],
      [(() => ({ stop: " " })) as never, undefined],
      [(() => ({ stopped: "x" })) as never, undefined],
    ];
    for (const [hook, cause] of hooks) {
      const { model, made } = scripted("text");
      const { failures } = await run(model, llm("custom:mock"), hook);
      expect(made()).toBe(0);
      expect(codeOf(failures[0])).toBe("AI1022");
      expect((failures[0] as Error).cause).toBe(cause);
      await t!.stop();
    }
  });

  /**
   * @case The provider refuses a request and the hook stops the second try
   * @preconditions A model that is busy once; the hook lets one request go
   * @expectedResult The run fails with AI1021 itself, not with the SDK's own error around it; both tries were turn 1
   */
  test("stops a retried request with its own error", async () => {
    let asks = 0;
    const { asked, failures } = await run(
      scripted("busy").model,
      llm("custom:mock"),
      () => (++asks === 2 ? { stop: "Once is enough" } : undefined),
    );
    expect(asked.map((call) => call.turn)).toEqual([1, 1]);
    expect(codeOf(failures[0])).toBe("AI1021");
  });

  /**
   * @case A `validate` retry goes on with the same count
   * @preconditions An agent whose first answer is refused by `validate`
   * @expectedResult The second request is turn 2 and carries the usage of the first
   */
  test("counts on across a validate retry", async () => {
    let checked = 0;
    const { asked, answered } = await run(
      scripted("text", "text").model,
      helper({
        validate: () => (++checked === 1 ? "Again, please" : undefined),
      }),
      () => undefined,
    );
    expect(answered).toBe(1);
    expect(asked.map(({ turn, usage }) => [turn, usage.inputTokens])).toEqual([
      [1, undefined],
      [2, 10],
    ]);
  });

  /**
   * @case A hook that hangs does not hold a run that was given up on
   * @preconditions A hook that never answers, in a step with a timeout
   * @expectedResult The step ends by its timeout and no request is made
   */
  test("a timeout ends a run that waits for the hook", async () => {
    const { model, made } = scripted("text");
    const { failures } = await run(
      model,
      helper(),
      () => new Promise(() => undefined),
      50,
    );
    expect(made()).toBe(0);
    expect(failures).toHaveLength(1);
    expect(codeOf(failures[0])).not.toBe("AI1022");
  });

  /**
   * @case A run that waited for a person goes on with the same count
   * @preconditions An agent that defers on its first turn and is resumed; the hook stops the turn after it
   * @expectedResult The hook sees turn 2 of the same exchange with the first turn's usage, and no second request is made
   */
  test("counts on across a resume", async () => {
    const { model, made } = scripted("ask", "text");
    const asked = await deferAndResume(model);
    expect(made()).toBe(1);
    expect(asked.map(({ turn, usage }) => [turn, usage.inputTokens])).toEqual([
      [1, undefined],
      [2, 10],
    ]);
    expect(asked[1]!.exchangeId).toBe(asked[0]!.exchangeId);
  });

  /**
   * @case The total a provider reported survives the wait
   * @preconditions A v2 model whose total is more than input plus output, and an agent that defers on its first turn
   * @expectedResult The hook of the resumed run sees the reported total
   */
  test("keeps the reported total across a resume", async () => {
    const asked = await deferAndResume({
      specificationVersion: "v2",
      provider: "old",
      modelId: "m",
      supportedUrls: {},
      doGenerate: async () => ({
        content: [
          {
            type: "tool-call",
            toolCallId: "call-1",
            toolName: "ask",
            input: '{"question":"pay?"}',
          },
        ],
        finishReason: "tool-calls",
        usage: { inputTokens: 5, outputTokens: 2, totalTokens: 9 },
        warnings: [],
      }),
      doStream: async () => ({}),
    });
    expect(asked[1]!.usage).toMatchObject({ inputTokens: 5, totalTokens: 9 });
  });

  /** What the hook saw of a run that defers on turn 1 and is stopped at turn 2. */
  async function deferAndResume(model: unknown): Promise<PendingModelCall[]> {
    const asked: PendingModelCall[] = [];
    t = await testContext()
      .with({
        deferral: {},
        plugins: [
          llmPlugin({
            providers: { custom: { model } },
            beforeModelCall: (call) => {
              asked.push(call);
              return call.turn > 1 ? { stop: "Later" } : undefined;
            },
          }),
          agentPlugin({ functions: { ask: askFn } }),
        ],
      })
      .routes([
        craft()
          .id("assistant")
          .from(direct())
          .to(helper({ tools: tools(["ask"]) })),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();
    const { token } = asDeferred(await t.client.sendDirect("assistant", "go"));
    await t.client
      .sendDirect("answers", { token, input: { approved: true } })
      .catch(() => undefined);
    return asked;
  }

  /**
   * @case A hook that is not a function is refused when the plugin is made
   * @preconditions beforeModelCall set to a string
   * @expectedResult RC5003 naming the option
   */
  test("refuses a hook that is not a function", () => {
    expect(() =>
      llmPlugin({ providers: {}, beforeModelCall: "no" as never }),
    ).toThrow(/beforeModelCall must be a function/);
  });
});
