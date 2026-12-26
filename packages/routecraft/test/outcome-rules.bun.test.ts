import { afterEach, describe, expect, mock, test } from "bun:test";
import { z } from "zod";
import {
  spy,
  testContext,
  waitFor,
  type TestContext,
} from "@routecraft/testing";
import {
  TERMINAL_EXCHANGE_EVENTS,
  craft,
  definePlugin,
  direct,
  http,
  httpResponse,
  noop,
  otherwise,
  outcome,
  refusedBy,
  when,
  type ResumeAcknowledgment,
} from "../src/index.ts";
import { asDeferred, deferring } from "./helpers/deferral.ts";

const Approval = z.object({ approved: z.boolean() });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function boom(): never {
  throw new Error("boom");
}

const rejection = (run: Promise<unknown>) =>
  run.then(
    () => {
      throw new Error("expected a rejection");
    },
    (error: unknown) => error as Error & { rc?: string },
  );

describe("the rules behind the outcomes", () => {
  let t: TestContext | undefined;

  afterEach(async () => {
    if (t) await t.stop();
    t = undefined;
  });

  /** Starts `routes` and records the terminal events per route. */
  async function start(
    routes: Parameters<ReturnType<typeof testContext>["routes"]>[0],
    config: Parameters<ReturnType<typeof testContext>["with"]>[0] = {},
  ): Promise<{ t: TestContext; ended: string[] }> {
    const ended: string[] = [];
    t = await testContext()
      .with({ ...deferring(), ...config })
      .routes(routes)
      .build();
    for (const event of TERMINAL_EXCHANGE_EVENTS) {
      t.ctx.on(event, ({ details }) => {
        const { routeId } = details as { routeId: string };
        ended.push(`${routeId} ${event.replace("route:exchange:", "")}`);
      });
    }
    await t.startAndWaitReady();
    return { t, ended };
  }

  /**
   * @case A catch-all handler meets each gate
   * @preconditions .error() returning a value over a route whose .input() or .authorize() or .throttle() stops the call
   * @expectedResult The handler hears the failure, its value is not used, and the caller reads the gate's refusal
   */
  test.each(["input", "authorize", "throttle"] as const)(
    "a value does not open a gate (%s)",
    async (gate) => {
      const heard = mock(() => ({ ok: "let in" }));
      const ran = spy();
      const route = craft().id("gated").error(heard);
      const gated =
        gate === "input"
          ? route.input({ body: Approval }).from(direct())
          : gate === "authorize"
            ? route.authorize().from(direct())
            : route
                .throttle({ rate: 1, per: "minute", mode: "reject" })
                .from(direct());
      const { t, ended } = await start(gated.to(ran));
      if (gate === "throttle") await t.client.sendDirect("gated", {});
      const before = ran.received.length;

      const error = await rejection(t.client.sendDirect("gated", {}));

      expect(heard).toHaveBeenCalledTimes(1);
      expect(refusedBy(error)?.kind).toBe(
        (
          {
            input: "invalid",
            authorize: "unauthenticated",
            throttle: "rate_limited",
          } as const
        )[gate],
      );
      expect(ran.received).toHaveLength(before);
      expect(ended.at(-1)).toBe("gated refused");
    },
  );

  /**
   * @case An error hook answers with a value after the route's handler threw its own error over a gate
   * @preconditions .error() that throws over an .input() or .authorize() that stops the call, and an error hook returning a value
   * @expectedResult The gate stays shut: the caller reads a failure, the route's steps never run
   */
  test.each(["input", "authorize"] as const)(
    "a hook's value does not open a gate a handler threw over (%s)",
    async (gate) => {
      const ran = spy();
      const route = craft().id("gated").error(boom);
      const { t, ended } = await start(
        (gate === "input"
          ? route.input({ body: Approval }).from(direct())
          : route.authorize().from(direct())
        ).to(ran),
        {
          plugins: [
            definePlugin({
              id: "test.answers",
              hooks: {
                error: {
                  id: "answers",
                  phase: "mutate",
                  run: () => ({ ok: "let in" }),
                },
              },
            }),
          ],
        },
      );

      await rejection(t.client.sendDirect("gated", {}));

      expect(ran.received).toHaveLength(0);
      expect(ended).toHaveLength(1);
      expect(ended[0]).not.toBe("gated completed");
    },
  );

  /**
   * @case An ending does answer a failed gate
   * @preconditions .error() answering outcome.refuse over a failed .input()
   * @expectedResult The caller reads the handler's own refusal
   */
  test("an ending answers a failed gate", async () => {
    const { t } = await start(
      craft()
        .id("gated")
        .error(() => outcome.refuse("Send a decision.", { kind: "invalid" }))
        .input({ body: Approval })
        .from(direct())
        .to(noop()),
    );

    const error = await rejection(t.client.sendDirect("gated", {}));

    expect(refusedBy(error)).toMatchObject({
      kind: "invalid",
      reason: "Send a decision.",
    });
  });

  /**
   * @case An ending under a retry
   * @preconditions A route-scope .retry() that would repeat anything, around a step whose handler refuses, drops or fails
   * @expectedResult The step runs once: an ending is a decision, not a failure to repeat
   */
  test.each([
    ["refuse", () => outcome.refuse("no")],
    ["drop", () => outcome.drop("no")],
    ["fail", () => outcome.fail()],
  ] as const)("no retry repeats outcome.%s", async (name, handler) => {
    const attempts = mock(boom);
    const { t, ended } = await start(
      craft()
        .id("work")
        .retry({ maxAttempts: 3, backoff: 1, retryOn: () => true })
        .from(direct())
        .error(handler)
        .process(attempts)
        .to(noop()),
    );

    await rejection(t.client.sendDirect("work", {}));

    expect(attempts).toHaveBeenCalledTimes(1);
    expect(ended).toEqual([
      `work ${{ refuse: "refused", drop: "dropped", fail: "failed" }[name]}`,
    ]);
  });

  /**
   * @case outcome.fail on a step under a route handler that would answer
   * @preconditions The step's handler fails the run; the route's handler returns a value
   * @expectedResult The run fails and the route's handler is not asked
   */
  test("outcome.fail is final for every later handler", async () => {
    const route = mock(() => "handled");
    const { t, ended } = await start(
      craft()
        .id("work")
        .error(route)
        .from(direct())
        .error(() => outcome.fail())
        .process(boom)
        .to(noop()),
    );

    await rejection(t.client.sendDirect("work", {}));

    expect(route).not.toHaveBeenCalled();
    expect(ended).toEqual(["work failed"]);
  });

  /**
   * @case A step's handler parks, and the resume carries a payload the step declared
   * @preconditions Two handlers stacked on one step, the inner passing the error on and the outer deferring with { input }; the step works on its second run
   * @expectedResult The acknowledgment describes the payload; a resume the schema rejects is RC5049 and leaves the run parked; a valid one runs that step again and the rest of the route once
   */
  test("a step's handler defers with a checked resume payload", async () => {
    let up = false;
    const order: string[] = [];
    const { t } = await start([
      craft()
        .id("work")
        .from(direct())
        .process((ex) => {
          order.push("before");
          return ex;
        })
        .error(() => outcome.defer({ ttl: "1h" }), { input: Approval })
        .error(() => undefined)
        .process((ex) => {
          if (!up) return boom();
          order.push("step");
          return ex;
        })
        .process((ex) => {
          order.push("after");
          return ex;
        })
        .to(noop()),
      craft().id("answers").from(direct()).resume(),
    ]);
    const waiting = asDeferred(await t.client.sendDirect("work", {}));
    up = true;

    expect(waiting.input).toMatchObject({ required: ["approved"] });
    const wrong = await rejection(
      t.client.sendDirect("answers", { token: waiting.token, input: "yes" }),
    );
    expect(wrong.rc).toBe("RC5049");
    const { continuation } = (await t.client.sendDirect("answers", {
      token: waiting.token,
      input: { approved: true },
    })) as ResumeAcknowledgment;

    expect(continuation.status).toBe("completed");
    expect(order).toEqual(["before", "step", "after"]);
  });

  /**
   * @case A handler inside a split branch defers
   * @preconditions A split whose child step throws, with .error() answering outcome.defer on that step
   * @expectedResult RC5051 for each child and a failed join: a fan-out branch has no place to resume at
   */
  test("a defer inside a split is refused", async () => {
    const codes: unknown[] = [];
    const { t, ended } = await start(
      craft()
        .id("work")
        .from(direct<number[]>())
        .split()
        .error(() => outcome.defer({ ttl: "1h" }))
        .process(boom)
        .aggregate()
        .to(noop()),
    );
    t.ctx.on("route:exchange:failed", ({ details }) => {
      codes.push((details.error as { rc?: string }).rc);
    });

    await rejection(t.client.sendDirect("work", [1, 2]));

    expect(codes.slice(0, 2)).toEqual(["RC5051", "RC5051"]);
    expect(ended).toEqual(["work failed", "work failed", "work failed"]);
  });

  /**
   * @case Two checks on one route
   * @preconditions Two .validate() steps, one with a named function and one with an arrow written in place
   * @expectedResult The step events name the first by its function and the second "inline"
   */
  test("a check is shown by the name of its function", async () => {
    const steps: string[] = [];
    function titleIsFree(): boolean {
      return true;
    }
    const { t } = await start(
      craft()
        .id("work")
        .from(direct())
        .validate(titleIsFree)
        .validate(() => true)
        .to(noop()),
    );
    t.ctx.on("route:step:started", ({ details }) => {
      if (details.operation === "validate") steps.push(details.adapter ?? "");
    });

    await t.client.sendDirect("work", {});

    expect(steps).toEqual(["titleIsFree", "inline"]);
  });

  /**
   * @case A step's handler over an attempt its timeout already gave up on
   * @preconditions A step that rejects when its signal aborts, under .error() that drops, on a route with .timeout() and a catch-all or a .retry()
   * @expectedResult The step's handler is not asked, and the run ends once, as the route decided
   */
  test.each(["catch-all", "retry"] as const)(
    "an abandoned attempt does not end the run (%s)",
    async (over) => {
      let attempts = 0;
      const late = mock(() => outcome.drop("late"));
      const route =
        over === "catch-all"
          ? craft()
              .id("work")
              .error(() => "fallback")
          : craft()
              .id("work")
              .retry({ maxAttempts: 2, backoff: 1, retryOn: () => true });
      const { t, ended } = await start(
        route
          .timeout(20)
          .from(direct())
          .error(late)
          .process((exchange, ctx) => {
            attempts += 1;
            if (attempts > 1) return { ...exchange, body: "second" };
            return new Promise<never>((_, reject) => {
              ctx?.signal?.addEventListener("abort", () =>
                reject(new Error("aborted")),
              );
            });
          })
          .to(noop()),
      );

      const answer = await t.client.sendDirect("work", {});
      await sleep(30);

      expect(answer).toBe(over === "catch-all" ? "fallback" : "second");
      expect(late).not.toHaveBeenCalled();
      expect(ended).toEqual(["work completed"]);
    },
  );

  /**
   * @case Two calls share one cached step that drops
   * @preconditions .cache() with one key over a slow .filter() that drops with a reason and an answer, called twice at once
   * @expectedResult The step runs once, both runs end as dropped, and both events carry the reason
   */
  test("a run that waited on a cached drop says it was dropped", async () => {
    const judged = mock(async () => {
      await sleep(20);
      return outcome.drop("seen before", { body: { seen: true } });
    });
    const { t, ended } = await start(
      craft()
        .id("work")
        .from(direct())
        .cache({ key: () => "one" })
        .filter(judged)
        .to(noop()),
    );
    const reasons: string[] = [];
    t.ctx.on("route:exchange:dropped", ({ details }) => {
      reasons.push(details.reason);
    });

    const errors = await Promise.all([
      rejection(t.client.sendDirect("work", {})),
      rejection(t.client.sendDirect("work", {})),
    ]);

    expect(judged).toHaveBeenCalledTimes(1);
    expect(errors.map((error) => error.rc)).toEqual(["RC5031", "RC5031"]);
    expect(ended).toEqual(["work dropped", "work dropped"]);
    expect(reasons[1]).toBe(reasons[0]!);
    expect(reasons[0]).toContain("seen before");
  });

  /**
   * @case An operation that ends no run returns an ending
   * @preconditions .process(), .transform(), .aggregate(), .header() and a when() of .choice() returning outcome.refuse()
   * @expectedResult The run fails with an error naming the operation, and the ending never becomes the body
   */
  test.each(["process", "transform", "aggregate", "header", "when"] as const)(
    "an ending from .%s() is a mistake, not a body",
    async (operation) => {
      const wrong = () => outcome.refuse("Not here.") as never;
      const route = craft().id("work").from(direct());
      const { t, ended } = await start(
        (operation === "process"
          ? route.process(wrong)
          : operation === "transform"
            ? route.transform(wrong)
            : operation === "header"
              ? route.header("x-wrong", wrong)
              : operation === "when"
                ? route.choice(when(wrong, (b) => b.to(noop())))
                : route.split(() => [1, 2]).aggregate(wrong)
        ).to(noop()),
      );

      const error = await rejection(t.client.sendDirect("work", {}));

      expect(refusedBy(error)).toBeUndefined();
      expect(error.message).toContain(operation);
      expect(ended.at(-1)).toBe("work failed");
    },
  );

  /**
   * @case An aggregator throws after both children arrived
   * @preconditions .split() into two, then .aggregate() with a function that throws; the same route once more with .error() answering a value
   * @expectedResult The call fails with that error, or gets the handler's value, and the parent and each child have exactly one terminal event
   */
  test("a join that throws fails the parent, not a finished child", async () => {
    const route = (id: string) =>
      craft()
        .id(id)
        .error(() => (id === "handled" ? "partial" : undefined));
    const fan = (id: string) =>
      route(id)
        .from(direct())
        .split(() => [1, 2])
        .aggregate(boom)
        .to(noop());
    const { t, ended } = await start([fan("plain"), fan("handled")]);

    const error = await rejection(t.client.sendDirect("plain", { mine: 1 }));
    expect(error.message).toContain("boom");
    expect(await t.client.sendDirect("handled", { mine: 1 })).toBe("partial");

    expect(ended).toEqual([
      "plain completed",
      "plain completed",
      "plain failed",
      "handled completed",
      "handled completed",
      "handled completed",
    ]);
  });

  /**
   * @case A wrapper written directly before .choice()
   * @preconditions .error() followed by .choice()
   * @expectedResult RC5003 while the route is built, with the place the wrapper belongs
   */
  test("a wrapper directly before .choice() does not build", () => {
    expect(() =>
      craft()
        .id("work")
        .from(direct())
        .error(() => "handled")
        .choice(
          when(
            () => true,
            (b) => b.to(noop()),
          ),
          otherwise((b) => b),
        ),
    ).toThrow(expect.objectContaining({ rc: "RC5003" }));
  });

  /**
   * @case One path of a .multicast() refuses
   * @preconditions Two paths, one whose handler refuses, and a step behind the multicast
   * @expectedResult That path ends alone; the other path and the route complete
   */
  test("an ending in a multicast path settles that path only", async () => {
    const other = spy();
    const after = spy();
    const { t, ended } = await start(
      craft()
        .id("work")
        .from(direct())
        .multicast(
          (b) => b
            .error(() => outcome.refuse("not this one"))
            .process(boom)
            .to(noop()),
          (b) => b.to(other),
        )
        .to(after),
    );

    await t.client.sendDirect("work", {});

    expect(other.received).toHaveLength(1);
    expect(after.received).toHaveLength(1);
    expect(ended.filter((event) => event.endsWith("refused"))).toHaveLength(1);
    expect(ended.at(-1)).toBe("work completed");
  });

  /**
   * @case A route that fails its own .output() schema
   * @preconditions A body the .output() schema rejects, and an .error() answering in each way
   * @expectedResult The answer counts as it does for a failing step
   */
  test("an .output() failure takes any outcome", async () => {
    const route = (id: string, handler: () => unknown) =>
      craft()
        .id(id)
        .error(handler)
        .output({ body: Approval })
        .from(direct())
        .transform(() => ({ approved: "maybe" }))
        .to(noop());
    const { t, ended } = await start([
      route("value", () => ({ approved: false })),
      route("drop", () => outcome.drop("not ready")),
      route("refuse", () => outcome.refuse("Not ready.", { kind: "conflict" })),
      route("fail", () => outcome.fail()),
    ]);

    expect(await t.client.sendDirect("value", {})).toEqual({ approved: false });
    for (const id of ["drop", "refuse", "fail"]) {
      await rejection(t.client.sendDirect(id, {}));
    }

    expect(ended).toEqual([
      "value completed",
      "drop dropped",
      "refuse refused",
      "fail failed",
    ]);
  });

  /**
   * @case A .tap() callback returns or throws an outcome
   * @preconditions Two routes whose tap answers with outcome.refuse, one by returning it and one by throwing it
   * @expectedResult Each tap reports RC5032 naming the step on route:step:error, and the run it hangs off completes
   */
  test("an outcome from .tap() is reported, not lost", async () => {
    const refusal = outcome.refuse("no");
    const { t, ended } = await start([
      craft()
        .id("returned")
        .from(direct())
        .tap(() => refusal as never)
        .to(noop()),
      craft()
        .id("thrown")
        .from(direct())
        .tap(() => {
          throw refusal;
        })
        .to(noop()),
    ]);
    const reported: string[] = [];
    t.ctx.on("route:step:error", ({ details }) => {
      reported.push((details.error as Error).message);
    });
    await t.client.sendDirect("returned", {});
    await t.client.sendDirect("thrown", {});
    await waitFor(() => reported.length === 2);

    for (const message of reported) {
      expect(message).toContain("The tap step answered with outcome.refuse()");
    }
    expect(ended).toEqual(["returned completed", "thrown completed"]);
  });

  /**
   * @case Status and headers on a run that completes
   * @preconditions .header(httpResponse({ status, headers })) on an http route
   * @expectedResult The response carries both
   */
  test(".header() takes httpResponse()", async () => {
    let port = 0;
    t = await testContext()
      .on("server:listening", ({ details }) => {
        port = details.port;
      })
      .with({ servers: { default: { port: 0, host: "127.0.0.1" } }, http: {} })
      .routes(
        craft()
          .id("create")
          .from(http({ path: "/orders", method: "POST" }))
          .transform(() => ({ id: 7 }))
          .header(
            httpResponse({ status: 201, headers: { location: "/orders/7" } }),
          )
          .to(noop()),
      )
      .build();
    await t.startAndWaitReady();

    const res = await fetch(`http://127.0.0.1:${port}/orders`, {
      method: "POST",
      body: "{}",
      headers: { "content-type": "application/json" },
    });

    expect(res.status).toBe(201);
    expect(res.headers.get("location")).toBe("/orders/7");
    expect(await res.json()).toEqual({ id: 7 });
  });

  /**
   * @case A step-scope timeout around a fan-out
   * @preconditions .timeout() directly before .multicast() or .dispatch(), whose path has a slow step and a step after it
   * @expectedResult The run fails, and the path does not reach its next step after the deadline
   */
  test.each(["multicast", "dispatch"] as const)(
    "a timeout stops the paths of .%s()",
    async (operation) => {
      const late = spy();
      const slow = craft().id("work").from(direct()).timeout(20);
      const { t } = await start(
        (operation === "multicast"
          ? slow.multicast((b) =>
              b
                .process(async (ex) => {
                  await sleep(60);
                  return ex;
                })
                .to(late),
            )
          : slow.dispatch("failover", (b) =>
              b
                .process(async (ex) => {
                  await sleep(60);
                  return ex;
                })
                .to(late),
            )
        ).to(noop()),
      );

      const error = await rejection(t.client.sendDirect("work", {}));
      await sleep(80);

      expect(error.rc).toBe("RC5011");
      expect(late.received).toHaveLength(0);
    },
  );

  /**
   * @case What a route can answer, in the OpenAPI document
   * @preconditions An http route with .output(), .error() on a step, a .filter() and http({ responses })
   * @expectedResult 200, the 204 of a drop, the 202 of a defer, the 4XX of a refusal, 500, and the author's own entry
   */
  test("OpenAPI lists the endings a route can reach", async () => {
    let port = 0;
    t = await testContext()
      .on("server:listening", ({ details }) => {
        port = details.port;
      })
      .with({
        ...deferring(),
        servers: { default: { port: 0, host: "127.0.0.1" } },
        http: {},
      })
      .routes(
        craft()
          .id("pay")
          .output({ body: Approval })
          .from(
            http({
              path: "/pay",
              method: "POST",
              responses: { 409: { description: "The month is closed" } },
            }),
          )
          .filter(() => true)
          .defer({ input: Approval })
          .to(noop()),
      )
      .build();
    await t.startAndWaitReady();

    const doc = (await (
      await fetch(`http://127.0.0.1:${port}/openapi.json`)
    ).json()) as {
      paths: Record<
        string,
        Record<string, { responses: Record<string, { description: string }> }>
      >;
    };
    const { responses } = doc.paths["/pay"]!["post"]!;

    expect(Object.keys(responses)).toEqual(
      expect.arrayContaining(["200", "202", "204", "409", "4XX", "500"]),
    );
    expect(responses["409"]?.description).toBe("The month is closed");
  });
});
