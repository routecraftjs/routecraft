import { describe, expect, test } from "vitest";
import { simulateReadableStream, stepCountIs, tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";
import { callLlm } from "../src/llm/providers/index.ts";
import { streamLlm } from "../src/llm/providers/stream-llm.ts";
import type { CallLlmParams } from "../src/llm/providers/llm-utils.ts";

/**
 * Usage across a real AI SDK tool loop, through the provider wrappers the
 * agent runtime dispatches with. Vitest for the reason the sibling SDK tests
 * give: bun shares one module registry and other files mock `ai`.
 */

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

function params(): CallLlmParams {
  return {
    config: { provider: "custom", model: threeStepModel() },
    modelId: "mock",
    options: { temperature: 0, maxTokens: 16 },
    system: "",
    user: "go",
    tools: {
      echo: tool({
        description: "Echoes its input",
        inputSchema: z.object({ n: z.number() }),
        execute: async ({ n }) => ({ echoed: n }),
      }),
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
