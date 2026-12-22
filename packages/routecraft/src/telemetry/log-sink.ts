import { isSpanContextValid, type SpanContext } from "@opentelemetry/api";
import { pino } from "pino";
import {
  DEFAULT_REDACT,
  LOG_LEVELS,
  serializeError,
  type LogBindings,
  type Logger,
  type LogLevel,
} from "../logger.ts";
import type { Counter } from "./meter.ts";
import type { SqliteLogWriter } from "./sqlite-log-writer.ts";

/** The id of the telemetry plugin, whose own lines are never stored. */
export const TELEMETRY_PLUGIN_ID = "routecraft.telemetry";

/**
 * Keys of the parts of a line that are not bindings. Prefixed so a binding
 * called `level` or `time` stays a binding.
 */
const LINE = {
  level: "@@level",
  timestamp: "@@timestamp",
  body: "@@body",
} as const;

/** The largest line stored, in characters; a longer one is cut down to fit. */
const MAX_LINE_LENGTH = 32_768;
/** The longest message a line that was cut keeps, in characters of its JSON. */
const MAX_BODY_LENGTH = 8_192;
/** The longest value a line that was cut keeps whole, in characters of its JSON. */
const MAX_VALUE_LENGTH = 1_024;

/** One line as the writer buffers it: serialized and redacted, not yet a row. */
export interface BufferedLog {
  readonly line: string;
  readonly traceId?: string;
  readonly spanId?: string;
}

/** One row of the `logs` table. */
export interface LogRow {
  readonly timestamp: string;
  readonly level: LogLevel;
  readonly severityNumber: number;
  readonly body: string;
  readonly attributes: string;
  readonly contextId: string | null;
  readonly routeId: string | null;
  readonly exchangeId: string | null;
  readonly correlationId: string | null;
  readonly traceId: string | null;
  readonly spanId: string | null;
}

/** The OpenTelemetry severity number of each level. */
export const SEVERITY_NUMBERS: Readonly<Record<LogLevel, number>> = {
  trace: 1,
  debug: 5,
  info: 9,
  warn: 13,
  error: 17,
  fatal: 21,
};

/** What the sink asks the running plugin about a line. */
export interface LogSinkHost {
  readonly writer: SqliteLogWriter;
  /** Counts the lines that could not be stored. */
  readonly dropped: Counter;
  isRouteExcluded(routeId: string): boolean;
  isExchangeExcluded(exchangeId: string): boolean;
  /** The span of an exchange that is in flight. */
  spanOf(exchangeId: string): SpanContext | undefined;
}

type SerializerOutput = { line: string };

/** The ways a redaction path can name the message of a printed line. */
const MESSAGE_PATHS = new Set(["msg", '["msg"]', "['msg']", "[`msg`]"]);

/**
 * The serializer behind the sink: a pino logger, so a stored line reads as
 * the printed one does, with the same redaction syntax and error format.
 *
 * @throws When a redaction path is not valid
 */
export function lineSerializer(
  level: LogLevel,
  redact: readonly string[],
): { readonly logger: Logger; readonly output: SerializerOutput } {
  const output: SerializerOutput = { line: "" };
  const paths = new Set([...DEFAULT_REDACT, ...redact]);
  // The message has another key here than in the line these paths are for.
  if (redact.some((path) => MESSAGE_PATHS.has(path))) {
    paths.add(`["${LINE.body}"]`);
  }
  const logger = pino(
    {
      level,
      base: null,
      timestamp: () => `,"${LINE.timestamp}":"${new Date().toISOString()}"`,
      messageKey: LINE.body,
      formatters: { level: (label) => ({ [LINE.level]: label }) },
      serializers: { err: serializeError },
      redact: [...paths],
    },
    {
      write(line: string) {
        output.line = line;
      },
    },
  );
  return { logger, output };
}

function textOf(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** The route a line's bindings name. */
function routeOf(bindings: {
  readonly route?: unknown;
  readonly routeId?: unknown;
}): string | undefined {
  return textOf(bindings.route) ?? textOf(bindings.routeId);
}

/** What a line's bindings say about where it came from. */
interface Scope {
  readonly route: string | undefined;
  readonly routeId: string | undefined;
  readonly exchangeId: string | undefined;
  readonly muted: boolean;
}

function scopeOf(bindings: LogBindings, outer: Scope): Scope {
  return {
    route: textOf(bindings["route"]) ?? outer.route,
    routeId: textOf(bindings["routeId"]) ?? outer.routeId,
    exchangeId: textOf(bindings["exchangeId"]) ?? outer.exchangeId,
    muted: outer.muted || bindings["plugin"] === TELEMETRY_PLUGIN_ID,
  };
}

const NO_SCOPE: Scope = {
  route: undefined,
  routeId: undefined,
  exchangeId: undefined,
  muted: false,
};

/**
 * The logger that stores the context's lines. It serializes and redacts a
 * line when it is logged, since the values may change afterwards, and leaves
 * the rest to the writer. It never throws: a line it cannot take is counted
 * and dropped.
 */
export class LogStoreSink implements Logger {
  readonly #host: LogSinkHost;
  readonly #serializer: ReturnType<typeof lineSerializer>;
  readonly #scope: Scope;

  constructor(
    host: LogSinkHost,
    serializer: ReturnType<typeof lineSerializer>,
    scope: Scope = NO_SCOPE,
  ) {
    this.#host = host;
    this.#serializer = serializer;
    this.#scope = scope;
  }

  child(bindings: LogBindings): Logger {
    return new LogStoreSink(
      this.#host,
      {
        logger: this.#serializer.logger.child(bindings),
        output: this.#serializer.output,
      },
      scopeOf(bindings, this.#scope),
    );
  }

  isLevelEnabled(level: LogLevel): boolean {
    return (
      this.#host.writer.open &&
      this.#serializer.logger.isLevelEnabled(level) &&
      this.#wants(this.#scope)
    );
  }

  trace(first: LogBindings | string, message?: string): void {
    this.#store("trace", first, message);
  }
  debug(first: LogBindings | string, message?: string): void {
    this.#store("debug", first, message);
  }
  info(first: LogBindings | string, message?: string): void {
    this.#store("info", first, message);
  }
  warn(first: LogBindings | string, message?: string): void {
    this.#store("warn", first, message);
  }
  error(first: LogBindings | string, message?: string): void {
    this.#store("error", first, message);
  }
  fatal(first: LogBindings | string, message?: string): void {
    this.#store("fatal", first, message);
  }

  #wants(scope: Scope): boolean {
    if (scope.muted) return false;
    const routeId = routeOf(scope);
    if (routeId !== undefined && this.#host.isRouteExcluded(routeId)) {
      return false;
    }
    return (
      scope.exchangeId === undefined ||
      !this.#host.isExchangeExcluded(scope.exchangeId)
    );
  }

  #store(
    level: LogLevel,
    first: LogBindings | string,
    message: string | undefined,
  ): void {
    if (!this.isLevelEnabled(level)) return;
    try {
      let scope = this.#scope;
      if (first !== null && typeof first === "object") {
        scope = scopeOf(first, scope);
        if (!this.#wants(scope)) return;
      }
      const { logger, output } = this.#serializer;
      if (typeof first === "string") logger[level](first);
      else logger[level](first, message as string);
      const line = output.line;
      output.line = "";
      const span =
        scope.exchangeId === undefined
          ? undefined
          : this.#host.spanOf(scope.exchangeId);
      this.#host.writer.write({
        line: line.length > MAX_LINE_LENGTH ? cutLine(line) : line,
        ...(span !== undefined && isSpanContextValid(span)
          ? { traceId: span.traceId, spanId: span.spanId }
          : {}),
      });
    } catch {
      this.#host.dropped.add(1, { reason: "serialize" });
    }
  }
}

/**
 * A line over {@link MAX_LINE_LENGTH}, cut to fit: long strings are
 * shortened, large objects replaced, and, when it still does not fit, the
 * last bindings left out. `log.truncated` marks it.
 */
function cutLine(line: string): string {
  const parsed = JSON.parse(line) as Record<string, unknown>;
  const body = parsed[LINE.body];
  const cut: Record<string, unknown> = {
    [LINE.level]: parsed[LINE.level],
    [LINE.timestamp]: parsed[LINE.timestamp],
    ...(body === undefined
      ? {}
      : { [LINE.body]: shortened(String(body), MAX_BODY_LENGTH) }),
    "log.truncated": true,
  };
  let length = JSON.stringify(cut).length;
  for (const [key, value] of Object.entries(parsed)) {
    if (key in cut) continue;
    const kept =
      key === "err" && value !== null && typeof value === "object"
        ? cutError(value as Record<string, unknown>)
        : cutValue(value);
    const added = JSON.stringify(key).length + JSON.stringify(kept).length + 2;
    if (length + added > MAX_LINE_LENGTH) continue;
    cut[key] = kept;
    length += added;
  }
  return JSON.stringify(cut);
}

/** The text cut to `max` characters of JSON, where one can take six. */
function shortened(text: string, max: number): string {
  let cut = text.slice(0, max);
  for (;;) {
    const length = JSON.stringify(cut).length - 2;
    if (length <= max) break;
    cut = cut.slice(0, Math.floor((cut.length * max) / length));
  }
  return cut === text ? text : `${cut}...`;
}

function cutValue(value: unknown): unknown {
  if (typeof value === "string") return shortened(value, MAX_VALUE_LENGTH);
  if (value === null || typeof value !== "object") return value;
  return JSON.stringify(value).length <= MAX_VALUE_LENGTH
    ? value
    : "[truncated]";
}

function cutError(error: Record<string, unknown>): Record<string, unknown> {
  const cut: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(error)) {
    if (value !== null && typeof value === "object") continue;
    cut[key] =
      typeof value === "string"
        ? shortened(value, key === "stack" ? MAX_BODY_LENGTH : MAX_VALUE_LENGTH)
        : value;
  }
  return cut;
}

/**
 * The row a buffered line is stored as. A logged error moves to the
 * OpenTelemetry `exception.*` attributes, and what else it carried, such as
 * its `RC` code, stays under `err`.
 */
export function rowOf(entry: BufferedLog): LogRow {
  const {
    [LINE.level]: label,
    [LINE.timestamp]: timestamp,
    [LINE.body]: body,
    err,
    ...attributes
  } = JSON.parse(entry.line) as Record<string, unknown>;
  const level = LOG_LEVELS.find((known) => known === label) ?? "info";
  if (err !== null && typeof err === "object" && !Array.isArray(err)) {
    const { type, message, stack, ...rest } = err as Record<string, unknown>;
    if (type !== undefined) attributes["exception.type"] = type;
    if (message !== undefined) attributes["exception.message"] = message;
    if (stack !== undefined) attributes["exception.stacktrace"] = stack;
    if (Object.keys(rest).length > 0) attributes["err"] = rest;
  } else if (err !== undefined) {
    attributes["err"] = err;
  }
  return {
    timestamp: String(timestamp),
    level,
    severityNumber: SEVERITY_NUMBERS[level],
    body: body === undefined ? "" : String(body),
    attributes: JSON.stringify(attributes),
    contextId: textOf(attributes["contextId"]) ?? null,
    routeId: routeOf(attributes) ?? null,
    exchangeId: textOf(attributes["exchangeId"]) ?? null,
    correlationId: textOf(attributes["correlationId"]) ?? null,
    traceId: entry.traceId ?? null,
    spanId: entry.spanId ?? null,
  };
}
