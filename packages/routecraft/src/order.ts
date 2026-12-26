/** What an event or a log line is stamped with when it happens. */
export interface Stamp {
  /** The wall clock, as it reads. */
  readonly timestamp: string;
  /**
   * The place in the context's order, as text that sorts that way: the
   * latest time the context has seen, the `seq`, and events before log
   * lines. It stays right when the clock is set back.
   */
  readonly sortKey: string;
}

/**
 * Where an event payload carries its {@link Stamp.sortKey} for the telemetry
 * that stores it. A symbol, so it is no part of the payload's type and is
 * left out wherever the payload is copied as JSON.
 */
export const SORT_KEY: unique symbol = Symbol("routecraft.sort-key");

/** An event payload as the telemetry reads it. */
export interface Sorted {
  readonly [SORT_KEY]?: string;
}

/**
 * Numbers and orders what happens in one context.
 *
 * Which of two things came first is a question for a counter, not for the
 * wall clock, which can be set back and gives many things one millisecond.
 * An event takes the next number and a log line the number of the last event,
 * so a line sorts after the event it followed. The time in the sort key only
 * moves forward; it is there to merge several contexts into one list.
 *
 * @internal
 */
export class ContextOrder {
  #seq = 0;
  /** The clock at the last stamp, and as text. */
  #now = -1;
  #timestamp = "";
  /** The latest time seen, and as text. */
  #latest = 0;
  #at = "";

  /** Take the next event number. */
  nextSeq(): number {
    return ++this.#seq;
  }

  /** Stamp the event that took `seq`. */
  event(seq: number): Stamp {
    return this.#stamp(seq, "e");
  }

  /** Stamp a log line written now. */
  log(): Stamp {
    return this.#stamp(this.#seq, "l");
  }

  #stamp(seq: number, kind: "e" | "l"): Stamp {
    const now = Date.now();
    // Many stamps share a millisecond, and writing the time is their cost.
    if (now !== this.#now) {
      this.#now = now;
      this.#timestamp = new Date(now).toISOString();
      if (now >= this.#latest) {
        this.#latest = now;
        this.#at = this.#timestamp;
      }
    }
    return {
      timestamp: this.#timestamp,
      sortKey: this.#at + seq.toString(36).padStart(8, "0") + kind,
    };
  }
}
