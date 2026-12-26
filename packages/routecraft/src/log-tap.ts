import { port } from "./kernel/port.ts";
import type { Stamp } from "./order.ts";
import type { LogBindings, Logger, LogLevel } from "./logger.ts";

/** What a plugin that stores log lines provides through {@link LOG_SINK}. */
export interface LogSink {
  /**
   * The logger that receives every line of the context beside its own, or
   * undefined to receive none. Called once, right after the providing
   * plugin's `bind`.
   *
   * @param redact - The redaction paths of the context's root logger when
   *   Routecraft built it, undefined for an application's own logger
   * @param stamp - Stamps a line written now with its time and its place
   *   among the context's events
   */
  open(
    redact: readonly string[] | undefined,
    stamp: () => Stamp,
  ): Logger | undefined;
}

/**
 * Port a telemetry plugin provides to receive the context's log lines.
 *
 * @internal
 */
export const LOG_SINK = port<LogSink>("routecraft.log.sink@1");

type LogArgs = [bindings: LogBindings, message: string] | [message: string];

/**
 * Whether a plugin in the list, or one it brings, provides {@link LOG_SINK}.
 * Asked before the plugins are checked, so a malformed one is passed over
 * here and refused where the host installs it.
 *
 * @internal
 */
export function bringsLogSink(plugins: readonly unknown[]): boolean {
  const seen = new Set<unknown>();
  const brings = (raw: unknown): boolean => {
    if (raw === null || typeof raw !== "object" || seen.has(raw)) return false;
    seen.add(raw);
    const { provides, installs } = raw as {
      readonly provides?: unknown;
      readonly installs?: unknown;
    };
    return (
      (Array.isArray(provides) &&
        provides.some(
          (port: { key?: unknown } | null) => port?.key === LOG_SINK.key,
        )) ||
      (Array.isArray(installs) && installs.some(brings))
    );
  };
  return plugins.some(brings);
}

/** A context's root logger, wrapped so a sink can be attached later. */
export interface LogTap {
  readonly logger: Logger;
  /** Sends every later line to `sink` too, from children made earlier as well. */
  attach(sink: Logger | undefined): void;
}

/**
 * Wrap a context's root logger so its lines can also go to a sink.
 *
 * Each side is asked for its own level, so neither gets a line only the
 * other wants, and a line the sink cannot take never costs the caller. A
 * child binds the sink on its first line, so a logger handed out before the
 * sink was attached still reaches it.
 *
 * @param target - The logger the context was configured with
 * @internal
 */
export function tapLogger(target: Logger): LogTap {
  let root: Logger | undefined;
  return {
    logger: tapped(target, () => root),
    attach: (sink) => {
      root = sink;
    },
  };
}

/** The members are closures: a logger's methods are passed around detached. */
function tapped(target: Logger, sinkOf: () => Logger | undefined): Logger {
  const wanting = (level: LogLevel): Logger | undefined => {
    try {
      const sink = sinkOf();
      return sink?.isLevelEnabled(level) === true ? sink : undefined;
    } catch {
      return undefined;
    }
  };
  const write =
    (level: LogLevel) =>
    (...args: LogArgs): void => {
      // The sink first: a logger that exits the process on `fatal` would
      // otherwise take the line with it.
      try {
        wanting(level)?.[level](...(args as [LogBindings, string]));
      } catch {
        // The caller's own line still goes out below.
      }
      if (target.isLevelEnabled(level)) {
        target[level](...(args as [LogBindings, string]));
      }
    };
  // Bound rather than wrapped: `flushLogger` reads its declared parameters.
  const flush = target.flush?.bind(target);
  return {
    child: (bindings) => {
      // Copied: the sink's child is made on its first line, after the caller
      // may have changed the object.
      const bound = copyOf(bindings);
      let sink: Logger | undefined;
      return tapped(
        target.child(bindings),
        () => (sink ??= sinkOf()?.child(bound)),
      );
    },
    isLevelEnabled: (level) =>
      target.isLevelEnabled(level) || wanting(level) !== undefined,
    trace: write("trace"),
    debug: write("debug"),
    info: write("info"),
    warn: write("warn"),
    error: write("error"),
    fatal: write("fatal"),
    ...(flush !== undefined ? { flush } : {}),
  };
}

/** The bindings, read one by one: what cannot be read must not hide the rest. */
function copyOf(bindings: LogBindings): LogBindings {
  const copy: Record<string, unknown> = {};
  try {
    for (const key of Object.keys(bindings)) {
      try {
        copy[key] = bindings[key];
      } catch {
        copy[key] = "[Unreadable]";
      }
    }
  } catch {
    // They cannot even be listed, and the printed line has none either.
  }
  return copy;
}
