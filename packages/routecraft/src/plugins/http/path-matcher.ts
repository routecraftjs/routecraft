import { rcError } from "../../error";

/**
 * Compile a path pattern into a matcher closure.
 *
 * Supports literal segments, `:param` segments, and one `*name` rest segment
 * as the last segment, which matches zero or more remaining segments. Pattern
 * and pathname are tokenised on `/`; an empty leading token (from the leading
 * `/`) and any empty trailing token (from a trailing `/`) are dropped so
 * `"/orders"`, `"/orders/"`, and the pathname `"/orders/"` all behave the
 * same way.
 *
 * URL-decoding happens once per matched segment so handlers receive the
 * decoded value (`"hello world"`, not `"hello%20world"`). A rest value is
 * its segments decoded one by one and joined with `/`.
 *
 * URLPattern would do all of this, but it is not a global in Node 22. Doing
 * it by hand keeps the http source dependency-free.
 */

export interface PathMatcher {
  /** Try to match a concrete pathname. Returns the resolved params on success, null on miss. */
  match(pathname: string): Readonly<Record<string, string>> | null;
  /**
   * {@link match} over a pathname already split by {@link tokenisePath}.
   * Optional so a hand-written matcher on a public pattern claim stays
   * valid; callers fall back to {@link match}.
   *
   * @internal
   */
  matchSegments?(
    parts: readonly string[],
  ): Readonly<Record<string, string>> | null;
  /** Original pattern, e.g. `/orders/:id`. */
  readonly pattern: string;
  /** Names of `:param` segments in the pattern, in declaration order. */
  readonly paramNames: readonly string[];
  /** Name of the trailing `*name` rest segment, when the pattern has one. */
  readonly rest: string | undefined;
  /**
   * The pattern with each `:name` written `:` and the rest segment `*`, so
   * two patterns that match exactly the same paths compare equal:
   * `/orders/:id` and `/orders/:orderId` are both `/orders/:`.
   */
  readonly shape: string;
  /** Segment kinds in order, used to rank two matching patterns. */
  readonly kinds: readonly SegmentKind[];
}

/** What one pattern segment is, from most to least specific. */
export type SegmentKind = "literal" | "param" | "rest";

/**
 * Literal prefix before the first parameter or rest segment, used for mount
 * conflict checks and for the prefix a rest route claims.
 */
export function staticPathPrefix(pattern: string): string {
  const segments = tokenisePath(pattern);
  const literals: string[] = [];
  for (const segment of segments) {
    if (segment.startsWith(":") || segment.startsWith("*")) break;
    literals.push(segment);
  }
  return literals.length === 0 ? "/" : `/${literals.join("/")}`;
}

interface CompiledSegment {
  readonly kind: SegmentKind;
  /** Literal text, or the parameter or rest name. */
  readonly value: string;
}

/**
 * Split a pattern or pathname on `/`, dropping empty segments. The
 * dispatcher calls it once per request and hands the segments to every
 * route's {@link PathMatcher.matchSegments}.
 */
export function tokenisePath(value: string): string[] {
  const segments: string[] = [];
  let start = 0;
  for (let i = 0; i <= value.length; i++) {
    if (i === value.length || value.charCodeAt(i) === 47) {
      if (i > start) segments.push(value.slice(start, i));
      start = i + 1;
    }
  }
  return segments;
}

function invalidPattern(pattern: string, reason: string): Error {
  return rcError("RC5003", undefined, {
    message: `http() source: invalid path "${pattern}": ${reason}`,
  });
}

function compileSegment(
  segment: string,
  pattern: string,
  last: boolean,
): CompiledSegment {
  if (segment.startsWith(":")) {
    const name = segment.slice(1);
    if (name === "") throw invalidPattern(pattern, "empty parameter name");
    if (name.includes("*")) {
      throw invalidPattern(
        pattern,
        `parameter name "${name}" must not hold "*"`,
      );
    }
    return { kind: "param", value: name };
  }
  if (segment.startsWith("*")) {
    const name = segment.slice(1);
    if (name === "") throw invalidPattern(pattern, "empty rest segment name");
    if (name.includes("*")) {
      throw invalidPattern(
        pattern,
        `rest segment name "${name}" must not hold "*"`,
      );
    }
    if (!last) {
      throw invalidPattern(
        pattern,
        `a rest segment "*${name}" must be the last segment, and a pattern holds at most one`,
      );
    }
    return { kind: "rest", value: name };
  }
  if (segment.includes("*")) {
    throw invalidPattern(
      pattern,
      `"*" is allowed only at the start of the last segment ("*rest")`,
    );
  }
  return { kind: "literal", value: segment };
}

function decodeSegment(token: string): string | null {
  try {
    return decodeURIComponent(token);
  } catch {
    // Malformed percent-encoding: a non-match rather than a decode error
    // surfaced to the client.
    return null;
  }
}

/**
 * Compile a pattern string into a {@link PathMatcher}. Throws `RC5003` on a
 * malformed pattern (an empty `:` or `*` name, a rest segment that is not
 * last) so misconfiguration fails at startup rather than per request.
 */
export function compilePathMatcher(pattern: string): PathMatcher {
  const tokens = tokenisePath(pattern);
  const segments = tokens.map((seg, i) =>
    compileSegment(seg, pattern, i === tokens.length - 1),
  );
  const paramNames = segments
    .filter((s) => s.kind === "param")
    .map((s) => s.value);
  const restSegment =
    segments.at(-1)?.kind === "rest" ? segments.at(-1) : undefined;
  const fixed = restSegment === undefined ? segments : segments.slice(0, -1);
  const shape =
    "/" +
    segments
      .map((s) =>
        s.kind === "literal" ? s.value : s.kind === "param" ? ":" : "*",
      )
      .join("/");

  function matchSegments(
    parts: readonly string[],
  ): Readonly<Record<string, string>> | null {
    if (restSegment === undefined) {
      if (parts.length !== fixed.length) return null;
    } else if (parts.length < fixed.length) {
      return null;
    }
    const params: Record<string, string> = {};
    for (let i = 0; i < fixed.length; i++) {
      const seg = fixed[i]!;
      const token = parts[i]!;
      if (seg.kind === "literal") {
        if (seg.value !== token) return null;
        continue;
      }
      const decoded = decodeSegment(token);
      if (decoded === null) return null;
      params[seg.value] = decoded;
    }
    if (restSegment !== undefined) {
      const rest: string[] = [];
      for (const token of parts.slice(fixed.length)) {
        const decoded = decodeSegment(token);
        if (decoded === null) return null;
        rest.push(decoded);
      }
      params[restSegment.value] = rest.join("/");
    }
    return Object.freeze(params);
  }

  return {
    pattern,
    paramNames,
    rest: restSegment?.value,
    shape,
    kinds: segments.map((s) => s.kind),
    match(pathname: string): Readonly<Record<string, string>> | null {
      return matchSegments(tokenisePath(pathname));
    },
    matchSegments,
  };
}

/**
 * Whether a pattern is the literal path `pathname`: it has no parameter, and
 * the path is written as the pattern is. No other pattern that matches the
 * path is as specific, so it needs no ranking.
 */
export function isLiteralPath(matcher: PathMatcher, pathname: string): boolean {
  return (
    matcher.pattern === pathname &&
    matcher.kinds.every((kind) => kind === "literal")
  );
}

/**
 * Rank two patterns that both matched one pathname: negative when `a` is
 * more specific, positive when `b` is, zero when they tie.
 *
 * Segment by segment, literal beats `:param` beats `*rest`. When one pattern
 * runs out first, the other carries on with its rest segment, which then
 * matched zero segments: the pattern that consumed the path exactly wins.
 */
export function compareSpecificity(a: PathMatcher, b: PathMatcher): number {
  const rank: Record<SegmentKind, number> = { literal: 0, param: 1, rest: 2 };
  const length = Math.max(a.kinds.length, b.kinds.length);
  for (let i = 0; i < length; i++) {
    const left = a.kinds[i];
    const right = b.kinds[i];
    if (left === right) continue;
    // Both matched the same path, so the shorter one ended exactly where the
    // longer one's rest segment matched nothing.
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    return rank[left] - rank[right];
  }
  return 0;
}
