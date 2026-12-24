const INDENT = "    ";
const RESET = "\u001b[39m";
const COLOURS: ReadonlyMap<string, string> = new Map([
  ["trace", "\u001b[90m"],
  ["debug", "\u001b[34m"],
  ["info", "\u001b[32m"],
  ["warn", "\u001b[33m"],
  ["error", "\u001b[31m"],
  ["fatal", "\u001b[35m"],
]);
const KEY = "\u001b[35m";
const MESSAGE = "\u001b[36m";

/** Said by the head of the line, or of no use to someone reading a terminal. */
const HEAD_FIELDS: ReadonlySet<string> = new Set([
  "level",
  "time",
  "msg",
  "pid",
  "hostname",
]);

/**
 * A log line for a person: the NDJSON line in, `[time] LEVEL: message` out,
 * with each field on a line of its own below it and a stack as it was
 * printed. A line that is not a JSON object comes back as it is.
 *
 * @internal
 */
export function prettyLine(line: string, colour: boolean): string {
  let fields: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(line);
    if (parsed === null || typeof parsed !== "object") return line;
    fields = parsed as Record<string, unknown>;
  } catch {
    return line;
  }
  const paint = (text: string, code: string | undefined): string =>
    colour && code !== undefined ? `${code}${text}${RESET}` : text;

  const level = String(fields["level"]);
  const message = fields["msg"];
  const head = `[${clock(fields["time"])}] ${paint(oneEntry(level.toUpperCase()), COLOURS.get(level))}`;
  const lines = [
    typeof message === "string" && message !== ""
      ? `${head}: ${paint(oneEntry(message), MESSAGE)}`
      : head,
  ];
  for (const [key, value] of Object.entries(fields)) {
    if (HEAD_FIELDS.has(key) && (key !== "msg" || typeof value === "string"))
      continue;
    lines.push(
      ...`${paint(printable(key), KEY)}: ${valueText(value)}`
        .split("\n")
        .map((row) => INDENT + row),
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Printable, with later rows so far in that none passes for a line or a field. */
function oneEntry(text: string): string {
  return printable(text).replaceAll("\n", `\n${INDENT}${INDENT}`);
}

function clock(time: unknown): string {
  const at = new Date(typeof time === "number" ? time : Number.NaN);
  if (Number.isNaN(at.getTime())) return "--:--:--.---";
  const two = (part: number): string => String(part).padStart(2, "0");
  const ms = String(at.getMilliseconds()).padStart(3, "0");
  return `${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}.${ms}`;
}

/** JSON, with the stack of an error taken out and printed as a stack. */
function valueText(value: unknown): string {
  const { stack, ...rest } = (value ?? {}) as { stack?: unknown };
  if (typeof stack !== "string") {
    return escapeControls(JSON.stringify(value, null, 2));
  }
  return `${escapeControls(JSON.stringify(rest, null, 2))}\n${printable(stack)}`;
}

/**
 * Text with its line breaks and tabs kept and every other control character
 * escaped: what a caller sent must not drive the terminal that shows it.
 */
function printable(text: string): string {
  return escapeControls(text.replace(/\r\n?/g, "\n"));
}

function escapeControls(text: string): string {
  return text.replace(
    // eslint-disable-next-line no-control-regex -- control characters are what it looks for
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}
