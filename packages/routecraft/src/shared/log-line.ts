import type { LogBindings, LogLevel } from "../logger.ts";
import { serializeError } from "./log-error.ts";
import type { Redaction } from "./log-redaction.ts";

/** The name a redaction path gives the message, whatever key it is under. */
const MESSAGE = "msg";

/** The parts of a line that differ between the printed and the stored one. */
export interface LineShape {
  readonly levelKey: string;
  readonly timeKey: string;
  /** The time of a line logged now, as JSON. */
  readonly now: () => string;
  readonly messageKey: string;
  readonly redaction: Redaction;
  /**
   * Fail on a field that cannot be read, such as a getter that throws,
   * instead of printing `[Unreadable]` for it.
   */
  readonly strict: boolean;
}

/** What is bound to every line, key by key, each part as `,"key":value`. */
interface Bound {
  readonly keys: readonly string[];
  readonly parts: readonly string[];
  /** The parts, joined. */
  readonly text: string;
  /** Whether one of the keys is one that every line has. */
  readonly clashes: boolean;
}

const NOTHING: Bound = { keys: [], parts: [], text: "", clashes: false };

/**
 * How a logger writes a line: one JSON object with its level and time, then
 * what is bound, then the line's own fields, then the message. A key given
 * twice is written once, with the later value. A value JSON has no word for
 * is written as near as it goes: a cycle as `[Circular]`, a bigint as its
 * digits.
 *
 * @internal
 */
export class LineFormat {
  readonly #shape: LineShape;
  /** Written when it is bound: a change to a value later is not printed. */
  readonly #bound: Bound;

  constructor(shape: LineShape, bound: Bound = NOTHING) {
    this.#shape = shape;
    this.#bound = bound;
  }

  /** The same line with `bindings` on it. */
  bind(bindings: LogBindings): LineFormat {
    const { levelKey, timeKey, messageKey } = this.#shape;
    const keys = this.#bound.keys.slice();
    const parts = this.#bound.parts.slice();
    let { text, clashes } = this.#bound;
    let repeated = false;
    for (const key in bindings) {
      // Bound, it would take the place of every line's own.
      if (key === levelKey) continue;
      const part = this.#part(bindings, key);
      if (part === "") continue;
      if (key === timeKey || key === messageKey) clashes = true;
      const at = keys.indexOf(key);
      if (at < 0) {
        keys.push(key);
        parts.push(part);
        text += part;
      } else {
        parts[at] = part;
        repeated = true;
      }
    }
    if (repeated) text = parts.join("");
    return new LineFormat(this.#shape, { keys, parts, text, clashes });
  }

  /** What is bound, as a reader of the line finds it. */
  bindings(): Record<string, unknown> {
    return JSON.parse(`{${this.#bound.text.slice(1)}}`) as Record<
      string,
      unknown
    >;
  }

  /**
   * One line, ending in a line break. Takes what a level of the logger
   * takes, and an error where the fields go, as callers without types do.
   *
   * @param time - The line's time as it is written, now by default
   * @throws When a field cannot be read and the shape is strict
   */
  line(
    level: LogLevel,
    first: unknown,
    second?: unknown,
    time: string = this.#shape.now(),
  ): string {
    let fields: LogBindings = {};
    let message = second;
    if (first instanceof Error) fields = { err: first };
    else if (first !== null && typeof first === "object") {
      fields = first as LogBindings;
    } else message = first ?? second;
    message ??= this.#messageOf(fields);

    if (this.#bound.clashes)
      return this.#lineOnce(level, fields, message, time);
    let own = "";
    for (const key in fields) {
      if (this.#has(key)) return this.#lineOnce(level, fields, message, time);
      own += this.#part(fields, key);
    }
    const { levelKey, timeKey } = this.#shape;
    return `{"${levelKey}":"${level}","${timeKey}":${time}${this.#bound.text}${own}${this.#message(message)}}\n`;
  }

  #has(key: string): boolean {
    const { levelKey, timeKey, messageKey } = this.#shape;
    return (
      key === levelKey ||
      key === timeKey ||
      key === messageKey ||
      this.#bound.keys.includes(key)
    );
  }

  /** The line, when a key is given more than once: the last one stands. */
  #lineOnce(
    level: LogLevel,
    fields: LogBindings,
    message: unknown,
    time: string,
  ): string {
    const { levelKey, timeKey, messageKey } = this.#shape;
    const parts = new Map([
      [levelKey, `,"${levelKey}":"${level}"`],
      [timeKey, `,"${timeKey}":${time}`],
    ]);
    const put = (key: string, part: string): void => {
      if (part !== "") parts.set(key, part);
    };
    this.#bound.keys.forEach((key, at) => put(key, this.#bound.parts[at]!));
    for (const key in fields) put(key, this.#part(fields, key));
    put(messageKey, this.#message(message));
    return `{${[...parts.values()].join("").slice(1)}}\n`;
  }

  #message(message: unknown): string {
    const { messageKey, redaction } = this.#shape;
    const written = json(redaction.apply(MESSAGE, message));
    return written === undefined ? "" : `,"${messageKey}":${written}`;
  }

  /** The message of a line that has none: its error's, unless a field says it. */
  #messageOf(fields: LogBindings): unknown {
    try {
      if (fields[this.#shape.messageKey] !== undefined) return undefined;
      return (fields["err"] as { message?: unknown } | undefined)?.message;
    } catch (error) {
      if (this.#shape.strict) throw error;
      return undefined;
    }
  }

  /** One field as `,"key":value`, or nothing when it has no value. */
  #part(fields: LogBindings, key: string): string {
    let written: string | undefined;
    try {
      if (!Object.hasOwn(fields, key)) return "";
      const value = fields[key];
      if (value === undefined) return "";
      written = json(
        this.#shape.redaction.apply(
          key,
          key === "err" ? serializeError(value) : value,
        ),
      );
    } catch (error) {
      if (this.#shape.strict) throw error;
      written = UNREADABLE;
    }
    return written === undefined ? "" : `,${quoted(key)}:${written}`;
  }
}

const UNREADABLE = '"[Unreadable]"';

// eslint-disable-next-line no-control-regex -- control characters are what it looks for
const NEEDS_ESCAPE = /["\\\u0000-\u001f\ud800-\udfff]/;

/** A string as JSON. Most need no escape, and then this is the fast way. */
function quoted(text: string): string {
  return text.length > 100 || NEEDS_ESCAPE.test(text)
    ? JSON.stringify(text)
    : `"${text}"`;
}

/** JSON for any value; undefined for one that has none, such as a function. */
function json(value: unknown): string | undefined {
  if (typeof value === "string") return quoted(value);
  try {
    return JSON.stringify(value);
  } catch {
    try {
      return lenientJson("", value, [], { left: MAX_VALUES });
    } catch {
      return UNREADABLE;
    }
  }
}

/**
 * How far {@link lenientJson} goes. A live object that holds a cycle, such
 * as a socket, reaches the rest of the process within a few steps.
 */
const MAX_DEPTH = 5;
const MAX_VALUES = 10_000;

/**
 * What `JSON.stringify` writes, for a value it refuses: a cycle, a bigint,
 * or a part that throws when it is read.
 *
 * @param key - Where the value stands, for its `toJSON`
 * @param within - The objects this value is inside of
 * @param budget - How many more values may be written
 */
function lenientJson(
  key: string,
  value: unknown,
  within: readonly unknown[],
  budget: { left: number },
): string | undefined {
  if (budget.left <= 0) return '"[Truncated]"';
  budget.left -= 1;
  if (typeof value === "bigint") return String(value);
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (within.includes(value)) return '"[Circular]"';
  if (within.length >= MAX_DEPTH) {
    return Array.isArray(value) ? '"[Array]"' : '"[Object]"';
  }
  const inside = [...within, value];
  const { toJSON } = value as { toJSON?: unknown };
  if (typeof toJSON === "function") {
    const printed: unknown = toJSON.call(value, key);
    if (printed !== value) return lenientJson(key, printed, inside, budget);
  }
  const read = (key: string | number): string | undefined => {
    try {
      const part = (value as Record<string | number, unknown>)[key];
      return lenientJson(String(key), part, inside, budget);
    } catch {
      return UNREADABLE;
    }
  };
  if (Array.isArray(value)) {
    const items: string[] = [];
    for (let at = 0; at < value.length && budget.left > 0; at++) {
      items.push(read(at) ?? "null");
    }
    if (items.length < value.length) items.push('"[Truncated]"');
    return `[${items.join(",")}]`;
  }
  const entries: string[] = [];
  for (const key of Object.keys(value)) {
    const written = read(key);
    if (written !== undefined)
      entries.push(`${JSON.stringify(key)}:${written}`);
    if (budget.left <= 0) break;
  }
  return `{${entries.join(",")}}`;
}
