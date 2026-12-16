import { describe, test, expect } from "bun:test";
import {
  compilePathMatcher,
  compareSpecificity,
  staticPathPrefix,
  tokenisePath,
} from "../src/plugins/http/path-matcher.ts";

describe("path matcher rest segments", () => {
  /**
   * @case A rest segment matches zero, one and many segments
   * @preconditions the pattern "/files/*rest"
   * @expectedResult /files gives rest "", /files/a gives "a", /files/a/b gives "a/b"; /other misses
   */
  test("matches zero or more trailing segments", () => {
    const matcher = compilePathMatcher("/files/*rest");
    expect(matcher.match("/files")).toEqual({ rest: "" });
    expect(matcher.match("/files/a")).toEqual({ rest: "a" });
    expect(matcher.match("/files/a/b/")).toEqual({ rest: "a/b" });
    expect(matcher.match("/other/a")).toBeNull();
  });

  /**
   * @case Rest values are decoded per segment
   * @preconditions the pattern "/files/*rest"; a request with %20 in one segment and a malformed % in another
   * @expectedResult the first decodes to a space; the malformed one is a miss
   */
  test("decodes each segment and misses on malformed encoding", () => {
    const matcher = compilePathMatcher("/files/*rest");
    expect(matcher.match("/files/a%20b/c")).toEqual({ rest: "a b/c" });
    expect(matcher.match("/files/a/%E0%A4%A")).toBeNull();
  });

  /**
   * @case A rest segment anywhere but last is refused
   * @preconditions patterns with * in the middle, two rest segments, a * inside a literal, and a * inside a rest or param name
   * @expectedResult each throws RC5003
   */
  test("refuses a rest segment that is not last", () => {
    for (const pattern of [
      "/a/*rest/b",
      "/*a/*b",
      "/a*b",
      "/a/*",
      "/files/*a*b",
      "/files/**",
      "/:a*b",
    ]) {
      expect(() => compilePathMatcher(pattern)).toThrow(
        expect.objectContaining({ rc: "RC5003" }),
      );
    }
  });

  /**
   * @case The static prefix stops at a rest segment
   * @preconditions the patterns "/console/*rest" and "/*rest"
   * @expectedResult "/console" and "/"
   */
  test("stops the static prefix at the rest segment", () => {
    expect(staticPathPrefix("/console/*rest")).toBe("/console");
    expect(staticPathPrefix("/*rest")).toBe("/");
  });

  /**
   * @case Shapes normalise parameter and rest names
   * @preconditions pairs differing only in names
   * @expectedResult equal shapes; a literal differs
   */
  test("normalises shapes", () => {
    expect(compilePathMatcher("/a/:x").shape).toBe(
      compilePathMatcher("/a/:y").shape,
    );
    expect(compilePathMatcher("/a/*r").shape).toBe(
      compilePathMatcher("/a/*s").shape,
    );
    expect(compilePathMatcher("/a/:x").shape).not.toBe(
      compilePathMatcher("/a/b").shape,
    );
  });

  /**
   * @case Specificity ranks literal over param over rest, and an exact match over an empty rest
   * @preconditions patterns that all match their probe path
   * @expectedResult the more specific compares lower
   */
  test("ranks matching patterns", () => {
    const literal = compilePathMatcher("/orders/new");
    const param = compilePathMatcher("/orders/:id");
    const rest = compilePathMatcher("/orders/*rest");
    const root = compilePathMatcher("/*rest");
    expect(compareSpecificity(literal, param)).toBeLessThan(0);
    expect(compareSpecificity(param, rest)).toBeLessThan(0);
    expect(compareSpecificity(rest, root)).toBeLessThan(0);
    expect(
      compareSpecificity(compilePathMatcher("/orders"), rest),
    ).toBeLessThan(0);
    expect(compareSpecificity(param, compilePathMatcher("/orders/:x"))).toBe(0);
  });
});

describe("path matcher over pre-split segments", () => {
  /**
   * @case tokenisePath drops every empty segment
   * @preconditions the empty string, "/", repeated slashes, a trailing slash and a plain path
   * @expectedResult the same segments the old strip-split-filter tokeniser gave
   */
  test("splits on / and drops empty segments", () => {
    const old = (v: string) =>
      v
        .replace(/\/+$/, "")
        .split("/")
        .filter((s) => s !== "");
    for (const value of [
      "",
      "/",
      "//",
      "/a",
      "a/b",
      "/a//b/",
      "/a/b///",
      "//a",
    ]) {
      expect(tokenisePath(value)).toEqual(old(value));
    }
  });

  /**
   * @case matchSegments resolves params from pre-split segments
   * @preconditions literal, param and rest patterns against matching, missing, double-slash and malformed-escape paths
   * @expectedResult each pair gives the expected params, or null on a miss or a malformed escape
   */
  test("matches pre-split segments", () => {
    const cases: [string, string, Record<string, string> | null][] = [
      ["/", "/", {}],
      ["/orders", "/orders/", {}],
      ["/orders/:id", "//orders//7/", { id: "7" }],
      ["/orders/:id", "/orders", null],
      ["/orders/:id", "/orders/%E0%A4%A", null],
      ["/files/*rest", "/files", { rest: "" }],
      ["/files/*rest", "/files/a%20b/c", { rest: "a b/c" }],
      ["/a/:b/c/*d", "/a/x/c/y/z", { b: "x", d: "y/z" }],
      ["/a/:b/c/*d", "/nope", null],
    ];
    for (const [pattern, path, expected] of cases) {
      expect(
        compilePathMatcher(pattern).matchSegments!(tokenisePath(path)),
      ).toEqual(expected);
    }
  });
});
