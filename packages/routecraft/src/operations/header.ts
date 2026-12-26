import { IDENTITY, type Identity } from "../kernel/continuation/identity.ts";
import type { Adapter, Step, StepOutcome } from "../types.ts";
import {
  type Exchange,
  type ExchangeHeaders,
  OperationType,
  type HeaderValue,
  type HeaderLiteral,
  DefaultExchange,
} from "../exchange.ts";
import { rcError } from "../error.ts";
import { misplacedOutcome } from "../kernel/misplaced-outcome.ts";
import { isOutcome } from "../kernel/outcome.ts";
import { engineOwnedHeaderSuggestion } from "../engine-headers.ts";

/**
 * Function that returns the value for a header. Can be async. Use with `.header(key, valueOrFn)`.
 *
 * @template T - Body type of the exchange
 */
export type CallableHeaderSetter<T = unknown> = (
  exchange: Exchange<T>,
) => Promise<HeaderValue> | HeaderValue;

/**
 * Header setter adapter: sets or overrides one exchange header. Body is unchanged.
 * Used by the builder's `.header(key, valueOrFn)`.
 *
 * @template T - Body type
 */
export interface HeaderSetter<T = unknown> extends Adapter {
  /** Header key to set (e.g. `x-request-id`, `routecraft.custom`) */
  key: string;
  /** Computes the header value from the exchange (or static value via wrapper) */
  set: CallableHeaderSetter<T>;
}

/**
 * Step that sets or overrides a single header on the exchange. Body type is unchanged.
 */
export class HeaderStep<T = unknown> implements Step<HeaderSetter<T>> {
  operation: OperationType = OperationType.HEADER;
  adapter: HeaderSetter<T>;
  readonly #value: CallableHeaderSetter<T> | HeaderLiteral;

  constructor(
    key: string,
    setterOrValue: CallableHeaderSetter<T> | HeaderLiteral,
  ) {
    refuseEngineOwned(key);

    const set: CallableHeaderSetter<T> =
      typeof setterOrValue === "function"
        ? (setterOrValue as CallableHeaderSetter<T>)
        : () => setterOrValue;

    this.adapter = { key, set };
    this.#value = setterOrValue;
  }

  /** @internal */
  [IDENTITY](): Identity {
    return {
      kind: "routecraft.header",
      options: { key: this.adapter.key, value: this.#value },
    };
  }

  async execute(exchange: Exchange<T>): Promise<StepOutcome> {
    const value = await Promise.resolve(this.adapter.set(exchange));
    if (isOutcome(value)) throw misplacedOutcome("The header step", value);
    const next = DefaultExchange.rewrap<T>(exchange, {
      headers: { ...exchange.headers, [this.adapter.key]: value },
    });
    return { kind: "continue", exchange: next };
  }
}

/** Step that sets several fixed headers at once: `.header(headers)`. */
export class HeadersStep implements Step<Adapter> {
  operation: OperationType = OperationType.HEADER;
  readonly adapter: Adapter;
  readonly #headers: ExchangeHeaders;

  constructor(headers: ExchangeHeaders) {
    Object.keys(headers).forEach(refuseEngineOwned);
    this.#headers = { ...headers };
    this.adapter = {};
  }

  /** @internal */
  [IDENTITY](): Identity {
    return { kind: "routecraft.headers", options: this.#headers };
  }

  async execute(exchange: Exchange): Promise<StepOutcome> {
    return {
      kind: "continue",
      exchange: DefaultExchange.rewrap(exchange, {
        headers: { ...exchange.headers, ...this.#headers },
      }),
    };
  }
}

function refuseEngineOwned(key: string): void {
  const suggestion = engineOwnedHeaderSuggestion(key);
  if (suggestion === undefined) return;
  throw rcError("RC5003", undefined, {
    message: `.header() cannot set "${key}": this header is framework-owned and maintained by the engine.`,
    suggestion,
  });
}
