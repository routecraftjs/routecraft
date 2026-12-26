import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { testContext, waitFor, type TestContext } from "@routecraft/testing";
import {
  craft,
  direct,
  noop,
  outcome,
  refusedBy,
  settlementOf,
  type CallableSource,
  type ResumeAcknowledgment,
  type RunSettlement,
  type Subscription,
} from "../src/index.ts";
import { asDeferred, deferring } from "./helpers/deferral.ts";

const Approval = z.object({ approved: z.boolean() });

function failing(message: string): () => never {
  return () => {
    throw new Error(message);
  };
}

describe("how a run ended, for whoever asks", () => {
  let t: TestContext | undefined;

  afterEach(async () => {
    if (t) await t.stop();
    t = undefined;
  });

  /**
   * @case A parked run is refused after its resume, by an error handler and by a check
   * @preconditions Three routes that defer and then refuse: a step's .error(), the route's .error(), and a .validate(), each resumed twice
   * @expectedResult Both the resume and its duplicate say "refused" with the kind and the reason, never "completed" or "failed"
   */
  test.each(["step", "route", "check"] as const)(
    "a run refused after its resume says so and says why (%s)",
    async (by) => {
      const refuse = () =>
        outcome.refuse("The month is closed.", { kind: "conflict" });
      const start = craft().id("payout");
      const parked = (by === "route" ? start.error(refuse) : start)
        .from(direct())
        .defer({ input: Approval });
      t = await testContext()
        .with(deferring())
        .routes([
          by === "check"
            ? parked.validate(refuse).to(noop())
            : by === "step"
              ? parked.error(refuse).to(failing("db.internal:5432 refused"))
              : parked.to(failing("db.internal:5432 refused")),
          craft().id("answers").from(direct()).resume(),
        ])
        .build();
      await t.startAndWaitReady();
      const { token } = asDeferred(await t.client.sendDirect("payout", {}));

      for (const time of ["first", "duplicate"]) {
        const { continuation } = (await t.client.sendDirect("answers", {
          token,
          input: { approved: true },
        })) as ResumeAcknowledgment;
        expect({ time, status: continuation.status }).toEqual({
          time,
          status: "refused",
        });
        expect(continuation.error?.refusal).toEqual({
          kind: "conflict",
          reason: "The month is closed.",
        });
      }
    },
  );

  /**
   * @case A parked run ends in a drop after its resume
   * @preconditions A step's .error() answers outcome.drop with a reason
   * @expectedResult The resume reports "dropped" with that reason
   */
  test("a run dropped after its resume keeps its reason", async () => {
    t = await testContext()
      .with(deferring())
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: Approval })
          .error(() => outcome.drop("already paid"))
          .to(failing("duplicate key")),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();
    const { token } = asDeferred(await t.client.sendDirect("payout", {}));

    const { continuation } = (await t.client.sendDirect("answers", {
      token,
      input: { approved: true },
    })) as ResumeAcknowledgment;

    expect(continuation.status).toBe("dropped");
    expect(continuation.reason).toBe("already paid");
  });

  /**
   * @case One refusal object is built once and returned by many runs at the same time
   * @preconditions Two routes return the same outcome.refuse() object from .error(); fifty calls run together, each step failing with its caller's own secret
   * @expectedResult Every caller gets a separate error naming its own route, holding only its own secret as the cause
   */
  test("one refusal object serves many runs without mixing them", async () => {
    const noFile = outcome.refuse("No such file", { kind: "not_found" });
    const route = (id: string) =>
      craft()
        .id(id)
        .error(() => noFile)
        .from(direct())
        .process(async (ex) => {
          await new Promise((resolve) =>
            setTimeout(resolve, Math.random() * 5),
          );
          throw new Error(`secret of ${String(ex.body)}`);
        })
        .to(noop());
    t = await testContext()
      .routes([route("a"), route("b")])
      .build();
    await t.startAndWaitReady();
    const { client } = t;

    const runs = await Promise.all(
      Array.from({ length: 50 }, async (_, i) => {
        const routeId = i % 2 === 0 ? "a" : "b";
        const error = await client.sendDirect(routeId, `caller-${i}`).then(
          () => undefined,
          (thrown: unknown) => thrown as Error,
        );
        return { i, routeId, error };
      }),
    );

    expect(new Set(runs.map((run) => run.error)).size).toBe(50);
    for (const { i, routeId, error } of runs) {
      expect(refusedBy(error)).toEqual({
        routeId,
        kind: "not_found",
        reason: "No such file",
      });
      expect(
        String(((error?.cause as Error).cause as Error).message),
      ).toContain(`secret of caller-${i}`);
    }
  });

  /**
   * @case A source written outside the framework asks how each run ended, also through a wrapper that passes emit on
   * @preconditions A source function emits five messages; a second source wraps it and forwards its emit; the route completes, drops, defers, refuses or fails by message
   * @expectedResult settlementOf() never rejects and names all five endings; the refusal carries kind and reason
   */
  test("a source of your own reads the five endings with settlementOf()", async () => {
    const seen: RunSettlement[] = [];
    const messages = ["complete", "drop", "defer", "refuse", "fail"];
    const polling: CallableSource<string> = async (sub) => {
      sub.ready();
      for (const message of messages) {
        seen.push(
          await settlementOf(sub.emit({ message }), {
            routeId: sub.meta.routeId,
            principal: undefined,
          }),
        );
      }
      sub.complete();
    };
    const wrapping: CallableSource<string> = (sub: Subscription<string>) =>
      polling({ ...sub, emit: (message) => sub.emit(message) });
    t = await testContext()
      .with(deferring())
      .routes([
        craft()
          .id("work")
          .error((_error, exchange) => {
            switch (exchange.body) {
              case "drop":
                return outcome.drop("seen before");
              case "defer":
                return outcome.defer({ ttl: "1h" });
              case "refuse":
                return outcome.refuse("Not yours.");
              default:
                return undefined;
            }
          })
          .from(wrapping)
          .transform((body) => {
            if (body !== "complete") throw new Error("boom");
            return "done";
          })
          .to(noop()),
      ])
      .build();
    await t.startAndWaitReady();
    await waitFor(() => seen.length === messages.length);

    expect(seen.map((run) => run.ending)).toEqual([
      "completed",
      "dropped",
      "deferred",
      "refused",
      "failed",
    ]);
    const [completed, dropped, , refused] = seen;
    expect(completed?.ending === "completed" && completed.body).toBe("done");
    expect(dropped?.ending === "dropped" && dropped.reason).toBe("seen before");
    if (refused?.ending !== "refused") throw new Error("not refused");
    expect(refused.kind).toBe("forbidden");
    expect(refused.refusal).toMatchObject({ reason: "Not yours." });
  });

  /**
   * @case A route calls itself and the inner run is dropped
   * @preconditions A direct() route whose first run calls the same route, whose second run drops
   * @expectedResult The outer run failed: its caller does not read the inner run's drop as its own ending
   */
  test("a route that calls itself does not take the inner run's drop", async () => {
    t = await testContext()
      .routes(
        craft()
          .id("self")
          .from(direct<{ depth: number }>())
          .filter((exchange) =>
            exchange.body.depth === 0
              ? true
              : outcome.drop("inner", { body: { from: "inner" } }),
          )
          .transform(() => ({ depth: 1 }))
          .to(direct("self"))
          .to(noop()),
      )
      .build();
    await t.startAndWaitReady();

    const settled = await settlementOf(
      t.client.sendDirect("self", { depth: 0 }),
      { routeId: "self", principal: undefined },
    );

    expect(settled.ending).toBe("failed");
  });

  /**
   * @case One refusal, answered by a handler, ends two runs
   * @preconditions A step's .error() over a failing step that answers outcome.refuse(), under a cached step two runs share
   * @expectedResult Both callers are refused, and each error still names the failure the handler answered
   */
  test("a refusal two runs share keeps the failure behind it", async () => {
    t = await testContext()
      .routes(
        craft()
          .id("shared")
          .from(direct())
          .cache({ key: () => "one" })
          .error(() => outcome.refuse("Busy.", { kind: "conflict" }))
          .process(async () => {
            await new Promise((resolve) => setTimeout(resolve, 20));
            throw new Error("upstream is down");
          })
          .to(noop()),
      )
      .build();
    await t.startAndWaitReady();

    const errors = await Promise.all(
      [1, 2].map(() =>
        t!.client.sendDirect("shared", {}).catch((error: unknown) => error),
      ),
    );

    for (const error of errors) {
      expect(refusedBy(error)?.reason).toBe("Busy.");
      const behind = ((error as Error).cause as Error).cause;
      expect(String(behind)).toContain("upstream is down");
    }
  });
});
