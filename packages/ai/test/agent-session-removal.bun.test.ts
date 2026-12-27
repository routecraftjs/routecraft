import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  HeadersKeys,
  MemoryDeferralStore,
  authorityOf,
  craft,
  direct,
  noop,
  type EventPayload,
  type Principal,
} from "@routecraft/routecraft";
import { testContext, type TestContext } from "@routecraft/testing";
import {
  agent,
  agentPlugin,
  llmPlugin,
  tools,
  type AgentResult,
} from "../src/index.ts";
import { MemorySessionStore } from "../src/agent/session/memory-store.ts";
import { AgentSessionRuntime } from "../src/agent/session/runtime.ts";
import {
  AgentSessionStore,
  emptyAgentSession,
} from "../src/agent/session/store.ts";
import type { AgentSessionRecord } from "../src/agent/session/types.ts";
import { MODEL } from "./helpers/defer-fixtures.ts";
import { sessionHostOf, sessionsOf } from "./helpers/hosts.ts";
import { scriptedLlm, type ScriptedTurn } from "./helpers/scripted-llm.ts";
import { sleep, until } from "./helpers/until.ts";

const llm = scriptedLlm([]);
mock.module("../src/llm/providers/index.ts", () => ({
  callLlm: llm.callLlm,
  streamLlm: llm.streamLlm,
}));

const SECRET = "session-removal-test-secret-key-0123456789";
const REMOVED = "agent session removed";
const Chat = z.object({ session: z.string(), message: z.string() });
type Chat = z.infer<typeof Chat>;

const alice: Principal = {
  kind: "custom",
  scheme: "test",
  subject: "alice",
  scopes: ["mail:send"],
};
const bob: Principal = { ...alice, subject: "bob", scopes: [] };

const HOLD: ScriptedTurn = {
  toolCalls: [{ toolName: "direct__hold", input: {} }],
};
const ACT: ScriptedTurn = {
  toolCalls: [{ toolName: "direct__act", input: {} }],
};
const FAIL: ScriptedTurn = { fail: "the provider is down" };
const ASK: ScriptedTurn = {
  toolCalls: [{ toolName: "direct__park", input: { ask: "may I" } }],
};

let t: TestContext | undefined;
let deferrals: MemoryDeferralStore;
let records: MemorySessionStore;
let token: string | undefined;
let release: Array<() => void>;
let approved: number;
/** Runs of the step after the agent in chat-late-retry. */
let late: number;
let acted: string[];
let denied: Array<EventPayload<"route:exchange:denied">["details"]>;
/** Whether the session still existed when a denial was announced. */
let presentAtDenial: boolean[];

async function start(
  stores: Record<string, unknown> = {
    deferral: { store: deferrals, secret: SECRET },
    sessions: { store: records },
  },
): Promise<TestContext> {
  t = await testContext()
    .with({
      ...stores,
      shutdown: { timeout: 500 },
      plugins: [
        llmPlugin({ providers: { anthropic: { apiKey: "sk-test" } } }),
        agentPlugin({
          agents: {
            max: {
              description: "Max",
              model: MODEL,
              system: "be useful",
              user: (ex) => (ex.body as Chat).message,
              tools: tools(["Direct(park)", "Direct(hold)", "Direct(act)"]),
            },
          },
        }),
      ],
    } as never)
    .routes([
      ...craft()
        .id("park")
        .description("Ask a human")
        .input({ body: z.object({ ask: z.string() }) })
        .from(direct())
        .process((ex) => {
          token = ex.deferral.token;
          return ex;
        })
        .defer({ input: z.object({ verdict: z.string() }), ttl: "1h" })
        .process((ex) => {
          approved++;
          return ex;
        })
        .to(noop())
        .build(),
      ...craft()
        .id("hold")
        .description("Slow")
        .input({ body: z.object({}) })
        .from(direct())
        .transform(async () => {
          await new Promise<void>((resolve) => release.push(resolve));
          return { ok: true };
        })
        .to(noop())
        .build(),
      ...craft()
        .id("act")
        .description("Act with authority")
        .input({ body: z.object({}) })
        .authorize({ scopes: ["mail:send"] })
        .from(direct())
        .process((ex) => {
          acted.push("act");
          return ex;
        })
        .to(noop())
        .build(),
      ...craft().id("answers").from(direct()).resume().build(),
      ...craft()
        .id("chat")
        .input({ body: Chat })
        .from(direct())
        .to(agent<Chat>("max", { session: (ex) => ex.body.session }))
        .to(noop())
        .build(),
      ...craft()
        .id("chat-step-retry")
        .input({ body: Chat })
        .from(direct())
        .retry({ maxAttempts: 2, backoff: 0 })
        .to(agent<Chat>("max", { session: (ex) => ex.body.session }))
        .to(noop())
        .build(),
      ...craft()
        .id("chat-split-retry")
        .input({ body: Chat })
        .retry({ maxAttempts: 2, backoff: 0 })
        .from(direct())
        .split(({ body }) => [body])
        .to(agent<Chat>("max", { session: (ex) => ex.body.session }))
        .aggregate((parts) => parts[0]!)
        .build(),
      ...craft()
        .id("chat-late-retry")
        .input({ body: Chat })
        .retry({ maxAttempts: 2, backoff: 0 })
        .from(direct())
        .to(agent<Chat>("max", { session: (ex) => ex.body.session }))
        .process(async (ex) => {
          late++;
          if (late > 1) return ex;
          await new Promise<void>((resolve) => release.push(resolve));
          throw new Error("the step after the agent failed");
        })
        .build(),
      ...craft()
        .id("chat-route-retry")
        .input({ body: Chat })
        .retry({ maxAttempts: 2, backoff: 0 })
        .from(direct())
        .to(agent<Chat>("max", { session: (ex) => ex.body.session }))
        .to(noop())
        .build(),
    ])
    .build();
  t.ctx.on("route:exchange:denied", async ({ details }) => {
    denied.push(details);
    presentAtDenial.push((await records.get("s")) !== undefined);
  });
  await t.startAndWaitReady();
  return t;
}

const send = (
  message: string,
  by: Principal = alice,
  route = "chat",
): Promise<AgentResult> =>
  t!.client.sendDirect(
    route,
    { session: "s", message },
    { [HeadersKeys.AUTH_PRINCIPAL]: authorityOf(t!.ctx).brand({ ...by }) },
  ) as Promise<AgentResult>;

const record = async (): Promise<AgentSessionRecord | undefined> =>
  (await records.get("s"))?.value as AgentSessionRecord | undefined;

const waiting = async (): Promise<string[]> =>
  (await deferrals.list({ state: "waiting", limit: 50 })).map((d) => d.routeId);

/** One turn that asks for an approval, until the record names the park. */
async function askApproval(message = "go"): Promise<string> {
  llm.script.push(ASK, { text: "asked" });
  await send(message);
  await until(
    async () => (await record())?.background[0]?.deferralId !== undefined,
  );
  return (await record())!.background[0]!.deferralId!;
}

const remove = (): Promise<boolean> => sessionsOf(t!.ctx).remove("s");

beforeEach(() => {
  llm.reset();
  deferrals = new MemoryDeferralStore();
  records = new MemorySessionStore();
  token = undefined;
  release = [];
  approved = 0;
  late = 0;
  acted = [];
  denied = [];
  presentAtDenial = [];
});

afterEach(async () => {
  for (const open of release) open();
  if (t) await t.stop();
  t = undefined;
});

describe("removing an idle session", () => {
  /**
   * @case A conversation is removed while it waits for an approval
   * @preconditions One finished turn that parked an approval, so the record names the approval and the turn's own continuation
   * @expectedResult The record is gone, the approval is denied and announced with the reason, once and after the record is gone, the turn's own continuation is deleted from the deferral store, and a second removal answers false
   */
  test("denies the approval and deletes the rest", async () => {
    await start();
    const approval = await askApproval();
    const own = (await record())!.deferral!.deferralId;

    expect(await remove()).toBe(true);

    expect(await record()).toBeUndefined();
    expect((await deferrals.get(approval))?.outcome).toMatchObject({
      kind: "denied",
      reason: REMOVED,
    });
    expect(await deferrals.get(own)).toBeUndefined();
    await until(() => presentAtDenial.length === 1);
    expect(denied).toEqual([
      expect.objectContaining({
        deferralId: approval,
        routeId: "park",
        reason: REMOVED,
      }),
    ]);
    expect(presentAtDenial).toEqual([false]);
    expect(await remove()).toBe(false);
  });

  /**
   * @case Somebody approves after the conversation is gone
   * @preconditions A parked approval whose conversation was removed
   * @expectedResult It is refused with RC5050; the route behind the approval does not continue, no turn runs, and the conversation does not come back
   */
  test("a late approval does nothing", async () => {
    await start();
    await askApproval();
    await remove();
    const calls = llm.calls.length;

    await expect(
      t!.client.sendDirect("answers", { token, input: { verdict: "yes" } }),
    ).rejects.toMatchObject({ rc: "RC5050" });
    await sleep(30);

    expect(approved).toBe(0);
    expect(llm.calls).toHaveLength(calls);
    expect(await record()).toBeUndefined();
  });

  /**
   * @case A message under the id of a removed conversation
   * @preconditions A conversation with one turn, removed; then a message with the same id
   * @expectedResult It opens a new conversation: another record id, one turn, and a model call that does not carry the old text
   */
  test("the id can be used again", async () => {
    await start();
    llm.script.push({ text: "one" }, { text: "two" });
    await send("the old secret");
    const { id } = (await record())!;
    await remove();

    await send("hello");

    const reopened = (await record())!;
    expect(reopened.id).toBeString();
    expect(reopened.id).not.toBe(id);
    expect(reopened.turns).toBe(1);
    expect(JSON.stringify(llm.calls.at(-1)!.user)).not.toContain("old secret");
  });

  /**
   * @case Something is posted to a removed conversation
   * @preconditions A conversation alice ran a turn on, removed; then a post from no caller
   * @expectedResult The post waits in the new record and no turn runs: the process no longer holds alice's request to run one on
   */
  test("a post does not run on the old caller's request", async () => {
    await start();
    llm.script.push({ text: "one" });
    await send("go");
    await remove();

    await sessionsOf(t!.ctx).post("s", "max", {
      kind: "message",
      content: "the build finished",
      by: null,
    });
    await sleep(30);

    expect(llm.calls).toHaveLength(1);
    expect((await record())?.inbox).toHaveLength(1);
  });
});

describe("removing a session while it works", () => {
  /**
   * @case A conversation is removed during a turn
   * @preconditions A turn held inside a tool call, then released after the removal
   * @expectedResult Its caller still gets the reply; nothing the turn writes brings the record back, and it leaves nothing waiting
   */
  test("the turn answers and writes nothing", async () => {
    await start();
    llm.script.push(HOLD, { text: "done" });
    const reply = send("go");
    await until(() => release.length === 1);

    expect(await remove()).toBe(true);
    release[0]!();

    expect((await reply).text).toBe("done");
    await sleep(30);
    expect(await record()).toBeUndefined();
    expect(await waiting()).toEqual([]);
  });

  /**
   * @case A turn asks for an approval after its conversation was removed
   * @preconditions A turn held inside a tool call; the conversation is removed; the turn then calls a tool that parks
   * @expectedResult The approval is denied and announced as if it had been open at the removal, and nothing is left waiting
   */
  test("an approval asked for afterwards is denied", async () => {
    await start();
    llm.script.push(HOLD, ASK, { text: "asked" });
    const reply = send("go");
    await until(() => release.length === 1);
    await remove();
    release[0]!();
    await reply;

    await until(() => denied.length === 1);
    expect(denied[0]).toMatchObject({ routeId: "park", reason: REMOVED });
    expect(await waiting()).toEqual([]);
    expect(await record()).toBeUndefined();
  });

  /**
   * @case A conversation is removed while its turn stores the continuation
   * @preconditions A turn that parked an approval; the removal runs just before the continuation is written to the deferral store, or just after
   * @expectedResult Either way the caller gets the reply, the record stays gone and nothing is left waiting
   */
  test.each(["before", "after"] as const)(
    "a removal %s the continuation is stored",
    async (when) => {
      await start();
      const create = deferrals.create.bind(deferrals);
      let removed: boolean | undefined;
      deferrals.create = async (row) => {
        if (row.routeId !== "chat") return create(row);
        if (when === "before") removed = await remove();
        await create(row);
        if (when === "after") removed = await remove();
      };
      llm.script.push(ASK, { text: "asked" });

      expect((await send("go")).text).toBe("asked");

      expect(removed).toBe(true);
      await until(async () => (await waiting()).length === 0);
      await sleep(30);
      expect(await waiting()).toEqual([]);
      expect(await record()).toBeUndefined();
    },
  );

  /**
   * @case Another caller writes under the same id while the removed conversation's turn still runs
   * @preconditions Alice's turn is held, the conversation is removed, and bob, who lacks alice's scope, sends a message; alice's turn then ends
   * @expectedResult Alice gets her own reply. Bob's message is answered by a turn of a new conversation that carries none of alice's text and acts as bob, so the tool that needs alice's scope refuses it
   */
  test("the next conversation shares nothing with the running turn", async () => {
    await start();
    llm.script.push(HOLD, { text: "for alice" }, ACT, { text: "for bob" });
    const first = send("alice's secret", alice);
    await until(() => release.length === 1);
    const old = (await record())!.id;
    await remove();
    const second = send("hi", bob);
    await until(async () => (await record())?.inbox.length === 1);
    release[0]!();

    expect((await first).text).toBe("for alice");
    expect((await second).text).toBe("for bob");
    expect(acted).toEqual([]);
    const after = (await record())!;
    expect(after.id).not.toBe(old);
    expect(after.turns).toBe(1);
    expect(JSON.stringify(after)).not.toContain("alice's secret");
    expect(JSON.stringify(llm.calls.at(-1)!.user)).not.toContain(
      "alice's secret",
    );
  });
});

describe("a removal that competes", () => {
  /**
   * @case A turn names another approval between the read and the delete
   * @preconditions The first conditional delete loses to a write that adds a second background call
   * @expectedResult The removal goes round again, denies both approvals and removes the record
   */
  test("takes what landed meanwhile along", async () => {
    await start();
    const first = await askApproval();
    llm.script.push(ASK, { text: "asked again" });
    const real = records.remove.bind(records);
    let raced = false;
    records.remove = async (key, options) => {
      if (!raced) {
        raced = true;
        await send("again");
        await until(async () => {
          const calls = (await record())?.background ?? [];
          return calls.length === 2 && calls.every((c) => c.deferralId);
        });
      }
      return real(key, options);
    };

    expect(await remove()).toBe(true);

    expect(denied).toHaveLength(2);
    expect(denied.map((d) => d.deferralId)).toContain(first);
    expect(await waiting()).toEqual([]);
  });

  /**
   * @case The record is replaced on every attempt
   * @preconditions A store whose conditional delete always loses
   * @expectedResult AI1010; the conversation is still there, and the approval it denied is announced all the same
   */
  test("gives up without losing the announcement", async () => {
    await start();
    const approval = await askApproval();
    records.remove = async () => false;

    await expect(remove()).rejects.toMatchObject({ rc: "AI1010" });

    expect(await record()).toBeDefined();
    expect(denied.map((d) => d.deferralId)).toEqual([approval]);
  });

  /**
   * @case A removal fails between claiming a deferral and denying it, and is asked again
   * @preconditions A deferral store whose `markDenied` throws once, for the turn's continuation or for the approval, so the claim stays until its lease ends
   * @expectedResult AI1010 while the claim is held, with the conversation still there; once the claim is released the removal denies the approval
   */
  test.each(["continuation", "approval"])(
    "keeps the conversation while somebody holds its %s",
    async (which) => {
      await start();
      const approval = await askApproval();
      const markDenied = deferrals.markDenied.bind(deferrals);
      deferrals.markDenied = async (id, ...rest) => {
        if ((id === approval) === (which === "approval")) {
          throw new Error("the disk is full");
        }
        return markDenied(id, ...rest);
      };
      await expect(remove()).rejects.toThrow("the disk is full");
      deferrals.markDenied = markDenied;

      await expect(remove()).rejects.toMatchObject({ rc: "AI1010" });
      expect(await record()).toBeDefined();

      await deferrals.releaseClaims(new Date(Date.now() + 1000));
      expect(await remove()).toBe(true);
      expect(denied.map((d) => d.deferralId)).toEqual([approval]);
      expect(await waiting()).toEqual([]);
    },
  );

  /**
   * @case The deferral store fails after the record is gone
   * @preconditions A stored continuation whose delete throws
   * @expectedResult The removal still answers true: the conversation is gone, and the settled continuation is left to `deferral.retention`
   */
  test("answers true once the record is gone", async () => {
    await start();
    await askApproval();
    deferrals.remove = async () => {
      throw new Error("the disk is full");
    };

    expect(await remove()).toBe(true);
    expect(await record()).toBeUndefined();
    expect(await waiting()).toEqual([]);
  });

  /**
   * @case The conversation is removed and opened again under the removal
   * @preconditions The first conditional delete loses because the id now holds another record
   * @expectedResult The removal answers false and leaves the new conversation alone
   */
  test("leaves a conversation opened after it was asked", async () => {
    await start();
    llm.script.push({ text: "one" });
    await send("go");
    const real = records.remove.bind(records);
    let raced = false;
    records.remove = async (key, options) => {
      if (!raced) {
        raced = true;
        await real(key);
        await records.create(key, emptyAgentSession(key, "max"));
      }
      return real(key, options);
    };

    expect(await remove()).toBe(false);
    expect((await record())?.turns).toBe(0);
  });
});

describe("a failed turn of a removed session", () => {
  for (const route of [
    "chat-step-retry",
    "chat-route-retry",
    "chat-split-retry",
  ]) {
    /**
     * @case The caller's step, or its whole route, with and without a split, is retried after the conversation was removed
     * @preconditions A turn held inside a tool call that fails after the removal, on a route with a second attempt
     * @expectedResult The second attempt answers without text, calls no model, and does not open the conversation again
     */
    test(`its message does not come back (${route})`, async () => {
      await start();
      llm.script.push(HOLD, FAIL, { text: "again" });
      const reply = send("the old secret", alice, route);
      await until(() => release.length === 1);
      await remove();
      release[0]!();

      expect(await reply).toMatchObject({
        text: "",
        session: { id: "s", status: "idle" },
      });
      expect(llm.calls).toHaveLength(1);
      expect(await record()).toBeUndefined();
    });

    /**
     * @case The same, when somebody else opened a conversation under the id meanwhile
     * @preconditions As above, with bob's turn finished between the removal and the retry
     * @expectedResult Bob's conversation holds one turn and none of the removed text
     */
    test(`its message does not reach the next conversation (${route})`, async () => {
      await start();
      llm.script.push(HOLD, FAIL, { text: "for bob" }, { text: "again" });
      const reply = send("the old secret", alice, route);
      await until(() => release.length === 1);
      await remove();
      const hers = send("hello", bob);
      await until(async () => (await record())?.inbox.length === 1);
      release[0]!();

      expect((await reply).text).toBe("");
      expect((await hers).text).toBe("for bob");
      const now = (await record())!;
      expect(now.turns).toBe(1);
      expect(JSON.stringify(now)).not.toContain("old secret");
    });
  }

  /**
   * @case The route is retried after its stored continuation ran, on the same exchange id, and the conversation was then removed
   * @preconditions A turn that leaves a continuation; a later step of the route held while a post wakes the session and that continuation runs to its end; then the removal, and the later step fails
   * @expectedResult The second attempt answers without text and does not open the conversation again
   */
  test("a continuation that ran meanwhile does not change that", async () => {
    await start();
    llm.script.push(ASK, { text: "asked" }, { text: "woken" }, { text: "no" });
    const reply = send("the old secret", alice, "chat-late-retry");
    await until(() => release.length === 1);
    await until(async () => (await record())?.deferral !== undefined);
    await sessionsOf(t!.ctx).post("s", "max", {
      kind: "message",
      content: "ping",
      by: null,
    });
    await until(() => late === 2);
    await until(async () => !sessionsOf(t!.ctx).isRunning("s"));
    await sleep(20);
    await remove();
    release[0]!();

    expect((await reply).text).toBe("");
    expect(await record()).toBeUndefined();
  });

  /**
   * @case A turn fails and its step is retried, with nothing removed
   * @preconditions A step with two attempts whose first model call fails
   * @expectedResult The second attempt answers, in the same conversation
   */
  test("a retry without a removal still answers", async () => {
    await start();
    llm.script.push(FAIL, { text: "again" });

    expect((await send("go", alice, "chat-step-retry")).text).toBe("again");
    expect((await record())?.turns).toBe(1);
  });
});

describe("the stored continuation", () => {
  const continuations = async (): Promise<unknown[]> =>
    (
      await Promise.all(
        (["waiting", "settled"] as const).map((state) =>
          deferrals.list({ state, limit: 50 }),
        ),
      )
    )
      .flat()
      .filter(({ routeId }) => routeId === "chat");

  /**
   * @case Two removals of one conversation at the same moment
   * @preconditions A stored continuation; the first removal has claimed it and takes 20 ms to mark it denied, in which the second one removes the record
   * @expectedResult One of the two answers that it removed the conversation, and the continuation is deleted
   */
  test("is deleted when two removals overlap", async () => {
    await start();
    await askApproval();
    const markDenied = deferrals.markDenied.bind(deferrals);
    let held = false;
    deferrals.markDenied = async (...args) => {
      if (!held) {
        held = true;
        await sleep(20);
      }
      return markDenied(...args);
    };

    expect((await Promise.all([remove(), remove()])).toSorted()).toEqual([
      false,
      true,
    ]);
    expect(await continuations()).toEqual([]);
  });

  /**
   * @case A message overtakes the revival of the turn before it, and the conversation is removed later
   * @preconditions A continuation that takes 10 ms to be marked resumed, and a session store that takes 40 ms per write, so the revival ends before the new turn's first write
   * @expectedResult Nothing is left of the continuation once the conversation is removed
   */
  test("is deleted when a message overtakes its revival", async () => {
    await start();
    llm.script.push(HOLD, { text: "one" }, { text: "two" }, { text: "three" });
    const first = send("first");
    await until(() => release.length === 1);
    await send("second");
    const markResumed = deferrals.markResumed.bind(deferrals);
    let resuming = false;
    deferrals.markResumed = async (...args) => {
      resuming = true;
      await sleep(10);
      return markResumed(...args);
    };
    release[0]!();
    await first;
    await until(() => resuming);
    const replace = records.replace.bind(records);
    records.replace = async (...args) => {
      await sleep(40);
      return replace(...args);
    };
    await send("third");
    await until(() => !sessionsOf(t!.ctx).isRunning("s"));
    await sleep(80);

    expect(await remove()).toBe(true);
    expect(await continuations()).toEqual([]);
  });

  /**
   * @case The conversation is removed, and opened again by another person, while a turn deletes the continuation it overtook
   * @preconditions The turn of an overtaking message, held as it looks its spent continuation up to delete it
   * @expectedResult The other person's message is answered in a conversation of its own, not queued behind the removed one's turn
   */
  test("does not hold up the next conversation while it is deleted", async () => {
    await start();
    llm.script.push(HOLD, { text: "one" }, { text: "two" }, { text: "three" });
    const first = send("first");
    await until(() => release.length === 1);
    await send("second");
    const markResumed = deferrals.markResumed.bind(deferrals);
    let go: (() => void) | undefined;
    let held: (() => void) | undefined;
    deferrals.markResumed = async (...args) => {
      await new Promise<void>((resolve) => (go = resolve));
      return markResumed(...args);
    };
    release[0]!();
    await first;
    await until(() => go !== undefined);
    const third = send("third");
    const get = deferrals.get.bind(deferrals);
    deferrals.get = async (...args) => {
      if (held === undefined && (await record())?.deferral === undefined) {
        await new Promise<void>((resolve) => (held = resolve));
      }
      return get(...args);
    };
    await until(() => held !== undefined);
    await records.remove("s");
    const other = send("mine", bob);
    await sleep(20);
    held!();
    go!();

    expect((await other).session?.status).not.toBe("queued");
    await third;
    expect((await record())?.owner).toBe("bob");
  });
});

describe("what a crash leaves", () => {
  /**
   * @case A process died after a removal and before it settled everything
   * @preconditions A parked approval and a stored continuation whose record is gone without either being denied
   * @expectedResult With an older conversation still stored, the boot over a durable session store denies and announces the approval and deletes the continuation. Over a store in memory, in an application without those routes, or over a store that holds no session or only newer ones, as after a move to a new file, the boot leaves both waiting
   */
  test("is denied by the next boot", async () => {
    await start();
    const approval = await askApproval();
    await records.remove("s");
    const host = sessionHostOf(t!.ctx);
    const sessions = new AgentSessionStore(records, deferrals);

    await new AgentSessionRuntime(host, sessions).driveBoot();
    const elsewhere = { ...host, hasRoute: () => false };
    await new AgentSessionRuntime(host, sessions, true).driveBoot();
    await sleep(5);
    await records.create("newer", emptyAgentSession("newer", "max"));
    await new AgentSessionRuntime(host, sessions, true).driveBoot();
    await records.create("older", {
      ...emptyAgentSession("older", "max"),
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    await new AgentSessionRuntime(elsewhere, sessions, true).driveBoot();
    expect((await waiting()).sort()).toEqual(["chat", "park"]);

    await new AgentSessionRuntime(host, sessions, true).driveBoot();
    expect(await waiting()).toEqual([]);
    expect(denied.map((d) => d.deferralId)).toEqual([approval]);
    const settled = await deferrals.list({ state: "settled", limit: 50 });
    expect(settled.map((d) => d.routeId)).toEqual(["park"]);
  });

  /**
   * @case A boot over a durable store with a conversation that is alive
   * @preconditions A parked approval and a stored continuation, both named by their record
   * @expectedResult Both keep waiting
   */
  test("does not touch a live conversation", async () => {
    await start();
    await askApproval();
    const sessions = new AgentSessionStore(records, deferrals);

    await new AgentSessionRuntime(
      sessionHostOf(t!.ctx),
      sessions,
      true,
    ).driveBoot();

    expect((await waiting()).sort()).toEqual(["chat", "park"]);
    expect(denied).toEqual([]);
  });
});

describe("a removed session on disk", () => {
  /**
   * @case The text of a removed conversation is searched for in the files
   * @preconditions Sessions and deferrals on SQLite files, one turn whose message carries a marker and that left a continuation; the marker is on disk before the removal
   * @expectedResult No file of either store holds the marker after the removal, with the application still running
   */
  test("leaves no text of it in either file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rc-session-removal-"));
    const holders = async (): Promise<string[]> => {
      const found: string[] = [];
      for (const file of await readdir(dir)) {
        if ((await readFile(join(dir, file))).includes("marker-7f3a")) {
          found.push(file);
        }
      }
      return found;
    };
    try {
      await start({
        deferral: { store: { path: join(dir, "d.db") }, secret: SECRET },
        sessions: { store: { path: join(dir, "s.db") } },
      });
      llm.script.push(ASK, { text: "asked" });
      await send("marker-7f3a");
      const sessions = sessionsOf(t!.ctx);
      await until(
        async () =>
          (await sessions.store.load("s"))?.background[0]?.deferralId !==
          undefined,
      );
      expect((await holders()).length).toBeGreaterThan(0);

      expect(await sessions.remove("s")).toBe(true);

      expect(await holders()).toEqual([]);
    } finally {
      await t!.stop();
      t = undefined;
      await rm(dir, { recursive: true, force: true });
    }
  });
});
