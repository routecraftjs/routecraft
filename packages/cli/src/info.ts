/**
 * `craft info`: what `craft start` would load from a project, without
 * starting it.
 *
 * Answers "why isn't my capability loading" from the same steps `start`
 * takes, up to the point where a context would be built: no plugin binds, no
 * port opens and no source runs. The modules themselves are imported, so
 * what they do at import time still happens. A fault that only binding a
 * plugin or starting a route shows is `start`'s alone to report.
 */

import { join, resolve } from "node:path";
import {
  getProjectDiscoverers,
  installedPluginIds,
  isRouteBuilder,
  rcError,
  type CraftConfig,
  type Logger,
} from "@routecraft/routecraft";
import type { ExecResult } from "./exec.js";
import { displayPath, isDirectory } from "./project.js";
import { toolingOf } from "./tooling.js";
import { messageOf } from "./util.js";
import {
  applyDiscoverers,
  CONVENTION_FOLDERS,
  loadCapabilities,
  loadConfig,
  loadFailure,
  locateProject,
  projectContentRoot,
  withFolderPlugins,
  type LoadedCapability,
} from "./start.js";

/**
 * Describe a project.
 *
 * @param dir - Project root, defaulting to the current directory
 * @returns Exit 0 with the description, or 1 when `craft start` could not
 *   load the project either: what was found, and why it stopped
 */
export async function infoCommand(
  dir: string | undefined,
): Promise<ExecResult> {
  const root = resolve(process.cwd(), dir ?? ".");
  const configPath = locateProject(root);
  if (typeof configPath !== "string") {
    return { code: 1, error: configPath.error };
  }
  const found: string[] = [
    `Project ${root}`,
    `  config   ${displayPath(root, configPath)}`,
  ];
  const stopped = (error: string): ExecResult => ({
    code: 1,
    output: found.join("\n"),
    error,
  });

  let config: CraftConfig;
  try {
    config = await loadConfig(configPath);
  } catch (error: unknown) {
    return stopped(loadFailure(root, configPath, error));
  }

  const notes: string[] = [];
  try {
    config = { ...config, logger: noteTo(notes) };
    const contentRoot = projectContentRoot(root, config.logger);
    found.push(`  content  ${contentRoot}`, ...notes.splice(0).map(indent), "");
    found.push("Folders", ...folders(contentRoot), "");

    config = await withFolderPlugins(root, contentRoot, config);
    const pluginNotes = notes.splice(0);
    try {
      // An agents/ folder installs plugins too, so the list waits for it.
      config = await applyDiscoverers(root, contentRoot, config);
    } finally {
      found.push(
        "Plugins",
        ...installedPluginIds(config).map(indent),
        ...pluginNotes.map(indent),
        "",
      );
    }
    if (notes.length > 0) {
      found.push("Skills and agents", ...notes.splice(0).map(indent), "");
    }
    await toolingOf(config);

    const capabilities = await loadCapabilities(
      root,
      contentRoot,
      config.logger!,
    );
    const rows = routes(capabilities);
    found.push("Capabilities", ...table(rows));
    notes.length = 0;
    const twice = rows.find(({ id }, at) =>
      rows.some((other, index) => index < at && other.id === id),
    );
    if (twice !== undefined) {
      const files = rows.filter(({ id }) => id === twice.id);
      throw rcError("RC1002", undefined, {
        message: `Duplicate route id: ${twice.id} (${files.map(({ where }) => where).join(", ")})`,
      });
    }
    return { code: 0, output: found.join("\n") };
  } catch (error: unknown) {
    // What the discoverers said before one of them failed.
    found.push(...notes.map(indent));
    return stopped(messageOf(error));
  }
}

/**
 * A logger that keeps the lines `craft start` writes while it loads, which
 * already name each file and which side a field came from.
 */
function noteTo(notes: string[]): Logger {
  const quiet = (): void => {};
  const note: Logger["info"] = (...args: unknown[]) => {
    const message = args.find((arg) => typeof arg === "string");
    if (message !== undefined) notes.push(message as string);
  };
  const logger: Logger = {
    child: () => logger,
    isLevelEnabled: () => true,
    trace: quiet,
    debug: quiet,
    info: note,
    warn: note,
    error: note,
    fatal: note,
  };
  return logger;
}

/** Each convention folder, and each one a package claimed, present or not. */
function folders(contentRoot: string): string[] {
  const names = new Set([
    ...CONVENTION_FOLDERS,
    ...getProjectDiscoverers().map(({ folder }) => folder),
  ]);
  return [...names].map((name) =>
    indent(
      `${`${name}/`.padEnd(14)} ${isDirectory(join(contentRoot, name)) ? "found" : "absent"}`,
    ),
  );
}

interface RouteRow {
  readonly id: string;
  readonly where: string;
}

function routes(capabilities: readonly LoadedCapability[]): RouteRow[] {
  return capabilities.flatMap(({ where, routes }) =>
    routes
      .flatMap((route) => (isRouteBuilder(route) ? route.build() : [route]))
      .map(({ id }) => ({ id, where })),
  );
}

/** The builder gives a route without `.id()` a new UUID on every build. */
const GENERATED_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function table(rows: readonly RouteRow[]): string[] {
  if (rows.length === 0) return [indent("none")];
  const named = rows.map(({ id, where }) => ({
    id: GENERATED_ID.test(id) ? "(no id)" : id,
    where,
  }));
  const width = Math.max(...named.map(({ id }) => id.length));
  return named.map(({ id, where }) => indent(`${id.padEnd(width)}  ${where}`));
}

function indent(line: string): string {
  return `  ${line}`;
}
