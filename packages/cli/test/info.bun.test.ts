import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const { infoCommand } = await import("../src/info");

/**
 * `craft info` answers what `craft start` would load. The project trees live
 * inside the package so the modules in them resolve the workspace packages.
 */
describe("craft info", () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  function project(files: Record<string, string>): string {
    const root = join(
      import.meta.dir,
      `tmp-info-${Date.now()}-${String(Math.random()).slice(2)}`,
    );
    roots.push(root);
    mkdirSync(root, { recursive: true });
    for (const [name, content] of Object.entries(files)) {
      const target = join(root, name);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content, "utf8");
    }
    return root;
  }

  const CONFIG = [
    `import { defineProject } from "@routecraft/routecraft";`,
    `export default defineProject({});`,
    "",
  ].join("\n");

  /** A route whose source records that somebody subscribed to it. */
  const ROUTE = [
    `import { craft, noop } from "@routecraft/routecraft";`,
    `export default craft().id("tick").from({ subscribe: async () => {`,
    `  globalThis.infoStarted = true;`,
    `} }).to(noop());`,
    "",
  ].join("\n");

  /**
   * @case A project is described without being started
   * @preconditions A plugin whose bind throws and a route whose source records its subscription
   * @expectedResult Exit 0 naming the folders found and absent, the plugin id, and the route with its file; neither the plugin nor the source ran
   */
  test("describes a project and starts nothing", async () => {
    const root = project({
      "craft.config.ts": CONFIG,
      "capabilities/tick/route.ts": ROUTE,
      "plugins/loud.ts": [
        `import { definePlugin } from "@routecraft/routecraft";`,
        `export default definePlugin({ id: "acme.loud", bind() { throw new Error("bound"); } });`,
        "",
      ].join("\n"),
    });
    const result = await infoCommand(root);
    expect(result.error).toBeUndefined();
    expect(result.code).toBe(0);
    expect(result.output).toMatch(/capabilities\/\s+found/);
    expect(result.output).toMatch(/agents\/\s+absent/);
    expect(result.output).toMatch(/acme\.loud/);
    expect(result.output).toMatch(/tick\s+capabilities\/tick\/route\.ts/);
    expect((globalThis as { infoStarted?: boolean }).infoStarted).toBe(
      undefined,
    );
  });

  /**
   * @case A src-nested project reports src as its content root
   * @preconditions capabilities/ under src/
   * @expectedResult The content line names src and the route is listed
   */
  test("names the content root it picked", async () => {
    const root = project({
      "craft.config.ts": CONFIG,
      "src/capabilities/tick.ts": ROUTE,
    });
    const { code, output } = await infoCommand(root);
    expect(code).toBe(0);
    expect(output).toContain(`content  ${join(root, "src")}`);
    expect(output).toMatch(/tick\s+src\/capabilities\/tick\.ts/);
  });

  /**
   * @case A project start could not load keeps what was found up to the failure
   * @preconditions A capability module that exports no routes, and a directory with no config at all
   * @expectedResult Exit 1 for both; the first prints the folders beside an error naming the file, the second names craft.config.ts
   */
  test("reports where loading stopped", async () => {
    const broken = await infoCommand(
      project({
        "craft.config.ts": CONFIG,
        "capabilities/empty.ts": `export const nothing = 1;\n`,
      }),
    );
    expect(broken.code).toBe(1);
    expect(broken.output).toMatch(/capabilities\/\s+found/);
    expect(broken.error).toMatch(/capabilities\/empty\.ts/);

    const missing = await infoCommand(project({}));
    expect(missing.code).toBe(1);
    expect(missing.error).toMatch(/craft\.config\.ts/);
  });
});
