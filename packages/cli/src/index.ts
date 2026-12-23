#!/usr/bin/env bun

/**
 * Routecraft CLI: single entry point.
 *
 * The CLI runs on Bun. For Node-based usage, embed @routecraft/routecraft
 * programmatically (see https://routecraft.dev/docs/advanced/programmatic-invocation).
 *
 * Nothing may log through `defaultLogger()` before a command has settled
 * its environment: core builds that logger on its first use, from the
 * environment as it stands then, and keeps it for the life of the process.
 * The program's `preAction` hook runs `prepareCommand()` before every
 * command: it loads the environment the command selects, applies the
 * logging flags over it, runs the Bun version check, and only then builds
 * the logger and checks its log file could be opened. Whether Bun is
 * present at all is checked here, before anything, without core.
 */

import { resolve } from "node:path";

import { version } from "../package.json";
import { MISSING_BUN_MESSAGE } from "./bun-requirement.js";
import type { EnvironmentNote } from "./util.js";
import type { SettingsOverrides } from "./settings.js";

if (!process.versions["bun"]) {
  // eslint-disable-next-line no-console
  console.error(MISSING_BUN_MESSAGE);
  process.exit(1);
}

const { relaunchOutsideProject } = await import("./relaunch.js");
const relaunched = relaunchOutsideProject(import.meta.url);
if (relaunched) process.exit(await relaunched);

const { Command } = await import("commander");
const program = new Command();

withLogOptions(
  program
    .name("craft")
    .description("A modern routing framework for TypeScript")
    .version(version)
    .enablePositionalOptions(),
)
  .showSuggestionAfterError()
  .showHelpAfterError()
  .exitOverride((err) => {
    if (err.code === "commander.unknownCommand") {
      process.exit(0);
    }
  });

program.hook("preAction", async (_program, actionCommand) => {
  await prepareCommand(actionCommand);
});

// Show help by default if no arguments provided
if (process.argv.length <= 2) {
  program.help({ error: false });
}

/**
 * Ready a command to run. Runs from the `preAction` hook, so no command can
 * skip it, and a refusal here stops the command before its action starts.
 *
 * The order is the contract:
 *
 * 1. The environment the command selects, so an env file can configure the
 *    logger like any other setting.
 * 2. The logging flags, over it: a flag is the more specific thing said.
 *    `craft run` also sends logs to stderr unless the environment chose a
 *    stream, because its stdout carries the route's result.
 * 3. The Bun version gate, which reads the version with core's parser.
 * 4. The logger, built here from the settled environment, and the log file
 *    it was asked for: core diverts that somewhere nobody looks when it
 *    cannot open it, and the CLI owns the setting, so it refuses.
 */
async function prepareCommand(command: CommanderCommand): Promise<void> {
  const notes = await selectEnvironment(command);
  const flaggedLogFile = applyLogOptions(command.opts() as LogOptions);
  if (
    command.name() === "run" &&
    !process.env["LOG_STREAM"]?.trim() &&
    !process.env["CRAFT_LOG_STREAM"]?.trim()
  ) {
    process.env["CRAFT_LOG_STREAM"] = "stderr";
  }

  const { checkBunRuntime } = await import("./runtime-gate.js");
  const gate = checkBunRuntime();
  if (!gate.ok) await refuse(1, gate.message);

  const { logFileDiversion, defaultLogger } =
    await import("@routecraft/routecraft");
  const logger = defaultLogger();
  const diverted = logFileDiversion();
  if (diverted !== undefined) {
    const source =
      flaggedLogFile === undefined ? diverted.source : "--log-file";
    await refuse(
      2,
      `Cannot write logs to ${diverted.path} (from ${source}): ${diverted.reason}. Point it at a file this process can create or append to.`,
    );
  }

  for (const note of notes) logger[note.level](note.message);
}

/**
 * Stop the command with a message on standard error.
 *
 * The write is awaited before exiting for the reason `settle` gives: an exit
 * discards whatever a pipe still holds.
 */
async function refuse(code: number, message: string): Promise<never> {
  await writeLine(process.stderr, message);
  process.exit(code);
}

/**
 * Print a command's result and set its exit code without exiting, for a
 * command that stopped its own context and lets the event loop drain.
 */
async function report(result: CommandResult): Promise<void> {
  // Set first so a stream that never drains still exits with the right code
  // rather than reporting success on the way out.
  process.exitCode = result.code;
  await Promise.all([
    ...(result.output === undefined
      ? []
      : [writeLine(process.stdout, result.output)]),
    ...(result.error === undefined
      ? []
      : [writeLine(process.stderr, result.error)]),
  ]);
}

/** What a command prints and the code it exits with. */
interface CommandResult {
  code: number;
  output?: string;
  error?: string;
}

/** Write one line and resolve once the stream has taken it. */
function writeLine(stream: NodeJS.WriteStream, text: string): Promise<void> {
  return new Promise((done) => {
    stream.write(`${text}\n`, () => done());
  });
}

/**
 * Push the logging flags onto the environment the logger is built from.
 *
 * @returns The log file the flags named, if they named one
 */
function applyLogOptions(local: LogOptions): string | undefined {
  const globalOpts = program.opts();
  // The command's own flag wins, so `craft --log-level warn start --log-level
  // debug` reads the way a reader expects: the nearer one.
  const level = local.logLevel ?? globalOpts["logLevel"];
  const file = local.logFile ?? globalOpts["logFile"];
  if (level !== undefined) {
    process.env["LOG_LEVEL"] = level;
    process.env["CRAFT_LOG_LEVEL"] = level;
  }
  if (file !== undefined) {
    process.env["LOG_FILE"] = file;
    process.env["CRAFT_LOG_FILE"] = file;
  }
  return file;
}

/**
 * The logging flags a command may carry as well as the program.
 *
 * `enablePositionalOptions()` confines a global option to the space before
 * the subcommand, so `craft start --log-level info` died on "unknown
 * option". That is the spelling everyone reaches for, and the rule bought
 * nothing here but a lesson every user had to learn once.
 *
 * On `run` they still belong before the file: everything after it is the
 * route's input for `argv()`, except `--help` and `--format`.
 */
interface LogOptions {
  logLevel?: string;
  logFile?: string;
}

type CommanderCommand = InstanceType<typeof Command>;

/** Attach the logging flags to a command that boots a context. */
function withLogOptions(command: CommanderCommand): CommanderCommand {
  return command
    .option(
      "--log-level <level>",
      "Log level (e.g. info, warn, error, silent to disable)",
    )
    .option("--log-file <path>", "Write logs to a file instead of stdout");
}

type ProjectRoot = (
  args: readonly string[],
  options: Readonly<Record<string, unknown>>,
) => string | Promise<string>;

/**
 * The commands that load a project's environment, each with how it finds
 * the project root from its own arguments.
 */
const projectRoots = new WeakMap<CommanderCommand, ProjectRoot>();

/**
 * `--project`, shared by every command that reads the settings file to reach
 * an instance. The settings file is looked for under the working directory,
 * which an editor running `craft acp` chooses, not the person.
 */
const PROJECT_FLAG = "--project <dir>";
const TIMEOUT_HELP =
  'How long to wait for the answer, in milliseconds or as "10m" (default: 30s)';
const PROJECT_HELP =
  "Project whose .routecraft/settings.yaml is read (default: the working directory)";

/**
 * Give a command `--env` and `--profile`, and have `prepareCommand()` load
 * the environment they select before anything else runs.
 *
 * The project root has to be knowable from the arguments alone, because the
 * environment is loaded before the action and so before core exists.
 */
function withEnvironment(
  command: CommanderCommand,
  projectRoot: ProjectRoot,
): CommanderCommand {
  projectRoots.set(command, projectRoot);
  return command
    .option(
      "--env <path>",
      "Load environment variables from a .env file (default: .env)",
    )
    .option("--profile <name>", "Settings profile to select");
}

/**
 * Resolve the selected profile and load the environment it names, when the
 * command is one that loads a project.
 *
 * Ordering is the whole point: a config file reads `process.env` at module
 * scope, and core reads its log settings from it when it loads, so the
 * environment has to be in place before either, and the profile is what
 * says which environment that is.
 *
 * A settings file that cannot be used stops the command rather than
 * falling back to the defaults, because an operator who wrote a profile
 * and silently got the loopback default would have no way to tell.
 */
async function selectEnvironment(
  command: CommanderCommand,
): Promise<EnvironmentNote[]> {
  const projectRoot = await projectRoots.get(command)?.(
    command.args,
    command.opts(),
  );
  if (projectRoot === undefined) return [];
  const options = command.opts() as { env?: string; profile?: string };
  const { EnvFileError, loadEnvironment } = await import("./util.js");
  const { resolveSettings, SettingsError } = await import("./settings.js");
  try {
    // Resolved under the project root, not the shell's directory: the file
    // that declares a profile and the env files that profile selects have
    // to be the same project's, or `craft start ./apps/acme` reads one
    // project's profile and another's environment.
    const settings = resolveSettings({
      cwd: projectRoot,
      ...(options.profile === undefined ? {} : { profile: options.profile }),
    });
    return loadEnvironment({
      explicit: options.env,
      profile: settings.profile?.value,
      env: settings.env?.value,
      defaultsFrom: projectRoot,
    });
  } catch (error: unknown) {
    if (error instanceof SettingsError || error instanceof EnvFileError) {
      return refuse(2, error.message);
    }
    throw error;
  }
}

/**
 * The 'run' command executes routes from a single file.
 *
 * Example:
 * craft run ./my-routes.ts
 * craft run ./work-item.ts --id=12345 --format json
 */
withLogOptions(
  withEnvironment(
    program
      .command("run")
      .description("Run routes from a single TypeScript/JavaScript file")
      .option(
        "--config <path>",
        "Project file to run the routes in (default: the file's own project export, then the craft.config beside the nearest package.json)",
      )
      .option(
        "--no-config",
        "Do not read the craft.config beside the nearest package.json",
      )
      .argument("<file>", "Path to a file containing routes")
      .argument(
        "[args...]",
        "Arguments for an argv() route: its id when the file has several, then --field=value pairs, or JSON on stdin when there are none. --help and --format <format> are read by craft run itself",
      ),
    () => process.cwd(),
  ),
)
  .passThroughOptions()
  .action(
    async (
      filePath: string,
      args: string[],
      options: { profile?: string; config?: string | false },
    ) => {
      const { runCommand } = await import("./run.js");
      const result = await runCommand(filePath, args, {
        ...(options.profile === undefined ? {} : { profile: options.profile }),
        ...(options.config === undefined ? {} : { config: options.config }),
        readStdin,
      });
      // Don't call process.exit() after a run; let the event loop drain
      // naturally. process.exit() triggers C++ static destructors that race
      // with ONNX Runtime cleanup (onnxruntime#25038: "mutex lock failed").
      if ("reply" in result) {
        await report(result.reply);
        return;
      }
      if (!result.success) {
        settle({
          code: result.code ?? 1,
          ...(result.message ? { error: result.message } : {}),
        });
      }
    },
  );

/**
 * What `--once` was given. Its value is optional, so commander reads the
 * directory in `craft start --once ./apps/acme` as the route id; a value
 * that is itself a project is the directory it always was. Inside a project
 * only a path is: a bare word there names a route, also when a folder beside
 * the project's own has that name.
 */
async function startTarget(
  dir: string | undefined,
  once: boolean | string | undefined,
): Promise<{ dir: string | undefined; once: boolean | string }> {
  if (typeof once !== "string" || dir !== undefined) {
    return { dir, once: once ?? false };
  }
  const { findConfigFile } = await import("./project.js");
  const isPath = once === "." || once === ".." || /[\\/]/.test(once);
  const inProject = findConfigFile(process.cwd()) !== undefined;
  return (inProject && !isPath) ||
    findConfigFile(resolve(process.cwd(), once)) === undefined
    ? { dir, once }
    : { dir: once, once: true };
}

/**
 * The 'start' command boots a whole project from the folder convention.
 *
 * Example:
 * craft start
 * craft start ./apps/acme --once
 */
withLogOptions(
  withEnvironment(
    program
      .command("start")
      .description(
        "Start a project from its folder convention (capabilities, plugins, agents, skills)",
      )
      .argument("[dir]", "Project root (default: current directory)"),
    // The conventional files belong to the project being started, not to
    // whatever directory the shell happens to sit in.
    async (args, options) => {
      const target = await startTarget(
        args[0],
        options["once"] as boolean | string | undefined,
      );
      return resolve(process.cwd(), target.dir ?? ".");
    },
  )
    .option(
      "--once [routeId]",
      "Shut down after the first exchange reaches a terminal outcome, on any route or on the one named",
    )
    .option(
      "--timeout <duration>",
      'With --once, give up and exit non-zero after this long (milliseconds, or a duration string like "30s")',
    ),
).action(
  async (
    dir: string | undefined,
    options: {
      once?: boolean | string;
      timeout?: string;
    },
  ) => {
    const { startCommand } = await import("./start.js");
    const target = await startTarget(dir, options.once);
    // A bare number stays milliseconds, so every existing invocation keeps
    // working; anything else goes through the framework's duration grammar
    // so `--timeout 30s` means what it reads as.
    let timeoutMs: number | undefined;
    if (options.timeout !== undefined) {
      const { parseTimeout } = await import("./ops-client.js");
      try {
        timeoutMs = parseTimeout(options.timeout, "--timeout");
      } catch {
        settle({
          code: 1,
          error: `--timeout must be a number of milliseconds (at least 1) or a duration string like "30s". Received "${String(options.timeout)}".`,
        });
        return;
      }
    }
    if (timeoutMs !== undefined && target.once === false) {
      settle({
        code: 1,
        error: `--timeout bounds the wait for the first exchange, which only --once waits for. Add --once, or drop --timeout.`,
      });
      return;
    }
    const result = await startCommand(target.dir, {
      once: target.once,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
    if (!result.success) {
      settle({
        code: result.code ?? 1,
        ...(result.message ? { error: result.message } : {}),
      });
      return;
    }
    // Don't call process.exit(); let the event loop drain naturally.
  },
);

/**
 * The 'info' command prints what 'start' would load, and starts nothing.
 *
 * Example:
 * craft info
 * craft info ./apps/acme
 */
withEnvironment(
  program
    .command("info")
    .description(
      "Show what start would load from a project: folders, plugins, agents, capabilities",
    )
    .argument("[dir]", "Project root (default: current directory)"),
  (args) => resolve(process.cwd(), args[0] ?? "."),
).action(async (dir: string | undefined) => {
  const { infoCommand } = await import("./info.js");
  settle(await infoCommand(dir));
});

/**
 * Print a command's result and exit with its code.
 *
 * The write is awaited rather than fired and forgotten. `process.stdout` is
 * asynchronous when it is a pipe, and `process.exit` discards whatever is
 * still queued, so `craft exec --format json | jq` would lose the tail of a
 * large result. Exiting from the write callback is what makes the payload
 * whole; the exit itself stays deferred so pino/sonic-boom can finish
 * initialising.
 */
function settle(result: CommandResult): void {
  void report(result).then(() => {
    setImmediate(() => process.exit(result.code));
  });
}

/**
 * Read route input piped on stdin, or undefined when none was.
 *
 * Gated on stdin actually being a redirect (a pipe or a file) rather than
 * on it not being a TTY. The two are not the same: a process launched by
 * CI, a supervisor, or another program routinely inherits a socket on fd 0
 * that is neither a terminal nor ever going to close, and reading it waits
 * for an EOF that never comes. `craft exec` would hang with no output,
 * which is the worst way to fail.
 */
async function readStdin(): Promise<string | undefined> {
  const { fstatSync } = await import("node:fs");
  try {
    const stat = fstatSync(0);
    if (!stat.isFIFO() && !stat.isFile()) return undefined;
  } catch {
    return undefined;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk as Buffer));
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text.length === 0 ? undefined : text;
}

/**
 * The 'exec' command dispatches to a route on a running instance.
 *
 * Craft's own flags come before the route name and the route's input comes
 * after it, the same split `craft run` uses, so a route field can never
 * collide with a CLI flag.
 *
 * Example:
 * craft exec greet --name World
 * craft exec --url http://10.0.0.5:8080 --token "$TOKEN" greet --name World
 */
program
  .command("exec")
  .description("Dispatch to a route on a running instance and print the result")
  .argument("[route]", "Route id to dispatch to; omit for the endpoint list")
  .argument(
    "[args...]",
    "Route input as --field=value pairs; pipe JSON on stdin for numbers, booleans or nested input",
  )
  .option("--profile <name>", "Settings profile to select")
  .option(PROJECT_FLAG, PROJECT_HELP)
  .option("--url <url>", "Ops server base URL of the target instance")
  .option("--token <token>", "Bearer credential for the management door")
  .option("--timeout <duration>", TIMEOUT_HELP)
  .option("--format <format>", "pretty (default), json, or raw")
  .passThroughOptions()
  .allowUnknownOption()
  .action(
    async (
      route: string | undefined,
      args: string[],
      options: {
        profile?: string;
        project?: string;
        url?: string;
        token?: string;
        timeout?: string;
        format?: string;
      },
    ) => {
      const { execCommand } = await import("./exec.js");
      // Args and stdin are mutually exclusive, so a command that already
      // carries args must not read stdin at all: in `tail -f x | while read
      // l; do craft exec r --line=\"$l\"; done` the inherited pipe never
      // closes, and reading it would hang and swallow the loop's own input.
      const stdin =
        route === undefined || args.length > 0 ? undefined : await readStdin();
      settle(
        await execCommand(route, args, {
          ...options,
          ...(stdin === undefined ? {} : { stdin }),
        }),
      );
    },
  );

/**
 * The 'connect' command logs a configured client in and stores its
 * credential where the application reads it. Runs where a browser is; a
 * server gets the credential from the seed `--export` prints.
 *
 * Example:
 * craft connect mail
 * craft connect --all
 * craft connect mail --export
 * craft connect --list
 */
withEnvironment(
  program
    .command("connect")
    .description(
      "Log in a client declared with connect() and store its credential",
    )
    .argument("[client]", "Client to log in, by its configured name")
    .option("--all", "Log in every client that holds no credential")
    .option(
      "--export",
      `Print a sealed seed of the credentials for a server (needs ROUTECRAFT_CREDENTIALS_KEY)`,
    )
    .option("--list", "Show each client that logs in and what it holds")
    .option("--no-open", "Print the login URL without opening a browser")
    .option(
      "--port <port>",
      "Fixed loopback port for the redirect, when the provider's registered redirect URI names one",
    ),
  () => process.cwd(),
).action(
  async (
    client: string | undefined,
    options: {
      all?: boolean;
      export?: boolean;
      list?: boolean;
      open?: boolean;
      port?: string;
    },
  ) => {
    const { connectCommand } = await import("./connect.js");
    settle(await connectCommand(client, options));
  },
);

/**
 * The 'disconnect' command removes a stored credential: a shared client's,
 * so the application disables the client on its next start, or one
 * caller's (`--subject`), so that caller signs in again on their next call.
 *
 * Example:
 * craft disconnect mail
 * craft disconnect drive --subject user_01H
 * craft disconnect --subject user_01H --all
 * craft disconnect drive --all-callers
 * craft disconnect mail --local
 */
withEnvironment(
  program
    .command("disconnect")
    .description(
      "Remove the stored credential of a client, or the grants of its callers",
    )
    .argument(
      "[client]",
      "Client to disconnect, by its configured name or the stored owner --list shows",
    )
    .option(
      "--subject <subject>",
      "Remove the grants of the caller with this subject, on a client that signs in each caller",
    )
    .option("--all", "With --subject: for every client")
    .option("--all-callers", "Remove the grants of every caller of the client")
    .option(
      "--local",
      "Remove only the stored copy; leave the grant at the vendor, as after exporting it to a server",
    ),
  () => process.cwd(),
).action(
  async (
    client: string | undefined,
    options: {
      subject?: string;
      all?: boolean;
      allCallers?: boolean;
      local?: boolean;
    },
  ) => {
    const { disconnectCommand } = await import("./connect.js");
    settle(await disconnectCommand(client, options));
  },
);

/**
 * The 'mcp' verb is the MCP plugin's: every command under it comes from that
 * plugin's `tooling.commands`, read from the project in the working
 * directory. `craft mcp pin` is one of them.
 *
 * Example:
 * craft mcp pin
 * craft mcp pin books
 */
program
  .command("mcp")
  .description(
    "Work with the configured MCP clients; the commands come from the MCP plugin (craft mcp lists them)",
  );

/**
 * The 'acp' command is the pipe an editor runs.
 *
 * An editor starts it and speaks the Agent Client Protocol over its
 * standard input and output; it forwards every message to the instance the
 * profile names, and forwards everything the instance says back. It never
 * starts an app: `craft start` owns running, which is what lets one editor
 * entry reach a laptop or a company instance by switching a profile.
 *
 * An editor starts this from whatever project it has open, so `--project`
 * names the one whose `.routecraft/settings.yaml` holds the profile.
 *
 * Example:
 * craft acp
 * craft acp --profile company
 * craft acp --project /path/to/my-agent --profile editor
 * craft acp --url https://acme.example --token "$TOKEN" --agent aria
 */
program
  .command("acp")
  .description("Bridge an editor to an instance over the Agent Client Protocol")
  .option("--profile <name>", "Settings profile to select")
  .option(PROJECT_FLAG, PROJECT_HELP)
  .option("--url <url>", "Ops server base URL of the target instance")
  .option("--token <token>", "Bearer credential for the management door")
  .option(
    "--agent <name>",
    "Agent to talk to; the instance's default otherwise",
  )
  .action(
    async (options: {
      profile?: string;
      project?: string;
      url?: string;
      token?: string;
      agent?: string;
    }) => {
      const { acpCommand } = await import("./acp.js");
      // Standard output is the protocol's, and `settle` writes there only
      // for a result carrying `output`, which this one never does. What it
      // adds is the awaited write: an editor spawns this with a pipe on
      // standard error, where an exit discards whatever is still queued.
      settle(await acpCommand(options));
    },
  );

/**
 * The 'ops' command family reads a running instance's own state.
 *
 * Grouped by operator task rather than by URL prefix: `craft ops health`
 * reads `/health/**` while `craft ops routes` reads `/ops/routes`, because
 * the two surfaces have deliberately different auth postures and the
 * command family answers a different question from the path layout.
 *
 * Example:
 * craft ops health
 * craft ops routes --dispatchable
 */
const ops = program
  .command("ops")
  .description(
    "Inspect a running instance: health, readiness, routes, exchanges, deferrals, indicators",
  );

function opsOption<T extends import("commander").Command>(command: T): T {
  return command
    .option("--profile <name>", "Settings profile to select")
    .option(PROJECT_FLAG, PROJECT_HELP)
    .option("--url <url>", "Ops server base URL of the target instance")
    .option("--token <token>", "Bearer credential for the management door")
    .option("--timeout <duration>", TIMEOUT_HELP)
    .option("--format <format>", "pretty (default), json, or raw") as T;
}

opsOption(
  ops
    .command("health")
    .description(
      "Operational health: overall status, context and indicators; --routes for each route",
    )
    .option("--routes", "Each route's health instead of the aggregate"),
).action(async (options: SettingsOverrides & { routes?: boolean }) => {
  const { healthCommand } = await import("./ops.js");
  settle(await healthCommand(options));
});

opsOption(
  ops
    .command("ready")
    .description("Readiness: whether this replica should receive traffic"),
).action(async (options: Record<string, string>) => {
  const { readyCommand } = await import("./ops.js");
  settle(await readyCommand(options));
});

opsOption(
  ops
    .command("routes")
    .description("List routes, or describe one")
    .argument("[id]", "Route id; omit to list")
    .option("--dispatchable", "Only routes that can be dispatched to")
    .option("--source <kind>", "Only routes carrying a source of this kind"),
).action(
  async (
    id: string | undefined,
    options: {
      dispatchable?: boolean;
      source?: string;
      profile?: string;
      url?: string;
      token?: string;
      format?: string;
    },
  ) => {
    const { routesCommand, routeCommand } = await import("./ops.js");
    settle(
      id === undefined
        ? await routesCommand(options)
        : await routeCommand(id, options),
    );
  },
);

opsOption(
  ops
    .command("exchanges")
    .description("List what ran, newest first, or describe one exchange")
    .argument("[id]", "Exchange id; omit to list")
    .option("--route <id>", "Only exchanges of this route")
    .option("--status <status>", "Only exchanges in this state, such as failed")
    .option("--limit <n>", "Rows in one page")
    .option("--after <cursor>", "Continue from a previous page's cursor"),
).action(
  async (
    id: string | undefined,
    options: SettingsOverrides & {
      route?: string;
      status?: string;
      limit?: string;
      after?: string;
    },
  ) => {
    const { exchangesCommand, exchangeCommand } = await import("./ops.js");
    settle(
      id === undefined
        ? await exchangesCommand(options)
        : await exchangeCommand(id, options),
    );
  },
);

opsOption(
  ops
    .command("deferrals")
    .description("List what is waiting, or describe one deferral")
    .argument("[id]", "Deferral id; omit to list")
    .option("--state <state>", "waiting (default), settled, or all")
    .option("--route <id>", "Only deferrals belonging to this route")
    .option("--limit <n>", "Rows in one page")
    .option("--after <cursor>", "Continue from a previous page's cursor"),
).action(
  async (
    id: string | undefined,
    options: {
      state?: string;
      route?: string;
      limit?: string;
      after?: string;
      profile?: string;
      url?: string;
      token?: string;
      format?: string;
    },
  ) => {
    const { deferralsCommand, deferralCommand } = await import("./ops.js");
    settle(
      id === undefined
        ? await deferralsCommand(options)
        : await deferralCommand(id, options),
    );
  },
);

opsOption(
  ops
    .command("indicators")
    .description("List indicators, or read one")
    .argument("[name]", "Indicator name; omit to list"),
).action(async (name: string | undefined, options: Record<string, string>) => {
  const { indicatorsCommand, indicatorCommand } = await import("./ops.js");
  settle(
    name === undefined
      ? await indicatorsCommand(options)
      : await indicatorCommand(name, options),
  );
});

/**
 * The 'tui' command launches the Terminal UI for monitoring Routecraft execution.
 *
 * Example:
 * craft tui
 * craft tui --db .routecraft/telemetry.db
 */
program
  .command("tui")
  .description("Launch the Terminal UI to monitor Routecraft execution history")
  .option(
    "--db <path>",
    "Path to the telemetry SQLite database",
    ".routecraft/telemetry.db",
  )
  .action(async (options) => {
    const { resolve, isAbsolute } = await import("node:path");
    const dbPath = isAbsolute(options.db)
      ? options.db
      : resolve(process.cwd(), options.db);

    const { renderTui } = await import("./tui/app.js");
    await renderTui(dbPath);
  });

await registerPluginCommand();

/**
 * Give the command line a plugin's command when it names one.
 *
 * Plugin commands are known only once the project is loaded, and the
 * project is loaded only after the environment the command selects. So the
 * one command this line names is registered from its words alone, with the
 * environment flags every project command has, and its action reads the
 * plugin's tooling.
 */
async function registerPluginCommand(): Promise<void> {
  const { toolingInvocation } = await import("./tooling.js");
  const { findConfigFile } = await import("./project.js");
  const invoked = toolingInvocation(
    process.argv.slice(2),
    findConfigFile(process.cwd()) !== undefined,
  );
  if (invoked === undefined) return;
  const { namespace, key } = invoked;
  const verb =
    program.commands.find((command) => command.name() === namespace) ??
    program.command(namespace, { hidden: true });
  const command = key === undefined ? verb : verb.command(key);
  // Help is the plugin's to print, from the command's own summary and usage.
  withEnvironment(
    command
      .argument("[args...]")
      .allowUnknownOption()
      .helpOption(false)
      .addHelpCommand(false),
    () => process.cwd(),
  ).action(async (args: string[]) => {
    const { runToolingCommand } = await import("./tooling.js");
    settle(await runToolingCommand(namespace, key, args));
  });
}

// Parse the command line arguments and execute the appropriate command
await program.parseAsync();
