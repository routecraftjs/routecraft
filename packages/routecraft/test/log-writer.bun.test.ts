import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  closeSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pino } from "pino";
import { createLogger, DEFAULT_REDACT, type Logger } from "../src/logger.ts";
import { serializeError } from "../src/shared/log-error.ts";
import { LineFormat } from "../src/shared/log-line.ts";
import { Redaction } from "../src/shared/log-redaction.ts";
import { destinationFor } from "../src/shared/log-destination.ts";

type Write = (logger: Logger) => void;
type Line = Record<string, unknown>;

const shape = (redact: readonly string[]) => ({
  levelKey: "level",
  timeKey: "time",
  now: () => "1",
  messageKey: "msg",
  redaction: new Redaction(redact),
  strict: false,
});

/** One line as our writer builds it, without a destination. */
const ours = (
  redact: readonly string[],
  first: unknown,
  message?: string,
): string => new LineFormat(shape(redact)).line("info", first, message);

/** The same line as pino writes it with the settings the logger used to have. */
function pinos(
  redact: readonly string[],
  first: unknown,
  message?: string,
): string {
  let line = "";
  const logger = pino(
    {
      base: null,
      timestamp: () => ',"time":1',
      formatters: { level: (label) => ({ level: label }) },
      serializers: { err: serializeError },
      redact: [...redact],
    },
    { write: (text: string) => void (line = text) },
  );
  logger.info(first as Line, message as string);
  return line;
}

async function inTemp(
  run: (dir: string) => void | Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "craft-log-writer-"));
  try {
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const written = (write: Write): Line => {
  const dir = mkdtempSync(join(tmpdir(), "craft-log-writer-"));
  try {
    const file = join(dir, "app.log");
    write(createLogger({ level: "trace", file }));
    return JSON.parse(readFileSync(file, "utf8")) as Line;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

describe("a line beside pino's", () => {
  class Point {
    constructor(
      readonly x: number,
      readonly y: number,
    ) {}
  }
  const cause = new Error("socket closed");
  const failure = Object.assign(new TypeError("send failed", { cause }), {
    rc: "RC5001",
    port: 25,
  });

  /**
   * @case Every kind of value a line may carry
   * @preconditions The same call on our writer and on a real pino logger with the settings the default logger had
   * @expectedResult The two lines are the same text
   */
  test.each<[string, unknown, string | undefined]>([
    ["a message alone", "Started", undefined],
    ["quotes, line breaks and controls", 'a "b"\n\u0001\\ \ud800', undefined],
    ["an empty message", { a: 1 }, ""],
    ["no message", { a: 1 }, undefined],
    ["the message of the error", { err: new Error("bad") }, undefined],
    ["a message in the fields", { msg: "said", err: cause }, undefined],
    ["an error for fields", new Error("bad"), undefined],
    ["null for fields", null, "seen"],
    ["numbers JSON has no word for", { a: NaN, b: Infinity, c: -0 }, "m"],
    ["what JSON leaves out", { f() {}, u: undefined, s: Symbol("s") }, "m"],
    [
      "a date, a class and a map",
      { d: new Date(0), p: new Point(1, 2), m: new Map([[1, 2]]) },
      "m",
    ],
    ["keys that need quoting", { 'a"b': 1, "service.name": "x", ü: 2 }, "m"],
    ["nested values", { a: { b: [1, null, undefined, { c: "d" }] } }, "m"],
    ["an error with a cause and fields", { err: failure }, "m"],
    ["an err that is no error", { err: "text" }, "m"],
    ["an err that is null", { err: null }, "m"],
    ["an error under another key", { error: failure }, "m"],
    ["a bigint", { n: 12345678901234567890n, in: { n: 5n } }, "m"],
  ])("writes %s as pino does", (_name, first, message) => {
    expect(ours([], first, message)).toBe(pinos([], first, message));
  });

  /**
   * @case The redaction paths and what they name
   * @preconditions One line with nested objects, arrays and odd keys, written by both with the same paths
   * @expectedResult The two lines read the same
   */
  test.each<[string[]]>([
    [["a"]],
    [["a.b"]],
    [["a.b.c"]],
    [["a.missing.c"]],
    [["list[*].secret"]],
    [["list.*.secret"]],
    [["list[0].secret"]],
    [["list[*]"]],
    [["*.secret"]],
    [["*.b.c"]],
    [["a.*"]],
    [["*.*.secret"]],
    [["*"]],
    [["msg"]],
    [['odd["x-token"]']],
    [["odd['x-token']"]],
    [["odd[x-token]"]],
    [['odd["a.b"]']],
    [['["x-top"]']],
    [["[`x-top`]"]],
    [["err.message"]],
    [["err.config.token"]],
    [["text.length"]],
    [["none.at.all"]],
    [["a.b", "a"]],
    [["a", "a.b"]],
    [["*.secret", "a.b.c"]],
  ])("hides what %j names, as pino does", (paths) => {
    const line = {
      a: { b: { c: 1, d: [2] }, secret: "s" },
      list: [{ secret: "s", n: 1 }, { n: 2 }, "text"],
      odd: { "x-token": "t", "a.b": "t", y: null, secret: undefined },
      deep: { one: { secret: "s" }, two: 2 },
      "x-top": "t",
      text: "plain",
      err: Object.assign(new Error("bad"), { config: { token: "t" } }),
    };
    const before = structuredClone({ ...line, err: undefined });

    expect(JSON.parse(ours(paths, line, "m"))).toEqual(
      JSON.parse(pinos(paths, line, "m")),
    );
    expect({ ...line, err: undefined }).toEqual(before);
    expect(line.err.message).toBe("bad");
  });

  /**
   * @case Which paths can be read
   * @preconditions Paths of every malformed kind, and some that are odd but read
   * @expectedResult Our writer and pino refuse the same ones
   */
  test("refuses the paths pino refuses", () => {
    const refused = (attempt: () => unknown): boolean => {
      try {
        attempt();
        return false;
      } catch {
        return true;
      }
    };
    const paths = [
      ...DEFAULT_REDACT,
      ...["", ".", "a..b", "a,b", "a[b", "a]b", "a]", 'a["b]', "a['b\"]", "["],
      ...[".a", "a.", "a[b]", "a[0][1]", 'a["b"].c', "a b", "$.x", "a[*][*]"],
    ];
    const ourRefusals = paths.filter((path) =>
      refused(() => new Redaction([path])),
    );
    expect(ourRefusals).toEqual(
      paths.filter((path) => refused(() => pino({ redact: [path] }))),
    );
    expect(ourRefusals.length).toBeGreaterThan(5);
  });
});

describe("a line", () => {
  /**
   * @case Values that make JSON.stringify throw, or throw when read
   * @preconditions A cycle, a throwing getter at the top and nested, a throwing toJSON and a proxy that refuses to be listed, each beside a good field
   * @expectedResult No call throws, and the line keeps the good field and says what could not be written
   */
  test("never throws and keeps what it can", () => {
    const cyclic: Line = { name: "loop" };
    cyclic["self"] = cyclic;
    const trap = {
      get value(): string {
        throw new Error("no");
      },
      good: 1,
    };
    const refusing = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error("no");
        },
      },
    );

    expect(written((l) => l.info({ cyclic, good: 1 }, "m"))).toMatchObject({
      cyclic: { name: "loop", self: "[Circular]" },
      good: 1,
      msg: "m",
    });
    expect(written((l) => l.info(trap, "m"))).toMatchObject({
      value: "[Unreadable]",
      good: 1,
      msg: "m",
    });
    expect(written((l) => l.info({ trap }, "m"))["trap"]).toEqual({
      value: "[Unreadable]",
      good: 1,
    });
    const json = {
      toJSON() {
        throw new Error("no");
      },
    };
    expect(written((l) => l.info({ json, good: 1 }, "m"))).toMatchObject({
      json: "[Unreadable]",
      good: 1,
    });
    expect(written((l) => l.child(trap).info("m"))).toMatchObject({
      value: "[Unreadable]",
      good: 1,
    });
    expect(written((l) => l.child(refusing).info("child"))).toMatchObject({
      msg: "child",
    });
    expect(written((l) => l.info(refusing, "still said"))).toMatchObject({
      level: "info",
      msg: "still said",
    });
  });

  /**
   * @case A live object that holds a cycle and reaches very far
   * @preconditions Two hundred objects that all refer to each other
   * @expectedResult The line is written within a second and is bounded in size
   */
  test("does not follow a graph without end", () => {
    const nodes = Array.from({ length: 200 }, () => ({}) as Line);
    for (const node of nodes) nodes.forEach((to, at) => (node[`n${at}`] = to));

    const started = performance.now();
    const line = ours([], { graph: nodes[0] }, "m");

    expect(performance.now() - started).toBeLessThan(1000);
    expect(line.length).toBeLessThan(1_000_000);
    expect(JSON.parse(line)).toMatchObject({ msg: "m" });
  });

  /**
   * @case A key that is bound and then given again
   * @preconditions A child with a route, a child of it with another, and a line that names a third; a child that binds `level`, and one that binds `time` and `msg`; a bigint beside a repeated key
   * @expectedResult Each line has the key once with the latest value, starts with its own level, and the bigint keeps its digits
   */
  test("writes a repeated key once", () =>
    inTemp((dir) => {
      const file = join(dir, "app.log");
      const one = createLogger({ level: "info", file }).child({ route: "a" });
      one.child({ route: "b", n: 1 }).info("second");
      one.info({ route: "c", time: 7 }, "third");
      one.child({ level: "none" }).info("fourth");
      one.child({ time: 5, msg: "bound" }).info({ 7: "seven" }, "fifth");
      one
        .child({ id: 9007199254740993n, route: "d" })
        .info({ route: "e" }, "m");

      const [second, third, fourth, fifth, sixth] = readFileSync(
        file,
        "utf8",
      ).split("\n");
      expect(fifth!.match(/"(time|msg)"/g)).toHaveLength(2);
      expect(JSON.parse(fifth!)).toMatchObject({
        time: 5,
        msg: "fifth",
        7: "seven",
      });
      expect(sixth).toStartWith('{"level":"info","time":');
      expect(sixth).toContain('"route":"e","id":9007199254740993,"msg":"m"}');
      expect(second!.match(/"route"/g)).toHaveLength(1);
      expect(JSON.parse(second!)).toMatchObject({ route: "b", n: 1 });
      expect(third!.match(/"(route|time)"/g)).toHaveLength(2);
      expect(JSON.parse(third!)).toMatchObject({ route: "c", time: 7 });
      expect(JSON.parse(fourth!)).toMatchObject({ level: "info", route: "a" });
    }));

  /**
   * @case An object whose toJSON answers with the key it is asked for
   * @preconditions Nested under a field, plain, on the way to a redacted path, and beside a bigint
   * @expectedResult It is given its own key each time, as JSON.stringify does
   */
  test("tells toJSON its key", () => {
    const item = { toJSON: (key: string) => ({ key }) };
    const payload = { item };
    for (const line of [
      ours([], { payload }, "m"),
      ours(["payload.item.unused"], { payload }, "m"),
      ours([], { payload: { item, big: 1n } }, "m"),
    ]) {
      expect(JSON.parse(line)).toMatchObject({
        payload: { item: { key: "item" } },
      });
    }
  });

  /**
   * @case A credential inside an object that prints through toJSON
   * @preconditions A `headers` object whose toJSON returns an authorization header, as Bun's Headers do
   * @expectedResult The header is redacted
   */
  test("redacts what toJSON returns", () => {
    const headers = { toJSON: () => ({ authorization: "Bearer t", a: "b" }) };
    expect(written((l) => l.info({ headers }, "m"))["headers"]).toEqual({
      authorization: "[Redacted]",
      a: "b",
    });
    const real = new Headers({ authorization: "Bearer t" });
    expect(
      JSON.stringify(written((l) => l.info({ headers: real }, "m"))),
    ).not.toContain("Bearer");
  });
});

describe("serializeError, for errors that hold errors", () => {
  /**
   * @case An aggregate, a cause that is its own cause, a frozen error that refers to itself, and one with a property that throws
   * @preconditions Each error serialized
   * @expectedResult It ends, names the parts, and leaves the error as it was
   */
  test("ends on cycles and lists an aggregate", () => {
    const many = new AggregateError([new TypeError("one"), "two"], "many");
    expect(serializeError(many)).toMatchObject({
      type: "AggregateError",
      aggregateErrors: [{ type: "TypeError", message: "one" }, "two"],
    });

    const loop = new Error("loop");
    loop.cause = loop;
    expect(serializeError(loop)).toMatchObject({
      message: "loop",
      stack: expect.stringContaining("causes have become circular") as string,
    });

    const own: Error & { again?: unknown } = new Error("own");
    own.again = own;
    Object.freeze(own);
    expect(serializeError(own)).toMatchObject({ again: "[Circular]" });

    const partly = Object.defineProperty(new Error("kept"), "request", {
      enumerable: true,
      get() {
        throw new Error("no");
      },
    });
    expect(serializeError(partly)).toMatchObject({
      message: "kept",
      request: "[Unreadable]",
    });
  });
});

describe("where the lines go", () => {
  /**
   * @case The process exits right after its last line
   * @preconditions A process that writes 2,000 lines to stdout, a pipe here, and calls process.exit in the same tick
   * @expectedResult All lines arrive, in order
   */
  test("loses no line to a process that exits right after", () => {
    const core = JSON.stringify(join(import.meta.dir, "../src/logger.ts"));
    const outcome = spawnSync(
      process.execPath,
      [
        "-e",
        `const { createLogger } = await import(${core});
         const logger = createLogger({ level: "info" });
         for (let n = 0; n < 2000; n++) logger.info({ n, pad: "x".repeat(200) }, "line");
         process.exit(0);`,
      ],
      { encoding: "utf8", maxBuffer: 1e8 },
    );
    const lines = outcome.stdout.trim().split("\n");
    expect(lines).toHaveLength(2000);
    expect(lines.map((line) => (JSON.parse(line) as { n: number }).n)).toEqual(
      Array.from({ length: 2000 }, (_, n) => n),
    );
  });

  /**
   * @case A pipe that is full because its reader is slow
   * @preconditions A process whose stdout is a non-blocking pipe writes 1 MB of lines while the reader sleeps before it reads
   * @expectedResult Every line arrives whole
   */
  test("waits for a full pipe", () => {
    const core = JSON.stringify(join(import.meta.dir, "../src/logger.ts"));
    const script = `const { createLogger } = await import(${core});
      process.stdout.write("");
      const logger = createLogger({ level: "info" });
      for (let n = 0; n < 1000; n++) logger.info({ n, pad: "x".repeat(1000) }, "line");`;
    const outcome = spawnSync(
      "sh",
      ["-c", '"$0" -e "$1" | { sleep 0.5; cat; }', process.execPath, script],
      { encoding: "utf8", maxBuffer: 1e8 },
    );
    const lines = outcome.stdout.trim().split("\n");
    expect(lines).toHaveLength(1000);
    for (const line of lines) JSON.parse(line);
  });

  /**
   * @case A reader that goes away
   * @preconditions A process that writes many lines into a pipe whose reader takes one line and exits
   * @expectedResult The process finishes its work and exits with 0
   */
  test("outlives the reader of its pipe", () =>
    inTemp((dir) => {
      const core = JSON.stringify(join(import.meta.dir, "../src/logger.ts"));
      const done = JSON.stringify(join(dir, "done"));
      const script = `const { createLogger } = await import(${core});
        const logger = createLogger({ level: "info" });
        for (let n = 0; n < 5000; n++) logger.info({ n, pad: "x".repeat(500) }, "line");
        (await import("node:fs")).writeFileSync(${done}, "yes");`;
      spawnSync(
        "sh",
        ["-c", '"$0" -e "$1" | head -n 1', process.execPath, script],
        { encoding: "utf8" },
      );
      expect(readFileSync(join(dir, "done"), "utf8")).toBe("yes");
    }));

  /**
   * @case A destination that is closed under the logger
   * @preconditions A file descriptor that was closed before the write
   * @expectedResult The write returns, and the failure is said once
   */
  test("does not throw when it cannot write", () =>
    inTemp((dir) => {
      const module = JSON.stringify(
        join(import.meta.dir, "../src/shared/log-destination.ts"),
      );
      const outcome = spawnSync(
        process.execPath,
        [
          "-e",
          `const { destinationFor } = await import(${module});
           const write = destinationFor(987);
           write("a\\n"); write("b\\n");`,
        ],
        { encoding: "utf8" },
      );
      expect(outcome.status).toBe(0);
      expect(outcome.stderr.match(/could not be written/g)).toHaveLength(1);

      const file = join(dir, "plain.log");
      writeFileSync(file, "");
      const fd = openSync(file, "a");
      const write = destinationFor(fd);
      write("one\n");
      write("two ü\n");
      closeSync(fd);
      expect(readFileSync(file, "utf8")).toBe("one\ntwo ü\n");
    }));
});

describe("createLogger({ level })", () => {
  /**
   * @case Level methods passed around without their logger
   * @preconditions Every threshold, each level called detached
   * @expectedResult No call throws, and exactly the levels `isLevelEnabled` names are written
   */
  test("agrees with isLevelEnabled, detached methods included", () =>
    inTemp((dir) => {
      const levels = [
        "trace",
        "debug",
        "info",
        "warn",
        "error",
        "fatal",
      ] as const;
      for (const threshold of [...levels, "silent"] as const) {
        const file = join(dir, `${threshold}.log`);
        const logger = createLogger({ level: threshold, file });
        for (const level of levels) {
          const { [level]: write } = logger;
          write(level);
        }
        const seen = readFileSync(file, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => (JSON.parse(line) as Line)["level"]);
        expect(seen).toEqual(levels.filter((l) => logger.isLevelEnabled(l)));
        expect(seen).toEqual(
          threshold === "silent" ? [] : levels.slice(levels.indexOf(threshold)),
        );
      }
    }));

  /**
   * @case A level that is no level, from code without types
   * @preconditions `createLogger({ level: "verbose" })`
   * @expectedResult RC5003 naming the levels
   */
  test("refuses a level that is none", () => {
    expect(() => createLogger({ level: "verbose" as "info" })).toThrow(
      expect.objectContaining({ rc: "RC5003" }),
    );
  });
});
