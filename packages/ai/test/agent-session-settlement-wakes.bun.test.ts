import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { z } from "zod";
import {
  HeadersKeys,
  MemoryDeferralStore,
  authorityOf,
  craft,
  direct,
  noop,
  type Principal,
} from "@routecraft/routecraft";
import { spy, testContext, type TestContext } from "@routecraft/testing";
import {
  agent,
  agentPlugin,
  llmPlugin,
  tools,
  type AgentPluginOptions,
  type AgentResult,
} from "../src/index.ts";
import { recordsFor, updateRecord } from "./helpers/session-stores.ts";
import { scriptedLlm, type ScriptedTurn } from "./helpers/scripted-llm.ts";
import { MODEL } from "./helpers/defer-fixtures.ts";
import { sleep, until } from "./helpers/until.ts";
import { AgentSessionStore } from "../src/agent/session/store.ts";

const llm = scriptedLlm([]);
mock.module("../src/llm/providers/index.ts", () => ({
  callLlm: llm.callLlm,
  streamLlm: llm.streamLlm,
}));

const SECRET = "settlement-wakes-test-secret-key-0123456789";
const Chat = z.object({ session: z.string(), message: z.string() });
type Chat = z.infer<typeof Chat>;
const alice: Principal = {
  kind: "custom",
  scheme: "test",
  subject: "alice",
  scopes: ["mail:send"],
};

interface Gate {
  open(): void;
  readonly opened: Promise<void>;
}
function gate(): Gate {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  return { open, opened };
}

let store: MemoryDeferralStore;
let t: TestContext | undefined;
let tokens: Map<string, { token: string; id: string }>;
let holds: Gate[];
let held: number;
let laterSteps: Array<Gate | undefined>;
let acted: string[];
let refused: string[];
let chatSink: ReturnType<typeof spy>;

const ask = (name: string) => ({
  toolName: "direct__park",
  input: { ask: name },
});
const ACT: ScriptedTurn = {
  toolCalls: [{ toolName: "direct__act", input: { what: "send" } }],
};
const HOLD: ScriptedTurn = {
  toolCalls: [{ toolName: "direct__hold", input: {} }],
};

async function start(
  reidentify?: AgentPluginOptions["reidentify"],
  ttl: "1h" | "300ms" = "1h",
): Promise<TestContext> {
  t = await testContext()
    .with({
      deferral: { store, secret: SECRET, sweepInterval: 50 } as never,
      sessions: { store: recordsFor(store) },
      shutdown: { timeout: 500 },
      plugins: [
        llmPlugin({ providers: { anthropic: { apiKey: "sk-test" } } }),
        agentPlugin({
          ...(reidentify ? { reidentify } : {}),
          agents: {
            max: {
              description: "Max",
              model: MODEL,
              system: "be useful",
              user: (ex) => (ex.body as Chat).message,
              tools: tools(["Direct(park)", "Direct(act)", "Direct(hold)"]),
            },
          },
        }),
      ],
    })
    .routes([
      ...craft()
        .id("park")
        .description("Ask a human")
        .input({ body: z.object({ ask: z.string() }) })
        .from(direct())
        .process((ex) => {
          tokens.set((ex.body as { ask: string }).ask, {
            token: ex.deferral.token,
            id: ex.deferral.id,
          });
          return ex;
        })
        .defer({ input: z.object({ verdict: z.string() }), ttl })
        .transform((_b, ex) => ex.deferral.input)
        .to(noop())
        .build(),
      ...craft()
        .id("act")
        .description("Act with authority")
        .input({ body: z.object({ what: z.string() }) })
        .authorize({ scopes: ["mail:send"] })
        .from(direct())
        .transform((b) => {
          acted.push(b.what);
          return { sent: true };
        })
        .to(noop())
        .build(),
      ...craft()
        .id("hold")
        .description("Slow")
        .input({ body: z.object({}) })
        .from(direct())
        .transform(async () => {
          const g = gate();
          holds.push(g);
          held++;
          await g.opened;
          return { ok: true };
        })
        .to(noop())
        .build(),
      ...craft().id("answers").from(direct()).resume().build(),
      ...craft()
        .id("chat")
        .input({ body: Chat })
        .from(direct())
        .to(agent<Chat>("max", { session: (ex) => ex.body.session }))
        .to(chatSink)
        .process(async (ex) => {
          await laterSteps.shift()?.opened;
          return ex;
        })
        .build(),
    ])
    .build();
  t.ctx.on("route:agent:session:revival:refused", ({ details }) => {
    refused.push(details.reason);
  });
  await t.startAndWaitReady();
  return t;
}

const live: AgentPluginOptions["reidentify"] = () =>
  authorityOf(t!.ctx).brand({ ...alice });
const send = (message: string, by: Principal = alice): Promise<AgentResult> =>
  t!.client.sendDirect(
    "chat",
    { session: "s", message },
    { [HeadersKeys.AUTH_PRINCIPAL]: authorityOf(t!.ctx).brand({ ...by }) },
  ) as Promise<AgentResult>;
const approve = (name: string): Promise<unknown> =>
  t!.client.sendDirect("answers", {
    token: tokens.get(name)!.token,
    input: { verdict: `approved-${name}` },
  });
const inbox = async () =>
  (await recordsFor(store).get("s"))!.value as {
    inbox: unknown[];
    background: Array<{ deferralId?: string }>;
    deferral?: { deferralId: string };
  };
/** Per model call, the last user message as text. */
const userTexts = (): string[] =>
  llm.calls.map((c) => {
    const users = (
      c.user as unknown as Array<{ role: string; content: unknown }>
    ).filter((m) => m.role === "user");
    return JSON.stringify(users[users.length - 1]!.content);
  });
const turnsReading = (text: string): number =>
  userTexts().filter((u) => u.includes(text)).length;

/** Park the named asks from one turn and wait until both are linked. */
async function park(...names: string[]): Promise<void> {
  llm.script.push({ toolCalls: names.map(ask) }, { text: "asked" });
  await send("go");
  await linked(names.length);
}
const linked = (n: number) =>
  until(async () => {
    const b = (await inbox()).background;
    return b.length === n && b.every((c) => c.deferralId !== undefined);
  });
const settledIdle = async () => {
  const r = await inbox();
  return r.inbox.length === 0 && r.background.length === 0;
};

beforeEach(() => {
  llm.reset();
  store = new MemoryDeferralStore();
  tokens = new Map();
  holds = [];
  held = 0;
  laterSteps = [];
  acted = [];
  refused = [];
  chatSink = spy();
});
afterEach(async () => {
  for (const h of holds) h.open();
  for (const l of laterSteps) l?.open();
  if (t) await t.stop();
  t = undefined;
});

describe("settlement orders", () => {
  /**
   * @case Two parked calls are approved in the same tick
   * @preconditions An idle session with two parked calls and a hook that accepts
   * @expectedResult Each outcome is read by exactly one turn, and every turn can use the authorized tool
   */
  test("two settlements in one tick", async () => {
    await start(live);
    await park("a", "b");
    llm.script.push(ACT, { text: "1" }, ACT, { text: "2" });
    await Promise.all([approve("a"), approve("b")]);
    await until(settledIdle);
    await sleep(50);
    expect(turnsReading("approved-a")).toBe(1);
    expect(turnsReading("approved-b")).toBe(1);
    expect(acted.length).toBeGreaterThanOrEqual(1);
    expect(acted.length).toBe(llm.calls.length - 1);
  });

  /**
   * @case A second approval lands while the hook is still deciding on the first
   * @preconditions The hook is held open until the second outcome is in the inbox
   * @expectedResult The hook is asked once and one turn reads both outcomes
   */
  test("second while the hook runs is read by the one revived turn", async () => {
    const g = gate();
    let asks = 0;
    await start(async (p, o) => {
      asks++;
      await g.opened;
      return live!(p, o);
    });
    await park("a", "b");
    llm.script.push(ACT, { text: "1" });
    await approve("a");
    await until(() => asks === 1);
    await approve("b");
    await until(async () => (await inbox()).inbox.length === 2);
    g.open();
    await until(settledIdle);
    await sleep(50);
    expect(llm.calls).toHaveLength(2);
    expect(asks).toBe(1);
    expect(acted).toHaveLength(1);
    expect(chatSink.received).toHaveLength(2);
  });

  /**
   * @case A second approval lands while the turn the first one revived is running
   * @preconditions The revived turn is held inside a tool call
   * @expectedResult The session wakes once more, with authority, and reads the second outcome
   */
  test("second during the revived turn", async () => {
    await start(live);
    await park("a", "b");
    llm.script.push(HOLD, { text: "1" }, ACT, { text: "2" });
    await approve("a");
    await until(() => held === 1);
    await approve("b");
    await until(async () => (await inbox()).inbox.length === 1);
    holds[0]!.open();
    await until(() => acted.length === 1);
    await until(settledIdle);
    expect(turnsReading("approved-b")).toBe(1);
    expect(llm.calls).toHaveLength(3);
  });

  /**
   * @case A second approval lands while the revived run is in a route step after the agent
   * @preconditions That later step is held open
   * @expectedResult The next turn runs and replies while the step is still held
   */
  test("second during the revived run's later steps does not wait for them", async () => {
    await start(live);
    await park("a", "b");
    const g = gate();
    laterSteps = [g];
    llm.script.push({ text: "1" }, ACT, { text: "2" });
    await approve("a");
    await until(() => chatSink.received.length === 2);
    await approve("b");
    await until(() => acted.length === 1);
    await until(() => chatSink.received.length === 3);
    g.open();
    await until(settledIdle);
  });

  /**
   * @case An approval lands while the turn that asked for it is still running
   * @preconditions That turn is held inside a tool call
   * @expectedResult The boundary turn reads the outcome and the authorized tool works
   */
  test("a settlement during the first run", async () => {
    await start(live);
    llm.script.push({ toolCalls: [ask("a")] }, HOLD, { text: "0" }, ACT, {
      text: "1",
    });
    const first = send("go");
    await until(() => held === 1);
    await linked(1);
    await approve("a");
    await until(async () => (await inbox()).inbox.length === 1);
    holds[0]!.open();
    await first;
    await until(() => acted.length === 1);
    await until(settledIdle);
    expect(turnsReading("approved-a")).toBe(1);
  });

  /**
   * @case A denial lands while a turn is running
   * @preconditions The denial event names the parked call's deferral
   * @expectedResult The boundary turn reads RC5050 and the authorized tool works
   */
  test("a denial during the first run", async () => {
    await start(live);
    llm.script.push({ toolCalls: [ask("a")] }, HOLD, { text: "0" }, ACT, {
      text: "1",
    });
    const first = send("go");
    await until(() => held === 1);
    await linked(1);
    t!.ctx.emit("route:exchange:denied", {
      routeId: "park",
      exchangeId: "x",
      correlationId: "x",
      deferralId: tokens.get("a")!.id,
      reason: "cancelled",
    });
    await until(async () => (await inbox()).inbox.length === 1);
    holds[0]!.open();
    await first;
    await until(() => acted.length === 1);
    await until(settledIdle);
    expect(turnsReading("RC5050")).toBe(1);
  });

  /**
   * @case A parked call expires while a revived turn is running
   * @preconditions The expiry event names the second parked call's deferral
   * @expectedResult The session wakes once more, with authority, and reads RC5047
   */
  test("an expiry during a revived turn", async () => {
    await start(live);
    await park("a", "b");
    llm.script.push(HOLD, { text: "1" }, ACT, { text: "2" });
    await approve("a");
    await until(() => held === 1);
    t!.ctx.emit("route:exchange:expired", {
      routeId: "park",
      exchangeId: "x",
      correlationId: "x",
      deferralId: tokens.get("b")!.id,
      expiresAt: new Date(),
    });
    await until(async () => (await inbox()).inbox.length === 1);
    holds[0]!.open();
    await until(() => acted.length === 1);
    await until(settledIdle);
    expect(turnsReading("RC5047")).toBe(1);
  });

  /**
   * @case A second approval lands while the hook is refusing the first
   * @preconditions The hook declines its first call and accepts its second
   * @expectedResult The hook is asked again and one turn reads both outcomes
   */
  test("a wake during a refusal asks the hook again", async () => {
    const g = gate();
    let asks = 0;
    await start(async (p, o) => {
      if (++asks === 1) {
        await g.opened;
        return undefined;
      }
      return live!(p, o);
    });
    await park("a", "b");
    llm.script.push(ACT, { text: "1" });
    await approve("a");
    await until(() => asks === 1);
    await approve("b");
    await until(async () => (await inbox()).inbox.length === 2);
    g.open();
    await until(() => acted.length === 1);
    await until(settledIdle);
    expect(asks).toBe(2);
    expect(refused).toHaveLength(1);
    expect(llm.calls).toHaveLength(2);
  });

  /**
   * @case Two approvals land and the hook declines every time
   * @preconditions A hook that always answers undefined
   * @expectedResult At most two asks for two wakes, no turn runs, and the inbox and the continuation are kept
   */
  test("a hook that keeps refusing is asked once per batch", async () => {
    let asks = 0;
    await start(async () => {
      asks++;
      await sleep(10);
      return undefined;
    });
    await park("a", "b");
    await Promise.all([approve("a"), approve("b")]);
    await until(() => refused.length >= 1);
    await sleep(150);
    expect(asks).toBeLessThanOrEqual(2);
    expect(llm.calls).toHaveLength(1);
    expect((await inbox()).inbox).toHaveLength(2);
    expect((await inbox()).deferral).toBeDefined();
  });
});

describe("a person's message beside a settlement", () => {
  async function mixed(hook?: AgentPluginOptions["reidentify"]) {
    await start(hook);
    llm.script.push({ toolCalls: [ask("a")] }, HOLD, { text: "0" }, ACT, {
      text: "answered",
    });
    const first = send("go");
    await until(() => held === 1);
    await linked(1);
    expect((await send("and this?")).session?.status).toBe("queued");
    await approve("a");
    await until(async () => (await inbox()).inbox.length === 2);
    holds[0]!.open();
    await first;
    await until(() =>
      chatSink.received.some(
        (r) => (r.body as AgentResult).text === "answered",
      ),
    );
    await until(settledIdle);
    expect(turnsReading("approved-a")).toBe(1);
    expect(turnsReading("and this?")).toBe(1);
  }
  /**
   * @case A boundary inbox holds a person's message and an approval, and the hook accepts
   * @preconditions Both land while the first turn is running
   * @expectedResult One turn reads both and the authorized tool works
   */
  test("runs re-identified when the hook accepts", async () => {
    await mixed(live);
    expect(acted).toHaveLength(1);
  });
  /**
   * @case A boundary inbox holds a person's message and an approval, and there is no hook
   * @preconditions Both land while the first turn is running
   * @expectedResult One turn answers the message, the authorized tool refuses it, and no refusal is announced
   */
  test("is answered without authority when no hook is registered", async () => {
    await mixed();
    expect(acted).toHaveLength(0);
    expect(refused).toHaveLength(0);
  });
  /**
   * @case A boundary inbox holds a person's message and an approval, and the hook declines
   * @preconditions Both land while the first turn is running
   * @expectedResult One turn answers the message, the authorized tool refuses it, and no refusal is announced
   */
  test("is answered without authority when the hook declines", async () => {
    await mixed(() => undefined);
    expect(acted).toHaveLength(0);
    expect(refused).toHaveLength(0);
  });
});

describe("a message turn that overtakes a revival", () => {
  /**
   * @case A person's message starts a turn while the hook decides on an approval
   * @preconditions The hook is held open until that turn is running
   * @expectedResult The turn reads the approval, the later approval gets a turn of its own, and no empty reply reaches the route
   */
  test("starting while the hook runs keeps the continuation usable", async () => {
    const g = gate();
    let asks = 0;
    await start(async (p, o) => {
      if (++asks === 1) await g.opened;
      return live!(p, o);
    });
    await park("a", "b");
    llm.script.push(HOLD, { text: "m" }, ACT, { text: "2" });
    await approve("a");
    await until(() => asks === 1);
    const m = send("news?");
    await until(() => held === 1);
    g.open();
    await sleep(50);
    await approve("b");
    await until(async () => (await inbox()).inbox.length === 1);
    holds[0]!.open();
    await m;
    await until(() => acted.length === 1);
    await until(settledIdle);
    expect(turnsReading("approved-a")).toBe(1);
    expect(turnsReading("approved-b")).toBe(1);
    // go, news?, b: no empty reply reached the route's later steps.
    expect(chatSink.received).toHaveLength(3);
    expect(
      chatSink.received.map((r) => (r.body as AgentResult).text),
    ).not.toContain("");
  });

  /**
   * @case A person's message starts a turn after core claimed the stored continuation
   * @preconditions The claim is held open until that turn is running
   * @expectedResult The later approval is revived on a fresh continuation and its reply reaches the route
   */
  test("starting after the resume was claimed stores a fresh continuation", async () => {
    await start(live);
    await park("a", "b");
    const g = gate();
    let claimed = 0;
    const real = store.markResumed.bind(store);
    store.markResumed = async (id, by) => {
      const parked = await store.get(id);
      const out = await real(id, by);
      if (parked?.routeId === "chat" && ++claimed === 1) await g.opened;
      return out;
    };
    llm.script.push(HOLD, { text: "m" }, ACT, { text: "2" });
    await approve("a");
    await until(() => claimed === 1);
    const m = send("news?");
    await until(() => held === 1);
    g.open();
    await sleep(50);
    await approve("b");
    await until(async () => (await inbox()).inbox.length === 1);
    holds[0]!.open();
    await m;
    await until(() => acted.length === 1);
    await until(settledIdle);
    expect(turnsReading("approved-a")).toBe(1);
    expect(turnsReading("approved-b")).toBe(1);
    await until(() =>
      chatSink.received.some((r) => (r.body as AgentResult).text === "2"),
    );
  });
});

describe("an outcome alone is never read without the hook's consent", () => {
  /**
   * @case An approval lands during the first run and no hook is registered
   * @preconditions The first turn is held inside a tool call; the caller has a principal
   * @expectedResult No turn runs for the approval, one refusal is announced, and the next message reads it
   */
  test("a boundary holding only an outcome is refused without a hook", async () => {
    await start();
    llm.script.push({ toolCalls: [ask("a")] }, HOLD, { text: "0" });
    const first = send("go");
    await until(() => held === 1);
    await linked(1);
    await approve("a");
    await until(async () => (await inbox()).inbox.length === 1);
    holds[0]!.open();
    await first;
    await until(() => refused.length === 1);
    expect(llm.calls).toHaveLength(1);
    expect((await inbox()).inbox).toHaveLength(1);
    llm.script.push(ACT, { text: "1" });
    await send("news?");
    expect(turnsReading("approved-a")).toBe(1);
    expect(acted).toHaveLength(1);
  });

  /**
   * @case The hook declines after the queued message it was asked beside was read by another turn
   * @preconditions A message and an approval wait on a slow hook; a second message's turn reads both and a second approval lands during it
   * @expectedResult The second approval is not read by a turn without authority: the hook is asked again and its refusal announced
   */
  test("a waived refusal does not cover an outcome that came later", async () => {
    const g = gate();
    let asks = 0;
    await start(async () => {
      if (++asks === 1) await g.opened;
      return undefined;
    });
    llm.script.push({ toolCalls: [ask("a"), ask("b")] }, HOLD, { text: "0" });
    llm.script.push(HOLD, { text: "m" });
    const first = send("go");
    await until(() => held === 1);
    await linked(2);
    await send("and this?");
    await approve("a");
    await until(async () => (await inbox()).inbox.length === 2);
    holds[0]!.open();
    await first;
    await until(() => asks === 1);
    const second = send("news?");
    await until(() => held === 2);
    await approve("b");
    await until(async () => (await inbox()).inbox.length === 1);
    holds[1]!.open();
    await second;
    g.open();
    await until(() => refused.length === 1);
    expect(asks).toBe(2);
    expect(llm.calls).toHaveLength(2);
    expect((await inbox()).inbox).toHaveLength(1);
  });

  /**
   * @case The first turn parks a call and then fails, and the hook declines the caller
   * @preconditions The model throws after the park; the approval lands afterwards
   * @expectedResult The hook is asked, no turn runs, and the authorized tool is not called
   */
  test("a failed turn's outcome still asks the hook", async () => {
    let asks = 0;
    await start(() => {
      asks++;
      return undefined;
    });
    llm.script.push({ toolCalls: [ask("a")] }, HOLD, { fail: "outage" });
    const first = send("go").catch((err: unknown) => err);
    await until(() => held === 1);
    await linked(1);
    holds[0]!.open();
    expect(await first).toBeInstanceOf(Error);
    llm.script.push(ACT, { text: "1" });
    await approve("a");
    await until(() => refused.length === 1);
    expect(asks).toBe(1);
    expect(acted).toHaveLength(0);
    expect((await inbox()).inbox).toHaveLength(1);
  });

  /**
   * @case A revived turn fails while an approval waits in the inbox
   * @preconditions The turn a queued message revived is held in a tool call, the approval lands, then the model throws
   * @expectedResult The approval gets a turn of its own with authority, and its reply reaches the route
   */
  test("a failed revived turn hands the outcome to a turn with authority", async () => {
    await start(live);
    llm.script.push({ toolCalls: [ask("a")] }, HOLD, { text: "0" });
    llm.script.push(HOLD, { fail: "outage" }, ACT, { text: "sent" });
    const first = send("go");
    await until(() => held === 1);
    await linked(1);
    await send("and this?");
    holds[0]!.open();
    await first;
    await until(() => held === 2);
    await approve("a");
    await until(async () => (await inbox()).inbox.length === 1);
    holds[1]!.open();
    await until(() => acted.length === 1);
    await until(() =>
      chatSink.received.some((r) => (r.body as AgentResult).text === "sent"),
    );
  });
});

describe("an outcome that overtakes a message's revival", () => {
  /**
   * @case An approval lands after a message's revival was sent off and before its turn starts
   * @preconditions The revival is held at core's claim of the continuation
   * @expectedResult The message's turn does not read the approval; a re-identified turn after it does
   */
  test("waits for a turn of its own, with authority", async () => {
    let asks = 0;
    await start((p, o) => {
      asks++;
      return live!(p, o);
    });
    llm.script.push(
      { toolCalls: [ask("a")] },
      HOLD,
      { text: "0" },
      { text: "answered" },
      ACT,
      { text: "sent" },
    );
    const resumers: unknown[] = [];
    t!.ctx.on("route:exchange:resumed", ({ details }) => {
      if (details.routeId === "chat") resumers.push(details.resumerExchangeId);
    });
    const g = gate();
    let claimed = false;
    const real = store.markResumed.bind(store);
    store.markResumed = async (id, by) => {
      const parked = await store.get(id);
      if (parked?.routeId === "chat" && !claimed) {
        claimed = true;
        await g.opened;
      }
      return real(id, by);
    };
    const first = send("go");
    await until(() => held === 1);
    await linked(1);
    expect((await send("and this?")).session?.status).toBe("queued");
    holds[0]!.open();
    await first;
    await until(() => claimed);
    expect(asks).toBe(0);
    await approve("a");
    await until(async () => (await inbox()).background.length === 0);
    g.open();
    await until(() => acted.length === 1);
    await until(settledIdle);
    expect(asks).toBe(1);
    expect(turnsReading("and this?")).toBe(1);
    expect(turnsReading("approved-a")).toBe(1);
    // The first is the acknowledgement of the queued message.
    expect(chatSink.received.map((r) => (r.body as AgentResult).text)).toEqual([
      "",
      "0",
      "answered",
      "sent",
    ]);
    // The approval's run is named as what woke the turn that reads it.
    expect(resumers).toEqual([undefined, expect.any(String)]);
  });
});

describe("failure, boot and stop", () => {
  /**
   * @case Core refuses to resume the continuation while a second approval lands
   * @preconditions The deferral store throws on the first claim
   * @expectedResult The in-process turn reads both outcomes with authority
   */
  test("a resume that fails while a second settlement lands runs in process", async () => {
    await start(live);
    await park("a", "b");
    const g = gate();
    let failing = 0;
    const real = store.markResumed.bind(store);
    store.markResumed = async (id, by) => {
      const parked = await store.get(id);
      if (parked?.routeId === "chat" && ++failing === 1) {
        await g.opened;
        throw new Error("store down");
      }
      return real(id, by);
    };
    llm.script.push(ACT, { text: "1" });
    await approve("a");
    await until(() => failing === 1);
    await approve("b");
    await until(async () => (await inbox()).inbox.length === 2);
    g.open();
    await until(() => acted.length === 1);
    await until(settledIdle);
    expect(llm.calls).toHaveLength(2);
  });

  /**
   * @case An application starts on a session whose turn was cut short with an approval in the inbox
   * @preconditions The stored record carries a turn marker and one completed background entry
   * @expectedResult The boot asks the hook, and the authorized tool works
   */
  test("a boot after a turn cut short re-identifies for its settlement", async () => {
    await start(live);
    await park("a");
    await t!.stop();
    await updateRecord(
      new AgentSessionStore(recordsFor(store), store),
      "s",
      "max",
      (r) => ({
        ...r,
        background: [],
        turn: { exchangeId: "gone", startedAt: new Date().toISOString() },
        inbox: [
          {
            kind: "background",
            id: "i1",
            handle: "park:x",
            tool: "direct__park",
            by: "alice",
            at: new Date().toISOString(),
            status: "completed",
            result: { verdict: "approved-a" },
          },
        ],
      }),
    );
    llm.script.push(ACT, { text: "1" });
    await start(live);
    await until(() => acted.length === 1);
    await until(settledIdle);
  });

  /**
   * @case The application stops while the hook hangs and a second wake is held
   * @preconditions A hook that never settles
   * @expectedResult stop() returns within its bound and both outcomes stay in the inbox
   */
  test("stop() ends with a wake queued behind a hung hook", async () => {
    let asks = 0;
    await start(() => {
      asks++;
      return new Promise<undefined>(() => undefined);
    });
    await park("a", "b");
    await approve("a");
    await until(() => asks === 1);
    await approve("b");
    await until(async () => (await inbox()).inbox.length === 2);
    const began = Date.now();
    await t!.stop();
    t = undefined;
    expect(Date.now() - began).toBeLessThan(2_000);
    expect(asks).toBe(1);
    expect((await inbox()).inbox).toHaveLength(2);
  });
});
