import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const ENTRY = join(import.meta.dir, "..", "src", "index.ts");
// By path: this package does not depend on the one that reads agents.
const AI = join(import.meta.dir, "..", "..", "ai", "src", "index.ts");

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
   * @case Every plugin the configuration installs is listed, however it was asked for
   * @preconditions `http` set by its config key and nothing in `plugins`
   * @expectedResult The http plugin is among the plugins
   */
  test("lists a plugin a config key installs", async () => {
    const { output } = await infoCommand(
      project({ "craft.config.ts": CONFIG.replace("{}", "{ http: {} }") }),
    );
    expect(output).toMatch(/Plugins\n( {2}.+\n)* {2}routecraft\.http\n/);
  });

  /**
   * @case Agents and skills are described by the file each came from
   * @preconditions `craft info` in its own process, where importing @routecraft/ai registers what reads the folders: a house skill, an agent bundle and in it a skill of the same name; then an agents/ folder and no such import
   * @expectedResult The first names the agent's file and says which skill shadows which; the second exits 1 with the hint `start` gives
   */
  test("says where agents and skills come from", () => {
    const skill = "---\nname: tone\ndescription: d\n---\nBe brief.";
    const agent = "---\nname: aria\ndescription: d\n---\nsystem";
    const info = (files: Record<string, string>) =>
      spawnSync("bun", [ENTRY, "info", project(files)], {
        encoding: "utf8",
        env: { ...process.env, CRAFT_LOG_LEVEL: "silent" },
      });
    const found = info({
      "craft.config.ts": `import ${JSON.stringify(AI)};\n${CONFIG}`,
      "skills/tone.md": skill,
      "agents/aria/AGENT.md": agent,
      "agents/aria/skills/tone.md": skill,
    });
    expect(found.stderr).toBe("");
    expect(found.stdout).toMatch(/Skills: loaded 1 house skill/);
    expect(found.stdout).toMatch(/Agent "aria": loaded from .*AGENT\.md/);
    expect(found.stdout).toMatch(/skill "tone" from .* shadows/);
    // Installed only because the agents/ folder held one.
    expect(found.stdout).toMatch(
      /Plugins\n( {2}.+\n)* {2}routecraft\.ai\.agent\n/,
    );

    const unread = info({
      "craft.config.ts": CONFIG,
      "agents/aria/AGENT.md": agent,
    });
    expect(unread.status).toBe(1);
    expect(unread.stderr).toMatch(/agents.*@routecraft\/ai/s);
  }, 60_000);

  /**
   * @case A route without an id is listed as such
   * @preconditions A capability whose route calls no `.id()`, which the builder gives a new UUID each time
   * @expectedResult The row reads "(no id)" beside the file, not an id nobody can use
   */
  test("does not print a generated id", async () => {
    const { output } = await infoCommand(
      project({
        "craft.config.ts": CONFIG,
        "capabilities/a.ts": ROUTE.replace(`.id("tick")`, ""),
      }),
    );
    expect(output).toMatch(
      /Capabilities\n {2}\(no id\) {2}capabilities\/a\.ts/,
    );
  });

  /**
   * @case Two files declare one route id, which start refuses
   * @preconditions Two capabilities with the id "tick"
   * @expectedResult Exit 1 naming the id and both files, after the list of routes
   */
  test("refuses a duplicate route id as start does", async () => {
    const { code, output, error } = await infoCommand(
      project({
        "craft.config.ts": CONFIG,
        "capabilities/a.ts": ROUTE,
        "capabilities/b.ts": ROUTE,
      }),
    );
    expect(code).toBe(1);
    expect(output).toMatch(/tick\s+capabilities\/b\.ts/);
    expect(error).toMatch(
      /Duplicate route id: tick \(capabilities\/a\.ts, capabilities\/b\.ts\)/,
    );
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
