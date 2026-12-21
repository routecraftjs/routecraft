import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { testContext, type TestContext } from "@routecraft/testing";
import {
  MemoryDeferralStore,
  craft,
  definePlugin,
  direct,
  factoryArgs,
  noop,
  otherwise,
  rcCodeOf,
  refuse,
  tagAdapter,
  type Destination,
  type Exchange,
  type Plugin,
  type StepHook,
  type StepHookInfo,
} from "../src/index.ts";
import { asDeferred } from "./helpers/deferral.ts";

const SECRET = "step-hooks-test-secret-0123456789abcdef";

const Decision = z.object({ approved: z.boolean() });

/** A destination whose factory records its argument, as shipped adapters do. */
function sink(target: string, sent: string[] = []): Destination<unknown> {
  const adapter: Destination<unknown> = {
    adapterId: "test.sink",
    send: async () => {
      sent.push(target);
    },
  };
  return tagAdapter(adapter, sink, factoryArgs(target));
}

function stepPlugin(id: string, hooks: StepHook | readonly StepHook[]): Plugin {
  return definePlugin({ id, hooks: { step: hooks } });
}

/** The mapper the resume door in this file uses. */
function payloadFrom(ex: Exchange) {
  const body = ex.body as { token: string; input: unknown };
  return { token: body.token, input: body.input };
}

describe("step hooks", () => {
  let t: TestContext | undefined;

  afterEach(async () => {
    if (t) await t.stop();
    t = undefined;
  });

  /**
   * @case Before and after hooks run around every step the author wrote, branches included, and around nothing the framework adds
   * @preconditions A plugin with an observe hook on each side recording when, label, adapterId, args and the route tags; a tagged route with a transform, a process, a choice whose branch sends to a sink, and a final noop
   * @expectedResult Each written step is seen before and after, in order; the sink is seen with its adapter id and recorded argument; every call carries the route tags; no hook sees a synthetic step
   */
  test("run around every written step and expose the step", async () => {
    const seen: string[] = [];
    const args: unknown[] = [];
    const tags = new Set<string>();
    const record = (_ex: Exchange, info: StepHookInfo): void => {
      seen.push(`${info.when}:${info.step.label}`);
      tags.add(info.tags.join(","));
      if (info.step.adapterId === "test.sink") args.push(info.step.args);
    };
    t = await testContext()
      .with({
        plugins: [
          stepPlugin("test.trace", [
            { id: "in", when: "before", phase: "observe", run: record },
            { id: "out", when: "after", phase: "observe", run: record },
          ]),
        ],
      })
      .routes([
        craft()
          .id("work")
          .tag("finance.invoice")
          .from(direct())
          .transform((body) => body)
          .process((body) => body)
          .choice(otherwise((b) => b.to(sink("crm.example"))))
          .to(noop()),
      ])
      .build();
    await t.startAndWaitReady();

    await t.client.sendDirect("work", {});

    expect(seen).toEqual([
      "before:transform",
      "after:transform",
      "before:process",
      "after:process",
      "before:choice",
      "after:choice",
      "before:to",
      "after:to",
      "before:to",
      "after:to",
    ]);
    expect(args).toEqual([["crm.example"], ["crm.example"]]);
    expect([...tags]).toEqual(["finance.invoice"]);
  });

  /**
   * @case A before validate hook refuses a step
   * @preconditions A hook refusing any step that sends to the sink named "blocked"; a route sending to it
   * @expectedResult The caller gets RC5068, the sink never receives the exchange, and the step after it never runs
   */
  test("a before refusal stops the step", async () => {
    const sent: string[] = [];
    let after = 0;
    t = await testContext()
      .with({
        plugins: [
          stepPlugin("test.gate", {
            id: "gate",
            when: "before",
            phase: "validate",
            run: (_ex, info) =>
              (info.step.args as readonly string[] | undefined)?.[0] ===
              "blocked"
                ? refuse("Destination not allowed")
                : undefined,
          }),
        ],
      })
      .routes([
        craft()
          .id("work")
          .from(direct())
          .to(sink("blocked", sent))
          .process((body) => {
            after++;
            return body;
          }),
      ])
      .build();
    await t.startAndWaitReady();

    const thrown = await t.client.sendDirect("work", {}).catch((e) => e);

    expect(rcCodeOf(thrown)).toBe("RC5068");
    expect(sent).toEqual([]);
    expect(after).toBe(0);
  });

  /**
   * @case An after validate hook keeps what a step returned from reaching the rest of the route
   * @preconditions A hook refusing any body carrying "secret" after a transform that adds it; a step after the transform
   * @expectedResult The caller gets RC5068 and the step after the transform never runs
   */
  test("an after refusal keeps the result from the route", async () => {
    let after = 0;
    t = await testContext()
      .with({
        plugins: [
          stepPlugin("test.result", {
            id: "result",
            when: "after",
            phase: "validate",
            run: (ex) =>
              "secret" in (ex.body as object)
                ? refuse("Result not allowed")
                : undefined,
          }),
        ],
      })
      .routes([
        craft()
          .id("work")
          .from(direct())
          .transform(() => ({ secret: 1 }))
          .process((body) => {
            after++;
            return body;
          }),
      ])
      .build();
    await t.startAndWaitReady();

    const thrown = await t.client.sendDirect("work", {}).catch((e) => e);

    expect(rcCodeOf(thrown)).toBe("RC5068");
    expect(after).toBe(0);
  });

  /**
   * @case A before mutate hook changes what the step receives
   * @preconditions A hook setting a header before every step; a transform reading that header
   * @expectedResult The transform sees the header the hook set
   */
  test("a before mutate hook changes what the step receives", async () => {
    t = await testContext()
      .with({
        plugins: [
          stepPlugin("test.label", {
            id: "label",
            when: "before",
            phase: "mutate",
            run: () => ({ headers: { "x-level": "internal" } }),
          }),
        ],
      })
      .routes([
        craft()
          .id("work")
          .from(direct())
          .transform((_body, ex) => ({ level: ex.headers["x-level"] })),
      ])
      .build();
    await t.startAndWaitReady();

    await expect(t.client.sendDirect("work", {})).resolves.toEqual({
      level: "internal",
    });
  });

  /**
   * @case Shape violations in the step slot are refused at build
   * @preconditions Separately: a step hook without when; mayDefer on an after hook; input without mayDefer
   * @expectedResult Each build fails with RC1115
   */
  test("shape violations fail the build with RC1115", async () => {
    const shapes = [
      { id: "a", phase: "observe", run: () => undefined },
      {
        id: "b",
        when: "after",
        phase: "validate",
        mayDefer: true,
        run: () => undefined,
      },
      {
        id: "c",
        when: "before",
        phase: "validate",
        input: Decision,
        run: () => undefined,
      },
    ];
    for (const shape of shapes) {
      const thrown = await testContext()
        .with({ plugins: [stepPlugin("test.shape", shape as never)] })
        .routes([craft().id("work").from(direct()).to(noop())])
        .build()
        .then(async (built) => {
          await built.startAndWaitReady();
          await built.stop();
          return undefined;
        })
        .catch((e) => e);
      expect(rcCodeOf(thrown)).toBe("RC1115");
    }
  });

  /**
   * @case A before hook parks the exchange in front of a step and decides it on resume
   * @preconditions A mayDefer hook with input Decision that parks every send to the sink, and on resume refuses unless approved; a counting step before the sink; one resume with an invalid payload, one approving
   * @expectedResult Execution one answers Deferred and the sink has not received; the invalid payload is RC5049; the approving resume completes, the sink receives once, the hook saw the decision, and the step before the sink ran once in total
   */
  test("a before hook parks and decides the resume", async () => {
    const sent: string[] = [];
    const decisions: unknown[] = [];
    let before = 0;
    t = await testContext()
      .with({
        deferral: { store: new MemoryDeferralStore(), secret: SECRET },
        plugins: [
          stepPlugin("test.ask", {
            id: "ask",
            when: "before",
            phase: "validate",
            mayDefer: true,
            input: Decision,
            runs: ["normal", "resume"],
            run: (_ex, info) => {
              if (info.step.adapterId !== "test.sink") return undefined;
              if (info.resumed) {
                decisions.push(info.resumed.input);
                return (info.resumed.input as { approved: boolean }).approved
                  ? undefined
                  : refuse("Not approved");
              }
              return info.defer?.({ ttl: "1h" });
            },
          }),
        ],
      })
      .routes([
        craft()
          .id("work")
          .from(direct())
          .process((body) => {
            before++;
            return body;
          })
          .to(sink("customer", sent)),
        craft().id("answers").from(direct()).resume(payloadFrom),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(await t.client.sendDirect("work", {}));
    expect(sent).toEqual([]);

    await expect(
      t.client.sendDirect("answers", {
        token: deferred.token,
        input: { approved: "yes" },
      }),
    ).rejects.toMatchObject({ rc: "RC5049" });

    const ack = (await t.client.sendDirect("answers", {
      token: deferred.token,
      input: { approved: true },
    })) as { status: string; continuation: { status: string } };

    expect(ack.status).toBe("resumed");
    expect(ack.continuation.status).toBe("completed");
    expect(sent).toEqual(["customer"]);
    expect(decisions).toEqual([{ approved: true }]);
    expect(before).toBe(1);
  });

  /**
   * @case A parking hook that swallows its own info.defer() after a mutate hook changed the exchange
   * @preconditions A before mutate hook (default runs) sets x-checked; a mayDefer validate hook calls info.defer() inside try/catch and returns nothing; the sink records the header it receives
   * @expectedResult Execution one still parks and the sink has not received; after an approving resume the sink receives the exchange with x-checked set, though the mutate hook did not run on the resume
   */
  test("a park keeps earlier mutations and fails closed when swallowed", async () => {
    const received: unknown[] = [];
    let mutated = 0;
    const recorder: Destination<unknown> = tagAdapter(
      {
        adapterId: "test.sink",
        send: async (exchange: Exchange) => {
          received.push(exchange.headers["x-checked"]);
        },
      },
      sink,
      factoryArgs("customer"),
    );
    t = await testContext()
      .with({
        deferral: { store: new MemoryDeferralStore(), secret: SECRET },
        plugins: [
          stepPlugin("test.ask", [
            {
              id: "mark",
              when: "before",
              phase: "mutate",
              run: (_ex, info) => {
                if (info.step.adapterId !== "test.sink") return undefined;
                mutated++;
                return { headers: { "x-checked": "yes" } };
              },
            },
            {
              id: "ask",
              when: "before",
              phase: "validate",
              mayDefer: true,
              input: Decision,
              run: (_ex, info) => {
                if (info.step.adapterId !== "test.sink") return undefined;
                if (info.resumed) return undefined;
                try {
                  info.defer?.();
                } catch {
                  // Swallowed on purpose: the park must happen anyway.
                }
                return undefined;
              },
            },
          ]),
        ],
      })
      .routes([
        craft().id("work").from(direct()).to(recorder),
        craft().id("answers").from(direct()).resume(payloadFrom),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(await t.client.sendDirect("work", {}));
    expect(received).toEqual([]);

    await t.client.sendDirect("answers", {
      token: deferred.token,
      input: { approved: true },
    });
    expect(received).toEqual(["yes"]);
    expect(mutated).toBe(1);
  });

  /**
   * @case A plugin lists the step hooks that apply to a route
   * @preconditions A plugin with one before and one after observe step hook, reading routes.hooksOf(id) at start
   * @expectedResult Both appear in the step slot with their when
   */
  test("hooksOf names when for step hooks", async () => {
    let listed: unknown;
    t = await testContext()
      .with({
        plugins: [
          definePlugin({
            id: "test.list",
            hooks: {
              step: [
                { id: "in", when: "before", phase: "observe", run: () => {} },
                { id: "out", when: "after", phase: "observe", run: () => {} },
              ],
            },
            start(c) {
              listed = c.routes
                .hooksOf("work")
                .filter((view) => view.slot === "step");
            },
          }),
        ],
      })
      .routes([craft().id("work").from(direct()).to(noop())])
      .build();
    await t.startAndWaitReady();

    expect(listed).toEqual([
      {
        slot: "step",
        point: false,
        phase: "observe",
        when: "before",
        plugin: "test.list",
        id: "test.list/in",
      },
      {
        slot: "step",
        point: false,
        phase: "observe",
        when: "after",
        plugin: "test.list",
        id: "test.list/out",
      },
    ]);
  });

  /**
   * @case A parking step hook makes the route need a deferral runtime
   * @preconditions A mayDefer step hook and no deferral configured
   * @expectedResult Start fails with RC5052
   */
  test("a parking hook without a deferral runtime refuses to start", async () => {
    const thrown = await testContext()
      .with({
        plugins: [
          stepPlugin("test.ask", {
            id: "ask",
            when: "before",
            phase: "validate",
            mayDefer: true,
            run: () => undefined,
          }),
        ],
      })
      .routes([craft().id("work").from(direct()).to(noop())])
      .build()
      .then(async (built) => {
        await built.startAndWaitReady();
        await built.stop();
        return undefined;
      })
      .catch((e) => e);

    expect(rcCodeOf(thrown)).toBe("RC5052");
  });
});

describe("exit validate", () => {
  let t: TestContext | undefined;

  afterEach(async () => {
    if (t) await t.stop();
    t = undefined;
  });

  /**
   * @case An exit validate hook refuses a reply
   * @preconditions An exit validate hook refusing any body carrying an email; a route whose body carries one
   * @expectedResult The caller gets RC5068 instead of the body
   */
  test("refuses the reply before the caller receives it", async () => {
    t = await testContext()
      .with({
        plugins: [
          definePlugin({
            id: "test.reply",
            hooks: {
              exit: {
                id: "reply",
                phase: "validate",
                run: (ex) =>
                  "email" in (ex.body as object)
                    ? refuse("Reply not allowed")
                    : undefined,
              },
            },
          }),
        ],
      })
      .routes([
        craft()
          .id("work")
          .from(direct())
          .transform(() => ({ email: "a@example.com" })),
      ])
      .build();
    await t.startAndWaitReady();

    const thrown = await t.client.sendDirect("work", {}).catch((e) => e);

    expect(rcCodeOf(thrown)).toBe("RC5068");
  });
});
