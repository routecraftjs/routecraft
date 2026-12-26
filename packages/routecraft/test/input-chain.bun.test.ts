import { afterEach, describe, expect, mock, test } from "bun:test";
import { z } from "zod";
import { testContext, type TestContext } from "@routecraft/testing";
import {
  craft,
  simple,
  direct,
  isInputValidationFailure,
  refusedBy,
} from "@routecraft/routecraft";

/**
 * `.input()` as a real filter-chain step (#447).
 *
 * Validation runs at pre-from chain position #4 for EVERY source shape:
 * inside the synthetic parse step when the source attaches a parser, and
 * as a standalone synthetic input step when it does not. Both paths throw
 * `RC5065` through the chain's catch boundary, so the route-scope
 * `.error()` handler (position #1) can observe and recover it, exactly
 * like `RC5012` / `RC5015` from `authorize` and `RC5016` from `parse`.
 * Before the fold, a parser-less source validated eagerly in the consumer
 * handler and bypassed `.error()` entirely.
 */
describe("Input validation in the filter chain (#447)", () => {
  let t: TestContext;

  afterEach(async () => {
    if (t) await t.stop();
  });

  /**
   * @case .error() hears RC5065 from a parser-less source, and a value from it cannot open the gate
   * @preconditions Route with .input() schema and a route-scope .error() handler returning a fallback; the simple() source attaches no parser and emits an invalid body
   * @expectedResult The handler observes RC5065 and the run stays refused: nothing completes, and no application error is reported
   */
  test("no-parser source: .error() observes RC5065 and its value leaves the refusal", async () => {
    let seenRc: string | undefined;
    const completed: unknown[] = [];

    t = await testContext()
      .on(
        "route:exchange:completed",
        (p) => {
          completed.push(p.details._snapshot?.exchange.body);
        },
        { snapshots: true },
      )
      .routes(
        craft()
          .id("input-recover")
          .input({ body: z.object({ id: z.string() }) })
          .error((err) => {
            seenRc = (err as { rc?: string }).rc;
            return { id: "fallback" };
          })
          .from(simple({ id: 123 }))
          .to(mock()),
      )
      .build();

    await t.test();

    expect(seenRc).toBe("RC5065");
    expect(t.errors).toHaveLength(0);
    expect(completed).toEqual([]);
    expect(t.refusals.map((error) => error.rc)).toEqual(["RC5065"]);
  });

  /**
   * @case RC5065 carries the structured detail a door answers with
   * @preconditions Route "typed" with .input({ body }) fails its body schema; route "tenanted" with .input({ headers }) fails its headers schema
   * @expectedResult Each cause passes isInputValidationFailure with the failing part, the schema's issues and the route id
   */
  test("RC5065 cause names the part, the issues and the route", async () => {
    t = await testContext()
      .routes([
        craft()
          .id("typed")
          .input({ body: z.object({ id: z.string() }) })
          .from(simple({ id: 123 }))
          .to(mock()),
        craft()
          .id("tenanted")
          .input({ headers: z.object({ tenant: z.string() }) })
          .from(simple({ id: "ok" }))
          .to(mock()),
      ])
      .build();
    await t.test();

    const details = t.refusals
      .map((error) => error.cause)
      .filter(isInputValidationFailure)
      .map((cause) => ({
        in: cause.invalid.in,
        routeId: cause.invalid.routeId,
        path: cause.invalid.issues[0]?.path,
      }))
      .sort((a, b) => a.routeId.localeCompare(b.routeId));
    expect(details).toEqual([
      { in: "headers", routeId: "tenanted", path: ["tenant"] },
      { in: "body", routeId: "typed", path: ["id"] },
    ]);
    expect(isInputValidationFailure(new Error("plain"))).toBe(false);
  });

  /**
   * @case .error() hears RC5065 identically when the source attaches a parser
   * @preconditions Route with .input() schema and .error() fallback; a callable source emits a JSON string with a parse function, and the parsed body fails the schema
   * @expectedResult Same behaviour as the no-parser source: the handler observes RC5065 and the run stays refused
   */
  test("parser source: .error() observes RC5065 and its value leaves the refusal", async () => {
    let seenRc: string | undefined;
    const completed: unknown[] = [];

    t = await testContext()
      .on(
        "route:exchange:completed",
        (p) => {
          completed.push(p.details._snapshot?.exchange.body);
        },
        { snapshots: true },
      )
      .routes(
        craft()
          .id("input-recover-parsed")
          .input({ body: z.object({ id: z.string() }) })
          .error((err) => {
            seenRc = (err as { rc?: string }).rc;
            return { id: "fallback" };
          })
          .from((sub) => {
            void (async () => {
              sub.ready();
              await sub
                .emit({
                  message: '{"id":123}',
                  headers: {},
                  parse: (raw) => JSON.parse(raw as string),
                })
                .catch(() => {});
              sub.complete();
            })();
          })
          .to(mock()),
      )
      .build();

    await t.test();

    expect(seenRc).toBe("RC5065");
    expect(t.errors).toHaveLength(0);
    expect(completed).toEqual([]);
    expect(t.refusals.map((error) => error.rc)).toEqual(["RC5065"]);
  });

  /**
   * @case A refused payload ends as refused, not failed and not dropped
   * @preconditions Route with .input() schema, no .error() handler, parser-less source with an invalid body
   * @expectedResult route:step:failed fires with operation "input", route:exchange:refused follows, and neither a failure nor a drop is reported
   */
  test("a refused payload emits step:failed(input) + exchange:refused, no failure and no drop", async () => {
    const events: string[] = [];

    t = await testContext()
      .on("route:step:failed", (p) => {
        events.push(
          `step:failed:${(p.details as { operation?: string }).operation}`,
        );
      })
      .on("route:exchange:failed", () => {
        events.push("exchange:failed");
      })
      .on("route:exchange:refused", () => {
        events.push("exchange:refused");
      })
      .on("route:exchange:dropped", () => {
        events.push("exchange:dropped");
      })
      .routes(
        craft()
          .id("input-fail-path")
          .input({ body: z.object({ id: z.string() }) })
          .from(simple({ id: 123 }))
          .to(mock()),
      )
      .build();

    await t.test();

    expect(t.errors).toHaveLength(0);
    expect(t.refusals.map((error) => error.rc)).toEqual(["RC5065"]);
    expect(events).toContain("step:failed:input");
    expect(events).toContain("exchange:refused");
    expect(events).not.toContain("exchange:failed");
    expect(events).not.toContain("exchange:dropped");
  });

  /**
   * @case A caller answers a called route's refusal where it calls
   * @preconditions Producer sends an invalid body to a direct endpoint whose route has .input(), with a step-scope .error() on the call that reads refusedBy()
   * @expectedResult The endpoint refuses, the producer goes on with its own fallback, and no application error is reported
   */
  test("cross-route: the producer answers the endpoint's refusal", async () => {
    const producerDest = mock();

    t = await testContext()
      .routes([
        craft()
          .id("producer")
          .from(simple({ id: 123 }))
          .error((err) => {
            if (refusedBy(err)?.kind === "invalid") return { id: "recovered" };
            throw err;
          })
          .to(direct("endpoint"))
          .to(producerDest),
        craft()
          .id("endpoint")
          .input({ body: z.object({ id: z.string() }) })
          .from(direct())
          .to(mock()),
      ])
      .build();

    await t.test();

    expect(t.errors).toHaveLength(0);
    expect(producerDest).toHaveBeenCalledTimes(1);
    expect(producerDest.mock.calls[0][0].body).toEqual({ id: "recovered" });
  });

  /**
   * @case Schema coercion still reaches the pipeline on the chain path
   * @preconditions Route with a coercing .input() schema and a parser-less source
   * @expectedResult The destination receives the coerced body, proving the standalone input step rewraps like the old eager path did
   */
  test("coerced values flow through the standalone input step", async () => {
    const consumer = mock();

    t = await testContext()
      .routes(
        craft()
          .id("input-coerce")
          .input({ body: z.object({ count: z.coerce.number() }) })
          .from(simple({ count: "42" }))
          .to(consumer),
      )
      .build();

    await t.test();

    expect(t.errors).toHaveLength(0);
    expect(consumer).toHaveBeenCalledTimes(1);
    expect(consumer.mock.calls[0][0].body).toEqual({ count: 42 });
  });
});
