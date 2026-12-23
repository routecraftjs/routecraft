import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  craft,
  direct,
  jwt,
  noop,
  opsPlugin,
  telemetryPlugin,
} from "@routecraft/routecraft";
import { signHs256, testContext, type TestContext } from "@routecraft/testing";

const { execCommand, EXEC_EXIT } = await import("../src/exec");
const { exchangeCommand, exchangesCommand } = await import("../src/ops");

const SECRET = "cli-exchanges-test-secret-please-change-me";

/** `craft ops exchanges` against a real instance and its real store. */
describe("craft ops exchanges", () => {
  let context: TestContext | undefined;
  let dir: string;
  let options: {
    url: string;
    token: string;
    cwd: string;
    env: NodeJS.ProcessEnv;
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "craft-exchanges-"));
  });

  afterEach(async () => {
    await context?.stop();
    context = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  async function start({ recording }: { recording: boolean }): Promise<void> {
    context = await testContext()
      .with({
        servers: { default: { port: 0, host: "127.0.0.1" } },
        plugins: [
          opsPlugin({
            auth: jwt({
              secret: SECRET,
              issuer: "https://idp.test",
              audience: "https://api.test",
            }),
            tiers: { introspection: "ops:read", dispatch: "ops:dispatch" },
          }),
          ...(recording
            ? [
                telemetryPlugin({
                  sqlite: {
                    dbPath: join(dir, "telemetry.db"),
                    eventFlushInterval: 10,
                  },
                }),
              ]
            : []),
        ],
      })
      .routes([
        craft().id("greet").from(direct()).to(noop()),
        craft()
          .id("explodes")
          .from(direct())
          .transform(() => {
            throw new Error("upstream said no");
          })
          .to(noop()),
      ])
      .build();
    let port: number | undefined;
    context.ctx.on("server:listening", ({ details }) => {
      port = details.port;
    });
    await context.startAndWaitReady();
    options = {
      url: `http://127.0.0.1:${String(port)}`,
      token: signHs256({
        secret: SECRET,
        claims: { scope: "ops:read ops:dispatch" },
      }),
      cwd: dir,
      env: {},
    };
  }

  /** Run both routes, and wait until the store holds how they ended. */
  async function runBoth(): Promise<void> {
    await execCommand("greet", [], options);
    await execCommand("explodes", [], options);
    const settled = async (): Promise<number> => {
      const { output } = await exchangesCommand({ ...options, format: "json" });
      const { items } = JSON.parse(output ?? "{}") as {
        items: { status: string }[];
      };
      return items.filter(({ status }) => status !== "started").length;
    };
    const deadline = Date.now() + 3_000;
    while ((await settled()) < 2 && Date.now() < deadline) {
      await sleep(10);
    }
  }

  /**
   * @case The run history lists what ran, narrows, and pages
   * @preconditions One completed and one failed exchange; then --status failed, then --limit 1 and its cursor
   * @expectedResult Both routes with their statuses; the failed one alone; a page of one naming the cursor, whose next page holds the other
   */
  test("lists, filters and pages", async () => {
    await start({ recording: true });
    await runBoth();

    const all = await exchangesCommand(options);
    expect(all.code).toBe(EXEC_EXIT.ok);
    expect(all.output).toMatch(/greet\s+completed/);
    expect(all.output).toMatch(/explodes\s+failed/);

    const failed = await exchangesCommand({ ...options, status: "failed" });
    expect(failed.output).toMatch(/explodes/);
    expect(failed.output).not.toMatch(/greet/);

    const first = await exchangesCommand({ ...options, limit: "1" });
    const cursor = /More: --after (\S+)/.exec(first.output ?? "")?.[1];
    expect(cursor).toBeDefined();
    const second = await exchangesCommand({
      ...options,
      limit: "1",
      after: cursor!,
    });
    const both = `${first.output}${second.output}`;
    expect(both).toMatch(/greet/);
    expect(both).toMatch(/explodes/);
  });

  /**
   * @case One exchange shows how it ended and the steps it took
   * @preconditions The failed exchange's id, read from the list in raw format
   * @expectedResult Its route, status, error message and a step row
   */
  test("describes one exchange with its steps", async () => {
    await start({ recording: true });
    await runBoth();
    const { output: id } = await exchangesCommand({
      ...options,
      status: "failed",
      format: "raw",
    });
    // Steps are written on their own flush, after the exchange's end.
    let one = await exchangeCommand(id!, options);
    const deadline = Date.now() + 3_000;
    while (!one.output?.includes("OPERATION") && Date.now() < deadline) {
      await sleep(10);
      one = await exchangeCommand(id!, options);
    }
    expect(one.code).toBe(EXEC_EXIT.ok);
    expect(one.output).toMatch(/route\s+explodes/);
    expect(one.output).toMatch(/status\s+failed/);
    expect(one.output).toMatch(/upstream said no/);
    expect(one.output).toMatch(/transform/);
  });

  /**
   * @case A filter the instance refuses is a usage error in its own words
   * @preconditions --status bogus, then --limit nope
   * @expectedResult Exit 2 for both, the first naming an accepted status
   */
  test("reports a refused filter as a usage error", async () => {
    await start({ recording: true });
    const status = await exchangesCommand({ ...options, status: "bogus" });
    expect(status.code).toBe(EXEC_EXIT.usage);
    expect(status.error).toMatch(/completed/);
    const limit = await exchangesCommand({ ...options, limit: "nope" });
    expect(limit.code).toBe(EXEC_EXIT.usage);
  });

  /**
   * @case A 404 names every reading instead of picking one
   * @preconditions An unknown id on a recording instance; the list on an instance that records nothing
   * @expectedResult Both name the tier and the telemetry setting; only the first names the id
   */
  test("says what an absent run history can mean", async () => {
    await start({ recording: true });
    const unknown = await exchangeCommand("nope", options);
    expect(unknown.code).toBe(EXEC_EXIT.refused);
    expect(unknown.error).toMatch(/No exchange "nope".*retention/s);
    await context?.stop();

    await start({ recording: false });
    const list = await exchangesCommand(options);
    expect(list.code).toBe(EXEC_EXIT.refused);
    expect(list.error).toMatch(/introspection tier.*telemetry: \{\}/s);
    expect(list.error).not.toMatch(/retention/);
  });
});
