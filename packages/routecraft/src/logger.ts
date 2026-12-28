import { createRequire } from "node:module";
import {
  mkdirSync,
  mkdtempSync,
  openSync,
  existsSync,
  rmdirSync,
} from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { dirname, join, resolve, isAbsolute, basename } from "node:path";
import { isatty } from "node:tty";
import type { Route } from "./route.ts";
import {
  type Exchange,
  getExchangeContext,
  HeadersKeys,
  principalOf,
} from "./exchange.ts";
import { isCraftContext, isRoute, isExchange } from "./brand.ts";
import { isThenable } from "./shared/thenable.ts";
import { CREDENTIAL_HEADERS } from "./shared/credential-headers.ts";
import type { CraftContext } from "./context.ts";
import { destinationFor } from "./shared/log-destination.ts";
import { LineFormat } from "./shared/log-line.ts";
import { Redaction } from "./shared/log-redaction.ts";
import { prettyLine } from "./shared/pretty-line.ts";
import { rcError } from "./error.ts";

const require = createRequire(import.meta.url);

/** @internal */
export const STEP_LOG_LEVELS = ["trace", "debug", "info", "warn"] as const;

/** @internal */
export const LOG_LEVELS = [...STEP_LOG_LEVELS, "error", "fatal"] as const;

/** @internal */
export const THRESHOLDS = [...LOG_LEVELS, "silent"] as const;

/**
 * The levels a `.log()` step may write at. A failure is logged once, at the
 * boundary that handles it, so a step in the flow never writes `error` or
 * `fatal`.
 */
export type StepLogLevel = (typeof STEP_LOG_LEVELS)[number];

/** The severity of one log line. */
export type LogLevel = (typeof LOG_LEVELS)[number];

/** The lowest level a logger writes, or `"silent"` for none. */
export type LogThreshold = (typeof THRESHOLDS)[number];

/** The fields a log line or a child logger carries. */
export type LogBindings = Readonly<Record<string, unknown>>;

/** One level of a {@link Logger}: fields and a message, or a message alone. */
export interface LogFn {
  (bindings: LogBindings, message: string): void;
  (message: string): void;
}

/**
 * The logger Routecraft writes to, and the one a context, a plugin and an
 * exchange hand out. A pino logger satisfies it without an adapter; so does
 * anything else with these members.
 *
 * A call never throws: a logger that can fail has to contain the failure
 * itself, because the framework logs from places that have no way to
 * recover from one.
 */
export interface Logger {
  /** A logger whose every line also carries `bindings`. */
  child(bindings: LogBindings): Logger;
  /** Whether a line at `level` would be written. */
  isLevelEnabled(level: LogLevel): boolean;
  trace: LogFn;
  debug: LogFn;
  info: LogFn;
  warn: LogFn;
  error: LogFn;
  fatal: LogFn;
  /**
   * Write out anything buffered. `context.stop()` calls it on the context's
   * root logger and waits, briefly, for the promise it returns or for
   * `done`, whichever the logger uses: pino's `flush` takes the callback.
   * A `flush` that neither returns a promise nor declares `done` as a
   * parameter is taken to have finished when it returns.
   */
  flush?(done?: (error?: Error) => void): Promise<void> | void;
}

/** What {@link createLogger} builds its logger from. */
export interface DefaultLoggerOptions {
  /** The lowest level written. Default `"warn"`. */
  level?: LogThreshold;
  /** Append to this file instead of a standard stream. */
  file?: string;
  /** The standard stream written to when no file is named. Default `"stdout"`. */
  stream?: "stdout" | "stderr";
  /**
   * Paths whose values are replaced with `[Redacted]` before a line is
   * written. A path names keys from the top of the line, joined with dots:
   * `"user.email"`. A key that is not a plain name goes in brackets and
   * quotes, `'headers["x-token"]'`, and `*` stands for every key or item at
   * one level: `"items[*].secret"`. Added to {@link DEFAULT_REDACT}, never
   * instead of it.
   */
  redact?: readonly string[];
  /**
   * Lines for a person to read instead of NDJSON, in colour on a terminal.
   * The layout is not a contract: parse the NDJSON. Ignored when `file` is
   * set. Default `false`.
   */
  pretty?: boolean;
}

/** Where a line that logs an exchange or a request puts its headers. */
const HEADER_HOLDERS: readonly string[] = [
  "headers",
  'headers["routecraft.http.rawHeaders"]',
  "exchange.headers",
  "req.headers",
  "request.headers",
];

/** `set-cookie` as `Set-Cookie`, the spelling a hand-built headers object uses. */
function titleCase(name: string): string {
  return name.replace(
    /(^|-)([a-z])/g,
    (_, dash: string, letter: string) => `${dash}${letter.toUpperCase()}`,
  );
}

/**
 * The paths every logger built here redacts: the headers that carry a
 * credential, lowercase and title case, wherever a line that logs an
 * exchange or a request puts its `headers`, and the cookies the HTTP door
 * parsed.
 *
 * Redaction is by exact path, which is what keeps it off the cost of every
 * log line: a credential logged under another key, or in another letter
 * case, is not caught, and `redact` is where a deployment names it.
 */
export const DEFAULT_REDACT: readonly string[] = [
  ...HEADER_HOLDERS.flatMap((holder) =>
    CREDENTIAL_HEADERS.flatMap((name) =>
      [name, titleCase(name)].map((spelling) =>
        /^[A-Za-z]+$/.test(spelling)
          ? `${holder}.${spelling}`
          : `${holder}["${spelling}"]`,
      ),
    ),
  ),
  'headers["routecraft.http.cookies"]',
];

/** @internal */
export function isThreshold(value: unknown): value is LogThreshold {
  return (THRESHOLDS as readonly unknown[]).includes(value);
}

/**
 * The three settings `craft.log.{cjs,js}` may carry, from the first file
 * found in the working directory, then in `~/.routecraft`. Anything else in
 * the file is ignored, and so is a file that cannot be loaded: the logger is
 * built from it, so there is nowhere yet to report it.
 */
function loadConfigFile(): Pick<
  DefaultLoggerOptions,
  "level" | "file" | "redact"
> {
  const dirs = [process.cwd(), resolve(homedir(), ".routecraft")];
  const names = ["craft.log.cjs", "craft.log.js"];
  for (const dir of dirs) {
    for (const name of names) {
      const path = resolve(dir, name);
      if (!existsSync(path)) continue;
      try {
        const loaded: unknown = require(path);
        const config: unknown =
          (loaded as { default?: unknown } | null)?.default ?? loaded;
        if (config === null || typeof config !== "object") continue;
        const { level, file, redact } = config as Record<string, unknown>;
        return {
          ...(isThreshold(level) ? { level } : {}),
          ...(typeof file === "string" && file !== "" ? { file } : {}),
          ...(Array.isArray(redact)
            ? {
                redact: redact.filter(
                  (path): path is string => typeof path === "string",
                ),
              }
            : {}),
        };
      } catch {
        continue;
      }
    }
  }
  return {};
}

/**
 * A log file the logger was asked for and could not open. Read by a host
 * that owns the setting, as the CLI does to refuse to run with its logs
 * diverted.
 */
export interface LogFileDiversion {
  /** The file as it was named. */
  path: string;
  /** Where the name came from. */
  source: "LOG_FILE" | "CRAFT_LOG_FILE" | "craft.log";
  /** Why it could not be opened for appending. */
  reason: string;
}

let diversion: LogFileDiversion | undefined;

/**
 * The log file the default logger could not open, if it was asked for one.
 *
 * A logger never fails over its destination: an embedding application
 * cannot be stopped by its logger, so a file that cannot be opened diverts
 * the logs to a file of the same name in the temporary directory, then to
 * standard error. A host that owns the setting reads this to refuse instead.
 */
export function logFileDiversion(): LogFileDiversion | undefined {
  return diversion;
}

/** Where a logger puts its lines, one call each. */
type Destination = (line: string) => void;

/**
 * Open where the lines go: the named file, or the standard stream. An
 * adapter that owns stdout (MCP stdio) needs a file, stderr or `silent`.
 */
function openDestination(
  file: string | undefined,
  fd: 1 | 2,
  diverted: (reason: string) => void,
): Destination {
  if (file === undefined) return destinationFor(fd);
  const resolved = isAbsolute(file) ? file : resolve(process.cwd(), file);
  try {
    mkdirSync(dirname(resolved), { recursive: true });
    return destinationFor(openSync(resolved, "a"));
  } catch (error: unknown) {
    diverted(error instanceof Error ? error.message : String(error));
    let privateDir: string | undefined;
    try {
      // A private directory of this process's own: a fixed name under the
      // shared temp dir could be a symlink somebody else planted.
      privateDir = mkdtempSync(join(tmpdir(), "craft-log-"));
      return destinationFor(openSync(join(privateDir, basename(file)), "a"));
    } catch {
      if (privateDir !== undefined) {
        try {
          rmdirSync(privateDir);
        } catch {
          // Best effort: the diversion to stderr below still stands.
        }
      }
      // A file was asked for to keep stdout clean; stderr honours that.
      return destinationFor(2);
    }
  }
}

/** Whether what goes to this stream may carry colour. */
function wantsColour(fd: 1 | 2): boolean {
  if (process.env["NO_COLOR"]) return false;
  return (
    isatty(fd) || !["", "0", undefined].includes(process.env["FORCE_COLOR"])
  );
}

/** A standard stream that gets each line laid out for a person. */
function prettyDestination(fd: 1 | 2): Destination {
  const write = destinationFor(fd);
  const colour = wantsColour(fd);
  return (line) => write(prettyLine(line, colour));
}

/**
 * @param option - What the paths were given to, for the message
 * @throws RC5003 naming the first path that cannot be read
 *
 * @internal
 */
export function assertRedactPaths(
  paths: readonly string[],
  option: string,
): void {
  for (const path of paths) {
    try {
      new Redaction([path]);
    } catch (error: unknown) {
      throw rcError("RC5003", error, {
        message: `${option} holds a path that is not valid: ${JSON.stringify(path)}.`,
        suggestion:
          'Name the keys from the top of the line, joined with dots: "user.email". Put a key that is not a plain name in brackets and quotes: headers["x-token"]. Use * for every key at one level.',
      });
    }
  }
}

const NOT_WRITTEN: LogFn = () => {};

/**
 * The logger built here. The levels are properties, not methods, so one can
 * be passed around without its logger, and a level that is off costs a call
 * that does nothing.
 */
class LineLogger implements Logger {
  readonly #format: LineFormat;
  readonly #write: Destination;
  readonly #levels: ReadonlySet<LogLevel>;
  readonly redact: readonly string[];

  readonly trace: LogFn;
  readonly debug: LogFn;
  readonly info: LogFn;
  readonly warn: LogFn;
  readonly error: LogFn;
  readonly fatal: LogFn;

  constructor(
    format: LineFormat,
    write: Destination,
    levels: ReadonlySet<LogLevel>,
    redact: readonly string[],
  ) {
    this.#format = format;
    this.#write = write;
    this.#levels = levels;
    this.redact = redact;
    this.trace = this.#at("trace");
    this.debug = this.#at("debug");
    this.info = this.#at("info");
    this.warn = this.#at("warn");
    this.error = this.#at("error");
    this.fatal = this.#at("fatal");
  }

  child(bindings: LogBindings): Logger {
    let format = this.#format;
    try {
      format = format.bind(bindings);
    } catch {
      // Bindings that cannot even be listed. The child still logs.
    }
    return new LineLogger(format, this.#write, this.#levels, this.redact);
  }

  bindings(): LogBindings {
    return this.#format.bindings();
  }

  isLevelEnabled(level: LogLevel): boolean {
    return this.#levels.has(level);
  }

  #at(level: LogLevel): LogFn {
    if (!this.#levels.has(level)) return NOT_WRITTEN;
    return (first: LogBindings | string, message?: string) =>
      this.#log(level, first, message);
  }

  #log(
    level: LogLevel,
    first: LogBindings | string,
    message: string | undefined,
  ): void {
    let line: string;
    try {
      line = this.#format.line(level, first, message);
    } catch {
      // Fields that cannot even be listed. What was said still goes out.
      line = this.#format.line(level, message ?? "[Unreadable]");
    }
    this.#write(line);
  }
}

/**
 * The paths a logger Routecraft built redacts, defaults included; undefined
 * for any other logger, whose redaction cannot be read.
 *
 * @internal
 */
export function redactPathsOf(logger: Logger): readonly string[] | undefined {
  return logger instanceof LineLogger ? logger.redact : undefined;
}

/**
 * What a logger binds to every line, for one with a `bindings()` that says
 * so, as pino's does. The process id and host name are left out: they are the
 * printed line's, not the application's.
 *
 * @internal
 */
export function boundFieldsOf(logger: Logger): LogBindings {
  const { bindings } = logger as { readonly bindings?: unknown };
  if (typeof bindings !== "function") return {};
  try {
    const bound = { ...(bindings.call(logger) as LogBindings) };
    delete bound["pid"];
    delete bound["hostname"];
    return bound;
  } catch {
    return {};
  }
}

/**
 * A file that cannot be opened is said on the logger that was diverted, so
 * the line lands wherever the logs now go, and is handed to `diverted`.
 */
function build(
  options: DefaultLoggerOptions,
  redactOption: string,
  diverted?: (reason: string) => void,
): Logger {
  assertRedactPaths(options.redact ?? [], redactOption);
  const level = options.level ?? "warn";
  if (!isThreshold(level)) {
    throw rcError("RC5003", undefined, {
      message: `createLogger({ level }) must be one of ${THRESHOLDS.join(", ")}; received ${JSON.stringify(level)}.`,
    });
  }
  const redact = [...new Set([...DEFAULT_REDACT, ...(options.redact ?? [])])];
  const format = new LineFormat({
    levelKey: "level",
    timeKey: "time",
    now: () => String(Date.now()),
    messageKey: "msg",
    redaction: new Redaction(redact),
    strict: false,
  }).bind({ pid: process.pid, hostname: hostname() });
  const fd = options.stream === "stderr" ? 2 : 1;
  let reason: string | undefined;
  const write =
    options.pretty === true && options.file === undefined
      ? prettyDestination(fd)
      : openDestination(options.file, fd, (why) => (reason = why));
  const logger = new LineLogger(
    format,
    write,
    new Set(
      level === "silent" ? [] : LOG_LEVELS.slice(LOG_LEVELS.indexOf(level)),
    ),
    redact,
  );
  if (reason !== undefined) {
    logger.warn(
      { file: options.file, reason },
      "Log file could not be opened; the logs are diverted",
    );
    diverted?.(reason);
  }
  return logger;
}

/**
 * Build a logger: NDJSON to a standard stream or a file, with the headers
 * that carry a credential redacted. Nothing is read from the environment or
 * from `craft.log.*`; that is {@link defaultLogger}. Each call opens a
 * destination of its own that stays open, so build one and keep it.
 *
 * @param options - Level, destination, redaction and format
 * @returns A logger to hand to `defineProject({ logger })` or a context
 * @throws RC5003 when `level` is not a level, or `redact` holds a path that is not valid
 *
 * @example
 * ```typescript
 * export default defineProject({
 *   logger: createLogger({ level: "info", stream: "stderr" }),
 * });
 * ```
 */
export function createLogger(options: DefaultLoggerOptions = {}): Logger {
  return build(options, "createLogger({ redact })");
}

function firstSet(...names: string[]): [name: string, value: string] | [] {
  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined && value.trim() !== "") return [name, value.trim()];
  }
  return [];
}

/**
 * The standard stream `LOG_STREAM` / `CRAFT_LOG_STREAM` names. Any value
 * other than the two goes to stderr with a note: a typo must not put logs
 * back into the stream the variable exists to keep clean.
 */
function streamFromEnvironment(): "stdout" | "stderr" {
  const [, raw] = firstSet("LOG_STREAM", "CRAFT_LOG_STREAM");
  const stream = raw?.toLowerCase();
  if (stream === undefined || stream === "stdout") return "stdout";
  if (stream !== "stderr") {
    process.stderr.write(
      `LOG_STREAM must be "stdout" or "stderr"; received "${String(raw)}". Logging to stderr.\n`,
    );
  }
  return "stderr";
}

/**
 * The level `LOG_LEVEL` / `CRAFT_LOG_LEVEL` names. A value that is no level
 * is reported and ignored, so a typo cannot stop the process at its first
 * log line.
 */
function levelFromEnvironment(): LogThreshold | undefined {
  const [name, raw] = firstSet("LOG_LEVEL", "CRAFT_LOG_LEVEL");
  if (raw === undefined) return undefined;
  const level = raw.toLowerCase();
  if (isThreshold(level)) return level;
  process.stderr.write(
    `${String(name)} must be one of ${THRESHOLDS.join(", ")}; received "${raw}". Ignored.\n`,
  );
  return undefined;
}

/**
 * What `LOG_PRETTY` / `CRAFT_LOG_PRETTY` asks for, or undefined when neither
 * says. A value that is neither yes nor no is reported and ignored.
 */
function prettyFromEnvironment(): boolean | undefined {
  const [name, raw] = firstSet("LOG_PRETTY", "CRAFT_LOG_PRETTY");
  if (raw === undefined) return undefined;
  const value = raw.toLowerCase();
  if (value === "1" || value === "true") return true;
  if (value === "0" || value === "false") return false;
  process.stderr.write(
    `${String(name)} must be 1, true, 0 or false; received "${raw}". Ignored.\n`,
  );
  return undefined;
}

let root: Logger | undefined;

/**
 * The logger used where none was configured: a context without
 * `CraftConfig.logger`, and code that runs outside any context.
 *
 * Built on the first call, not at import, from the environment
 * (`LOG_LEVEL`, `LOG_FILE`, `LOG_STREAM`, `LOG_REDACT`, `LOG_PRETTY`, each
 * also with a `CRAFT_` prefix) over `craft.log.{cjs,js}` (`level`, `file`,
 * `redact`). Lines are laid out for a person when they go to a terminal and
 * `NODE_ENV` is unset or `development`, and are NDJSON everywhere else;
 * `LOG_PRETTY` decides it outright.
 *
 * @returns The same logger on every call
 * @throws RC5003 when a redaction path is not valid
 */
export function defaultLogger(): Logger {
  if (root !== undefined) return root;
  const fromFile = loadConfigFile();
  const [fileSource, envFile] = firstSet("LOG_FILE", "CRAFT_LOG_FILE");
  const file = envFile ?? fromFile.file;
  const [redactSource, envRedact] = firstSet("LOG_REDACT", "CRAFT_LOG_REDACT");
  const redact =
    envRedact !== undefined
      ? envRedact
          .split(",")
          .map((path) => path.trim())
          .filter(Boolean)
      : fromFile.redact;
  const level = levelFromEnvironment() ?? fromFile.level;
  const stream = streamFromEnvironment();
  const nodeEnv = process.env["NODE_ENV"];
  const pretty =
    prettyFromEnvironment() ??
    ((nodeEnv === undefined || nodeEnv === "" || nodeEnv === "development") &&
      isatty(stream === "stderr" ? 2 : 1));
  root = build(
    {
      stream,
      pretty,
      ...(level !== undefined ? { level } : {}),
      ...(file !== undefined ? { file } : {}),
      ...(redact !== undefined ? { redact } : {}),
    },
    redactSource ?? "craft.log redact",
    (reason) => {
      if (file === undefined) return;
      diversion = {
        path: file,
        source:
          (fileSource as LogFileDiversion["source"] | undefined) ?? "craft.log",
        reason,
      };
    },
  );
  return root;
}

/**
 * Ask a logger to write out what it buffers, and wait for it: for the
 * promise `flush` returns, or for the callback it takes, as pino's does.
 * The wait is bounded and a failure is ignored, because this runs at the
 * end of a stop that must finish either way.
 *
 * @internal
 */
export async function flushLogger(logger: Logger): Promise<void> {
  if (logger.flush === undefined) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve) => {
      timer = setTimeout(resolve, FLUSH_TIMEOUT_MS);
      const takesCallback = (logger.flush?.length ?? 0) > 0;
      const returned = logger.flush?.(() => resolve());
      if (isThenable(returned))
        void Promise.resolve(returned).then(resolve, resolve);
      else if (!takesCallback) resolve();
    });
  } catch {
    // A logger that cannot flush must not fail the stop it follows.
  } finally {
    clearTimeout(timer);
  }
}

const FLUSH_TIMEOUT_MS = 2000;

function contextBindings(context: CraftContext): Record<string, unknown> {
  const bindings: Record<string, unknown> = { contextId: context.contextId };
  if (context.name !== undefined) bindings["service.name"] = context.name;
  return bindings;
}

/**
 * Whether the engine's debug lines about a route's exchanges are wanted. Asks
 * the route's logger too, since a logger can set its level per route.
 *
 * @internal
 */
export function logsDebug(route: Route): boolean {
  return (
    route.context.logger.isLevelEnabled("debug") ||
    route.logger.isLevelEnabled("debug")
  );
}

/**
 * The bindings a route's or an exchange's logger adds to its context's: the
 * part of {@link childBindings} the context logger does not already carry.
 *
 * @internal
 */
export function scopeBindings(
  scope: Route | Exchange,
): Record<string, unknown> {
  if (isRoute(scope)) return { route: scope.definition.id };
  const bindings: Record<string, unknown> = {
    route: scope.headers[HeadersKeys.ROUTE_ID],
    correlationId: scope.headers[HeadersKeys.CORRELATION_ID],
    exchangeId: scope.id,
  };
  const causationId = scope.headers[HeadersKeys.CAUSATION_ID];
  if (typeof causationId === "string") bindings["causationId"] = causationId;
  // Only subject and issuer are safe for logs; email, name and roles are PII.
  const principal = principalOf(scope);
  if (principal?.subject !== undefined)
    bindings["auth.subject"] = principal.subject;
  if (principal?.issuer !== undefined)
    bindings["auth.issuer"] = principal.issuer;
  return bindings;
}

/**
 * The bindings that place a line: `contextId` and `service.name` for a
 * context, plus `route` for a route, plus `correlationId`, `exchangeId` and
 * the caller's subject and issuer for an exchange. `context.logger`,
 * `route.logger` and `exchange.logger` already carry them; this is for a
 * logger of your own that should read the same.
 *
 * @param context - CraftContext, Route, or Exchange instance
 * @returns The bindings, empty for an exchange that belongs to no context
 *
 * @example
 * ```typescript
 * const audit = createLogger({ file: "audit.log" }); // once, at module scope
 *
 * audit
 *   .child(childBindings(exchange))
 *   .info({ decision: "approved" }, "Decision recorded");
 * ```
 */
export function childBindings(
  context: CraftContext | Route | Exchange,
): Record<string, unknown> {
  if (isCraftContext(context)) return contextBindings(context);
  if (isRoute(context)) {
    return { ...contextBindings(context.context), ...scopeBindings(context) };
  }
  if (isExchange(context)) {
    const owner = getExchangeContext(context);
    if (owner) return { ...contextBindings(owner), ...scopeBindings(context) };
  }
  return {};
}
