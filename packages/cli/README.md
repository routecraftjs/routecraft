# @routecraft/cli

Run Routecraft capabilities from the terminal, boot a project, and drive a running instance. **Bun-only runtime** (>= 1.1.0); see the [Runtime reference](https://routecraft.dev/docs/reference/runtime) for the rationale and the Node embedding alternative.

## Installation

```bash
# Bun (recommended)
bun add -g @routecraft/cli

# npm / pnpm / yarn (still requires Bun on the host at runtime)
npm install -g @routecraft/cli
pnpm add -g @routecraft/cli
yarn global add @routecraft/cli
```

If Bun is missing, the CLI fails fast with a `[routecraft]` error pointing at the install instructions. Node users should embed `@routecraft/routecraft` programmatically rather than going through the CLI; see [Programmatic Invocation](https://routecraft.dev/docs/advanced/programmatic-invocation).

## Commands

| Command | What it does |
|---------|--------------|
| `craft run <file> [args...]` | Load one TypeScript or JavaScript file and start every route it exports, in the project the routes were built with or the nearest `craft.config` that extends it (`--config <path>` names one, `--no-config` skips the nearby file); a file with no `argv()` route runs until its routes finish or a signal stops it. With an [`argv()`](https://routecraft.dev/docs/reference/adapters/argv) route, what follows the file goes to that source: the route's id first when the file has several `argv()` routes, then its input (`--field=value` pairs, which form the whole body, or JSON on stdin, read only when there are none). The route runs one exchange, prints the result and exits with the `craft exec` codes, with one difference: an `.authorize()` refusal exits `1`, not `4`; `--help` and `--format` after the file belong to the CLI. Logs go to stderr unless `LOG_STREAM` or `--log-file` says otherwise |
| `craft start [dir]` | Boot a project from its folder convention (`craft.config.ts`, `capabilities/`, `plugins/`, `agents/`, `skills/`). `--once [routeId]` shuts down after the first exchange settles, of any route or of the one named, and `--timeout <duration>` bounds that wait |
| `craft info [dir]` | Show what `craft start` would load from a project (folders, plugins, agents, capabilities and their files) without starting it |
| `craft exec [route] [--field=value...]` | Dispatch to a route on a running instance and print the result; omit the route for the list of dispatchable endpoints. Reads the body from stdin too. `--timeout <duration>` bounds the wait (30 seconds by default). `--format pretty \| json \| raw` |
| `craft ops health [--routes] \| ready \| routes [id] \| exchanges [id] \| deferrals [id] \| indicators [name]` | Read the ops surface of a running instance: health (per route with `--routes`), readiness, the route listing, what ran and how it ended, what is waiting on a deferral, and the health indicators |
| `craft acp` | Bridge an editor speaking the Agent Client Protocol to an instance; `--agent <name>` picks the agent. It reconnects on its own when the instance restarts |
| `craft connect [client]` | Log in a client declared with `connect({ owner: 'client' })` and store its shared credential where the application reads it. A per-caller client (the default) has no shared login: its callers sign in themselves, from the link their first call hands them. `--all` logs in every shared client holding nothing, `--list` shows what each holds, `--export` prints a sealed seed for a server (needs `ROUTECRAFT_CREDENTIALS_KEY`) |
| `craft disconnect <client>` | Remove a client's stored credential, or one no declared client claims by the owner name `--list` shows. For a per-caller client, `--subject <sub>` removes one caller's grant (`--all` with it: on every client) and `--all-callers` removes every caller's |
| `craft mcp pin [client]` | List the tools of every MCP client that sets `pins` and write them to `mcp.lock` for review; committing the file approves them. It is the MCP plugin's own command, so it exists in a project that sets the `mcp` key or lists `mcpPlugin()` |
| `craft tui [--db <path>]` | Browse routes, agents, tool calls, exchanges and events recorded by the telemetry plugin, from its SQLite database (`.routecraft/telemetry.db` by default). Works while the context runs and after it stops |

`exec`, `ops` and `acp` reach the instance through its ops server: `--url` and `--token` name it directly, or a profile does.

### Profiles

A personal settings file, `.routecraft/settings.yaml`, holds named profiles with `url`, `token`, `agent` and `env`, so one command works against a laptop and a company instance alike. `--profile <name>` selects one on every command. A refusal names who issues acceptable tokens and which scope is missing.

### Environment

`run` and `start` load `.env`, then `.env.<profile>` when a profile is selected, then `.env.local` from the project directory, each overriding the one before. `--env <path>` replaces the cascade with one file. A named file that cannot be read stops the command, as does a cascade file that exists but cannot be read; a missing cascade file is skipped.

### Logging

```text
--log-level <level>   Any pino level (trace, debug, info, warn, error, fatal) or silent (default: warn)
--log-file <path>     Write logs to a file instead of the console
```

Both go before the command, or after `start` and `run` as their own options (on `run`, before the file): `craft run --log-level info --log-file craft.log <file>`. `LOG_LEVEL` and `LOG_FILE` in any env file `run` or `start` loads work too, and a flag beats them. A log file that cannot be opened for appending stops the command before it runs, whether the flag, `LOG_FILE` or a `craft.log.js` / `craft.log.cjs` named it.

The CLI handles graceful shutdown on `SIGINT` / `SIGTERM` (a repeated one is ignored) and forces an immediate exit on `SIGQUIT` / `SIGBREAK`. TypeScript files are supported directly; Bun strips types natively, so there is no build step.

## Example

```typescript
// capabilities/timer-ping.ts
import { craft, timer } from '@routecraft/routecraft';

export default craft()
  .id('timer-ping')
  .from(timer({ interval: "1s" }))
  .transform((ex) => ({ timestamp: Date.now() }))
  .log('info', 'Done', (ex) => ({ result: ex.body }));
```

```bash
craft run capabilities/timer-ping.ts
```

## Use as an MCP Server

The CLI is the entry point for exposing your capabilities to Claude Desktop, Cursor, and other MCP clients. The client must launch it with Bun (`bunx @routecraft/cli run ...`), not `npx` or `node`. See the [`@routecraft/ai`](https://www.npmjs.com/package/@routecraft/ai) package for the client configuration.

## Documentation

Every command and flag is in the [CLI reference](https://routecraft.dev/docs/reference/cli). For guides and examples, visit [routecraft.dev](https://routecraft.dev).

## License

Apache-2.0

## Links

- [Documentation](https://routecraft.dev)
- [GitHub Repository](https://github.com/routecraftjs/routecraft)
- [Issue Tracker](https://github.com/routecraftjs/routecraft/issues)
