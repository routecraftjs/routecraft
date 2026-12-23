import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { z } from "zod";
import {
  DefaultExchange,
  CONTINUATIONS,
  craft,
  direct,
  noop,
} from "@routecraft/routecraft";
import {
  asDeferred,
  spy,
  testContext,
  type TestContext,
} from "@routecraft/testing";
import { defaultAuthority, type Plugin } from "@routecraft/routecraft";
import {
  DeferError,
  agent,
  agentPlugin,
  llmPlugin,
  tools,
  AgentEnricherAdapter,
  type AgentResult,
  type FnHandlerContext,
} from "../src/index.ts";
import { makeFnHandlerContext } from "../src/fn/handler-context.ts";
import { scriptedLlm } from "./helpers/scripted-llm.ts";
import { Approval, MODEL, askFn } from "./helpers/defer-fixtures.ts";

// One process-global scripted dispatcher; each test refills its script.
// Registered at module load like every other file that mocks this barrel.
const llm = scriptedLlm([]);
mock.module("../src/llm/providers/index.ts", () => ({
  callLlm: llm.callLlm,
  streamLlm: llm.streamLlm,
}));

const NOTICE = {
  message: "This waits for a person's approval.",
  url: "https://harness.example/policy/approvals/42",
};

/** Plugins every deferring agent context needs: a provider and the fns. */
type PluginFns = NonNullable<
  NonNullable<Parameters<typeof agentPlugin>[0]>["functions"]
>;
function plugins(functions: PluginFns): Plugin[] {
  return [
    llmPlugin({ providers: { anthropic: { apiKey: "sk-test" } } }),
    agentPlugin({ functions }),
  ];
}

describe("agent durable deferral (ctx.defer)", () => {
  let t: TestContext | undefined;

  beforeEach(() => {
    llm.reset();
  });

  afterEach(async () => {
    if (t) await t.stop();
    t = undefined;
  });

  const assistantRoutes = (sink: ReturnType<typeof spy>) => [
    craft()
      .id("assistant")
      .from(direct())
      .to(agent({ model: MODEL, system: "be useful", tools: tools(["ask"]) }))
      .to(sink),
    craft().id("answers").from(direct()).resume(),
  ];

  /**
   * @case A fn handler's ctx.defer defers the run, and execution one answers with the core Deferred value
   * @preconditions direct-fronted agent route; scripted model calls the "ask" tool, whose handler returns ctx.defer({ input: schema, ttl, meta })
   * @expectedResult The caller receives the branded Deferred acknowledgment carrying id, token and the Approval JSON Schema, with no trace of `meta` on it; the record persists `meta` verbatim; the sink after the agent has not run; ctx.deferralId matched the acknowledgment's id
   */
  test("ctx.defer defers the run and answers with the Deferred acknowledgment", async () => {
    const sink = spy();
    const seenIds: Array<string | undefined> = [];
    // Recorded, not asserted, inside the handler: the tool bridge converts
    // a handler throw (a failed expect() included) into an error-text tool
    // result, so an in-handler assertion would surface as an unrelated
    // failure at the acknowledgment instead of reporting itself.
    const seenDeferrals: Array<{
      id: string | undefined;
      token: string | undefined;
    }> = [];
    const askWithCapture = {
      ...askFn,
      handler: (input: unknown, ctx: FnHandlerContext) => {
        seenIds.push(ctx.deferralId);
        seenDeferrals.push({
          id: ctx.deferral?.id,
          token: ctx.deferral?.token,
        });
        return ctx.defer({
          input: Approval,
          ttl: "72h",
          meta: { question: (input as { question: string }).question },
        });
      },
    };
    llm.script.push({
      toolCalls: [{ toolName: "ask", input: { question: "pay acme?" } }],
    });

    t = await testContext()
      .with({ deferral: {}, plugins: plugins({ ask: askWithCapture }) })
      .routes(assistantRoutes(sink))
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(await t.client.sendDirect("assistant", "go"));
    expect(deferred.status).toBe("deferred");
    expect(deferred.deferralId).toBeString();
    expect(deferred.token).toBeString();
    expect(deferred.input).toBeDefined();
    expect(deferred.expiresAt).toBeString();
    // `meta` is hook input, not wire data. It rides the record and is handed
    // to `.resume({ authorize })`; the acknowledgment crosses to the caller,
    // so anything policy-shaped on it would be readable by the party the
    // hook exists to judge.
    expect(Object.keys(deferred)).not.toContain("meta");
    expect(JSON.stringify(deferred)).not.toContain("pay acme?");

    const store = t.ctx.require(CONTINUATIONS).store;
    const record = await store.get(deferred.deferralId);
    // The acknowledgment saying "deferred" and the record being resumable are
    // two claims, and only the second one is what a resume will act on.
    expect(record!.state).toBe("waiting");
    expect(record!.waitingFor).toBe("resume");
    expect(record!.meta).toEqual({ question: "pay acme?" });
    expect(seenIds[0]).toBe(deferred.deferralId);
    expect(seenDeferrals[0]!.id).toBe(seenIds[0]!);
    expect(seenDeferrals[0]!.token).toBeString();
    expect(sink.received).toHaveLength(0);
    // The loop stopped at the deferral: no further scripted turns were consumed.
    expect(llm.script).toHaveLength(0);
  });

  /**
   * @case A tool gives the sentence and the link its caller sees
   * @preconditions One fn that calls ctx.defer({ message, url }) and one that throws a DeferError with the same; each called by the model
   * @expectedResult Execution one answers with both on the acknowledgment, and the parked thread holds neither
   */
  test.each([
    ["ctx.defer()", (ctx: FnHandlerContext) => ctx.defer(NOTICE)],
    [
      "DeferError",
      () => {
        throw new DeferError(NOTICE);
      },
    ],
  ])("%s carries a message and a url to the caller", async (_name, park) => {
    t = await testContext()
      .with({
        deferral: {},
        plugins: plugins({
          ask: {
            description: "Ask a human",
            input: z.object({}),
            handler: async (_input, ctx) => park(ctx),
          },
        }),
      })
      .routes([
        craft()
          .id("assistant")
          .from(direct())
          .to(agent({ model: MODEL, system: "s", tools: tools(["ask"]) })),
      ])
      .build();
    await t.startAndWaitReady();
    llm.script.push({ toolCalls: [{ toolName: "ask", input: {} }] });

    const ack = asDeferred(await t.client.sendDirect("assistant", "go"));

    expect(ack).toMatchObject(NOTICE);
    const record = await t.ctx
      .require(CONTINUATIONS)!
      .store.get(ack.deferralId);
    expect(JSON.stringify(record)).not.toContain(NOTICE.url);
  });

  /**
   * @case A DeferError that reaches a log keeps its notice out of it
   * @preconditions A DeferError with a message and a url, listed the way a log serialiser copies an error
   * @expectedResult Neither value is among its enumerable fields
   */
  test("DeferError does not enumerate its notice", () => {
    expect(JSON.stringify({ ...new DeferError(NOTICE) })).not.toContain(
      NOTICE.url,
    );
  });

  /**
   * @case A notice that is not usable is refused in the tool's own call
   * @preconditions A fn that calls ctx.defer() with a relative url and keeps what it threw
   * @expectedResult RC5003 naming the tool, and nothing parks
   */
  test("ctx.defer refuses a bad url where the tool calls it", async () => {
    let thrown: unknown;
    t = await testContext()
      .with({
        deferral: {},
        plugins: plugins({
          ask: {
            description: "Ask a human",
            input: z.object({}),
            handler: async (_input, ctx) => {
              try {
                return ctx.defer({ url: "/approvals/42" });
              } catch (error) {
                thrown = error;
                return "refused";
              }
            },
          },
        }),
      })
      .routes([
        craft()
          .id("assistant")
          .from(direct())
          .to(agent({ model: MODEL, system: "s", tools: tools(["ask"]) })),
      ])
      .build();
    await t.startAndWaitReady();
    llm.script.push(
      { toolCalls: [{ toolName: "ask", input: {} }] },
      { text: "done" },
    );

    await t.client.sendDirect("assistant", "go");

    expect(thrown).toMatchObject({ rc: "RC5003" });
    expect(String((thrown as Error).message)).toContain('tool "ask"');
    expect(
      await t.ctx.require(CONTINUATIONS)!.store.list({ limit: 10 }),
    ).toHaveLength(0);
  });

  /**
   * @case A resumed answer re-enters the agent step, lands as the deferred call's tool result, and the loop finishes
   * @preconditions A deferred run; the resume ingress receives the token plus an answer; one more scripted text turn
   * @expectedResult The acknowledgment reports that execution two completed, the sink receives the final AgentResult, the second model call's thread contains the answer as the deferred call's tool result, and a duplicate resume returns the cached outcome without another model call
   */
  test("resume re-enters the loop with the answer and a duplicate is idempotent", async () => {
    const sink = spy();
    llm.script.push({
      toolCalls: [{ toolName: "ask", input: { question: "pay acme?" } }],
    });

    t = await testContext()
      .with({ deferral: {}, plugins: plugins({ ask: askFn }) })
      .routes(assistantRoutes(sink))
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(await t.client.sendDirect("assistant", "go"));
    llm.script.push({ text: "done: approved" });

    const ack = (await t.client.sendDirect("answers", {
      token: deferred.token,
      input: { approved: true },
    })) as { status: string; continuation: { status: string } };
    expect(ack.status).toBe("resumed");
    expect(ack.continuation.status).toBe("completed");

    expect(sink.received).toHaveLength(1);
    const result = sink.received[0]!.body as AgentResult;
    expect(result.text).toBe("done: approved");

    // The second model call received the persisted thread with the answer
    // swapped into the deferred call's tool result.
    expect(llm.calls).toHaveLength(2);
    const resumedPrompt = JSON.stringify(llm.calls[1]!.user);
    expect(resumedPrompt).toContain('"approved":true');
    expect(resumedPrompt).toContain('"tool-result"');

    const duplicate = (await t.client.sendDirect("answers", {
      token: deferred.token,
      input: { approved: true },
    })) as { status: string; continuation: { status: string } };
    expect(duplicate.status).toBe("duplicate");
    expect(duplicate.continuation.status).toBe("completed");
    expect(llm.calls).toHaveLength(2);
    expect(t.errors).toHaveLength(0);
  });

  /**
   * @case A resumed run reports the whole run's usage once, pre-deferral spend included
   * @preconditions Turn one reports 10 tokens and defers; the resumed turn reports 5 tokens and answers
   * @expectedResult The final AgentResult carries 15 total tokens, and route:agent:usage and route:agent:finished each fire once, after the resume, with 15
   */
  test("a resumed run reports the whole run's usage once", async () => {
    const sink = spy();
    llm.script.push({
      toolCalls: [{ toolName: "ask", input: { question: "pay acme?" } }],
      usage: { inputTokens: 6, outputTokens: 4, totalTokens: 10 },
    });

    t = await testContext()
      .with({ deferral: {}, plugins: plugins({ ask: askFn }) })
      .routes(assistantRoutes(sink))
      .build();
    const usage: Record<string, unknown>[] = [];
    const finished: Record<string, unknown>[] = [];
    t.ctx.on("route:agent:usage" as never, ({ details }) => {
      usage.push(details as Record<string, unknown>);
    });
    t.ctx.on("route:agent:finished" as never, ({ details }) => {
      finished.push(details as Record<string, unknown>);
    });
    await t.startAndWaitReady();

    const deferred = asDeferred(await t.client.sendDirect("assistant", "go"));
    expect(usage).toHaveLength(0);
    llm.script.push({
      text: "done",
      usage: { inputTokens: 4, outputTokens: 1, totalTokens: 5 },
    });
    await t.client.sendDirect("answers", {
      token: deferred.token,
      input: { approved: true },
    });

    const total = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
    expect((sink.received[0]!.body as AgentResult).usage).toEqual(total);
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject(total);
    expect(finished).toHaveLength(1);
    expect(finished[0]).toMatchObject(total);
    expect(t.errors).toHaveLength(0);
  });

  /**
   * @case A revived agent run defers AGAIN later in the same continuation, minting a fresh deferral
   * @preconditions Deferral one is resumed; the resumed model asks the "ask" tool a second question; a second resume answers it
   * @expectedResult The second deferral is a new record under a new id and token (never a re-serialization of the first stepState), the first resume's outcome reports "deferred" with no body, and the second resume completes the run with both answers in the final model call's thread
   */
  test("a resumed run can defer again: two deferrals, two resumes, one completion", async () => {
    const sink = spy();
    const tokens: string[] = [];
    const ids: string[] = [];
    const askWithCapture = {
      ...askFn,
      handler: (input: unknown, ctx: FnHandlerContext) => {
        ids.push(ctx.deferralId!);
        tokens.push(ctx.deferral!.token);
        return ctx.defer({
          input: Approval,
          meta: { question: (input as { question: string }).question },
        });
      },
    };
    llm.script.push({
      toolCalls: [{ toolName: "ask", input: { question: "pay acme?" } }],
    });

    t = await testContext()
      .with({ deferral: {}, plugins: plugins({ ask: askWithCapture }) })
      .routes(assistantRoutes(sink))
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(await t.client.sendDirect("assistant", "go"));
    // The resumed model immediately asks a second question, deferring again.
    llm.script.push({
      toolCalls: [{ toolName: "ask", input: { question: "ship it too?" } }],
    });
    const first = (await t.client.sendDirect("answers", {
      token: deferred.token,
      input: { approved: true },
    })) as { status: string; continuation: { status: string; body?: unknown } };
    expect(first.status).toBe("resumed");
    expect(first.continuation.status).toBe("deferred");
    // No body: handing the second acknowledgment (token included) to the
    // first answerer would give approver A approver B's capability.
    expect(first.continuation.body).toBeUndefined();

    expect(ids).toHaveLength(2);
    expect(ids[1]).not.toBe(ids[0]);
    expect(sink.received).toHaveLength(0);

    llm.script.push({ text: "both approved" });
    const second = (await t.client.sendDirect("answers", {
      token: tokens[1]!,
      input: { approved: true },
    })) as { status: string; continuation: { status: string } };
    expect(second.status).toBe("resumed");
    expect(second.continuation.status).toBe("completed");

    expect(sink.received).toHaveLength(1);
    expect((sink.received[0]!.body as AgentResult).text).toBe("both approved");
    // The final call's thread carries both deferred calls' answers.
    expect(llm.calls).toHaveLength(3);
    const finalPrompt = JSON.stringify(llm.calls[2]!.user);
    expect(finalPrompt).toContain("pay acme?");
    expect(finalPrompt).toContain("ship it too?");
    expect(t.errors).toHaveLength(0);
  });

  /**
   * @case Token spend survives the deferral: a cancelled resumed run reports the whole run's usage
   * @preconditions Turn one reports 10 tokens and defers; the record persists stepState.usage; the resumed turn hangs in a tool until the context stops
   * @expectedResult The deferred record carries usage.totalTokens 10, and the cancellation of the resumed run fails with AI1005 reporting 1 turn and the 10 pre-deferral tokens rather than a spend of nothing
   */
  test("a cancelled resumed run reports the pre-deferral token spend", async () => {
    const sink = spy();
    const hang = {
      description: "Hang until the run is cancelled",
      input: z.object({}),
      handler: (_input: unknown, ctx: FnHandlerContext) =>
        new Promise((_resolve, reject) => {
          ctx.abortSignal.addEventListener("abort", () =>
            reject(new Error("aborted")),
          );
        }),
    };
    llm.script.push({
      toolCalls: [{ toolName: "ask", input: { question: "pay acme?" } }],
      usage: { inputTokens: 6, outputTokens: 4, totalTokens: 10 },
    });

    t = await testContext()
      .with({
        deferral: {},
        // The hang tool never finishes, so it is the FORCED stage that
        // cancels the resumed run: graceful stage one drains rather than
        // cancels. A short deadline keeps the test honest about which stage
        // does the cancelling.
        shutdown: { timeout: 300 },
        plugins: plugins({ ask: askFn, hang }),
      })
      .routes([
        craft()
          .id("assistant")
          .from(direct())
          .to(
            agent({ model: MODEL, system: "x", tools: tools(["ask", "hang"]) }),
          )
          .to(sink),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(await t.client.sendDirect("assistant", "go"));
    const runtime = t.ctx.require(CONTINUATIONS);
    const record = await runtime.store.get(deferred.deferralId);
    expect(
      (record?.stepState as { usage?: { totalTokens?: number } })?.usage
        ?.totalTokens,
    ).toBe(10);

    // The resumed turn hangs in a tool; the forced stage of shutdown cancels it.
    llm.script.push({ toolCalls: [{ toolName: "hang", input: {} }] });
    const ack = t.client
      .sendDirect("answers", {
        token: deferred.token,
        input: { approved: true },
      })
      .then(
        (value) =>
          value as {
            outcome: {
              status: string;
              error?: { rc?: string; message?: string };
            };
          },
      )
      .catch((err: unknown) => err as { rc?: string; message?: string });
    const deadline = Date.now() + 2_000;
    while (llm.calls.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(llm.calls.length).toBe(2);
    await t.stop();

    const settled = await ack;
    const text = JSON.stringify(settled);
    expect(text).toContain("AI1005");
    expect(text).toMatch(
      /cancelled after 1 turn\(s\)? and 10 tokens|1 turn\(s\) and 10 tokens/,
    );
    t = undefined;
  });

  /**
   * @case Deferral during a parallel batch flushes in-flight siblings and persists their real results
   * @preconditions One batch calling "ask" (defers) and "lookup" (answers slowly); resume afterwards
   * @expectedResult The deferral waits for the sibling, whose real output is in the persisted thread the resumed model call receives alongside the swapped answer
   */
  test("a deferring call flushes in-flight siblings and keeps their results", async () => {
    const sink = spy();
    const lookup = {
      description: "Look up a record",
      input: z.object({}),
      handler: async () => {
        await new Promise((r) => setTimeout(r, 30));
        return { sku: 42 };
      },
    };
    llm.script.push({
      toolCalls: [
        { toolName: "ask", input: { question: "ok?" } },
        { toolName: "lookup", input: {} },
      ],
    });

    t = await testContext()
      .with({ deferral: {}, plugins: plugins({ ask: askFn, lookup }) })
      .routes([
        craft()
          .id("assistant")
          .from(direct())
          .to(
            agent({
              model: MODEL,
              system: "x",
              tools: tools(["ask", "lookup"]),
            }),
          )
          .to(sink),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(await t.client.sendDirect("assistant", "go"));
    llm.script.push({ text: "done" });
    await t.client.sendDirect("answers", {
      token: deferred.token,
      input: { approved: true },
    });

    expect(llm.calls.length).toBeGreaterThanOrEqual(2);
    const resumedPrompt = JSON.stringify(llm.calls[1]!.user);
    expect(resumedPrompt).toContain('"sku":42');
    expect(resumedPrompt).toContain('"approved":true');
    expect(t.errors).toHaveLength(0);
  });

  /**
   * @case Two defer signals in one batch produce exactly one deferral (one record per sequence number)
   * @preconditions One batch calling "ask" then "ask2", both of whose handlers defer
   * @expectedResult One deferral record exists and carries the FIRST call's meta; after resume, the loser's tool result reads as a retryable sibling-deferred error in the thread
   */
  test("a second defer in one batch converts to a retryable tool error", async () => {
    const sink = spy();
    const ask2 = {
      description: "Ask something else",
      input: z.object({ question: z.string() }),
      handler: (input: unknown, ctx: FnHandlerContext) =>
        ctx.defer({
          input: Approval,
          meta: { question: (input as { question: string }).question },
        }),
    };
    llm.script.push({
      toolCalls: [
        { toolName: "ask", input: { question: "first?" } },
        { toolName: "ask2", input: { question: "second?" } },
      ],
    });

    t = await testContext()
      .with({ deferral: {}, plugins: plugins({ ask: askFn, ask2 }) })
      .routes([
        craft()
          .id("assistant")
          .from(direct())
          .to(
            agent({ model: MODEL, system: "x", tools: tools(["ask", "ask2"]) }),
          )
          .to(sink),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(await t.client.sendDirect("assistant", "go"));

    const runtime = t.ctx.require(CONTINUATIONS);
    const pending = await runtime.store.pending();
    expect(pending.count).toBe(1);
    const record = await runtime.store.get(deferred.deferralId);
    expect(record!.meta).toEqual({ question: "first?" });

    llm.script.push({ text: "done" });
    await t.client.sendDirect("answers", {
      token: deferred.token,
      input: { approved: true },
    });
    expect(llm.calls.length).toBeGreaterThanOrEqual(2);
    const resumedPrompt = JSON.stringify(llm.calls[1]!.user);
    expect(resumedPrompt).toContain("already deferred the run");
    expect(resumedPrompt).toContain('"approved":true');
    expect(t.errors).toHaveLength(0);
  });

  /**
   * @case meta attached by a tool handler reaches the resume route's hook
   * @preconditions ctx.defer({ meta }) on the agent surface, resumed through a door whose authorize reads it
   * @expectedResult The hook receives the same value the handler attached, so agent defers and route defers are one mechanism
   */
  test("ctx.defer meta round-trips to the resume hook", async () => {
    const sink = spy();
    const seen: unknown[] = [];
    const askWithMeta = {
      ...askFn,
      handler: (_input: unknown, ctx: FnHandlerContext) =>
        ctx.defer({
          input: Approval,
          meta: { channel: "finance", requires: ["payouts:approve"] },
        }),
    };
    llm.script.push({
      toolCalls: [{ toolName: "ask", input: { question: "pay acme?" } }],
    });

    t = await testContext()
      .with({ deferral: {}, plugins: plugins({ ask: askWithMeta }) })
      .routes([
        craft()
          .id("assistant")
          .from(direct())
          .to(agent({ model: MODEL, system: "x", tools: tools(["ask"]) }))
          .to(sink),
        craft()
          .id("answers")
          .from(direct())
          .resume(
            (ex) => ({
              token: (ex.body as { token: string }).token,
              input: { approved: true },
            }),
            {
              authorize: ({ record }) => {
                seen.push(record.meta);
                return true;
              },
            },
          ),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(await t.client.sendDirect("assistant", "go"));
    llm.script.push({ text: "done" });
    await t.client.sendDirect("answers", { token: deferred.token });

    expect(seen[0]).toEqual({
      channel: "finance",
      requires: ["payouts:approve"],
    });
    expect(t.errors).toHaveLength(0);
  });

  /**
   * @case A losing sibling's credential cannot resume the winner's deferral
   * @preconditions One batch calling two deferring tools, each capturing its own ctx.deferral.token before returning
   * @expectedResult The loser's token is refused with RC5055 without touching the record, and the winner's token still resumes the run
   */
  test("a losing sibling's credential is refused", async () => {
    const sink = spy();
    const tokens: Record<string, string> = {};
    const capture = (name: string) => ({
      description: `Ask via ${name}`,
      input: z.object({ question: z.string() }),
      handler: (input: unknown, ctx: FnHandlerContext) => {
        tokens[name] = ctx.deferral!.token;
        return ctx.defer({
          input: Approval,
          meta: { question: (input as { question: string }).question },
        });
      },
    });
    llm.script.push({
      toolCalls: [
        { toolName: "ask", input: { question: "first?" } },
        { toolName: "ask2", input: { question: "second?" } },
      ],
    });

    t = await testContext()
      .with({
        deferral: {},
        plugins: plugins({ ask: capture("ask"), ask2: capture("ask2") }),
      })
      .routes([
        craft()
          .id("assistant")
          .from(direct())
          .to(
            agent({ model: MODEL, system: "x", tools: tools(["ask", "ask2"]) }),
          )
          .to(sink),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(await t.client.sendDirect("assistant", "go"));
    expect(tokens["ask"]).not.toBe(tokens["ask2"]);

    const runtime = t.ctx.require(CONTINUATIONS);
    // One record, one deferral, two credentials: they name the calls, not the
    // deferral, which is exactly what makes the losing one refusable.
    const record = await runtime.store.get(deferred.deferralId);
    expect(record!.meta).toEqual({ question: "first?" });
    // The acknowledgment carries the WINNING call's binding, so the link
    // the winning handler already sent its recipient is the one that works.
    expect(runtime.signer.verify(deferred.token).sub).toBe(
      runtime.signer.verify(tokens["ask"]!).sub,
    );
    expect(runtime.signer.verify(tokens["ask2"]!).sub).not.toBe(
      runtime.signer.verify(deferred.token).sub,
    );
    await expect(
      t.client.sendDirect("answers", {
        token: tokens["ask2"],
        input: { approved: true },
      }),
    ).rejects.toMatchObject({ rc: "RC5055" });
    expect((await runtime.store.get(deferred.deferralId))?.state).toBe(
      "waiting",
    );

    llm.script.push({ text: "done" });
    const ack = (await t.client.sendDirect("answers", {
      token: deferred.token,
      input: { approved: true },
    })) as { status: string };
    expect(ack.status).toBe("resumed");
  });

  /**
   * @case The DeferError throw is honoured as an escape hatch, with no declared schema
   * @preconditions Handler throws DeferError({ meta }) declaring no schema
   * @expectedResult The run defers, the acknowledgment advertises no schema, and a later payload of any JSON shape resumes the loop (the model validates, not the framework)
   */
  test("DeferError defers the run and any JSON payload resumes it", async () => {
    const sink = spy();
    const legacy = {
      description: "Legacy deferring tool",
      input: z.object({}),
      handler: (): never => {
        throw new DeferError({ meta: { question: "legacy?" } });
      },
    };
    llm.script.push({ toolCalls: [{ toolName: "legacy", input: {} }] });

    t = await testContext()
      .with({ deferral: {}, plugins: plugins({ legacy }) })
      .routes([
        craft()
          .id("assistant")
          .from(direct())
          .to(agent({ model: MODEL, system: "x", tools: tools(["legacy"]) }))
          .to(sink),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(await t.client.sendDirect("assistant", "go"));
    expect(deferred.input).toBeUndefined();

    llm.script.push({ text: "carried on" });
    const ack = (await t.client.sendDirect("answers", {
      token: deferred.token,
      input: "free-form text, no schema anywhere",
    })) as { status: string };
    expect(ack.status).toBe("resumed");
    expect(llm.calls.length).toBeGreaterThanOrEqual(2);
    const resumedPrompt = JSON.stringify(llm.calls[1]!.user);
    expect(resumedPrompt).toContain("free-form text, no schema anywhere");
    expect(t.errors).toHaveLength(0);
  });

  /**
   * @case A DeferError that declares an input schema advertises it
   * @preconditions Handler throws DeferError({ input: Approval })
   * @expectedResult The acknowledgment carries the declared input schema, the same as a returned ctx.defer({ input }) does
   */
  test("DeferError carries its declared input to the acknowledgment", async () => {
    const declaring = {
      description: "Deferring tool that declares what it wants back",
      input: z.object({}),
      handler: (): never => {
        throw new DeferError({ input: Approval });
      },
    };
    llm.script.push({ toolCalls: [{ toolName: "declaring", input: {} }] });

    t = await testContext()
      .with({ deferral: {}, plugins: plugins({ declaring }) })
      .routes([
        craft()
          .id("assistant")
          .from(direct())
          .to(agent({ model: MODEL, system: "x", tools: tools(["declaring"]) }))
          .to(spy()),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(await t.client.sendDirect("assistant", "go"));
    expect(deferred.input).toMatchObject({
      type: "object",
      properties: { approved: { type: "boolean" } },
    });
  });

  /**
   * @case The 0.7 name of the resume schema is refused where an agent tool defers
   * @preconditions new DeferError({ schema }) and ctx.defer({ schema }) on a wired handler context, both from JS
   * @expectedResult RC5003 from each: dropped silently, the tool would defer with no contract
   */
  test("schema on DeferError and ctx.defer is refused with RC5003", () => {
    const stale = { schema: Approval } as never;
    const thrown = (run: () => unknown): unknown => {
      try {
        run();
      } catch (error) {
        return error;
      }
      return undefined;
    };
    const ctx = makeFnHandlerContext(
      "ask",
      new AbortController().signal,
      undefined,
      { id: "def-1", mintToken: () => "token" },
      undefined,
      undefined,
      defaultAuthority,
    );

    expect(thrown(() => new DeferError(stale))).toMatchObject({ rc: "RC5003" });
    expect(thrown(() => ctx.defer(stale))).toMatchObject({ rc: "RC5003" });
  });

  /**
   * @case A re-entrant resume skips expect validation: a token holder can send any JSON
   * @preconditions ctx.defer declared schema: Approval; the answer is a string that does not satisfy it
   * @expectedResult The resume is accepted (no RC5049) and the raw answer reaches the model as the tool result, which is the documented model-validates property
   */
  test("an agent resume accepts an answer the expect schema would reject", async () => {
    const sink = spy();
    llm.script.push({
      toolCalls: [{ toolName: "ask", input: { question: "ok?" } }],
    });

    t = await testContext()
      .with({ deferral: {}, plugins: plugins({ ask: askFn }) })
      .routes(assistantRoutes(sink))
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(await t.client.sendDirect("assistant", "go"));
    llm.script.push({ text: "handled junk" });
    const ack = (await t.client.sendDirect("answers", {
      token: deferred.token,
      input: "not an approval object",
    })) as { status: string; continuation: { status: string } };
    expect(ack.status).toBe("resumed");
    expect(ack.continuation.status).toBe("completed");
    expect(llm.calls.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(llm.calls[1]!.user)).toContain(
      "not an approval object",
    );
  });

  /**
   * @case The maxTurns budget survives the deferral: a resume with the budget exhausted takes the ordinary max-turns path
   * @preconditions agent maxTurns: 1; the deferral consumed the single turn; then a resume arrives
   * @expectedResult Execution two fails immediately with the max-turns RC5003 as the deferral's continuation result, without another model call
   */
  test("a resumed run inherits turnsUsed and an exhausted budget fails as max-turns", async () => {
    const sink = spy();
    llm.script.push({
      toolCalls: [{ toolName: "ask", input: { question: "ok?" } }],
    });

    t = await testContext()
      .with({ deferral: {}, plugins: plugins({ ask: askFn }) })
      .routes([
        craft()
          .id("assistant")
          .from(direct())
          .to(
            agent({
              model: MODEL,
              system: "x",
              tools: tools(["ask"]),
              maxTurns: 1,
            }),
          )
          .to(sink),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(await t.client.sendDirect("assistant", "go"));
    const ack = (await t.client.sendDirect("answers", {
      token: deferred.token,
      input: { approved: true },
    })) as {
      status: string;
      continuation: { status: string; error?: { message: string } };
    };
    expect(ack.continuation.status).toBe("failed");
    expect(ack.continuation.error?.message).toMatch(/maxTurns \(1\) reached/);
    // No second model call was spent on a budget that was already gone.
    expect(llm.calls).toHaveLength(1);
    expect(sink.received).toHaveLength(0);
  });

  /**
   * @case ctx.defer in a context without a deferral runtime fails as a typed step error naming the config line
   * @preconditions No `deferral` block on the config (legal: the route has no static .defer()); the tool defers at runtime
   * @expectedResult The dispatch fails with RC5052 telling the user to add deferral: {} to defineProject; nothing is deferred
   */
  test("ctx.defer without a deferral runtime fails with RC5052", async () => {
    const sink = spy();
    llm.script.push({
      toolCalls: [{ toolName: "ask", input: { question: "ok?" } }],
    });

    t = await testContext()
      .with({ plugins: plugins({ ask: askFn }) })
      .routes([
        craft()
          .id("assistant")
          .from(direct())
          .to(agent({ model: MODEL, system: "x", tools: tools(["ask"]) }))
          .to(sink),
      ])
      .build();
    await t.startAndWaitReady();

    await expect(t.client.sendDirect("assistant", "go")).rejects.toMatchObject({
      rc: "RC5052",
    });
    expect(sink.received).toHaveLength(0);
  });

  /**
   * @case A deferral signal in an identity-less (synthetic) dispatch is refused with AI1006 and writes nothing
   * @preconditions The agent adapter is invoked directly on an exchange with no route binding; the tool calls ctx.defer
   * @expectedResult ctx.defer throws AI1006 at the call (surfaced as that tool call's error), the dispatch itself completes, and the deferral store holds no record
   */
  test("an identity-less dispatch refuses ctx.defer with AI1006 and writes no record", async () => {
    llm.script.push(
      { toolCalls: [{ toolName: "ask", input: { question: "ok?" } }] },
      { text: "recovered without deferring" },
    );

    t = await testContext()
      .with({ deferral: {}, plugins: plugins({ ask: askFn }) })
      .routes([craft().id("unrelated").from(direct()).to(noop())])
      .build();
    await t.startAndWaitReady();

    const adapter = new AgentEnricherAdapter({
      kind: "inline",
      options: { model: MODEL, system: "x", tools: tools(["ask"]) },
    });
    const exchange = new DefaultExchange(t.ctx, { body: "go", headers: {} });
    // The adapter's declared output widened to include the delta stream
    // that `stream: true` produces; this dispatch is the consolidated arm.
    const result = (await adapter.fetch(exchange)) as AgentResult;

    expect(result.text).toBe("recovered without deferring");
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls![0]!.error).toMatchObject({ rc: "AI1006" });

    const runtime = t.ctx.require(CONTINUATIONS);
    const pending = await runtime.store.pending();
    expect(pending.count).toBe(0);
  });

  /**
   * @case A malformed ttl is refused at the ctx.defer call, before the
   *   handler unwinds
   * @preconditions A wired handler context (the dispatch could defer); the
   *   handler passes ttl: "3 days", which the duration grammar rejects
   * @expectedResult RC5003 thrown synchronously from ctx.defer itself,
   *   with the tool named in the message, instead of surfacing later at
   *   signal conversion with the framework's call frame
   */
  test("ctx.defer rejects a malformed ttl with RC5003 at the call", () => {
    const ctx = makeFnHandlerContext(
      "ask",
      new AbortController().signal,
      undefined,
      { id: "def-1", mintToken: () => "token" },
      undefined,
      undefined,
      defaultAuthority,
    );

    expect(() => ctx.defer({ ttl: "3 days" as never })).toThrow();
    try {
      ctx.defer({ ttl: "3 days" as never });
    } catch (error) {
      expect(error).toMatchObject({ rc: "RC5003" });
      expect(String((error as Error).message)).toContain('tool "ask"');
    }
    // The grammar's accepted forms still mint the sentinel.
    expect(ctx.defer({ ttl: "72h" }).status).toBe("defer-requested");
  });
});
