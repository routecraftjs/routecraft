import { IDENTITY, type Identity } from "../kernel/continuation/identity.ts";
import type { Adapter, Step, StepOutcome } from "../types.ts";
import {
  DefaultExchange,
  HeadersKeys,
  OperationType,
  exchangeTagsOf,
  type Exchange,
} from "../exchange.ts";
import { rcError } from "../error.ts";

/**
 * The names one `.tag()` call adds, trimmed, without repeats.
 *
 * @throws RC2001 when a name is empty
 * @internal
 */
export function tagNames(value: string | readonly string[]): string[] {
  const names: string[] = [];
  for (const raw of typeof value === "string" ? [value] : value) {
    if (typeof raw !== "string" || raw.trim() === "") {
      throw rcError("RC2001", undefined, {
        message: `.tag() value must be a non-empty string.`,
      });
    }
    const name = raw.trim();
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

/** The tags a `.tag()` after `.from()` adds. */
export interface TagAdapter extends Adapter {
  readonly adapterId: "routecraft.operation.tag";
  readonly tags: readonly string[];
}

/**
 * Adds tags to the exchange for every step after it. Tags only accumulate:
 * one already present keeps its place, and nothing removes one.
 */
export class TagStep implements Step<TagAdapter> {
  operation: OperationType = OperationType.TAG;
  readonly adapter: TagAdapter;

  constructor(tags: readonly string[]) {
    this.adapter = {
      adapterId: "routecraft.operation.tag",
      tags: Object.freeze([...tags]),
    };
  }

  /** @internal */
  [IDENTITY](): Identity {
    return { kind: "routecraft.tag", options: { tags: this.adapter.tags } };
  }

  async execute(exchange: Exchange): Promise<StepOutcome> {
    const held = exchangeTagsOf(exchange);
    const added = this.adapter.tags.filter((tag) => !held.includes(tag));
    if (added.length === 0) return { kind: "continue", exchange };
    const next = DefaultExchange.rewrap(exchange, {
      headers: {
        ...exchange.headers,
        [HeadersKeys.TAGS]: Object.freeze([...held, ...added]),
      },
    });
    return { kind: "continue", exchange: next };
  }
}
