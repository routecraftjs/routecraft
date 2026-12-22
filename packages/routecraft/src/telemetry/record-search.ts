import { rcError } from "../error.ts";
import type { TelemetryRecord } from "./record-types.ts";

/** The longest search text, and the most terms it may hold. */
const MAX_SEARCH_LENGTH = 1_000;
const MAX_TERMS = 20;

type Comparison = ">" | ">=" | "<" | "<=";

/** Text with `*` wildcards: the literal parts, lowercase, in order. */
type Pattern = readonly string[];

/** One condition of a search; a record matches when every term does. */
export type SearchTerm =
  | { readonly kind: "text"; readonly pattern: Pattern }
  | { readonly kind: "field"; readonly path: string; readonly pattern: Pattern }
  | {
      readonly kind: "compare";
      readonly path: string;
      readonly operator: Comparison;
      readonly operand: number;
    };

/** `field:value`. A value that starts with `//` is a URL, not a field. */
const FIELD = /^([A-Za-z_@][\w@.-]*):(?!\/\/)(.+)$/s;

const COMPARISON = /^(>=|<=|>|<)(.*)$/s;

/** Fields read from the record itself, by the name a search uses. */
const RECORD_FIELDS: Readonly<
  Record<string, (record: TelemetryRecord) => string | null>
> = {
  kind: (r) => r.kind,
  level: (r) => r.level,
  message: (r) => r.body,
  route: (r) => r.routeId,
  routeId: (r) => r.routeId,
  contextId: (r) => r.contextId,
  exchangeId: (r) => r.exchangeId,
  correlationId: (r) => r.correlationId,
  traceId: (r) => r.traceId,
  spanId: (r) => r.spanId,
};

/** Names the attributes explicitly, for one that shares a record field's name. */
const ATTRIBUTES_PREFIX = "data.";

/**
 * Read a search: words separated by spaces, all of which must match.
 *
 * @throws RC5059 when it is too long, or compares with something that is not
 *   a number
 */
export function parseSearch(search: string): SearchTerm[] {
  if (search.length > MAX_SEARCH_LENGTH) {
    refuse(`is longer than ${String(MAX_SEARCH_LENGTH)} characters`);
  }
  const words = wordsOf(search);
  if (words.length > MAX_TERMS) {
    refuse(`has more than ${String(MAX_TERMS)} terms`);
  }
  return words.map(termOf).filter((term) => term !== undefined);
}

function refuse(problem: string): never {
  throw rcError("RC5059", undefined, { message: `The search ${problem}.` });
}

/**
 * The words of a search. Any part of a word can be in double quotes, inside
 * which `\"` is a quote; an unclosed quote runs to the end.
 */
function wordsOf(search: string): string[] {
  const words = [""];
  let quoted = false;
  for (let i = 0; i < search.length; i++) {
    const char = search[i]!;
    if (!quoted && /\s/.test(char)) {
      words.push("");
      continue;
    }
    if (char === '"') quoted = !quoted;
    const escaped = quoted && char === "\\" ? (search[++i] ?? "") : "";
    words[words.length - 1] += char + escaped;
  }
  return words.filter((word) => word !== "");
}

function termOf(word: string): SearchTerm | undefined {
  const field = FIELD.exec(word);
  if (field === null) {
    const pattern = patternOf(word);
    return pattern.every((part) => part === "")
      ? undefined
      : { kind: "text", pattern };
  }
  const [, path, value] = field as unknown as [string, string, string];
  const comparison = COMPARISON.exec(value);
  if (comparison === null) {
    return { kind: "field", path, pattern: patternOf(value) };
  }
  const [, operator, raw] = comparison as unknown as [
    string,
    Comparison,
    string,
  ];
  const operand = raw.trim() === "" ? Number.NaN : Number(raw);
  if (!Number.isFinite(operand)) {
    refuse(
      `compares "${path}" with ${JSON.stringify(raw)}, which is not a number`,
    );
  }
  return { kind: "compare", path, operator, operand };
}

/** Splits on the `*` outside quotes, and drops the quotes. */
function patternOf(text: string): Pattern {
  const parts = [""];
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (quoted && char === "\\" && i + 1 < text.length) {
      parts[parts.length - 1] += text[++i]!;
    } else if (char === '"') {
      quoted = !quoted;
    } else if (char === "*" && !quoted) {
      parts.push("");
    } else {
      parts[parts.length - 1] += char;
    }
  }
  return parts.map((part) => part.toLowerCase());
}

/**
 * Whether the parts occur in order. Anchored, the first part must start the
 * text and the last must end it. A plain scan rather than a regular
 * expression, which a hostile pattern could make backtrack for minutes.
 */
function matches(pattern: Pattern, text: string, anchored: boolean): boolean {
  const lower = text.toLowerCase();
  const first = pattern[0]!;
  const last = pattern[pattern.length - 1]!;
  if (anchored) {
    if (pattern.length === 1) return lower === first;
    if (!lower.startsWith(first) || !lower.endsWith(last)) return false;
  }
  let from = 0;
  for (const part of anchored ? pattern.slice(0, -1) : pattern) {
    const at = lower.indexOf(part, from);
    if (at === -1) return false;
    from = at + part.length;
  }
  return !anchored || from <= lower.length - last.length;
}

type Scalar = string | number | boolean;

function isScalar(value: unknown): value is Scalar {
  return (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  );
}

/** Whether any scalar inside `value`, at any depth, passes `test`. */
function anyScalar(value: unknown, test: (value: Scalar) => boolean): boolean {
  if (isScalar(value)) return test(value);
  if (value === null || typeof value !== "object") return false;
  return Object.values(value).some((inner) => anyScalar(inner, test));
}

/**
 * Whether a value at `path` passes `test`. A key may hold dots itself
 * (`auth.subject`), so every split of the path is tried; an array is looked
 * into element by element.
 */
function anyAt(
  value: unknown,
  path: string,
  test: (value: Scalar) => boolean,
): boolean {
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) {
    return value.some((element) => anyAt(element, path, test));
  }
  const holder = value as Record<string, unknown>;
  if (Object.hasOwn(holder, path)) {
    const found = holder[path];
    const elements: unknown[] = Array.isArray(found) ? found : [found];
    if (elements.some((element) => isScalar(element) && test(element))) {
      return true;
    }
  }
  for (let dot = path.indexOf("."); dot > 0; dot = path.indexOf(".", dot + 1)) {
    const key = path.slice(0, dot);
    if (
      Object.hasOwn(holder, key) &&
      anyAt(holder[key], path.slice(dot + 1), test)
    ) {
      return true;
    }
  }
  return false;
}

function anyField(
  record: TelemetryRecord,
  path: string,
  test: (value: Scalar) => boolean,
): boolean {
  if (Object.hasOwn(RECORD_FIELDS, path)) {
    const value = RECORD_FIELDS[path]!(record);
    if (value !== null && test(value)) return true;
  }
  return (
    anyAt(record.attributes, path, test) ||
    (path.startsWith(ATTRIBUTES_PREFIX) &&
      anyAt(record.attributes, path.slice(ATTRIBUTES_PREFIX.length), test))
  );
}

function compares(
  value: Scalar,
  operator: Comparison,
  operand: number,
): boolean {
  if (typeof value === "boolean" || value === "") return false;
  const number = Number(value);
  switch (operator) {
    case ">":
      return number > operand;
    case ">=":
      return number >= operand;
    case "<":
      return number < operand;
    case "<=":
      return number <= operand;
  }
}

/** Whether a record matches every term. Reads only what the record shows. */
export function matchesSearch(
  record: TelemetryRecord,
  terms: readonly SearchTerm[],
): boolean {
  return terms.every((term) => {
    switch (term.kind) {
      case "text": {
        const test = (value: Scalar): boolean =>
          matches(term.pattern, String(value), false);
        return test(record.body) || anyScalar(record.attributes, test);
      }
      case "field":
        return anyField(record, term.path, (value) =>
          matches(term.pattern, String(value), true),
        );
      case "compare":
        return anyField(record, term.path, (value) =>
          compares(value, term.operator, term.operand),
        );
    }
  });
}

/**
 * A `LIKE` pattern, with `|` as its escape, that the stored text of every
 * matching row satisfies, so SQLite can skip most rows before they are
 * parsed; undefined when the term says nothing about that text. It may let
 * through a row that does not match: {@link matchesSearch} decides.
 *
 * A character that JSON escapes, or that `LIKE` does not fold the way
 * JavaScript does, becomes a wildcard. That includes `i` and `k`, the lower
 * case of the Turkish dotted I and of the Kelvin sign.
 */
export function likePatternOf(term: SearchTerm): string | undefined {
  if (term.kind === "compare") return undefined;
  if (term.kind === "field" && Object.hasOwn(RECORD_FIELDS, term.path)) {
    return undefined;
  }
  const parts = term.pattern
    .filter((part) => part !== "")
    .map((part) =>
      part.replace(/[%_|]/g, "|$&").replace(/[^\x20-\x7e]|["\\ik]/g, "%"),
    );
  return parts.length === 0 ? undefined : `%${parts.join("%")}%`;
}
