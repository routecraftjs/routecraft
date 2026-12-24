import type { LogBindings, LogLevel } from "../logger.ts";
import { serializeError } from "./log-error.ts";
import type { Redaction } from "./log-redaction.ts";

/** The name a redaction path gives the message, whatever key it is under. */
const MESSAGE = "msg";

/** The parts of a line that differ between the printed and the stored one. */
export interface LineShape {
  /** The keys {@link head} writes. */
  readonly headKeys: readonly string[];
  /** The start of a line, up to its first binding: an open JSON object. */
  readonly head: (level: LogLevel) => string;
  readonly messageKey: string;
  readonly redaction: Redaction;
  /**
   * Fail on a field that cannot be read, such as a getter that throws,
   * instead of printing `[Unreadable]` for it.
   */
  readonly strict: boolean;
}

/**
 * How a logger writes a line: one JSON object with the head, then what is
 * bound, then the line's own fields, then the message. A key given twice is
 * written once, with the later value. A value JSON has no word for is
 * written as near as it goes: a cycle as `[Circular]`, a bigint as its
 * digits.
 *
 * @internal
 */
export class LineFormat {
  readonly #shape: LineShape;
  /** What is bound, already written: a change to it later is not printed. */
  readonly #bound: string;
  readonly #boundKeys: readonly string[];

  constructor(shape: LineShape, bound = "", boundKeys: readonly string[] = []) {
    this.#shape = shape;
    this.#bound = bound;
    this.#boundKeys = boundKeys;
  }

  /** The same line with `bindings` on it. */
  bind(bindings: LogBindings): LineFormat {
    let text = this.#bound;
    let repeated = false;
    const keys = [...this.#boundKeys];
    for (const key in bindings) {
      // A `level` bound here would take the place of every line's own.
      if (key === "level") continue;
      if (this.#boundKeys.includes(key)) repeated = true;
      else keys.push(key);
      text += this.#field(bindings, key);
    }
    return new LineFormat(
      this.#shape,
      repeated ? `,${once(`{${text.slice(1)}}`).slice(1, -1)}` : text,
      keys,
    );
  }

  /** What is bound, as a reader of the line finds it. */
  bindings(): Record<string, unknown> {
    return JSON.parse(`{${this.#bound.slice(1)}}`) as Record<string, unknown>;
  }

  /**
   * One line, ending in a line break. Takes what a level of the logger
   * takes, and an error where the fields go, as callers without types do.
   *
   * @throws When a field cannot be read and the shape is strict
   */
  line(level: LogLevel, first: unknown, second?: unknown): string {
    const { head, headKeys, messageKey, redaction } = this.#shape;
    let fields: LogBindings | undefined;
    let message = second;
    if (first instanceof Error) fields = { err: first };
    else if (first !== null && typeof first === "object") {
      fields = first as LogBindings;
    } else message = first ?? second;

    let text = head(level) + this.#bound;
    let repeated = false;
    if (fields !== undefined) {
      for (const key in fields) {
        repeated ||=
          this.#boundKeys.includes(key) ||
          headKeys.includes(key) ||
          key === messageKey;
        text += this.#field(fields, key);
      }
      if (message === undefined) message = this.#messageOf(fields);
    }
    const said = json(redaction.apply(MESSAGE, message));
    if (said !== undefined) text += `,${JSON.stringify(messageKey)}:${said}`;
    return `${repeated ? once(`${text}}`) : `${text}}`}\n`;
  }

  /** The message of a line that has none: its error's, unless a field says it. */
  #messageOf(fields: LogBindings): unknown {
    try {
      if (fields[MESSAGE] !== undefined) return undefined;
      return (fields["err"] as { message?: unknown } | undefined)?.message;
    } catch (error) {
      if (this.#shape.strict) throw error;
      return undefined;
    }
  }

  #field(fields: LogBindings, key: string): string {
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
    return written === undefined ? "" : `,${JSON.stringify(key)}:${written}`;
  }
}

const UNREADABLE = '"[Unreadable]"';

/** The JSON object with each key once: the last one given, as a parser reads it. */
function once(object: string): string {
  return JSON.stringify(JSON.parse(object));
}

/** JSON for any value; undefined for one that has none, such as a function. */
function json(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    try {
      return lenientJson(value, [], { left: MAX_VALUES });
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
 * @param within - The objects this value is inside of
 * @param budget - How many more values may be written
 */
function lenientJson(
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
    const printed: unknown = toJSON.call(value, "");
    if (printed !== value) return lenientJson(printed, inside, budget);
  }
  const read = (key: string | number): string | undefined => {
    try {
      const part = (value as Record<string | number, unknown>)[key];
      return lenientJson(part, inside, budget);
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
