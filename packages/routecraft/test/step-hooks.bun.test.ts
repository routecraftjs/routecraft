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
  outcome,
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
                ? outcome.refuse("Destination not allowed")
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
                ? outcome.refuse("Result not allowed")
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
   * @case Step hook shape violations are refused at build
   * @preconditions Separately: a step hook without when; mayDefer on an after hook; input without mayDefer; an exit hook declaring when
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
    const plugins = [
      ...shapes.map((shape) => stepPlugin("test.shape", shape as never)),
      definePlugin({
        id: "test.shape",
        hooks: {
          exit: {
            id: "d",
            when: "after",
            phase: "observe",
            run: () => undefined,
          } as never,
        },
      }),
    ];
    for (const plugin of plugins) {
      const thrown = await testContext()
        .with({ plugins: [plugin] })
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
                  : outcome.refuse("Not approved");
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
   * @preconditions A plugin with a before validate and an after observe step hook, reading routes.hooksOf(id) at start
   * @expectedResult Both appear in the step slot with their when, the before hook first as it runs first, though its phase sorts later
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
                { id: "in", when: "before", phase: "validate", run: () => {} },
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
        phase: "validate",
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

  /**
   * @case Two parking hooks before one step each get one decision, and the step runs once both approved
   * @preconditions Two mayDefer validate hooks A then B before the sink, each parking unless resumed with approval; resume A approving, then resume B approving
   * @expectedResult The first resume parks at B; the second completes, the sink receives once, and A was not asked again
   */
  test("a chain of parking hooks finishes", async () => {
    const sent: string[] = [];
    const asked: string[] = [];
    const gate = (name: string): StepHook => ({
      id: name,
      when: "before",
      phase: "validate",
      mayDefer: true,
      input: Decision,
      runs: ["normal", "resume"],
      run: (_ex, info) => {
        if (info.step.adapterId !== "test.sink") return undefined;
        if (info.resumed) return undefined;
        asked.push(name);
        return info.defer?.({ ttl: "1h" });
      },
    });
    t = await testContext()
      .with({
        deferral: { store: new MemoryDeferralStore(), secret: SECRET },
        plugins: [stepPlugin("test.gates", [gate("a"), gate("b")])],
      })
      .routes([
        craft().id("work").from(direct()).to(sink("customer", sent)),
        craft().id("answers").from(direct()).resume(payloadFrom),
      ])
      .build();
    await t.startAndWaitReady();

    const first = asDeferred(await t.client.sendDirect("work", {}));
    const second = (await t.client.sendDirect("answers", {
      token: first.token,
      input: { approved: true },
    })) as { continuation: { status: string } };
    expect(second.continuation.status).toBe("deferred");
    expect(sent).toEqual([]);

    const parked = await t.ctx.continuations.list({ limit: 10 });
    const waiting = parked.find((record) => record.state === "waiting")!;
    const token = t.ctx.continuations.mintToken(waiting.id);
    const third = (await t.client.sendDirect("answers", {
      token,
      input: { approved: true },
    })) as { continuation: { status: string } };

    expect(third.continuation.status).toBe("completed");
    expect(sent).toEqual(["customer"]);
    expect(asked).toEqual(["a", "b"]);
  });

  /**
   * @case A parked exchange whose parking hook no longer selects its route cannot run the step undecided
   * @preconditions Two contexts on one deferral store: in the first a mayDefer hook without input parks before the sink; in the second the same hook selects another route only
   * @expectedResult The resume on the second context is refused with RC5048, the record is denied rather than spent, and the sink never receives
   */
  test("a resume is refused when the parker no longer applies", async () => {
    const store = new MemoryDeferralStore();
    const sent: string[] = [];
    const parker = (routes?: string[]): StepHook => ({
      id: "ask",
      when: "before",
      phase: "validate",
      mayDefer: true,
      ...(routes ? { routes } : {}),
      run: (_ex, info) =>
        info.step.adapterId === "test.sink" && !info.resumed
          ? info.defer?.({ ttl: "1h" })
          : undefined,
    });
    const routes = () => [
      craft().id("work").from(direct()).to(sink("customer", sent)),
      craft().id("answers").from(direct()).resume(payloadFrom),
    ];
    t = await testContext()
      .with({
        deferral: { store, secret: SECRET },
        plugins: [stepPlugin("test.ask", parker())],
      })
      .routes(routes())
      .build();
    await t.startAndWaitReady();
    const deferred = asDeferred(await t.client.sendDirect("work", {}));
    await t.stop();

    t = await testContext()
      .with({
        deferral: { store, secret: SECRET },
        plugins: [stepPlugin("test.ask", parker(["answers"]))],
      })
      .routes(routes())
      .build();
    await t.startAndWaitReady();

    await expect(
      t.client.sendDirect("answers", { token: deferred.token, input: {} }),
    ).rejects.toMatchObject({ rc: "RC5048" });
    expect(sent).toEqual([]);
    expect((await store.get(deferred.deferralId))?.outcome?.kind).toBe(
      "denied",
    );
  });

  /**
   * @case A step hook that parked is replaced by an error hook with the same id
   * @preconditions Two contexts on one deferral store: in the first a mayDefer step hook "ask" parks before the sink; in the second the plugin has an error mutate hook "ask" and no step hook
   * @expectedResult The resume is refused with RC5048, the record is denied, and the sink never receives
   */
  test("a resume is refused when an error hook took the parker's id", async () => {
    const store = new MemoryDeferralStore();
    const sent: string[] = [];
    const routes = () => [
      craft().id("work").from(direct()).to(sink("customer", sent)),
      craft().id("answers").from(direct()).resume(payloadFrom),
    ];
    t = await testContext()
      .with({
        deferral: { store, secret: SECRET },
        plugins: [
          stepPlugin("test.ask", {
            id: "ask",
            when: "before",
            phase: "validate",
            mayDefer: true,
            run: (_ex, info) =>
              info.step.adapterId === "test.sink" && !info.resumed
                ? info.defer?.({ ttl: "1h" })
                : undefined,
          }),
        ],
      })
      .routes(routes())
      .build();
    await t.startAndWaitReady();
    const deferred = asDeferred(await t.client.sendDirect("work", {}));
    await t.stop();

    t = await testContext()
      .with({
        deferral: { store, secret: SECRET },
        plugins: [
          definePlugin({
            id: "test.ask",
            hooks: {
              error: { id: "ask", phase: "mutate", run: () => undefined },
            },
          }),
        ],
      })
      .routes(routes())
      .build();
    await t.startAndWaitReady();

    await expect(
      t.client.sendDirect("answers", { token: deferred.token, input: {} }),
    ).rejects.toMatchObject({ rc: "RC5048" });
    expect(sent).toEqual([]);
    expect((await store.get(deferred.deferralId))?.outcome?.kind).toBe(
      "denied",
    );
  });

  /**
   * @case A route abandoned while a before hook waited does not start the step
   * @preconditions A route-scope .timeout(30) and a before hook that waits 120 ms before the sink
   * @expectedResult The caller gets RC5011 and, after the hook settles, the sink still has not received
   */
  test("an abandoned run does not start the step after its hooks", async () => {
    const sent: string[] = [];
    t = await testContext()
      .with({
        plugins: [
          stepPlugin("test.slow", {
            id: "slow",
            when: "before",
            phase: "observe",
            run: async () => {
              await new Promise((r) => setTimeout(r, 120));
            },
          }),
        ],
      })
      .routes([
        craft()
          .id("work")
          .timeout(30)
          .from(direct())
          .to(sink("customer", sent)),
      ])
      .build();
    await t.startAndWaitReady();

    await expect(t.client.sendDirect("work", {})).rejects.toMatchObject({
      rc: "RC5011",
    });
    await new Promise((r) => setTimeout(r, 200));
    expect(sent).toEqual([]);
  });

  /**
   * @case A header a before mutate hook adds reaches a direct() target
   * @preconditions A before mutate hook adding x-checked in front of .to(direct("target")); the target records its headers
   * @expectedResult The target sees x-checked
   */
  test("forward carries what the before hooks changed", async () => {
    let seen: unknown;
    t = await testContext()
      .with({
        plugins: [
          stepPlugin("test.mark", {
            id: "mark",
            when: "before",
            phase: "mutate",
            run: (_ex, info) =>
              info.routeId === "work" && info.step.adapterId !== undefined
                ? { headers: { "x-checked": "yes" } }
                : undefined,
          }),
        ],
      })
      .routes([
        craft().id("work").from(direct()).to(direct("target")),
        craft()
          .id("target")
          .from(direct())
          .tap((ex) => {
            seen = ex.headers["x-checked"];
          }),
      ])
      .build();
    await t.startAndWaitReady();
    await t.client.sendDirect("work", {});
    await t.drain();

    expect(seen).toBe("yes");
  });

  /**
   * @case An after hook refusing a split's children, and one refusing an aggregate's result
   * @preconditions Route "fan" whose after hook refuses the split outcome; route "join" whose after hook refuses the aggregate outcome; neither has an error handler
   * @expectedResult Both callers get RC5068, and no split parent stays in the context's store
   */
  test("after refusals on split and aggregate fail the caller and release the parent", async () => {
    t = await testContext()
      .with({
        plugins: [
          stepPlugin("test.deny", {
            id: "deny",
            when: "after",
            phase: "validate",
            run: (_ex, info) =>
              (info.routeId === "fan" && info.step.operation === "split") ||
              (info.routeId === "join" && info.step.operation === "aggregate")
                ? outcome.refuse("No")
                : undefined,
          }),
        ],
      })
      .routes([
        craft().id("fan").from(direct()).split().to(noop()).aggregate(),
        craft().id("join").from(direct()).split().to(noop()).aggregate(),
      ])
      .build();
    await t.startAndWaitReady();

    await expect(t.client.sendDirect("fan", [1, 2])).rejects.toMatchObject({
      rc: "RC5068",
    });
    await expect(t.client.sendDirect("join", [1, 2])).rejects.toMatchObject({
      rc: "RC5068",
    });
    await t.drain();
    const parents = t.ctx.getStore("routecraft.split.parents" as never) as
      Map<string, unknown> | undefined;
    expect(parents?.size ?? 0).toBe(0);
  });

  /**
   * @case A parked exchange whose parking hook no longer admits its source cannot run the step undecided
   * @preconditions Two contexts on one deferral store: in the first a mayDefer hook selecting the direct source parks before the sink; in the second the same hook selects another source only
   * @expectedResult The resume on the second context is refused with RC5048, the record is denied rather than spent, and the sink never receives
   */
  test("a resume is refused when the parker no longer admits the source", async () => {
    const store = new MemoryDeferralStore();
    const sent: string[] = [];
    const parker = (sources: string[]): StepHook => ({
      id: "ask",
      when: "before",
      phase: "validate",
      mayDefer: true,
      sources,
      run: (_ex, info) =>
        info.step.adapterId === "test.sink" && !info.resumed
          ? info.defer?.({ ttl: "1h" })
          : undefined,
    });
    const routes = () => [
      craft().id("work").from(direct()).to(sink("customer", sent)),
      craft().id("answers").from(direct()).resume(payloadFrom),
    ];
    t = await testContext()
      .with({
        deferral: { store, secret: SECRET },
        plugins: [
          stepPlugin("test.ask", parker(["routecraft.adapter.direct"])),
        ],
      })
      .routes(routes())
      .build();
    await t.startAndWaitReady();
    const deferred = asDeferred(await t.client.sendDirect("work", {}));
    await t.stop();

    t = await testContext()
      .with({
        deferral: { store, secret: SECRET },
        plugins: [stepPlugin("test.ask", parker(["test.elsewhere"]))],
      })
      .routes(routes())
      .build();
    await t.startAndWaitReady();

    await expect(
      t.client.sendDirect("answers", { token: deferred.token, input: {} }),
    ).rejects.toMatchObject({ rc: "RC5048" });
    expect(sent).toEqual([]);
    expect((await store.get(deferred.deferralId))?.outcome?.kind).toBe(
      "denied",
    );
  });

  /**
   * @case An after hook refusing a split on a route with its own error handler
   * @preconditions Route "fan" with .error() recovering, and an after hook refusing its split outcome
   * @expectedResult The route handler settles the run, and no split parent stays in the context's store
   */
  test("an after refusal on a split releases the parent when the route handles the error", async () => {
    let handled = 0;
    t = await testContext()
      .with({
        plugins: [
          stepPlugin("test.deny", {
            id: "deny",
            when: "after",
            phase: "validate",
            run: (_ex, info) =>
              info.routeId === "fan" && info.step.operation === "split"
                ? outcome.refuse("No")
                : undefined,
          }),
        ],
      })
      .routes([
        craft()
          .id("fan")
          .error(() => {
            handled++;
            return { recovered: true };
          })
          .from(direct())
          .split()
          .to(noop())
          .aggregate(),
      ])
      .build();
    await t.startAndWaitReady();

    await t.client.sendDirect("fan", [1, 2]);
    await t.drain();
    expect(handled).toBeGreaterThan(0);
    const parents = t.ctx.getStore("routecraft.split.parents" as never) as
      Map<string, unknown> | undefined;
    expect(parents?.size ?? 0).toBe(0);
  });

  /**
   * @case A route-scope retry after a hook ahead of the parker failed on the resume
   * @preconditions A route with .retry({ maxAttempts: 2 }); a resume-enabled hook ordered ahead of the parker throws on its first resume call; the parker (default runs) refuses unless the decision approves; the resume answers not approved
   * @expectedResult The retry hands the decision to the parker again, the caller gets RC5068, and the sink never receives
   */
  test("a retry keeps the decision until the parker has it", async () => {
    const sent: string[] = [];
    let flaky = 0;
    t = await testContext()
      .with({
        deferral: { store: new MemoryDeferralStore(), secret: SECRET },
        plugins: [
          stepPlugin("test.ask", [
            {
              id: "flaky",
              when: "before",
              phase: "observe",
              runs: ["resume"],
              run: () => {
                if (flaky++ === 0) throw new Error("transient");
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
                if (info.resumed) {
                  return (info.resumed.input as { approved: boolean }).approved
                    ? undefined
                    : outcome.refuse("Not approved");
                }
                return info.defer?.({ ttl: "1h" });
              },
            },
          ]),
        ],
      })
      .routes([
        craft()
          .id("work")
          .retry({ maxAttempts: 2, backoff: 1 })
          .from(direct())
          .to(sink("customer", sent)),
        craft().id("answers").from(direct()).resume(payloadFrom),
      ])
      .build();
    await t.startAndWaitReady();
    const deferred = asDeferred(await t.client.sendDirect("work", {}));

    const ack = (await t.client.sendDirect("answers", {
      token: deferred.token,
      input: { approved: false },
    })) as { continuation: { status: string; error?: { rc?: string } } };

    expect(flaky).toBe(2);
    expect(ack.continuation.status).toBe("refused");
    expect(sent).toEqual([]);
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
                    ? outcome.refuse("Reply not allowed")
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

  /**
   * @case An exit validate hook checks the reply the route's .output() schema produced
   * @preconditions An exit validate hook refusing any body carrying an email; a route whose .output() schema transforms the body to carry one
   * @expectedResult The caller gets RC5068 instead of the transformed body
   */
  test("checks the reply after the output schema", async () => {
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
                    ? outcome.refuse("Reply not allowed")
                    : undefined,
              },
            },
          }),
        ],
      })
      .routes([
        craft()
          .id("work")
          .output(
            z
              .object({ name: z.string() })
              .transform((body) => ({ ...body, email: "a@example.com" })),
          )
          .from(direct())
          .transform(() => ({ name: "Anna" })),
      ])
      .build();
    await t.startAndWaitReady();

    const thrown = await t.client.sendDirect("work", {}).catch((e) => e);

    expect(rcCodeOf(thrown)).toBe("RC5068");
  });
});
