import { afterEach, describe, expect, test } from "bun:test";
import { testContext, type TestContext } from "@routecraft/testing";
import {
  MemoryDeferralStore,
  craft,
  definePlugin,
  direct,
  noop,
  recovery,
  rcCodeOf,
  type AnyRouteBuilder,
  type DeferNotice,
  type Plugin,
} from "../src/index.ts";
import { readableNotice } from "../src/internal.ts";
import { asDeferred } from "./helpers/deferral.ts";

const NOTICE = {
  message: "This waits for a person's approval. Nothing has run yet.",
  url: "https://harness.example/policy/approvals/42",
};

/** The three ways core offers to park a run, each given the same notice. */
const WAYS: Record<
  string,
  (notice: DeferNotice) => { route: AnyRouteBuilder; plugins?: Plugin[] }
> = {
  ".defer()": (notice) => ({
    route: craft().id("work").from(direct()).defer(notice).to(noop()),
  }),
  "info.defer()": (notice) => ({
    route: craft().id("work").from(direct()).to(noop()),
    plugins: [
      definePlugin({
        id: "test.ask",
        hooks: {
          step: {
            id: "ask",
            when: "before",
            phase: "validate",
            mayDefer: true,
            runs: ["normal", "resume"],
            run: (_ex, info) =>
              info.resumed ? undefined : info.defer?.(notice),
          },
        },
      }),
    ],
  }),
  "recovery.defer()": (notice) => ({
    route: craft()
      .id("work")
      .error(() => recovery.defer(notice))
      .from(direct())
      .process(() => {
        throw new Error("vendor is down");
      })
      .to(noop()),
  }),
};

describe("what a parked run tells its caller", () => {
  let t: TestContext | undefined;

  afterEach(async () => {
    if (t) await t.stop();
    t = undefined;
  });

  async function start(
    way: string,
    notice: DeferNotice,
    store = new MemoryDeferralStore(),
  ): Promise<TestContext> {
    const { route, plugins = [] } = WAYS[way]!(notice);
    t = await testContext()
      .with({ deferral: { store }, plugins })
      .routes([route])
      .build();
    await t.startAndWaitReady();
    return t;
  }

  describe.each(Object.keys(WAYS))("%s", (way) => {
    /**
     * @case A run parks with a sentence and a link
     * @preconditions A route parked through each way core offers, given a message and a url; every event of the context recorded
     * @expectedResult The acknowledgment carries both, first after the status, and is frozen; neither is on the stored record or in any event
     */
    test("carries the message and the url to the caller only", async () => {
      const store = new MemoryDeferralStore();
      const ctx = await start(way, NOTICE, store);
      const events: string[] = [];
      ctx.ctx.on("*", (event) => {
        events.push(JSON.stringify(event.details));
      });

      const ack = asDeferred(await ctx.client.sendDirect("work", {}));

      expect(ack).toMatchObject(NOTICE);
      expect(Object.keys(ack).slice(0, 3)).toEqual([
        "status",
        "message",
        "url",
      ]);
      expect(Object.isFrozen(ack)).toBe(true);
      const kept = JSON.stringify(await store.get(ack.deferralId));
      expect(kept).toContain(ack.deferralId);
      expect(events.length).toBeGreaterThan(0);
      for (const text of [kept, ...events]) {
        expect(text).not.toContain(NOTICE.message);
        expect(text).not.toContain(NOTICE.url);
      }
    });

    /**
     * @case A run parks without a notice
     * @preconditions The same routes with no message and no url
     * @expectedResult The acknowledgment has neither key, not even undefined
     */
    test("adds no key when nothing was given", async () => {
      const ctx = await start(way, {});
      const ack = asDeferred(await ctx.client.sendDirect("work", {}));
      expect(Object.keys(ack)).not.toContain("message");
      expect(Object.keys(ack)).not.toContain("url");
    });
  });

  const BAD: Array<[string, DeferNotice]> = [
    ["an empty message", { message: "  " }],
    ["a message of two lines", { message: "one\ntwo" }],
    ["a message with a line separator", { message: "one\u2028two" }],
    ["a message that is too long", { message: "x".repeat(501) }],
    ["a message that is no string", { message: 1 as never }],
    ["an empty url", { url: "" }],
    ["a relative url", { url: "/approvals/42" }],
    ["a script url", { url: "javascript:alert(1)" }],
    ["a url with a password", { url: "https://a:b@harness.example/" }],
    ["a url with a space", { url: "https://harness.example/a b" }],
    ["a url with a hidden tab", { url: "https://harness.example/\ta" }],
    [
      "a url that is too long",
      { url: `https://a.example/${"x".repeat(2048)}` },
    ],
  ];

  /**
   * @case A notice that is not usable is refused before anything is stored
   * @preconditions A parking hook that gives each bad value
   * @expectedResult RC5003 naming info.defer(), and the store holds no record
   */
  test.each(BAD)("refuses %s and parks nothing", async (_name, notice) => {
    const store = new MemoryDeferralStore();
    const ctx = await start("info.defer()", notice, store);
    const thrown = await ctx.client.sendDirect("work", {}).catch((e) => e);
    expect(rcCodeOf(thrown)).toBe("RC5003");
    expect(String((thrown as Error).message)).toContain("info.defer()");
    expect(await store.list({ limit: 10 })).toHaveLength(0);
  });

  /**
   * @case The same rules hold for a notice another application wrote
   * @preconditions Each bad value, next to a good value of the other field
   * @expectedResult The bad field is left out and the good one stays
   */
  test.each(BAD)("leaves out %s of a remote", (_name, notice) => {
    const field = "message" in notice ? "message" : "url";
    const other = field === "message" ? "url" : "message";
    expect(readableNotice({ ...NOTICE, ...notice })).toEqual({
      [other]: NOTICE[other],
    });
  });

  /**
   * @case The .defer() step checks its notice when the route is built
   * @preconditions A route whose .defer() gets a relative url
   * @expectedResult RC5003 from the builder, not from the first message
   */
  test("the .defer() step refuses at build", () => {
    let thrown: unknown;
    try {
      craft().id("work").from(direct()).defer({ url: "/approvals" });
    } catch (error) {
      thrown = error;
    }
    expect(rcCodeOf(thrown)).toBe("RC5003");
  });

  /**
   * @case Rewording the sentence of a .defer() step keeps what is parked resumable
   * @preconditions One store and secret; a run parked under the first wording, resumed in a second context whose .defer() says something else
   * @expectedResult The resume completes
   */
  test("rewording does not refuse a parked run", async () => {
    const store = new MemoryDeferralStore();
    const secret = "defer-notice-test-secret-0123456789abcdef";
    const build = (message: string) =>
      testContext()
        .with({ deferral: { store, secret } })
        .routes([
          craft().id("work").from(direct()).defer({ message }).to(noop()),
          craft().id("answers").from(direct()).resume(),
        ])
        .build();
    t = await build("Waits for Jo.");
    await t.startAndWaitReady();
    const ack = asDeferred(await t.client.sendDirect("work", {}));
    await t.stop();

    t = await build("Waits for a manager.");
    await t.startAndWaitReady();
    expect(
      await t.client.sendDirect("answers", { token: ack.token, input: {} }),
    ).toMatchObject({ status: "resumed" });
  });
});
