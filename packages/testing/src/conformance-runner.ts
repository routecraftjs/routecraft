/** The matchers the conformance suite calls on a runner's `expect`. */
export interface ConformanceMatchers {
  toBe(expected: unknown): unknown;
  toEqual(expected: unknown): unknown;
  toBeDefined(): unknown;
  toBeUndefined(): unknown;
  toBeGreaterThanOrEqual(expected: number): unknown;
  toBeInstanceOf(expected: unknown): unknown;
  toHaveLength(expected: number): unknown;
  toMatchObject(expected: object): unknown;
  toThrow(expected?: unknown): unknown;
}

/** A runner's `expect`, as far as the conformance suite uses it. */
export interface ConformanceExpect {
  (actual: unknown): ConformanceMatchers & {
    readonly not: ConformanceMatchers;
    readonly rejects: ConformanceMatchers;
    readonly resolves: ConformanceMatchers;
  };
  objectContaining(expected: object): unknown;
}

/**
 * The test runner the conformance suite registers its cases with. The
 * exports of `bun:test` and of Vitest both satisfy it.
 */
export interface ConformanceRunner {
  describe(name: string, body: () => void): unknown;
  test(name: string, body: () => void | Promise<void>): unknown;
  afterEach(body: () => void | Promise<void>): unknown;
  expect: ConformanceExpect;
}
