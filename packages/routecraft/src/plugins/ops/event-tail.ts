/**
 * The event tail behind `GET /ops/events`: one replay ring over the context
 * event bus, read by every open tail.
 *
 * The bus emits on the route's own stack, so nothing here may wait on a
 * reader. Each event is rendered once, into a bounded ring, and every
 * reader walks the ring at its own pace from its own position. A reader
 * that falls behind loses the oldest frames to eviction and is told how
 * many with an `ops:events:dropped` frame, never a silent gap.
 *
 * The same ring is what a reconnecting reader resumes from: every frame's
 * SSE id is `<contextId>:<seq>`, and a reader that names the last id it saw
 * is replayed what came after it, then goes live. The ring is armed by the
 * first reader and dropped a while after the last one leaves, so an app
 * nobody is tailing renders nothing and holds nothing.
 */

import { routeTags } from "../../kernel/hooks.ts";
import type { PluginContext, PluginRoutes } from "../../kernel/plugin.ts";
import { safeStringify } from "../../shared/safe-json.ts";
import type { EventName, EventPayload } from "../../types.ts";
import { SITE_TAG } from "../../adapters/site/tag.ts";
import type { SseEvent } from "../http/sse.ts";
import { OPS_TAG } from "./tag.ts";

/** How many frames the ring holds. */
const RING_FRAMES = 2048;

/**
 * How many UTF-16 code units of rendered frames the ring holds.
 *
 * The count bound alone bounds nothing about size: an event carrying a large
 * error or body renders to a large frame. Code units rather than encoded
 * bytes, because an exact count would mean encoding every event on the
 * bus's hot path to bound a buffer; the two agree for ASCII.
 */
const RING_BYTES = 4 * 1024 * 1024;

/**
 * How long the ring outlives its last reader.
 *
 * Long enough that a reader whose connection dropped, or whose credential
 * was renewed, reconnects into a ring that still holds what it missed.
 */
const RING_IDLE_MS = 15 * 60_000;

/**
 * How long a reader stays silent before putting a comment on the wire, so a
 * proxy between the operator and the process does not reap a quiet tail.
 */
const HEARTBEAT_MS = 30_000;

/**
 * The reconnection delay every tail opens with. A tail closes on purpose
 * when its credential expires, and a client that reconnects at once picks
 * up from its last id without a gap anyone sees.
 */
const RETRY_FRAME = "retry: 500\n\n";

/** The SSE comment a quiet tail sends. */
const HEARTBEAT_FRAME = ": keep-alive\n\n";

/** How many exchange ids the ring remembers the route of. */
const EXCHANGES_HELD = 10_000;

/** One event, rendered once for every reader. */
interface Frame {
  readonly seq: number;
  readonly name: string;
  readonly ts: string;
  readonly data: string;
  /** The route the event belongs to, when it names one or its exchange's. */
  readonly routeId: string | undefined;
  /** The route is tagged `ops` or `site`. */
  readonly quiet: boolean;
}

/** What one tail asked for. */
export interface EventTailRequest {
  /**
   * The SSE id of the last frame the caller saw, from `Last-Event-ID` or
   * `?lastEventId=`. An id that does not parse is treated as absent.
   */
  readonly lastEventId?: string | undefined;
  /**
   * Route ids to keep. Empty keeps every route not tagged `ops` or `site`;
   * naming one keeps only the named, tagged or not.
   */
  readonly routes: readonly string[];
}

/** The tail every `GET /ops/events` reads. */
export interface EventTail {
  /** Open a reader. Its iterator ends when the context stops or the tail closes. */
  open(request: EventTailRequest): AsyncIterable<SseEvent | string>;
  /** End every reader and drop the ring. */
  close(): void;
}

/** What the tail needs from the plugin that owns it. */
export interface EventTailHost {
  observe: PluginContext["observe"];
  readonly routes: Pick<PluginRoutes, "get">;
}

/**
 * Subscribe the tail to the bus.
 *
 * The subscription is permanent, because it is also how the tail knows the
 * context's id and its latest `seq` before any reader arrives: a reader
 * resuming into a ring that was not armed must still be told how much it
 * missed. Until a reader arms the ring, that is all an event costs.
 *
 * @internal
 */
export function createEventTail(host: EventTailHost): EventTail {
  let contextId: string | undefined;
  let latestSeq = 0;
  let armed = false;
  let closed = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  const frames: Frame[] = [];
  /** The absolute position of `frames[0]`. Positions never repeat. */
  let base = 0;
  let bytes = 0;
  const readers = new Set<Reader>();
  const exchangeRoutes = new Map<string, string>();
  const quietRoutes = new Map<string, boolean>();

  const isQuiet = (routeId: string): boolean => {
    let quiet = quietRoutes.get(routeId);
    if (quiet === undefined) {
      const definition = host.routes.get(routeId)?.definition;
      quiet =
        definition !== undefined &&
        routeTags(definition).some(
          (tag) => tag === OPS_TAG || tag === SITE_TAG,
        );
      quietRoutes.set(routeId, quiet);
    }
    return quiet;
  };

  /**
   * The route an event belongs to. Some events carry the exchange id alone,
   * so the route is remembered from the exchange's earlier events.
   */
  const routeOf = (details: unknown): string | undefined => {
    if (typeof details !== "object" || details === null) return undefined;
    const { routeId, exchangeId } = details as Record<string, unknown>;
    if (typeof routeId === "string") {
      if (typeof exchangeId === "string" && !exchangeRoutes.has(exchangeId)) {
        exchangeRoutes.set(exchangeId, routeId);
        if (exchangeRoutes.size > EXCHANGES_HELD) {
          const oldest = exchangeRoutes.keys().next().value;
          if (oldest !== undefined) exchangeRoutes.delete(oldest);
        }
      }
      return routeId;
    }
    return typeof exchangeId === "string"
      ? exchangeRoutes.get(exchangeId)
      : undefined;
  };

  const evictOldest = (): void => {
    const frame = frames.shift()!;
    bytes -= frame.data.length;
    for (const reader of readers) {
      if (reader.position !== base) continue;
      if (reader.keeps(frame)) reader.dropped++;
      reader.position++;
    }
    base++;
  };

  const push = (payload: EventPayload<EventName>): void => {
    contextId = payload.contextId;
    latestSeq = Math.max(latestSeq, payload.seq);
    if (!armed) return;
    const routeId = routeOf(payload.details);
    const frame: Frame = {
      seq: payload.seq,
      name: payload._event,
      ts: payload.ts,
      // Rendered now rather than held by reference: a payload may carry a
      // mutable body, and a reference held until a reader catches up would
      // report a value that never existed when the event was emitted.
      // `_snapshot` goes, because it exists so a surface not asked to
      // capture payloads does not, and a tail is not that asking.
      data: safeStringify(
        {
          event: payload._event,
          seq: payload.seq,
          ts: payload.ts,
          contextId: payload.contextId,
          details: payload.details,
        },
        { dropSnapshot: true },
      ),
      routeId,
      quiet: routeId !== undefined && isQuiet(routeId),
    };
    // An oversized frame still goes on: evicting everything and then
    // refusing it would leave the readers nothing. The next push evicts it.
    while (
      frames.length > 0 &&
      (frames.length >= RING_FRAMES || bytes + frame.data.length > RING_BYTES)
    ) {
      evictOldest();
    }
    frames.push(frame);
    bytes += frame.data.length;
    for (const reader of readers) reader.wake();
  };

  host.observe("*", push);

  const disarm = (): void => {
    armed = false;
    base += frames.length;
    frames.length = 0;
    bytes = 0;
    exchangeRoutes.clear();
    quietRoutes.clear();
  };

  const release = (reader: Reader): void => {
    readers.delete(reader);
    if (readers.size > 0 || closed) return;
    idleTimer = setTimeout(disarm, RING_IDLE_MS);
    idleTimer.unref?.();
  };

  const oldestAvailable = (): { oldestAvailable?: string } =>
    frames.length > 0 ? { oldestAvailable: frames[0]!.ts } : {};

  /**
   * Where a resuming reader starts, and what it is told first. A reader
   * that names an id the ring holds misses nothing. One that names an
   * older id, or one from before a restart, is told so, then replayed
   * whatever the ring holds.
   */
  const resume = (reader: Reader, lastEventId: string | undefined): void => {
    reader.position = base + frames.length;
    const last = parseEventId(lastEventId);
    if (last === undefined || contextId === undefined) return;
    if (last.contextId !== contextId) {
      reader.prelude.push(
        dropped({ reason: "restarted", ...oldestAvailable() }),
      );
      reader.position = base;
      return;
    }
    // Searched rather than computed: an event a handler emits while
    // another is being delivered reaches the ring first, so seq order and
    // ring order can differ.
    const index = frames.findLastIndex((frame) => frame.seq === last.seq);
    if (index !== -1) {
      reader.position = base + index + 1;
      return;
    }
    if (last.seq >= latestSeq) return;
    const resumesAt = frames[0]?.seq ?? latestSeq + 1;
    const count = resumesAt - last.seq - 1;
    if (count > 0) {
      reader.prelude.push(
        dropped({ reason: "evicted", count, ...oldestAvailable() }),
      );
    }
    reader.position = base;
  };

  /** One open tail, walking the ring from its own position. */
  class Reader implements AsyncIterator<SseEvent | string> {
    position = 0;
    dropped = 0;
    readonly prelude: Array<SseEvent | string> = [RETRY_FRAME];
    private readonly filter: ReadonlySet<string> | undefined;
    private done = false;
    private ending = false;
    private wakeUp: (() => void) | undefined;

    constructor(routes: readonly string[]) {
      this.filter = routes.length > 0 ? new Set(routes) : undefined;
    }

    keeps(frame: Frame): boolean {
      if (frame.name === "context:stopping") return true;
      if (this.filter !== undefined) {
        return frame.routeId !== undefined && this.filter.has(frame.routeId);
      }
      return !frame.quiet;
    }

    wake(): void {
      this.wakeUp?.();
    }

    async next(): Promise<IteratorResult<SseEvent | string>> {
      while (!this.done && !closed) {
        const first = this.prelude.shift();
        if (first !== undefined) return { done: false, value: first };
        if (this.dropped > 0) {
          const count = this.dropped;
          this.dropped = 0;
          return {
            done: false,
            value: dropped({ reason: "evicted", count, ...oldestAvailable() }),
          };
        }
        while (this.position < base + frames.length) {
          const frame = frames[this.position - base]!;
          this.position++;
          if (!this.keeps(frame)) continue;
          // `context:stopping` is delivered, then the tail closes behind
          // it: a graceful stop would otherwise wait out the whole drain
          // window on a stream that ends the moment it is asked to.
          if (frame.name === "context:stopping") this.ending = true;
          return {
            done: false,
            value: {
              event: frame.name,
              id: `${contextId}:${frame.seq}`,
              data: frame.data,
            },
          };
        }
        if (this.ending) break;
        if (await this.idle()) {
          return { done: false, value: HEARTBEAT_FRAME };
        }
      }
      this.finish();
      return { done: true, value: undefined };
    }

    /**
     * Resolves the pending `next()` too: an iterator's `return()` is how
     * the http door ends a stream, and a `next()` left waiting on the bus
     * would hold the reader until the next event.
     */
    async return(): Promise<IteratorResult<SseEvent | string>> {
      this.finish();
      this.wake();
      return { done: true, value: undefined };
    }

    /** Wait for a frame; true when the heartbeat came first. */
    private async idle(): Promise<boolean> {
      let beat = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await new Promise<void>((resolve) => {
        this.wakeUp = resolve;
        timer = setTimeout(() => {
          beat = true;
          resolve();
        }, HEARTBEAT_MS);
      });
      clearTimeout(timer);
      this.wakeUp = undefined;
      return beat && !this.done && this.position >= base + frames.length;
    }

    private finish(): void {
      if (this.done) return;
      this.done = true;
      release(this);
    }
  }

  return {
    open(request) {
      if (closed) return emptyTail();
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      idleTimer = undefined;
      armed = true;
      const reader = new Reader(request.routes);
      resume(reader, request.lastEventId);
      readers.add(reader);
      return { [Symbol.asyncIterator]: () => reader };
    },

    close() {
      closed = true;
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      for (const reader of readers) reader.wake();
      readers.clear();
      disarm();
    },
  };
}

/** `<contextId>:<seq>`, or undefined when it does not parse. */
function parseEventId(
  id: string | undefined,
): { contextId: string; seq: number } | undefined {
  if (id === undefined) return undefined;
  const colon = id.lastIndexOf(":");
  if (colon <= 0) return undefined;
  const digits = id.slice(colon + 1);
  if (!/^\d{1,15}$/.test(digits)) return undefined;
  return { contextId: id.slice(0, colon), seq: Number(digits) };
}

function dropped(data: {
  reason: "evicted" | "restarted";
  count?: number;
  oldestAvailable?: string;
}): SseEvent {
  return { event: "ops:events:dropped", data };
}

function emptyTail(): AsyncIterable<SseEvent | string> {
  return {
    [Symbol.asyncIterator]: () => ({
      next: async () => ({ done: true, value: undefined }),
    }),
  };
}
