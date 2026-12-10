import { describe, expect, test } from "vitest";
import { generateText, simulateReadableStream, stepCountIs, tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";
import {
  buildExtras,
  buildSdkParams,
  type CallLlmParams,
} from "../src/llm/providers/llm-utils.ts";
import { callLlm } from "../src/llm/providers/index.ts";
import { streamLlm } from "../src/llm/providers/stream-llm.ts";
import { toPromptInput } from "../src/llm/shared.ts";

/**
 * What the SDK hands `onStepFinish` across a tool loop, driven through the
 * real `buildExtras` mapping rather than the scripted harness the session
 * tests use, which never reaches it. The session runtime persists the
 * thread from each step's `response.messages`, so whether that array is
 * the step's own messages or everything generated so far decides whether
 * an interrupted turn keeps its history. The same loop, through the provider
 * wrappers, pins what each result reports as usage. Vitest for the reason the
 * sibling SDK test gives: bun shares one module registry and other files mock
 * `ai`.
 */

type Message = { role: string; content: unknown };

const echo = tool({
  description: "Echoes its input",
  inputSchema: z.object({ n: z.number() }),
  execute: async ({ n }) => ({ echoed: n }),
});

/** Input tokens per step grow as the thread grows: 10, 20, then 30. */
function stepUsage(step: number) {
  return {
    inputTokens: {
      total: step * 10,
      noCache: step * 10,
      cacheRead: 0,
      cacheWrite: 0,
    },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  };
}

/** A model that calls `echo` twice and then answers in text. */
function threeStepModel(): MockLanguageModelV3 {
  let calls = 0;
  return new MockLanguageModelV3({
    doGenerate: async () => {
      calls += 1;
      if (calls < 3) {
        return {
          finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
          usage: stepUsage(calls),
          content: [
            {
              type: "tool-call" as const,
              toolCallId: `call-${calls}`,
              toolName: "echo",
              input: JSON.stringify({ n: calls }),
            },
          ],
          warnings: [],
        };
      }
      return {
        finishReason: { unified: "stop" as const, raw: "stop" },
        usage: stepUsage(calls),
        content: [{ type: "text" as const, text: "done" }],
        warnings: [],
      };
    },
    doStream: async () => {
      calls += 1;
      const step = calls;
      const body =
        step < 3
          ? [
              {
                type: "tool-call" as const,
                toolCallId: `call-${step}`,
                toolName: "echo",
                input: JSON.stringify({ n: step }),
              },
            ]
          : [
              { type: "text-start" as const, id: "t" },
              { type: "text-delta" as const, id: "t", delta: "done" },
              { type: "text-end" as const, id: "t" },
            ];
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start" as const, warnings: [] },
            ...body,
            {
              type: "finish" as const,
              finishReason:
                step < 3
                  ? { unified: "tool-calls" as const, raw: "tool_calls" }
                  : { unified: "stop" as const, raw: "stop" },
              usage: stepUsage(step),
            },
          ],
        }),
      };
    },
  });
}

describe("onStepFinish carries the whole response thread", () => {
  /**
   * @case Each step's response.messages is cumulative, so the last step seen is the full thread
   * @preconditions A mock model that returns a tool call on its first two calls and text on the third; buildExtras wires onStep; generateText runs the loop
   * @expectedResult onStep fires three times with 2, 4 and 5 response messages, and the final list reads assistant, tool, assistant, tool, assistant, carrying both tool calls and both results
   */
  test("three steps arrive as one growing thread", async () => {
    const seen: Message[][] = [];
    const extras = buildExtras({
      tools: {
        echo,
      },
      stopWhen: stepCountIs(5),
      onStep: async ({ responseMessages }) => {
        seen.push(responseMessages as Message[]);
      },
    });
    const params = buildSdkParams({
      model: threeStepModel(),
      provider: "custom",
      options: { temperature: 0, maxTokens: 16 },
      system: "",
      user: toPromptInput("go"),
      extras,
    });
    const result = await generateText(
      params as Parameters<typeof generateText>[0],
    );
    expect(result.text).toBe("done");
    expect(seen.map((messages) => messages.length)).toEqual([2, 4, 5]);
    expect(seen[2]!.map((message) => message.role)).toEqual([
      "assistant",
      "tool",
      "assistant",
      "tool",
      "assistant",
    ]);
    const text = JSON.stringify(seen[2]);
    expect(text).toContain("call-1");
    expect(text).toContain("call-2");
    expect(text).toContain('"echoed":1');
    expect(text).toContain('"echoed":2');
  });
});

function params(): CallLlmParams {
  return {
    config: { provider: "custom", model: threeStepModel() },
    modelId: "mock",
    options: { temperature: 0, maxTokens: 16 },
    system: "",
    user: "go",
    tools: {
      echo,
    },
    stopWhen: stepCountIs(5),
  };
}

const noCache = { cacheReadTokens: 0, cacheWriteTokens: 0 };
const lastStep = {
  inputTokens: 30,
  outputTokens: 1,
  totalTokens: 31,
  ...noCache,
};
const allSteps = {
  inputTokens: 60,
  outputTokens: 3,
  totalTokens: 63,
  ...noCache,
};

describe("usage across a tool loop", () => {
  /**
   * @case callLlm reports the last step as usage and the sum of all steps as totalUsage
   * @preconditions A mock model that calls a tool twice and then answers, with input tokens of 10, 20 and 30 per step
   * @expectedResult usage is the third step alone; totalUsage sums all three steps
   */
  test("generate path", async () => {
    const result = await callLlm(params());
    expect(result.text).toBe("done");
    expect(result.usage).toEqual(lastStep);
    expect(result.totalUsage).toEqual(allSteps);
  });

  /**
   * @case streamLlm reports the last step as usage and the sum of all steps as totalUsage
   * @preconditions The same three-step model, streamed, with a no-op delta listener
   * @expectedResult usage is the third step alone; totalUsage sums all three steps
   */
  test("stream path", async () => {
    const result = await streamLlm({ ...params(), onDelta: () => {} });
    expect(result.text).toBe("done");
    expect(result.usage).toEqual(lastStep);
    expect(result.totalUsage).toEqual(allSteps);
  });
});
