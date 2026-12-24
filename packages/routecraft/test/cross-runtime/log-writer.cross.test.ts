import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { createLogger } from "@routecraft/routecraft";

/**
 * Cross-runtime contract for the lines `createLogger` writes. Both runtimes
 * put them out with their own `writeSync`, errors and stacks, and a standard
 * stream can be a pipe that takes no more for now.
 */
describe("log lines (cross-runtime contract)", () => {
  /**
   * @case A line with a credential, an error and an object that holds itself
   * @preconditions A logger on a file, read back right after the calls with nothing awaited
   * @expectedResult Both lines are there, the credential is not, and the error has its type, message and stack
   */
  test("are in the file when the call returns", () => {
    const dir = mkdtempSync(join(tmpdir(), "craft-log-cross-"));
    try {
      const file = join(dir, "app.log");
      const logger = createLogger({ level: "info", file }).child({
        route: "r",
      });
      const loop: Record<string, unknown> = { n: 1n };
      loop["self"] = loop;
      logger.info(
        { headers: new Headers({ authorization: "Bearer t" }), loop },
        "Seen",
      );
      logger.error({ err: new TypeError("bad") }, "Failed");

      const text = readFileSync(file, "utf8");
      expect(text).not.toContain("Bearer");
      const [seen, failed] = text
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(seen).toMatchObject({
        level: "info",
        route: "r",
        loop: { n: 1, self: "[Circular]" },
        msg: "Seen",
      });
      expect(failed).toMatchObject({
        err: {
          type: "TypeError",
          message: "bad",
          stack: expect.stringContaining("TypeError: bad") as string,
        },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /**
   * @case More lines than a pipe holds, a reader that starts late, and an exit in the same tick
   * @preconditions A process of the same runtime that has touched `process.stdout`, which may make the pipe non-blocking
   * @expectedResult Every line arrives whole
   */
  test("all reach a slow reader before the process exits", () => {
    const module = JSON.stringify(
      join(import.meta.dirname, "../../src/shared/log-destination.ts"),
    );
    const script = `import(${module}).then(({ destinationFor }) => {
      process.stdout.write("");
      const write = destinationFor(1);
      for (let n = 0; n < 1000; n++) write(JSON.stringify({ n, pad: "x".repeat(1000) }) + "\\n");
      process.exit(0);
    });`;
    const { stdout } = spawnSync(
      "sh",
      ["-c", '"$0" -e "$1" | { sleep 0.3; cat; }', process.execPath, script],
      { encoding: "utf8", maxBuffer: 1e8 },
    );
    const lines = stdout.trim().split("\n");
    expect(lines.map((line) => (JSON.parse(line) as { n: number }).n)).toEqual(
      Array.from({ length: 1000 }, (_, n) => n),
    );
  });
});
