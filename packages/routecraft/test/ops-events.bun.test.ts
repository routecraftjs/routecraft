import { afterEach, describe, expect, test } from "bun:test";
import {
  bootServer,
  readUntil,
  readUntilClosed,
  signHs256,
  type TestContext,
} from "@routecraft/testing";
import {
  apiKey,
  craft,
  direct,
  jwt,
  noop,
  opsPlugin,
  type HttpAuth,
  type OpsTiers,
  type Principal,
} from "../src/index.ts";
import { createEventTail } from "../src/plugins/ops/event-tail.ts";

/**
 * `GET /ops/events`: the context event bus tailed as Server-Sent Events.
 *
 * The proving consumer for streaming responses, and a management tier like
 * any other, so the cases that matter are the same two: the tail actually
 * carries what the bus emits, and it is closed to a caller who has not been
 * admitted to the tier that opens it.
 */

const KEYS: Record<string, string[]> = {
  watcher: ["ops:events"],
  reader: ["ops:introspection"],
};

function keyAuth(): HttpAuth {
  return apiKey({
    verify: (key: string): Principal | null => {
      const scopes = KEYS[key];
      if (scopes === undefined) return null;
      return { kind: "custom", scheme: "apiKey", subject: key, scopes };
    },
  });
}

interface Frame {
  event: string;
  id?: string;
  data: unknown;
}

/**
 * Read the next `count` event frames off a live response, keeping only those
 * `keep` accepts. Comments and the opening `retry:` frame carry no event and
 * are skipped.
 */
async function readFrames(
  res: Response,
  count: number,
  options: { timeoutMs?: number; keep?: (frame: Frame) => boolean } = {},
): Promise<Frame[]> {
  const { timeoutMs = 5000, keep = () => true } = options;
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const frames: Frame[] = [];
  let buffer = "";
  const deadline = Date.now() + timeoutMs;
  try {
    while (frames.length < count) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      let expire: ReturnType<typeof setTimeout> | undefined;
      const step = await Promise.race([
        reader.read(),
        new Promise<undefined>((resolve) => {
          expire = setTimeout(() => resolve(undefined), remaining);
        }),
      ]).finally(() => clearTimeout(expire));
      if (step === undefined || step.done) break;
      buffer += decoder.decode(step.value, { stream: true });
      let boundary = buffer.indexOf("\n\n");
      while (boundary !== -1 && frames.length < count) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const event = /^event: (.*)$/m.exec(block)?.[1];
        const id = /^id: (.*)$/m.exec(block)?.[1];
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (event !== undefined && data !== undefined) {
          const frame: Frame = {
            event,
            ...(id !== undefined ? { id } : {}),
            data: JSON.parse(data),
          };
          if (keep(frame)) frames.push(frame);
        }
        boundary = buffer.indexOf("\n\n");
      }
    }
    return frames;
  } finally {
    await reader.cancel();
  }
}

/** The first frame named `wanted`, or undefined when none came in time. */
async function readEvent(
  res: Response,
  wanted: string,
): Promise<Frame | undefined> {
  const [frame] = await readFrames(res, 1, {
    keep: (candidate) => candidate.event === wanted,
  });
  return frame;
}

describe("the ops event tail", () => {
  let t: TestContext | undefined;

  afterEach(async () => {
    if (t) await t.stop();
    t = undefined;
  });

  async function start(options: {
    tiers?: OpsTiers;
    auth?: HttpAuth | false;
  }): Promise<number> {
    const booted = await bootServer((builder) =>
      builder
        .with({
          servers: { default: { port: 0, host: "127.0.0.1" } },
          plugins: [
            opsPlugin({
              ...(options.tiers !== undefined ? { tiers: options.tiers } : {}),
              ...(options.auth !== undefined ? { auth: options.auth } : {}),
            }),
          ],
        })
        .routes([craft().id("worker").from(direct()).to(noop())]),
    );
    t = booted.ctx;
    return booted.port;
  }

  /**
   * @case An unconfigured events tier discloses nothing
   * @preconditions opsPlugin with no tiers at all
   * @expectedResult 404, the same answer every disabled tier gives
   */
  test("answers 404 when the events tier is not configured", async () => {
    const port = await start({});
    const res = await fetch(`http://127.0.0.1:${port}/ops/events`);
    expect(res.status).toBe(404);
    await res.body?.cancel();
  });

  /**
   * @case A scope-gated tail refuses a credential that carries another scope
   * @preconditions events tier gated on "ops:events"; caller holds only "ops:introspection"
   * @expectedResult 403 insufficient_scope naming the scope it lacks
   */
  test("refuses a caller without the events scope", async () => {
    const port = await start({
      auth: keyAuth(),
      tiers: { events: "ops:events" },
    });
    const res = await fetch(`http://127.0.0.1:${port}/ops/events`, {
      headers: { "x-api-key": "reader" },
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      reason: "insufficient_scope",
      scope: "ops:events:read ops:events",
    });
  });

  /**
   * @case An admitted caller receives bus events as SSE frames
   * @preconditions events tier gated on "ops:events"; caller holds it; a route is dispatched while the tail is open
   * @expectedResult text/event-stream with no-cache, and frames naming the bus events with their payloads
   */
  test("streams bus events to an admitted caller", async () => {
    const port = await start({
      auth: keyAuth(),
      tiers: { events: "ops:events" },
    });
    const res = await fetch(`http://127.0.0.1:${port}/ops/events`, {
      headers: { "x-api-key": "watcher" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(
      "text/event-stream; charset=utf-8",
    );
    expect(res.headers.get("cache-control")).toBe("no-cache");

    const wanted = readEvent(res, "context:error");
    t!.ctx.emit("context:error", { error: new Error("watch me") });

    const frame = await wanted;
    expect(frame).toBeDefined();
    const { seq } = frame!.data as { seq: number };
    expect(frame!.id).toBe(`${t!.ctx.contextId}:${seq}`);
    expect(frame!.data).toMatchObject({
      event: "context:error",
      contextId: t!.ctx.contextId,
      details: { error: { message: "watch me" } },
    });
  });

  /**
   * @case An open tier serves the tail without a credential
   * @preconditions events tier is `true`, no auth configured anywhere
   * @expectedResult 200 and an event stream, the documented meaning of an open tier
   */
  test("an open tier needs no credential", async () => {
    const port = await start({ tiers: { events: true } });
    const res = await fetch(`http://127.0.0.1:${port}/ops/events`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(
      "text/event-stream; charset=utf-8",
    );
    await res.body?.cancel();
  });

  /**
   * @case The tail unsubscribes from the bus when the caller goes away
   * @preconditions An open tail, then the client cancels the response
   * @expectedResult Emitting afterwards does not throw and the context stops cleanly, so no subscription is left behind
   */
  test("cancelling the response releases the subscription", async () => {
    const port = await start({ tiers: { events: true } });
    const res = await fetch(`http://127.0.0.1:${port}/ops/events`);
    const reader = res.body!.getReader();
    t!.ctx.emit("context:error", { error: new Error("first") });
    await reader.read();
    await reader.cancel();

    // The generator's finally runs on the server's own timeline; give it a
    // turn before asserting the bus is quiet again.
    await new Promise((resolve) => setTimeout(resolve, 100));
    t!.ctx.emit("context:error", { error: new Error("second") });
  });

  /**
   * @case The event tail closes when the credential that admitted it expires
   * @preconditions events tier gated on a scope; the admitting principal expires one to two seconds out
   * @expectedResult The response body ends on its own, so the most disclosing surface does not serve on lapsed authority
   */
  test("the tail closes when its credential expires", async () => {
    const port = await start({
      auth: apiKey({
        verify: (key: string): Principal | null =>
          key === "watcher"
            ? {
                kind: "custom",
                scheme: "apiKey",
                subject: "watcher",
                scopes: ["ops:events"],
                // Rounded down, it could lapse before the route checks it.
                expiresAt: Math.ceil(Date.now() / 1000) + 1,
              }
            : null,
      }),
      tiers: { events: "ops:events" },
    });

    const res = await fetch(`http://127.0.0.1:${port}/ops/events`, {
      headers: { "x-api-key": "watcher" },
    });
    expect(res.status).toBe(200);

    expect(await readUntilClosed(res)).toBe(true);
  });

  /**
   * @case A credential inside the admitting clock tolerance keeps its tail open
   * @preconditions A validator allowing 60 seconds of skew; a token expiring one second out, carrying the events scope; the tail is read for two and a half seconds
   * @expectedResult The tail is still open after exp has passed, because the stream applies the boundary of the validator that admitted the credential rather than a stricter one
   */
  test("does not close a credential the door admitted within its tolerance", async () => {
    const secret = "ops-events-tolerance-secret-please-change-me";
    const port = await start({
      auth: jwt({
        secret,
        issuer: "https://idp.test",
        audience: "https://api.test",
        clockToleranceSec: 60,
      }),
      tiers: { events: "ops:events" },
    });
    const token = signHs256({
      secret,
      claims: {
        scope: "ops:events",
        exp: Math.floor(Date.now() / 1000) + 1,
      },
    });

    const res = await fetch(`http://127.0.0.1:${port}/ops/events`, {
      headers: { authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(200);
    expect(await readUntilClosed(res, 2500)).toBe(false);
  });

  /**
   * @case A credential already expired but inside the admitting tolerance opens the tail
   * @preconditions A validator allowing 60 seconds of skew; a token that expired five seconds ago, carrying the events scope
   * @expectedResult 200 and the tail stays open: the route's authorize() applies the door's tolerance instead of refusing with 401 expired
   */
  test("opens a tail for a credential the door admitted within its tolerance", async () => {
    const secret = "ops-events-tolerance-secret-please-change-me";
    const port = await start({
      auth: jwt({
        secret,
        issuer: "https://idp.test",
        audience: "https://api.test",
        clockToleranceSec: 60,
      }),
      tiers: { events: "ops:events" },
    });
    const token = signHs256({
      secret,
      claims: {
        scope: "ops:events",
        exp: Math.floor(Date.now() / 1000) - 5,
      },
    });

    const res = await fetch(`http://127.0.0.1:${port}/ops/events`, {
      headers: { authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(200);
    expect(await readUntilClosed(res, 500)).toBe(false);
  });

  /**
   * @case The tail refuses a method it does not serve
   * @preconditions events tier is open; the caller sends POST
   * @expectedResult 405 with Allow: GET, HEAD
   */
  test("refuses a non-GET method", async () => {
    const port = await start({ tiers: { events: true } });
    const res = await fetch(`http://127.0.0.1:${port}/ops/events`, {
      method: "POST",
    });
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("GET, HEAD");
  });
});

describe("the ops event tail over http", () => {
  let t: TestContext | undefined;

  afterEach(async () => {
    if (t) await t.stop();
    t = undefined;
  });

  async function start(): Promise<number> {
    const booted = await bootServer((builder) =>
      builder
        .with({
          servers: { default: { port: 0, host: "127.0.0.1" } },
          plugins: [opsPlugin({ tiers: { events: true } })],
        })
        .routes([
          craft().id("worker").from(direct()).to(noop()),
          craft().id("other").from(direct()).to(noop()),
          craft().id("console").tag("ops").from(direct()).to(noop()),
        ]),
    );
    t = booted.ctx;
    return booted.port;
  }

  function started(routeId: string): void {
    t!.ctx.emit("route:exchange:started", {
      routeId,
      exchangeId: `${routeId}-1`,
      correlationId: `${routeId}-1`,
    } as never);
  }

  /**
   * @case The stream opens with a reconnection delay
   * @preconditions An open events tier
   * @expectedResult The first bytes after the opening comment are `retry: 500`, so a tail closed at credential expiry reconnects at once
   */
  test("opens with retry: 500", async () => {
    const port = await start();
    const res = await fetch(`http://127.0.0.1:${port}/ops/events`);
    expect(await readUntil(res, "retry:")).toContain("retry: 500\n\n");
  });

  /**
   * @case Last-Event-ID resumes after the event it names, and wins over ?lastEventId=
   * @preconditions A first tail reads three route events; a second tail sends Last-Event-ID of the first and ?lastEventId= of the second
   * @expectedResult The second tail replays from the event after the header's id, then the live event
   */
  test("resumes from Last-Event-ID, which wins over the query", async () => {
    const port = await start();
    const first = await fetch(`http://127.0.0.1:${port}/ops/events`);
    const seen = readFrames(first, 3);
    started("worker");
    started("other");
    t!.ctx.emit("context:error", { error: new Error("third") });
    const [a, b, c] = await seen;

    const second = await fetch(
      `http://127.0.0.1:${port}/ops/events?lastEventId=${encodeURIComponent(b!.id!)}`,
      { headers: { "last-event-id": a!.id! } },
    );
    const replayed = readFrames(second, 3);
    t!.ctx.emit("context:error", { error: new Error("live") });
    const frames = await replayed;
    expect(frames.map((frame) => frame.id)).toEqual([
      b!.id,
      c!.id,
      expect.any(String),
    ]);
    expect(frames[2]!.data).toMatchObject({
      details: { error: { message: "live" } },
    });
  });

  /**
   * @case The lastEventId query parameter resumes a tail that sends no header
   * @preconditions A first tail reads two events; a second sends only ?lastEventId= of the first
   * @expectedResult The second tail starts with the second event
   */
  test("resumes from ?lastEventId= without a header", async () => {
    const port = await start();
    const first = await fetch(`http://127.0.0.1:${port}/ops/events`);
    const seen = readFrames(first, 2);
    started("worker");
    started("other");
    const [a, b] = await seen;

    const second = await fetch(
      `http://127.0.0.1:${port}/ops/events?lastEventId=${encodeURIComponent(a!.id!)}`,
    );
    const [replayed] = await readFrames(second, 1);
    expect(replayed!.id).toBe(b!.id);
  });

  /**
   * @case An id from another context reports a restart
   * @preconditions A tail is open; a second tail resumes from an id of a context that no longer runs
   * @expectedResult An ops:events:dropped frame with reason restarted, then the ring replayed
   */
  test("an id from another context reports a restart", async () => {
    const port = await start();
    const first = await fetch(`http://127.0.0.1:${port}/ops/events`);
    const seen = readFrames(first, 1);
    started("worker");
    const [a] = await seen;

    const res = await fetch(`http://127.0.0.1:${port}/ops/events`, {
      headers: { "last-event-id": "gone-context:12" },
    });
    const [notice, replayed] = await readFrames(res, 2);
    expect(notice).toMatchObject({
      event: "ops:events:dropped",
      data: { reason: "restarted", oldestAvailable: expect.any(String) },
    });
    expect(notice!.id).toBeUndefined();
    expect(replayed!.id).toBe(a!.id);
  });

  /**
   * @case Repeated route query parameters keep only the named routes
   * @preconditions A tail with ?route=worker&route=other; a route-less event, an event of an unnamed route, then one of each named route
   * @expectedResult Only the two named routes' events arrive, in order
   */
  test("?route= keeps only the named routes", async () => {
    const port = await start();
    const res = await fetch(
      `http://127.0.0.1:${port}/ops/events?route=worker&route=other`,
    );
    const frames = readFrames(res, 2);
    t!.ctx.emit("context:error", { error: new Error("no route") });
    started("console");
    started("worker");
    started("other");
    expect((await frames).map((frame) => frame.data)).toMatchObject([
      { details: { routeId: "worker" } },
      { details: { routeId: "other" } },
    ]);
  });

  /**
   * @case Routes tagged ops are left out unless named
   * @preconditions Two tails, one unfiltered and one with ?route=console; the ops-tagged route and then a plain route start an exchange
   * @expectedResult The unfiltered tail's first frame is the plain route's; the filtered tail's first is the ops route's
   */
  test("leaves ops-tagged routes out unless ?route= names them", async () => {
    const port = await start();
    const plain = await fetch(`http://127.0.0.1:${port}/ops/events`);
    const named = await fetch(
      `http://127.0.0.1:${port}/ops/events?route=console`,
    );
    const plainFrames = readFrames(plain, 1);
    const namedFrames = readFrames(named, 1);
    started("console");
    started("worker");
    expect((await plainFrames)[0]!.data).toMatchObject({
      details: { routeId: "worker" },
    });
    expect((await namedFrames)[0]!.data).toMatchObject({
      details: { routeId: "console" },
    });
  });
});

describe("the event tail's replay ring", () => {
  type Pushed = {
    ts: string;
    contextId: string;
    seq: number;
    details: unknown;
    _event: string;
  };

  function ring(tags: Record<string, string[]> = {}, idleMs?: number) {
    let handler: ((payload: Pushed) => void) | undefined;
    let seq = 0;
    const tail = createEventTail({
      observe: ((_event: string, h: (payload: Pushed) => void) => {
        handler = h;
        return () => {};
      }) as never,
      routes: {
        get: ((id: string) =>
          tags[id] === undefined
            ? undefined
            : { definition: { discovery: { tags: tags[id] } } }) as never,
      },
      ...(idleMs !== undefined ? { idleMs } : {}),
    });
    const emit = (
      event: string,
      details: unknown = {},
      contextId = "ctx",
    ): number => {
      seq++;
      handler!({ ts: `t${seq}`, contextId, seq, details, _event: event });
      return seq;
    };
    /** Deliver a given seq, as the bus does when a handler emits mid-delivery. */
    const deliver = (at: number): void => {
      seq = Math.max(seq, at);
      handler!({
        ts: `t${at}`,
        contextId: "ctx",
        seq: at,
        details: {},
        _event: "context:error",
      });
    };
    return { tail, emit, deliver };
  }

  type Item = { event?: string; id?: string; data?: unknown } | string;

  async function take(
    iterator: AsyncIterator<unknown>,
    count: number,
  ): Promise<Item[]> {
    const items: Item[] = [];
    while (items.length < count) {
      const step = await iterator.next();
      if (step.done === true) break;
      items.push(step.value as Item);
    }
    return items;
  }

  function open(
    tail: ReturnType<typeof createEventTail>,
    request: { lastEventId?: string; routes?: string[] } = {},
  ): AsyncIterator<unknown> {
    return tail
      .open({ lastEventId: request.lastEventId, routes: request.routes ?? [] })
      [Symbol.asyncIterator]();
  }

  /** Open a reader and read its retry frame, which joins it to the ring. */
  async function join(
    tail: ReturnType<typeof createEventTail>,
    request: { lastEventId?: string; routes?: string[] } = {},
  ): Promise<AsyncIterator<unknown>> {
    const reader = open(tail, request);
    expect((await reader.next()).value).toBe("retry: 500\n\n");
    return reader;
  }

  /**
   * @case A reader that falls behind is told how many frames it lost
   * @preconditions One reader that reads nothing while 2,100 events are emitted, more than the 2,048-frame ring
   * @expectedResult An evicted dropped frame counting the 52 lost events, then the oldest frame still held
   */
  test("a lagging reader gets an evicted count", async () => {
    const { tail, emit } = ring();
    const reader = await join(tail);
    for (let i = 0; i < 2100; i++) emit("context:error");
    const [notice, next] = await take(reader, 2);
    expect(notice).toEqual({
      event: "ops:events:dropped",
      data: { reason: "evicted", count: 52, oldestAvailable: "t53" },
    });
    expect(next).toMatchObject({ id: "ctx:53" });
    await reader.return!();
    tail.close();
  });

  /**
   * @case The ring is bounded by size as well as by count
   * @preconditions One reader that reads nothing while ten frames of a megabyte each are emitted
   * @expectedResult The reader is told it lost frames although ten is far below the count bound
   */
  test("evicts on its byte budget", async () => {
    const { tail, emit } = ring();
    const reader = await join(tail);
    for (let i = 0; i < 10; i++) {
      emit("context:error", { path: "x".repeat(1024 * 1024) });
    }
    const [notice] = await take(reader, 1);
    const { reason, count } = (
      notice as { data: { reason: string; count: number } }
    ).data;
    expect(reason).toBe("evicted");
    expect(count).toBeGreaterThan(0);
    await reader.return!();
    tail.close();
  });

  /**
   * @case A reader resuming from an id older than the ring holds is told the gap
   * @preconditions Five events emitted before any reader armed the ring, then one more with a reader open; a new reader resumes from the second event
   * @expectedResult An evicted dropped frame with no count, since the ring never held the missed events, then the one it did
   */
  test("tells a resume about events the ring never held", async () => {
    const { tail, emit } = ring();
    for (let i = 0; i < 5; i++) emit("context:error");
    const armer = await join(tail);
    const sixth = emit("context:error");
    const reader = open(tail, { lastEventId: "ctx:2" });
    const [, notice, replayed] = await take(reader, 3);
    expect(notice).toEqual({
      event: "ops:events:dropped",
      data: { reason: "evicted", oldestAvailable: "t6" },
    });
    expect(replayed).toMatchObject({ id: `ctx:${sixth}` });
    await reader.return!();
    await armer.return!();
    tail.close();
  });

  /**
   * @case A resume notices a gap the seq numbers alone would hide
   * @preconditions The ring receives seq 4, 6, 5 in that order (6 emitted while 5 was being delivered), then enough events to evict 4 and 6, or 4, 6 and 5; readers resume from 4, 6 and 5
   * @expectedResult From 4 with 5 held: evicted, since 6 is gone although 5 is the next seq. From 6 with 5 evicted: evicted, since 5 came after 6. From 5, the frame evicted last: no notice
   */
  test("tells a resume about a gap in delivery order", async () => {
    const resumeAfter = async (
      evict: number,
      lastEventId: string,
    ): Promise<unknown[]> => {
      const { tail, emit, deliver } = ring();
      const armer = await join(tail);
      deliver(4);
      deliver(6);
      deliver(5);
      for (let i = 0; i < 2045 + evict; i++) emit("context:error");
      const reader = open(tail, { lastEventId });
      const items = await take(reader, 2);
      await reader.return!();
      await armer.return!();
      tail.close();
      return items;
    };
    const dropped = {
      event: "ops:events:dropped",
      data: { reason: "evicted" },
    };
    expect((await resumeAfter(2, "ctx:4"))[1]).toMatchObject(dropped);
    expect((await resumeAfter(3, "ctx:6"))[1]).toMatchObject(dropped);
    expect((await resumeAfter(3, "ctx:5"))[1]).toMatchObject({ id: "ctx:7" });
  });

  /**
   * @case An id that does not parse is treated as absent
   * @preconditions A ring holding two events; a reader resumes from "nonsense"
   * @expectedResult No replay: the first frame after retry is the next live event
   */
  test("ignores a malformed id", async () => {
    const { tail, emit } = ring();
    const armer = await join(tail);
    emit("context:error");
    emit("context:error");
    const reader = await join(tail, { lastEventId: "nonsense" });
    const live = emit("context:error");
    const [first] = await take(reader, 1);
    expect(first).toMatchObject({ id: `ctx:${live}` });
    await reader.return!();
    await armer.return!();
    tail.close();
  });

  /**
   * @case Events that name only an exchange follow their route
   * @preconditions A reader filtered to route "a"; an event naming route "a" and exchange "x", then one naming only exchange "x", then one of route "b"
   * @expectedResult The reader sees both events of exchange "x" and nothing of "b"
   */
  test("attributes exchange-only events to their route", async () => {
    const { tail, emit } = ring();
    const reader = await join(tail, { routes: ["a"] });
    emit("route:exchange:started", { routeId: "a", exchangeId: "x" });
    emit("exchange:dropped", { exchangeId: "x" });
    emit("route:exchange:started", { routeId: "b", exchangeId: "y" });
    emit("context:stopping");
    const items = await take(reader, 10);
    expect(items.map((item) => (item as { event: string }).event)).toEqual([
      "route:exchange:started",
      "exchange:dropped",
      "context:stopping",
    ]);
    tail.close();
  });

  /**
   * @case Site routes are left out like ops routes
   * @preconditions A route tagged "site"; an unfiltered reader; the site route's event, then context:stopping
   * @expectedResult The reader sees only context:stopping, then ends
   */
  test("leaves site-tagged routes out by default", async () => {
    const { tail, emit } = ring({ assets: ["site"] });
    const reader = await join(tail);
    emit("route:exchange:started", { routeId: "assets", exchangeId: "x" });
    emit("context:stopping");
    const items = await take(reader, 10);
    expect(items.map((item) => (item as { event?: string }).event)).toEqual([
      "context:stopping",
    ]);
    tail.close();
  });

  /**
   * @case Ending a reader releases a next() that is waiting on the bus
   * @preconditions A reader parked in next() with nothing to read
   * @expectedResult return() settles the pending next() as done, so the http door's cancel never waits on an event
   */
  test("return() settles a waiting next()", async () => {
    const { tail } = ring();
    const reader = await join(tail);
    const pending = reader.next();
    await reader.return!();
    expect(await pending).toEqual({ done: true, value: undefined });
    tail.close();
  });

  /**
   * @case A tail the door never starts holds nothing
   * @preconditions A reader opened and never read, as on a 503 for a full listener; three events; then a reader resumes from the first
   * @expectedResult The resume finds no ring to replay from: an evicted dropped frame with no oldestAvailable, then live
   */
  test("an unread tail does not arm the ring", async () => {
    const { tail, emit } = ring();
    open(tail);
    const first = emit("context:error");
    emit("context:error");
    emit("context:error");
    const reader = await join(tail, { lastEventId: `ctx:${first}` });
    const live = emit("context:error");
    const [notice, next] = await take(reader, 2);
    expect(notice).toEqual({
      event: "ops:events:dropped",
      data: { reason: "evicted" },
    });
    expect(next).toMatchObject({ id: `ctx:${live}` });
    await reader.return!();
    tail.close();
  });

  /**
   * @case The ring outlives its last reader by the idle window, then drops
   * @preconditions A 20 ms idle window; a reader reads two events and leaves; one reconnects within the window, another after it
   * @expectedResult Within the window the reconnect replays without a gap; after it the reconnect is told it was evicted
   */
  test("drops the ring an idle window after the last reader", async () => {
    const { tail, emit } = ring({}, 20);
    const first = await join(tail);
    const seen = emit("context:error");
    const missed = emit("context:error");
    await take(first, 2);
    await first.return!();

    const soon = await join(tail, { lastEventId: `ctx:${seen}` });
    expect(await take(soon, 1)).toEqual([
      expect.objectContaining({ id: `ctx:${missed}` }),
    ]);
    await soon.return!();

    await new Promise((resolve) => setTimeout(resolve, 60));
    const late = await join(tail, { lastEventId: `ctx:${seen}` });
    const live = emit("context:error");
    const [notice, next] = await take(late, 2);
    expect(notice).toMatchObject({ data: { reason: "evicted" } });
    expect(next).toMatchObject({ id: `ctx:${live}` });
    await late.return!();
    tail.close();
  });

  /**
   * @case An idle drop is judged in delivery order too
   * @preconditions A 20 ms idle window; the ring receives seq 6 then 5 (delivery order differs from seq order); a reader reads 6 and leaves; the window passes with no further event; a reader resumes from 6, another from 5
   * @expectedResult From 6: evicted, since 5 came after it and was dropped with the ring. From 5, the event let go of last: no notice
   */
  test("tells a resume about a gap the idle drop made", async () => {
    const { tail, emit, deliver } = ring({}, 20);
    const first = await join(tail);
    deliver(6);
    deliver(5);
    await take(first, 1);
    await first.return!();
    await new Promise((resolve) => setTimeout(resolve, 60));

    const from6 = await join(tail, { lastEventId: "ctx:6" });
    const [notice] = await take(from6, 1);
    expect(notice).toMatchObject({ data: { reason: "evicted" } });
    await from6.return!();

    await new Promise((resolve) => setTimeout(resolve, 60));
    const from5 = await join(tail, { lastEventId: "ctx:5" });
    const live = emit("context:error");
    expect(await take(from5, 1)).toEqual([
      expect.objectContaining({ id: `ctx:${live}` }),
    ]);
    await from5.return!();
    tail.close();
  });

  /**
   * @case A filtered reader's resume point moves past what it skipped
   * @preconditions A reader filtered to route "a"; an event of "a", then three of "b"
   * @expectedResult After the "a" frame the reader is sent a bare id naming the last "b" event, so a reconnect resumes from there
   */
  test("sends a filtered reader the id of what it skipped", async () => {
    const { tail, emit } = ring();
    const reader = await join(tail, { routes: ["a"] });
    emit("route:exchange:started", { routeId: "a", exchangeId: "x" });
    emit("route:exchange:started", { routeId: "b", exchangeId: "y" });
    emit("route:exchange:started", { routeId: "b", exchangeId: "z" });
    const last = emit("route:exchange:started", {
      routeId: "b",
      exchangeId: "w",
    });
    const [kept, mark] = await take(reader, 2);
    expect(kept).toMatchObject({ event: "route:exchange:started" });
    expect(mark).toBe(`id: ctx:${last}\n\n`);
    await reader.return!();
    tail.close();
  });

  /**
   * @case The ops mount's own sign-ins stay out of the default tail
   * @preconditions A tail whose quiet sources name "http:ops"; auth:success from "http:ops", auth:rejected from "http:ops", auth:success from "http:api"
   * @expectedResult The reader sees the rejection and the other mount's success, not the ops mount's success
   */
  test("leaves the ops mount's auth:success out", async () => {
    let handler: ((payload: unknown) => void) | undefined;
    const tail = createEventTail({
      observe: ((_event: string, h: (payload: unknown) => void) => {
        handler = h;
        return () => {};
      }) as never,
      routes: { get: (() => undefined) as never },
      quietSources: ["http:ops"],
    });
    const reader = await join(tail);
    let seq = 0;
    for (const [event, source] of [
      ["auth:success", "http:ops"],
      ["auth:rejected", "http:ops"],
      ["auth:success", "http:api"],
    ]) {
      seq++;
      handler!({
        ts: `t${seq}`,
        contextId: "ctx",
        seq,
        details: { source },
        _event: event,
      });
    }
    const items = await take(reader, 2);
    expect(items.map((item) => (item as { id: string }).id)).toEqual([
      "ctx:2",
      "ctx:3",
    ]);
    await reader.return!();
    tail.close();
  });

  /**
   * @case Sign-in checks on a route the tail leaves out
   * @preconditions A route tagged "ops"; an auth:success and an auth:rejected that name it
   * @expectedResult The reader sees the refusal and not the success
   */
  test("keeps a refusal on a quiet route", async () => {
    let handler: ((payload: unknown) => void) | undefined;
    const tail = createEventTail({
      observe: ((_event: string, h: (payload: unknown) => void) => {
        handler = h;
        return () => {};
      }) as never,
      routes: {
        get: (() => ({
          definition: { discovery: { tags: ["ops"] } },
        })) as never,
      },
    });
    const reader = await join(tail);
    for (const [seq, event] of ["auth:success", "auth:rejected"].entries()) {
      handler!({
        ts: "t",
        contextId: "ctx",
        seq: seq + 1,
        details: { routeId: "probe" },
        _event: event,
      });
    }
    const items = await take(reader, 1);
    expect((items[0] as { id: string }).id).toBe("ctx:2");
    await reader.return!();
    tail.close();
  });
});
