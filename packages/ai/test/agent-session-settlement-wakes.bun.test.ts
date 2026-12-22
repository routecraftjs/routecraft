import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { z } from "zod";
import {
  HeadersKeys,
  MemoryDeferralStore,
  authorityOf,
  craft,
  definePlugin,
  direct,
  noop,
  refuse,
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
import type {
  AgentInboxMessage,
  AgentSessionRecord,
} from "../src/agent/session/types.ts";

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
  plugins: ReadonlyArray<ReturnType<typeof definePlugin>> = [],
): Promise<TestContext> {
  t = await testContext()
    .with({
      deferral: { store, secret: SECRET, sweepInterval: 50 } as never,
      sessions: { store: recordsFor(store) },
      shutdown: { timeout: 500 },
      plugins: [
        ...plugins,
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
        .defer({ input: z.object({ verdict: z.string() }), ttl: "1h" })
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
        .to(
          agent<Chat>("max", {
            session: (ex) => ex.body.session,
            interrupt: (ex) => ex.body.message === "stop!",
          }),
        )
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
/** Run `around` in place of core's first claim of the chat route's continuation. */
function onFirstChatClaim(
  around: (
    claim: () => ReturnType<MemoryDeferralStore["markResumed"]>,
  ) => ReturnType<MemoryDeferralStore["markResumed"]>,
): void {
  const real = store.markResumed.bind(store);
  let seen = false;
  store.markResumed = async (id, by) => {
    const parked = await store.get(id);
    if (parked?.routeId !== "chat" || seen) return real(id, by);
    seen = true;
    return around(() => real(id, by));
  };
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
  async function mixed(
    hook?: AgentPluginOptions["reidentify"],
    by: Principal = alice,
  ) {
    await start(hook);
    llm.script.push({ toolCalls: [ask("a")] }, HOLD, { text: "0" }, ACT, {
      text: "answered",
    });
    const first = send("go");
    await until(() => held === 1);
    await linked(1);
    expect((await send("and this?", by)).session?.status).toBe("queued");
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
   * @case The message beside the approval comes from someone without the scope
   * @preconditions Bob, who has no scopes, queues the message while alice's turn runs; the hook accepts alice
   * @expectedResult One turn reads both with alice's authority, whoever queued the message
   */
  test("runs as the parked person, whoever queued the message", async () => {
    await mixed(live, { ...alice, subject: "bob", scopes: [] });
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
    let claimed = false;
    onFirstChatClaim(async (claim) => {
      const out = await claim();
      claimed = true;
      await g.opened;
      return out;
    });
    llm.script.push(HOLD, { text: "m" }, ACT, { text: "2" });
    await approve("a");
    await until(() => claimed);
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

describe("a message turn overtaken in its own first write", () => {
  /**
   * @case The revived exchange arrives while the overtaking turn's first session write is pending
   * @preconditions The claim and that write are both held; the claim is released first
   * @expectedResult The spent continuation is replaced, so a later approval's reply reaches the route
   */
  test("still drops the spent continuation", async () => {
    await start(live);
    await park("a", "b");
    const g = gate();
    const w = gate();
    let claimed = false;
    onFirstChatClaim(async (claim) => {
      const out = await claim();
      claimed = true;
      await g.opened;
      return out;
    });
    llm.script.push(HOLD, { text: "m" }, ACT, { text: "2" });
    await approve("a");
    await until(() => claimed);
    const update = AgentSessionStore.prototype.update;
    let slowed = false;
    const slow = spyOn(AgentSessionStore.prototype, "update");
    slow.mockImplementation(async function (this: AgentSessionStore, ...args) {
      if (!slowed) {
        slowed = true;
        await w.opened;
      }
      return update.apply(this, args);
    });
    try {
      const m = send("news?");
      await until(() => slowed);
      g.open();
      await sleep(50);
      w.open();
      await until(() => held === 1);
      expect((await inbox()).deferral).toBeUndefined();
      await approve("b");
      await until(async () => (await inbox()).inbox.length === 1);
      holds[0]!.open();
      await m;
      await until(() =>
        chatSink.received.some((x) => (x.body as AgentResult).text === "2"),
      );
      expect(acted).toHaveLength(1);
    } finally {
      slow.mockRestore();
    }
  });
});

describe("a revival that ends ahead of the agent step", () => {
  /** Lets the first chat turn through and stops the first `stops` revived ones. */
  const stopper = (how: "refuse" | "park", stops: number) => {
    let seen = 0;
    return definePlugin({
      id: "acme.gate",
      hooks: {
        step: [
          {
            id: "gate",
            when: "before",
            phase: "validate",
            // A hook that may park turns every direct tool into a background call.
            mayDefer: how === "park",
            runs: ["resume"],
            run: (ex, info) => {
              if (
                ex.headers[HeadersKeys.ROUTE_ID] !== "chat" ||
                !String(info.step.adapterId).includes("agent") ||
                ++seen > stops
              ) {
                return undefined;
              }
              return how === "refuse"
                ? refuse("no unattended turns")
                : info.defer!({ ttl: "1h" });
            },
          },
        ],
      },
    });
  };

  for (const how of ["refuse", "park"] as const) {
    /**
     * @case A step hook stops the revived agent step, and a second approval lands after it
     * @preconditions The hook refuses, or parks, the first revived turn; the re-identify hook accepts
     * @expectedResult No turn runs past the hook for either approval; the next message reads both, and a later approval wakes the session again
     */
    test(`a step hook that answers ${how} is not gone past`, async () => {
      await start(live, [stopper(how, 1)]);
      await park("a", "b", "c");
      await approve("a");
      await sleep(100);
      await approve("b");
      await until(async () => (await inbox()).inbox.length === 2);
      await sleep(100);
      expect(llm.calls).toHaveLength(1);
      expect(acted).toHaveLength(0);
      llm.script.push({ text: "m" }, ACT, { text: "c read" });
      await send("news?");
      expect(turnsReading("approved-a")).toBe(1);
      expect(turnsReading("approved-b")).toBe(1);
      await approve("c");
      await until(() => acted.length === 1);
      await until(() =>
        chatSink.received.some(
          (x) => (x.body as AgentResult).text === "c read",
        ),
      );
    });
  }

  /**
   * @case A caller that interrupted a turn waits on a boundary revival the step hook refuses
   * @preconditions The interrupted turn has an approval outstanding, so its boundary revives it; the caller's own agent step passed the hook
   * @expectedResult The caller is answered on its own exchange at once, not after the 30 second bound
   */
  test("a caller waiting on it is answered on its own exchange", async () => {
    await start(live, [stopper("refuse", 1)]);
    llm.script.push({ toolCalls: [ask("a")] }, HOLD, { text: "answered" });
    const first = send("go");
    await until(() => held === 1);
    await linked(1);
    let interrupted = false;
    t!.ctx.on("route:agent:session:interrupted", () => {
      interrupted = true;
    });
    const second = send("stop!");
    await until(() => interrupted);
    holds[0]!.open();
    await first;
    expect((await second).text).toBe("answered");
    expect(llm.calls).toHaveLength(2);
  });
});

describe("failures around a revival", () => {
  /**
   * @case The session store fails right after the hook declined for a message beside an approval
   * @preconditions Both wait at a turn's boundary; the read that follows the hook throws once
   * @expectedResult No turn runs on the last caller's live authority; the next message reads both
   */
  test("a failed read after the hook leaves the inbox waiting", async () => {
    const load = AgentSessionStore.prototype.load;
    const spied = spyOn(AgentSessionStore.prototype, "load");
    let failing = false;
    spied.mockImplementation(async function (this: AgentSessionStore, key) {
      if (failing) {
        failing = false;
        throw new Error("store down");
      }
      return load.call(this, key);
    });
    try {
      await start(() => {
        failing = true;
        return undefined;
      });
      llm.script.push({ toolCalls: [ask("a")] }, HOLD, { text: "0" });
      const first = send("go");
      await until(() => held === 1);
      await linked(1);
      await send("and this?");
      await approve("a");
      await until(async () => (await inbox()).inbox.length === 2);
      holds[0]!.open();
      await first;
      await sleep(100);
      expect(failing).toBe(false);
      expect(llm.calls).toHaveLength(1);
      expect((await inbox()).inbox).toHaveLength(2);
      llm.script.push({ text: "m" });
      expect((await send("news?")).text).toBe("m");
      expect(turnsReading("approved-a")).toBe(1);
    } finally {
      spied.mockRestore();
    }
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
   * @case A second approval lands after a revival whose refusal was waived was claimed
   * @preconditions A message waits beside the first approval; the hook declines its first call and accepts its second
   * @expectedResult The message's turn does not read the second approval; a turn with authority does
   */
  test("a waived refusal does not cover an outcome that lands after the claim", async () => {
    let asks = 0;
    await start((p, o) => (++asks === 1 ? undefined : live!(p, o)));
    const g = gate();
    let claimed = false;
    onFirstChatClaim(async (claim) => {
      const out = await claim();
      claimed = true;
      await g.opened;
      return out;
    });
    llm.script.push({ toolCalls: [ask("a"), ask("b")] }, HOLD, { text: "0" });
    llm.script.push({ text: "answered" }, ACT, { text: "2" });
    const first = send("go");
    await until(() => held === 1);
    await linked(2);
    await send("and this?");
    await approve("a");
    await until(async () => (await inbox()).inbox.length === 2);
    holds[0]!.open();
    await first;
    await until(() => claimed);
    await approve("b");
    await until(async () => (await inbox()).inbox.length === 3);
    g.open();
    await until(() => acted.length === 1);
    expect(asks).toBe(2);
    expect(turnsReading("approved-b")).toBe(1);
  });

  /**
   * @case A person's message is queued behind a turn that then fails
   * @preconditions No background call is outstanding; the hook would accept
   * @expectedResult The message is answered on the route, without authority, as behind a turn that succeeds
   */
  test("a message queued behind a failed turn is answered on the route", async () => {
    await start(live);
    llm.script.push(HOLD, { fail: "outage" }, ACT, { text: "answered" });
    const first = send("go").catch((err: unknown) => err);
    await until(() => held === 1);
    await send("and this?");
    holds[0]!.open();
    expect(await first).toBeInstanceOf(Error);
    await until(() =>
      chatSink.received.some(
        (x) => (x.body as AgentResult).text === "answered",
      ),
    );
    expect(acted).toHaveLength(0);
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
    onFirstChatClaim(async (claim) => {
      claimed = true;
      await g.opened;
      return claim();
    });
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
    let failing = false;
    onFirstChatClaim(async () => {
      failing = true;
      await g.opened;
      throw new Error("store down");
    });
    llm.script.push(ACT, { text: "1" });
    await approve("a");
    await until(() => failing);
    await approve("b");
    await until(async () => (await inbox()).inbox.length === 2);
    g.open();
    await until(() => acted.length === 1);
    await until(settledIdle);
    expect(llm.calls).toHaveLength(2);
  });

  /** Stop on one parked call, and leave the record as a crash mid-turn would. */
  async function cutShort(
    left: Pick<AgentSessionRecord, "background" | "inbox">,
  ): Promise<void> {
    await park("a");
    await t!.stop();
    await updateRecord(
      new AgentSessionStore(recordsFor(store), store),
      "s",
      "max",
      (r) => ({
        ...r,
        ...left,
        turn: { exchangeId: "gone", startedAt: new Date().toISOString() },
      }),
    );
  }
  const approved = (): AgentInboxMessage => ({
    kind: "background",
    id: "i1",
    handle: "park:x",
    tool: "direct__park",
    by: "alice",
    at: new Date().toISOString(),
    status: "completed",
    result: { verdict: "approved-a" },
  });

  /**
   * @case An application starts on a session whose turn was cut short with an approval in the inbox
   * @preconditions The stored record carries a turn marker and one completed background entry
   * @expectedResult The boot asks the hook, and the authorized tool works
   */
  test("a boot after a turn cut short re-identifies for its settlement", async () => {
    await start(live);
    await cutShort({ background: [], inbox: [approved()] });
    llm.script.push(ACT, { text: "1" });
    await start(live);
    await until(() => acted.length === 1);
    await until(settledIdle);
  });

  /**
   * @case The same boot in an application without a hook
   * @preconditions The stored record carries a turn marker and one completed background entry
   * @expectedResult One refusal is announced, no turn runs, and the approval stays in the inbox
   */
  test("a boot after a turn cut short is refused without a hook", async () => {
    await start();
    await cutShort({ background: [], inbox: [approved()] });
    await start();
    await until(() => refused.length === 1);
    expect(llm.calls).toHaveLength(1);
    expect((await inbox()).inbox).toHaveLength(1);
  });

  /**
   * @case An application without a hook starts on a session whose running call was lost
   * @preconditions The stored record carries a turn marker and one call that never parked; the caller had a principal
   * @expectedResult The turn that reports the loss runs, and no refusal is announced
   */
  test("a boot that delivers only a lost call does not ask the hook", async () => {
    await start();
    await cutShort({
      background: [
        {
          handle: "hold:x",
          tool: "direct__hold",
          by: "alice",
          startedAt: new Date().toISOString(),
        },
      ],
      inbox: [],
    });
    llm.script.push({ text: "noted" });
    await start();
    await until(() => llm.calls.length === 2);
    await until(settledIdle);
    expect(refused).toHaveLength(0);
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
