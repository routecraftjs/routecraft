import { join, resolve } from "node:path";
import {
  ContextBuilder,
  getProjectDiscoverers,
  isProject,
  isRouteBuilder,
  isRouteDefinition,
  defaultLogger,
  mergeProjectConfig,
  rcCodeOf,
  rcError,
  shutdownHandler,
  type CraftConfig,
  type CraftContext,
  type Logger,
  type Plugin,
  type AnyRouteBuilder,
  type RouteDefinition,
} from "@routecraft/routecraft";
import { collectRoutes, type CommandOutcome } from "./run.js";
import { messageOf } from "./util.js";
import { toolingOf } from "./tooling.js";
import {
  CONFIG_STEM,
  discoverCapabilityModules,
  discoverPluginModules,
  displayPath,
  findConfigFile,
  isDirectory,
  isPluginInstance,
} from "./project.js";

/**
 * Folders `craft start` discovers. `capabilities` and `plugins` are
 * loaded by the CLI itself; the rest carry meaning the CLI does not
 * have and are handed to a registered project discoverer.
 */
const CAPABILITIES_FOLDER = "capabilities";
const PLUGINS_FOLDER = "plugins";

/**
 * Convention folders whose contents only an ecosystem package can
 * interpret. Present on disk with no discoverer registered is an
 * error, never a silent skip: the symptom would be an agent that is
 * merely absent.
 */
const DISCOVERED_FOLDERS = ["skills", "agents"];

/** Every folder the convention knows, used to pick the content root. */
export const CONVENTION_FOLDERS = [
  CAPABILITIES_FOLDER,
  PLUGINS_FOLDER,
  ...DISCOVERED_FOLDERS,
];

/** Options accepted by {@link startCommand}. */
export interface StartOptions {
  /**
   * Shut down cleanly once the first exchange reaches a terminal
   * outcome: on any route, or on the one route named here. For CI smoke
   * checks and one-shot runs.
   */
  once?: boolean | string;
  /**
   * Give up after this many milliseconds and exit non-zero. Without it
   * a project whose sources never produce an exchange waits forever,
   * which for a CI gate reports as a job timeout rather than as a
   * diagnosis.
   */
  timeoutMs?: number;
}

/**
 * Boot a whole project from the folder convention.
 *
 * Where `craft run` executes one entry file, `start` reads
 * `craft.config.ts` and then discovers what the project declares on
 * disk: capabilities, plugins, and any folder an ecosystem package has
 * claimed through `registerProjectDiscoverer` (`agents/` and `skills/`
 * come from `@routecraft/ai`).
 *
 * Code wins and convention fills the gaps. Anything declared in
 * `craft.config.ts` is left alone; discovery adds what the config did
 * not. Every discovered agent is logged with the file it came from, so
 * precedence is visible in a startup log rather than inferred.
 *
 * @param dir - Project root, defaulting to the current directory
 * @param options - Runtime flags
 */
export async function startCommand(
  dir: string | undefined,
  options: StartOptions = {},
): Promise<CommandOutcome> {
  const root = resolve(process.cwd(), dir ?? ".");
  const onceRoute = typeof options.once === "string" ? options.once : undefined;
  const configPath = locateProject(root);
  if (typeof configPath !== "string") return fail(configPath.error);

  let config: CraftConfig;
  try {
    config = await loadConfig(configPath);
  } catch (error: unknown) {
    return fail(loadFailure(root, configPath, error));
  }

  // The application's own logger from here on, so its startup lines land
  // where the rest of its logs do.
  const log = config.logger ?? defaultLogger();

  try {
    // Inside the guard: picking the content root consults the discoverer
    // registry, which throws on a dependency cycle, and every failure
    // this command can hit belongs in its CommandOutcome rather than as a
    // rejection its caller has to catch.
    const contentRoot = projectContentRoot(root, log);
    log.info(`Starting project "${root}" (content root: "${contentRoot}").`);

    config = await withFolderPlugins(root, contentRoot, config);

    config = await applyDiscoverers(root, contentRoot, config);
    // Refuses a plugin whose commands or logins the command line could not serve.
    await toolingOf(config);

    const builder = new ContextBuilder().with(config);

    for (const { routes } of await loadCapabilities(root, contentRoot, log)) {
      for (const route of routes) builder.routes(route);
    }

    const { context } = await builder.build();
    if (onceRoute !== undefined) {
      const refusal = refuseUnknownRoute(context, onceRoute);
      if (refusal !== undefined) {
        await context.stop();
        return fail(refusal, log);
      }
    }
    shutdownHandler(context);

    // Both watchers subscribe before the first route runs. `start()`
    // emits synchronously before it yields, so anything installed after
    // the call can miss the very events it exists to observe.
    const startupErrors = watchStartupErrors(context);
    const firstExchange =
      onceRoute !== undefined || options.once === true
        ? watchFirstExchange(context, onceRoute)
        : undefined;

    try {
      // `context.start()` deliberately never resolves while a server
      // ingress is held open (see Route.start), so `--once` has to race
      // it rather than await it: awaiting first would mean the flag only
      // worked on projects that were going to exit anyway.
      const started = context.start();
      if (firstExchange === undefined) {
        await started;
        return reportStartup(startupErrors.read(), log);
      }

      const timeout = options.timeoutMs;
      const outcome = await Promise.race([
        firstExchange,
        // Every route finished on its own before any exchange landed.
        started.then(() => "drained" as const),
        ...(timeout === undefined ? [] : [expire(timeout)]),
      ]);

      if (outcome === "drained") {
        await started;
        const startup = reportStartup(startupErrors.read(), log);
        return startup.success && onceRoute !== undefined
          ? fail(
              `Every route finished and "${onceRoute}" produced no exchange.`,
              log,
            )
          : startup;
      }
      if (outcome === "timeout") {
        await context.stop();
        // Same reason as the shutdown path below: a route rejecting during
        // stop must not turn a diagnosed timeout into an unhandled rejection.
        await started.catch(() => undefined);
        const why =
          onceRoute === undefined
            ? "Nothing in this project produced one; check that a source actually fires"
            : `Route "${onceRoute}" produced none; check that its source actually fires`;
        return fail(
          `No exchange reached a terminal outcome within ${String(timeout)}ms. ${why}, or raise --timeout.`,
          log,
        );
      }
      if (outcome === "disabled") {
        const reason = context.disabledRoutes().get(onceRoute!);
        await context.stop();
        await started.catch(() => undefined);
        return fail(
          `Route "${onceRoute}" is disabled by its enabled() predicate, so --once would wait for nothing${reason === undefined ? "." : `: ${reason}`}`,
          log,
        );
      }
      log.info(`Exchange ${outcome}; shutting down (--once).`);
      const shutdown = await context.stop();
      // Attach the start rejection so a route failure during shutdown is
      // reported rather than surfacing as an unhandled rejection.
      await started.catch(() => undefined);
      if (outcome === "failed") {
        return fail(
          "The first exchange failed. See the logged error for the cause.",
          log,
        );
      }
      if (outcome === "refused") {
        return fail(
          "The first exchange was refused by its route. See the log for the reason.",
          log,
        );
      }
      // A forced stop abandoned in-flight work, which is not a clean run
      // whatever the first exchange did. `--once` never reaches
      // `shutdownHandler`, so without this the same binary would report the
      // same event two different ways.
      if (shutdown.forced) {
        return fail(
          `Shutdown was forced after ${String(shutdown.pending.length)} route(s) failed to drain in time${shutdown.pending.length > 0 ? `: ${shutdown.pending.join(", ")}` : ""}. In-flight work was abandoned; raise shutdown.timeout if the work needs longer.`,
          log,
        );
      }
      return reportStartup(startupErrors.read(), log);
    } finally {
      startupErrors.off();
    }
  } catch (error: unknown) {
    return fail(messageOf(error), log);
  }
}

/** The project's config file, or why there is no project at `root`. */
export function locateProject(root: string): string | { error: string } {
  if (!isDirectory(root)) {
    return { error: `Project directory "${root}" does not exist.` };
  }
  return (
    findConfigFile(root) ?? {
      error: `No ${CONFIG_STEM}.ts found in "${root}". A project needs one at its root: it is what pulls plugins and ecosystem packages into the module graph. Create it with \`export default defineProject({ ... })\`, or run a single file with \`craft run <file>\`.`,
    }
  );
}

/**
 * The configuration with the plugins the `plugins/` folder declares merged
 * in, as the application runs with it. `craft connect` reads the clients to
 * log in from the same result, so a client declared by a folder plugin is
 * found there too.
 */
export async function withFolderPlugins(
  root: string,
  contentRoot: string,
  config: CraftConfig,
): Promise<CraftConfig> {
  const pluginsDir = join(contentRoot, PLUGINS_FOLDER);
  if (!isDirectory(pluginsDir)) return config;
  return mergeProjectConfig(config, {
    plugins: await loadPlugins(
      root,
      pluginsDir,
      config.logger ?? defaultLogger(),
    ),
  });
}

/**
 * Read the project configuration from its module: the configuration of the
 * project it default-exports.
 *
 * @throws RC1120 when the default export is not a `defineProject(...)`
 *   result, saying which pre-0.8 shape was found and what to write instead
 */
export async function loadConfig(configPath: string): Promise<CraftConfig> {
  const module = (await import(configPath)) as {
    craftConfig?: unknown;
    default?: unknown;
  };
  if (isProject(module.default)) {
    return module.default.config;
  }
  throw rcError("RC1120", undefined, {
    message: `its default export is ${describeExport(module)}, not a project. ${migration(module)}`,
  });
}

/** Why a config file could not be read, with the fault's code when it has one. */
export function loadFailure(
  root: string,
  configPath: string,
  error: unknown,
): string {
  const code = rcCodeOf(error);
  return `Failed to load ${displayPath(root, configPath)}${code === undefined ? "" : ` (${code})`}: ${messageOf(error)}`;
}

function describeExport(module: {
  craftConfig?: unknown;
  default?: unknown;
}): string {
  const exported = module.default;
  if (isRouteBuilder(exported) || isRouteDefinition(exported)) return "a route";
  if (exported === undefined) {
    return module.craftConfig === undefined
      ? "missing"
      : "missing (the file exports craftConfig instead)";
  }
  return typeof exported === "object" && exported !== null
    ? Array.isArray(exported)
      ? "an array"
      : "a plain object"
    : typeof exported;
}

/** The sentence that takes a pre-0.8 config file to a project. */
function migration(module: {
  craftConfig?: unknown;
  default?: unknown;
}): string {
  if (module.default === undefined && module.craftConfig !== undefined) {
    return "Replace `export const craftConfig = defineConfig({ ... })` with `export default defineProject({ ... })`; the keys stay as they are.";
  }
  if (isRouteBuilder(module.default) || isRouteDefinition(module.default)) {
    return "A config file default-exports `defineProject({ ... })`; routes live under capabilities/, or run one file with `craft run <file>`.";
  }
  return "Write `export default defineProject({ ... })` with the same keys: a plain object and `defineConfig` are the pre-0.8 shapes and are no longer read.";
}

/** Resolve to `"timeout"` after `ms`, without holding the event loop open. */
function expire(ms: number): Promise<"timeout"> {
  return new Promise((settle) => {
    setTimeout(() => settle("timeout"), ms).unref?.();
  });
}

/**
 * Choose between the root-level and `src/`-nested layouts. A project
 * uses one or the other; when both hold convention folders the root
 * wins and the other is reported rather than silently dropped.
 */
export function projectContentRoot(
  root: string,
  log: Logger = defaultLogger(),
): string {
  const src = join(root, "src");
  // Registered folders count too, so a project whose only convention
  // folder comes from an ecosystem package still resolves its layout.
  // Without them, a `src/`-nested project holding just that folder would
  // fall back to the root and boot without what the discoverer provides.
  const folders = [
    ...CONVENTION_FOLDERS,
    ...getProjectDiscoverers().map((d) => d.folder),
  ];
  const rootHas = folders.some((f) => isDirectory(join(root, f)));
  const srcHas = folders.some((f) => isDirectory(join(src, f)));
  if (rootHas && srcHas) {
    log.warn(
      `Convention folders exist both at "${root}" and "${src}". Using the root-level layout; the ones under "src" are ignored. Move them into one place.`,
    );
  }
  if (rootHas) return root;
  return srcHas ? src : root;
}

/**
 * Run every registered discoverer whose folder is present, in order,
 * threading the growing configuration through so a later discoverer
 * sees what an earlier one contributed.
 *
 * A convention folder that needs a discoverer and has none fails here
 * rather than booting a project with an agent quietly missing.
 */
export async function applyDiscoverers(
  projectRoot: string,
  contentRoot: string,
  config: CraftConfig,
): Promise<CraftConfig> {
  const discoverers = getProjectDiscoverers();
  const declared = config;
  let out = config;
  for (const { folder, discover } of discoverers) {
    const directory = join(contentRoot, folder);
    if (!isDirectory(directory)) continue;
    out = mergeProjectConfig(
      out,
      await discover({
        directory,
        contentRoot,
        projectRoot,
        config: out,
        declared,
      }),
    );
  }
  const registered = new Set(discoverers.map((d) => d.folder));
  for (const folder of DISCOVERED_FOLDERS) {
    if (registered.has(folder)) continue;
    if (!isDirectory(join(contentRoot, folder))) continue;
    throw new Error(
      `"${folder}/" exists at "${contentRoot}" but nothing knows how to load it. Install @routecraft/ai and import it for its side effects from ${CONFIG_STEM}.ts:\n\n  import "@routecraft/ai";\n\nA type-only import (\`import type { ... } from "@routecraft/ai"\`) is erased at compile time and does not register anything, so an import statement that looks correct can still produce this error.`,
    );
  }
  return out;
}

/**
 * Import every module under `plugins/` and collect the plugin each one
 * default-exports.
 */
async function loadPlugins(
  root: string,
  dir: string,
  log: Logger,
): Promise<Plugin[]> {
  const out: Plugin[] = [];
  for (const file of discoverPluginModules(dir)) {
    const where = displayPath(root, file);
    const module = await importModule(file, where);
    const exported = module.default;
    if (isPluginInstance(exported)) {
      out.push(exported);
      log.info(`Plugin: loaded from "${where}".`);
      continue;
    }
    if (typeof exported === "function") {
      throw new Error(
        `${where} default-exports a factory, not a plugin instance. A factory needs arguments this runtime cannot invent, so call it in ${CONFIG_STEM}.ts and add the result to \`plugins\`.`,
      );
    }
    throw new Error(
      `${where} must default-export a plugin (a descriptor built with \`definePlugin({ id, ... })\`). Got ${describe(exported)}.`,
    );
  }
  return out;
}

/** A capability module's routes, with its path relative to the project. */
export interface LoadedCapability {
  readonly where: string;
  readonly routes: ReadonlyArray<RouteDefinition | AnyRouteBuilder>;
}

/**
 * Import every module under `capabilities/` and collect the routes each one
 * default-exports.
 */
export async function loadCapabilities(
  root: string,
  contentRoot: string,
  log: Logger,
): Promise<LoadedCapability[]> {
  const dir = join(contentRoot, CAPABILITIES_FOLDER);
  if (!isDirectory(dir)) return [];
  const out: LoadedCapability[] = [];
  for (const file of discoverCapabilityModules(dir)) {
    const where = displayPath(root, file);
    const module = await importModule(file, where);
    const collected = collectRoutes(module.default);
    if (!collected.ok) {
      throw new Error(`${where}: ${collected.reason}`);
    }
    out.push({ where, routes: collected.routes });
    log.info(
      `Capability: loaded ${collected.routes.length} route(s) from "${where}".`,
    );
  }
  return out;
}

/**
 * Why `--once <routeId>` would wait for nothing, or undefined when the route
 * runs. Asked before the start, so a typo is an answer instead of a wait
 * that ends at `--timeout`.
 */
function refuseUnknownRoute(
  context: CraftContext,
  routeId: string,
): string | undefined {
  const ids = context.getRoutes().map((route) => route.definition.id);
  if (ids.includes(routeId)) return undefined;
  // The framework's own routes (health, ops) are not what a check is about.
  const own = ids.filter((id) => !id.startsWith("routecraft."));
  return `--once names route "${routeId}", which this project does not have. ${
    own.length === 0
      ? "No routes were found."
      : `Routes found: ${own.sort().join(", ")}.`
  }`;
}

/** How the first exchange ended, for the `--once` shutdown decision. */
type ExchangeOutcome =
  "completed" | "failed" | "refused" | "dropped" | "deferred";

/** What ends the `--once` wait; `disabled` is a named route that was not started. */
type OnceOutcome = ExchangeOutcome | "disabled";

/**
 * Resolve on the first exchange that reaches a terminal outcome, on any
 * route or on `routeId` alone. `--once` treats a failure, a refusal, a drop
 * and a deferral as terminal alongside a completion, so a CI smoke check reports
 * instead of hanging until it is killed. For the same reason a `routeId`
 * that `.enabled()` keeps from starting ends the wait at once.
 *
 * A deferral is terminal for the run that produced it: the exchange
 * defers durably and `route:exchange:deferred` takes the place of
 * `:completed`, so waiting for a completion that is not coming is the
 * same hang under a different name.
 *
 * Subscribe before starting the context, never after: `start()` runs a
 * synchronous prefix before it yields, so a source that produces an
 * exchange during route startup would fire into a watcher that does not
 * exist yet.
 */
function watchFirstExchange(
  context: CraftContext,
  routeId: string | undefined,
): Promise<OnceOutcome> {
  return new Promise((settle) => {
    const offs: Array<() => void> = [];
    const end = (outcome: OnceOutcome): void => {
      for (const off of offs) off();
      settle(outcome);
    };
    const finish =
      (outcome: ExchangeOutcome) =>
      (event: { details: { routeId: string } }): void => {
        if (routeId === undefined || event.details.routeId === routeId) {
          end(outcome);
        }
      };
    offs.push(
      // Emitted once every predicate was asked and before a route starts.
      context.on("context:started", () => {
        if (routeId !== undefined && !context.isRouteEnabled(routeId)) {
          end("disabled");
        }
      }),
      context.on("route:exchange:completed", finish("completed")),
      context.on("route:exchange:failed", finish("failed")),
      context.on("route:exchange:refused", finish("refused")),
      context.on("route:exchange:dropped", finish("dropped")),
      context.on("route:exchange:deferred", finish("deferred")),
    );
  });
}

/**
 * Collect route startup failures.
 *
 * `context.start()` settles every route rather than racing them, so it
 * resolves even when a route threw on the way up. Without this the
 * command reports a clean boot for a project that did not boot, which
 * is the one thing a CI gate must never do.
 */
function watchStartupErrors(context: CraftContext): {
  read: () => string[];
  off: () => void;
} {
  const failed: string[] = [];
  const off = context.on("context:error", (event) => {
    // Listeners receive the event envelope, not the payload: the details
    // are one level down.
    const details = (
      event as {
        details?: {
          route?: { definition?: { id?: string } };
          exchangeId?: string;
        };
      }
    ).details;
    // A route-scoped error naming an exchange is that exchange
    // failing, not the route failing to come up. The pipeline emits the
    // same event for both, and counting a runtime failure as a boot
    // failure would fail a command whose project started perfectly.
    if (details?.exchangeId !== undefined) return;
    const id = details?.route?.definition?.id;
    if (id !== undefined) failed.push(id);
  });
  // Disposal is separate from reading because most exit paths report a
  // failure without reading, and a programmatic caller keeps the context
  // after the command returns. The caller unsubscribes in a finally so
  // no path leaves the listener attached.
  return { read: () => failed, off };
}

/**
 * Import a discovered module, attributing a failure to the file that
 * caused it. `start` walks a whole tree, so "which file" is the only
 * question a bare resolver error leaves unanswered.
 */
async function importModule(
  file: string,
  where: string,
): Promise<{ default?: unknown }> {
  try {
    return (await import(file)) as { default?: unknown };
  } catch (error: unknown) {
    throw new Error(`${where}: failed to import. ${messageOf(error)}`, {
      cause: error,
    });
  }
}

function describe(value: unknown): string {
  if (value === undefined) return "no default export";
  if (value === null) return "null";
  return Array.isArray(value) ? "an array" : typeof value;
}

/**
 * Turn collected startup failures into the command's result. A boot
 * where a route never came up is a failed boot, whatever the surviving
 * routes went on to do.
 */
function reportStartup(
  failedRoutes: readonly string[],
  log: Logger,
): CommandOutcome {
  if (failedRoutes.length === 0) return { success: true };
  return fail(
    `${String(failedRoutes.length)} route(s) failed to start: ${failedRoutes.join(", ")}. See the logged errors for the cause.`,
    log,
  );
}

function fail(message: string, log: Logger = defaultLogger()): CommandOutcome {
  log.error(message);
  return { success: false, code: 1, message };
}
