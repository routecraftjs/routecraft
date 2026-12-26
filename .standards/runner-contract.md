# Runner Contract

What a program that runs a route from a command line owes the `argv()` source, and what the source owes it. `craft run` is the one runner today. A test harness or an embedding host that drives an `argv()` route is a second one, and is reviewed against this page.

---

## 1. The two sides

The runner owns the process. The source owns the exchange. Neither reaches into the other: they meet in one context store key, `RUNNER_INVOCATION`.

| Concern | Owner | Notes |
|---|---|---|
| Which file, which project, building and stopping the context | Runner | The source completes after one exchange; the runner decides that the context stops then |
| Which route runs | Runner | Picks from `argvRouteIds(context)` and names it in the invocation. One command line is one exchange for one route |
| The runner's own flags (`--help`, `--format` for the CLI) | Runner | Taken out of `argv` before the source sees it. A route input field with the same name is refused before anything starts |
| Help | Runner | From `describeArgvRoute(context, id)`, without starting the context |
| Whether stdin was piped, and reading it | Runner | Handed over as a function, see section 2 |
| The input grammar | Source | `commandLineInput`, shared with `craft exec` so both doors turn the same arguments into the same body. A runner never parses route input itself |
| Validation, authorization, the pipeline | Route | The exchange goes through the full chain like any other door's |
| How the exchange ended | Source | Reported once through `settle(outcome)` |
| Output format, stdout and stderr, exit code | Runner | The source never prints and never touches `process` |

## 2. The invocation

The runner sets the key after `build()` and before `context.start()`:

```ts
context.setStore(RUNNER_INVOCATION, {
  routeId, // from argvRouteIds(context)
  argv, // the route's arguments, runner flags removed
  readStdin, // () => Promise<string | undefined>
  settle, // (outcome: RunnerOutcome) => void
});
```

- **`routeId` must come from `argvRouteIds(context)`.** An `argv()` source on any other route stays inert, so an id nothing carries leaves them all inert and `settle` is never called.
- **`readStdin` is a function** because the source calls it only when `argv` is empty. A runner that reads stdin eagerly hangs on a pipe that never closes, for a command that never wanted it.
- **`settle` is called at most once.** It is not called when the route is disabled or fails to start, so a runner that only waits for it hangs. Race it against `context.start()`, and treat a start that resolved with nothing settled as a failure. Do not await `start()` alone either: a server door beside `argv()` on the same route holds it open.
- **Without the key, `argv()` is inert.** That is how a project under `craft start` can contain `argv()` routes.

## 3. The outcomes

A runner handles every arm of `RunnerOutcome`. Switch on `outcome` with no default branch, so a new arm fails the build instead of falling through as success.

| Outcome | Meaning | CLI exit code |
|---|---|---|
| `completed` | The route produced `body` | `0` |
| `deferred` | The route parked the exchange; `deferral` is what resumes it. An outcome, not a fault | `0` |
| `dropped` | A step, such as a filter or a choice, or `outcome.drop()` dropped the exchange; there is no result | `1` |
| `usage` | The arguments or stdin were malformed; nothing ran | `2` |
| `refused` | `.input()`, a validate hook, `.validate()`, a step declared `refuses: true`, an `.error()` handler that answered `outcome.refuse()` or the route's own `.throttle()` in reject mode refused the caller | `2` when the input was invalid, otherwise `4` |
| `failed` | The route ran and failed, a refused `.authorize()` included | `1` |

The exit codes are the CLI's mapping (`EXEC_EXIT` in `packages/cli/src/exec.ts`, shared with `craft exec`, where `3` means no instance could be reached) and are an API for scripts: changing one is a breaking change. Another runner may map differently, but it keeps the four things a caller acts on apart: it worked, you called it wrong, you may not, it broke.

`dropped`, `refused` and `failed` carry `body` when the handler that ended the run wrote one. It is the route's answer to its caller: print it where a result goes, and keep the exit code.

A `refused` outcome carries a `CallerRefusal`. A runner renders that and nothing else about the error, under the rules for every door in [Error and Logging Policy](./error-and-logging-policy.md).

## 4. No principal

A command line proves no identity, so the source puts no principal on the exchange, and a runner must not add one on the side. A route with `.authorize()` therefore fails with `RC5012` unless a plugin supplies a principal: a `mutate` hook in the `beforeAuth` slot, scoped with `sources: ["routecraft.adapter.argv"]` so the same principal does not reach the route's other doors. The [argv reference page](../apps/routecraft.dev/app/content/docs/reference/adapters/argv/index.mdx) has the worked example.

Because the door admitted nobody, `.authorize()` refusing the principal a plugin supplied is `failed`, not `refused`.

## 5. Checklist for a second runner

1. Build the context; do not start it.
2. `argvRouteIds(context)`: none means this is not an `argv()` run; several means the user names one.
3. Answer help from `describeArgvRoute`, and refuse a route whose input fields collide with your own flags.
4. Set `RUNNER_INVOCATION`, then start the context, racing `settle` against `start()`.
5. Stop the context on every path, the ones that never started it included: `build()` already bound the plugins.
6. Map every outcome.

## 6. Stability

`RUNNER_INVOCATION`, `RunnerInvocation`, `RunnerOutcome`, `ArgvRouteHelp`, `argvRouteIds`, `describeArgvRoute` and `commandLineInput` are public exports of `@routecraft/routecraft`, so that a runner outside this repository can exist. Under the [v0 policy](./api-stability.md) that means they are documented and can change in a minor. The `routecraft.runner.invocation` symbol is registered with `Symbol.for`, so a CLI and a project that resolve two copies of core still meet on the same key; keep it that way.

## References

- Source: `packages/routecraft/src/adapters/argv/`
- The CLI runner: `packages/cli/src/run.ts`
- Store key: `packages/routecraft/src/context.ts`
- [Adapter Architecture](./adapter-architecture.md)
