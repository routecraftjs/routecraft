import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { testContext, type TestContext } from "@routecraft/testing";
import {
  HeadersKeys,
  MemoryDeferralStore,
  craft,
  definePlugin,
  direct,
  exchangeTagsOf,
  noop,
  otherwise,
  rcCodeOf,
  when,
  type Exchange,
  type StepHookInfo,
} from "../src/index.ts";
import { asDeferred } from "./helpers/deferral.ts";

const SECRET = "exchange-tags-test-secret-0123456789abcdef";

/** The mapper the resume door in this file uses. */
function payloadFrom(ex: Exchange) {
  const body = ex.body as { token: string; input: unknown };
  return { token: body.token, input: body.input };
}

function routeTags(ctx: TestContext, id: string): readonly string[] {
  const route = ctx.ctx.getRoutes().find((r) => r.definition.id === id);
  return route?.definition.discovery?.tags ?? [];
}

describe("exchange tags", () => {
  let t: TestContext | undefined;

  afterEach(async () => {
    if (t) await t.stop();
    t = undefined;
  });

  /**
   * @case .tag() before .from() tags the route; after .from() it tags the exchange from that point on
   * @preconditions A route tagged "route.tag" before .from(), with a step reading the exchange tags, then .tag(["a", "b"]), another reading step, then .tag(["b", " c "]) and a last reading step
   * @expectedResult The route definition carries only "route.tag"; the first step sees no exchange tags, the second sees a and b, the last sees a, b and c once each, trimmed
   */
  test("route scope tags the route, after .from() tags the exchange", async () => {
    const seen: string[][] = [];
    const read = (ex: Exchange) => {
      seen.push([...exchangeTagsOf(ex)]);
    };
    t = await testContext()
      .routes(
        craft()
          .id("tagged")
          .tag("route.tag")
          .from(direct())
          .tap(read)
          .tag(["a", "b"])
          .tap(read)
          .tag(["b", " c "])
          .tap(read),
      )
      .build();
    await t.startAndWaitReady();
    await t.client.sendDirect("tagged", {});
    await t.drain();

    expect(routeTags(t, "tagged")).toEqual(["route.tag"]);
    expect(seen).toEqual([[], ["a", "b"], ["a", "b", "c"]]);
  });

  /**
   * @case .tag() placed after steps and before .id() tags the exchange, while .tag() after .id() still tags the next route
   * @preconditions Two routes in one builder: the first ends with .tag("late"), the second starts with .id("second").tag("second.tag")
   * @expectedResult Route "first" has no route tags and its exchange carries "late" at the end; route "second" carries "second.tag" as a route tag
   */
  test(".tag() after steps tags the exchange, after .id() it tags the next route", async () => {
    let atEnd: readonly string[] = [];
    t = await testContext()
      .routes(
        craft()
          .id("first")
          .from(direct())
          .to(noop())
          .tag("late")
          .tap((ex) => {
            atEnd = exchangeTagsOf(ex);
          })
          .id("second")
          .tag("second.tag")
          .from(direct())
          .to(noop()),
      )
      .build();
    await t.startAndWaitReady();
    await t.client.sendDirect("first", {});
    await t.drain();

    expect(routeTags(t, "first")).toEqual([]);
    expect(atEnd).toEqual(["late"]);
    expect(routeTags(t, "second")).toEqual(["second.tag"]);
  });

  /**
   * @case A tag inside a choice branch applies to that branch's exchange from that point on
   * @preconditions A choice whose taken branch tags "branch" and a step after the choice reading the tags; a second request routed to the otherwise branch
   * @expectedResult The request through the tagging branch carries "branch" after the choice; the other request carries none
   */
  test("a branch tags only the exchange that takes it", async () => {
    const seen: string[][] = [];
    t = await testContext()
      .routes(
        craft()
          .id("branchy")
          .from(direct())
          .choice(
            when(
              (ex) => (ex.body as { tag: boolean }).tag,
              (b) => b.tag("branch"),
            ),
            otherwise((b) => b.to(noop())),
          )
          .tap((ex) => {
            seen.push([...exchangeTagsOf(ex)]);
          }),
      )
      .build();
    await t.startAndWaitReady();
    await t.client.sendDirect("branchy", { tag: true });
    await t.client.sendDirect("branchy", { tag: false });
    await t.drain();

    expect(seen).toEqual([["branch"], []]);
  });

  /**
   * @case Hooks see the exchange tags held at their point, next to the route tags
   * @preconditions A plugin with a before step hook recording info.exchangeTags and info.tags; a route tagged "route" that adds the exchange tag "pii" between two steps
   * @expectedResult The hook before the first step sees no exchange tags, the hook before the step after .tag() sees "pii"; both see the route tag
   */
  test("hooks receive the exchange tags", async () => {
    const seen: string[] = [];
    const record = (_ex: Exchange, info: StepHookInfo): void => {
      if (info.step.operation === "tag") return;
      seen.push(
        `${info.step.label}:${info.exchangeTags.join(",")}|${info.tags.join(",")}`,
      );
    };
    t = await testContext()
      .with({
        plugins: [
          definePlugin({
            id: "test.tags",
            hooks: {
              step: {
                id: "see",
                when: "before",
                phase: "observe",
                run: record,
              },
            },
          }),
        ],
      })
      .routes(
        craft()
          .id("hooked")
          .tag("route")
          .from(direct())
          .to(noop())
          .tag("pii")
          .to(noop()),
      )
      .build();
    await t.startAndWaitReady();
    await t.client.sendDirect("hooked", {});
    await t.drain();

    expect(seen.map((s) => s.slice(s.indexOf(":") + 1))).toEqual([
      "|route",
      "pii|route",
    ]);
  });

  /**
   * @case Exchange tags survive a park and resume
   * @preconditions A route that tags "before.park", parks in .defer() and on resume reads the tags in a later step
   * @expectedResult After the resume completes, the later step sees "before.park"
   */
  test("tags survive a resume", async () => {
    let afterResume: readonly string[] | undefined;
    t = await testContext()
      .with({
        deferral: { store: new MemoryDeferralStore(), secret: SECRET },
      })
      .routes([
        craft()
          .id("parked")
          .from(direct())
          .tag("before.park")
          .defer({ input: z.object({ ok: z.boolean() }), ttl: "1h" })
          .tap((ex) => {
            afterResume = exchangeTagsOf(ex);
          }),
        craft().id("answers").from(direct()).resume(payloadFrom),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(await t.client.sendDirect("parked", {}));
    expect(afterResume).toBeUndefined();

    const ack = (await t.client.sendDirect("answers", {
      token: deferred.token,
      input: { ok: true },
    })) as { continuation: { status: string } };
    await t.drain();

    expect(ack.continuation.status).toBe("completed");
    expect(afterResume).toEqual(["before.park"]);
  });

  /**
   * @case Split children and multicast paths inherit the tags held at the fan-out
   * @preconditions A route tagging "parent" before a multicast path and a split, each reading the tags
   * @expectedResult The multicast path and every split child see "parent"
   */
  test("fan-out inherits the tags", async () => {
    const seen: string[][] = [];
    const read = (ex: Exchange) => {
      seen.push([...exchangeTagsOf(ex)]);
    };
    t = await testContext()
      .routes(
        craft()
          .id("fan")
          .from(direct())
          .tag("parent")
          .multicast((b) => b.tap(read))
          .split()
          .tap(read)
          .aggregate(),
      )
      .build();
    await t.startAndWaitReady();
    await t.client.sendDirect("fan", [1, 2]);
    await t.drain();

    expect(seen).toEqual([["parent"], ["parent"], ["parent"]]);
  });

  /**
   * @case A step that returns headers without the tags cannot drop them
   * @preconditions A route tags "pii", then a .process() returns the exchange with a fresh header bag, then a step reads the tags
   * @expectedResult The later step still sees "pii"
   */
  test("a step that rebuilds its headers keeps the tags", async () => {
    let after: readonly string[] = [];
    t = await testContext()
      .routes(
        craft()
          .id("rebuild")
          .from(direct())
          .tag("pii")
          .process((ex) => ({ ...ex, headers: { "x-a": "1" } }) as never)
          .tap((ex) => {
            after = exchangeTagsOf(ex);
          }),
      )
      .build();
    await t.startAndWaitReady();
    await t.client.sendDirect("rebuild", {});
    await t.drain();

    expect(after).toEqual(["pii"]);
  });

  /**
   * @case .aggregate() joins the tags of every child it combines
   * @preconditions A route tags "parent", splits two items, tags only the second child "pii", aggregates, then reads the tags
   * @expectedResult The aggregated exchange carries "parent" and "pii"
   */
  test("aggregate joins the children's tags", async () => {
    let after: readonly string[] = [];
    t = await testContext()
      .routes(
        craft()
          .id("join")
          .from(direct())
          .tag("parent")
          .split()
          .choice(
            when(
              (ex) => ex.body === 2,
              (b) => b.tag("pii"),
            ),
            otherwise((b) => b.to(noop())),
          )
          .aggregate()
          .tap((ex) => {
            after = exchangeTagsOf(ex);
          }),
      )
      .build();
    await t.startAndWaitReady();
    await t.client.sendDirect("join", [1, 2]);
    await t.drain();

    expect(after).toEqual(["parent", "pii"]);
  });

  /**
   * @case Error hooks see the exchange tags held where the step failed
   * @preconditions A plugin with an observe error hook recording info.exchangeTags; a route that tags "finance" and then fails in a .process()
   * @expectedResult The error hook sees "finance"
   */
  test("error hooks receive the exchange tags", async () => {
    const seen: (readonly string[])[] = [];
    t = await testContext()
      .with({
        plugins: [
          definePlugin({
            id: "test.errors",
            hooks: {
              error: {
                id: "hear",
                phase: "observe",
                run(_error, _ex, info) {
                  seen.push(info.exchangeTags);
                },
              },
            },
          }),
        ],
      })
      .routes(
        craft()
          .id("failing")
          .from(direct())
          .tag("finance")
          .process(() => {
            throw new Error("boom");
          }),
      )
      .build();
    await t.startAndWaitReady();
    await t.client.sendDirect("failing", {}).catch(() => undefined);
    await t.drain();

    expect(seen).toEqual([["finance"]]);
  });

  /**
   * @case A direct() callee inherits the caller's exchange tags and adds its own on top
   * @preconditions Route "caller" tags "pii" and sends to direct("callee"); the callee tags "callee" and reads the tags
   * @expectedResult The callee sees "pii" then "callee"
   */
  test("a direct() callee inherits the tags", async () => {
    let inCallee: readonly string[] = [];
    t = await testContext()
      .routes([
        craft().id("caller").from(direct()).tag("pii").to(direct("callee")),
        craft()
          .id("callee")
          .from(direct())
          .tag("callee")
          .tap((ex) => {
            inCallee = exchangeTagsOf(ex);
          }),
      ])
      .build();
    await t.startAndWaitReady();
    await t.client.sendDirect("caller", {});
    await t.drain();

    expect(inCallee).toEqual(["pii", "callee"]);
  });

  /**
   * @case The tags header is engine-owned and a tag name must be a non-empty string
   * @preconditions .header() on the tags key; .tag("") and .tag([" "]) after .from()
   * @expectedResult The header is refused with RC5003; both empty tags are refused with RC2001
   */
  test("refuses the tags header and empty tags", () => {
    const codeOf = (build: () => unknown): string | undefined => {
      try {
        build();
      } catch (err) {
        return rcCodeOf(err);
      }
      return undefined;
    };

    expect(
      codeOf(() =>
        craft()
          .id("h")
          .from(direct())
          .header(HeadersKeys.TAGS, "x" as never),
      ),
    ).toBe("RC5003");
    expect(codeOf(() => craft().id("e").from(direct()).tag(""))).toBe("RC2001");
    expect(codeOf(() => craft().id("e").from(direct()).tag([" "]))).toBe(
      "RC2001",
    );
  });
});
