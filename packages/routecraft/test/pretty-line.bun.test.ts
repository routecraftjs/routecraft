import { describe, expect, test } from "bun:test";
import { prettyLine } from "../src/shared/pretty-line.ts";

const at = new Date(2026, 11, 24, 9, 5, 7, 42).getTime();
const line = (fields: Record<string, unknown>): string =>
  JSON.stringify({ level: "info", time: at, pid: 1, hostname: "h", ...fields });

describe("prettyLine", () => {
  /**
   * @case A line with fields, laid out for a person
   * @preconditions A line with a string, a number and a nested field, and one with a message alone
   * @expectedResult Local time, level and message first; each field indented below; the process id and host name left out
   */
  test("puts the message first and each field below it", () => {
    expect(
      prettyLine(line({ msg: "Order taken", route: "orders", n: 2 }), false),
    ).toBe('[09:05:07.042] INFO: Order taken\n    route: "orders"\n    n: 2\n');
    expect(prettyLine(line({ msg: "x", a: { b: [1] } }), false)).toBe(
      '[09:05:07.042] INFO: x\n    a: {\n      "b": [\n        1\n      ]\n    }\n',
    );
    expect(prettyLine(line({ msg: "Alone" }), false)).toBe(
      "[09:05:07.042] INFO: Alone\n",
    );
  });

  /**
   * @case A logged error
   * @preconditions An `err` field with a type, a message and a stack of two rows
   * @expectedResult The stack is printed as rows, not as one JSON string
   */
  test("prints a stack as a stack", () => {
    const err = { type: "Error", message: "bad", stack: "Error: bad\n  at f" };
    expect(prettyLine(line({ msg: "Failed", err }), false)).toBe(
      '[09:05:07.042] INFO: Failed\n    err: {\n      "type": "Error",\n      "message": "bad"\n    }\n    Error: bad\n      at f\n',
    );
  });

  /**
   * @case Values that carry terminal control sequences
   * @preconditions An escape sequence in the message, in a field name, in a value and in a stack
   * @expectedResult None of them reaches the output as a control character
   */
  test("lets no value drive the terminal", () => {
    const evil = "\u001b[2J\u009b1m\u0007";
    const out = prettyLine(
      line({ msg: evil, [evil]: evil, err: { stack: evil } }),
      false,
    );
    // eslint-disable-next-line no-control-regex -- it checks for control characters
    expect(out).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
    expect(out).toContain("\\u001b[2J");
  });

  /**
   * @case Colour, and a line that is not JSON
   * @preconditions The same line with colour on and off; plain text
   * @expectedResult Colour codes only when asked for; the text comes back unchanged
   */
  test("colours when asked to and passes other text through", () => {
    expect(prettyLine(line({ msg: "x" }), true)).toContain("\u001b[32mINFO");
    expect(prettyLine(line({ msg: "x" }), false)).not.toContain("\u001b");
    expect(prettyLine("plain text\n", true)).toBe("plain text\n");
  });
});
