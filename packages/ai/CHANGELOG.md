# @routecraft/ai

## 0.8.0

### Minor Changes

- [#873](https://github.com/routecraftjs/routecraft/pull/873) [`a030856`](https://github.com/routecraftjs/routecraft/commit/a0308567b9f7e62da7b640ec6c01fa427d3e1109) Thanks [@ex0b1t](https://github.com/ex0b1t)! - An editor prompt reaches the agent as its text. The ACP mount sent each turn into the agent's route as a `{ session, message }` body, so an agent with no `user` of its own, which is every agent loaded from `agents/*.md`, handed the model that envelope serialised as JSON, conversation id included, instead of what the person typed. The turn's body is now the prompt text, and the conversation is read off the editor surface the turn already carries (`AGENT_SURFACE_HEADER`), which a parked continuation stores with it. An agent whose own `user` read `ex.body.message` on the ACP route reads `ex.body` instead; a revived turn takes its message from the session inbox and no longer runs that resolver on the parked body. Conversations recorded before this change keep their earlier prompts as they were stored, so loading one replays those as the envelope.

- [#1110](https://github.com/routecraftjs/routecraft/pull/1110) [`42104a6`](https://github.com/routecraftjs/routecraft/commit/42104a6474f04a4ef514601658088a408eaa6812) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `agents(path, overrides)` accepts every sampling key per agent: `temperature`, `maxTokens`, `topP`, `frequencyPenalty`, `presencePenalty` and `providerOptions`, beside `reasoning`. Before, these could only be set in the file or as a default for all agents.

- [#949](https://github.com/routecraftjs/routecraft/pull/949) [`d4da294`](https://github.com/routecraftjs/routecraft/commit/d4da29475c3e0fe5d24c7d03101d3d3684b6c327) Thanks [@ex0b1t](https://github.com/ex0b1t)! - **Breaking (canary only):** the `raw` key on an agent `tools` item is removed. An `MCP(server:tool)` reference runs through the route that proxies the tool when one exists, and reaches the client directly when no proxy route covers or declares the tool; a reference has no flag that skips a proxy route. An agent that must reach a proxied tool outside that route's policy is given a route of its own, `.from(direct())` ending in `.to(mcp("server:tool"))`, referenced as `Direct(<routeId>)`. `raw` never shipped in a stable release.

- [#1119](https://github.com/routecraftjs/routecraft/pull/1119) [`c7f39e9`](https://github.com/routecraftjs/routecraft/commit/c7f39e92006691e4911779ef0d532c705a443408) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `route:agent:started`, `route:agent:finished`, `route:agent:usage` and `route:agent:error` carry `session`, the conversation the run belongs to, when the agent was dispatched with one. It has the same meaning as on the `route:agent:tool:*` events, so a run that calls no tool can be placed in its conversation too.

- [#1112](https://github.com/routecraftjs/routecraft/pull/1112) [`30bd70e`](https://github.com/routecraftjs/routecraft/commit/30bd70e680cbed662620821b01def1ef46551178) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Keep what an agent said for a few days, apart from its events. `telemetry.sqlite.captureSnapshots` also takes `{ modelText, exclude }`: `modelText: true` stores the text and reasoning a model wrote in each request, and `exclude` leaves out the payloads of chosen routes while their runs, events and log lines are still stored. `retention.eventSnapshots` is the age of what events carried, after which the event stays without it. `route:model:called` carries the text in `_snapshot.modelText`, for a subscription made with `{ snapshots: true }`. `reader.eventSnapshots()` and `GET /ops/exchanges/{id}/snapshot/events` (`ops-exchanges-snapshot-events`, scope `ops:snapshots:read` only) read stored payloads back. `captureSnapshots: true` stores what it stored before.

- [#872](https://github.com/routecraftjs/routecraft/pull/872) [`9257d63`](https://github.com/routecraftjs/routecraft/commit/9257d630c2363e910e18d8c0bd4e47e312b15e5d) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A background tool over a route that parks settles from execution two, and the tool's shape follows the route's shape ([#813](https://github.com/routecraftjs/routecraft/issues/813)).

  - **The handle stays open through the park.** A `directTool` dispatch that resolves with a `Deferred` acknowledgment no longer settles the handle as failed with `AI1006`: the call stays in `background` on the session record with the park's `deferralId` recorded beside the handle, and the model keeps holding a `running` handle. The handle and the session ride the dispatched exchange's headers (`AgentHeadersKeys.BACKGROUND_HANDLE`, the new `AgentHeadersKeys.BACKGROUND_SESSION`), survive the park with it, and the agent runtime settles the handle from execution two's terminal event: the continuation's body on `route:exchange:completed`, a failure carrying the error code on `:failed` or the drop reason on `:dropped`, `RC5047` on `route:exchange:expired`, and `RC5050` with the stored reason on a denial, the last two read off the deferral record's stored headers. A restart loses nothing: at boot, and at the first turn on a session a restart cut short, every parked call is reconciled against its deferral record, kept while it waits, settled from the outcome a resume, an expiry or a denial recorded, and reported lost only when execution two died without recording one or the record is gone. `AI1006` remains for a route that answers with another route's acknowledgment without parking itself.
  - **The tool's shape follows the route's shape.** A direct tool over a route that can park (`routeCanDefer`) is background without being declared so, in `functions: { ask: directTool(id) }` and `tools(["Direct(id)"])` alike; `directTool(id, { background: false })` on such a route fails `context.start()` with `RC5003` naming the route, and a `tools([{ name: "Direct(id)", background: false }])` binding is refused with the same `RC5003` at its first dispatch, where the binding resolves. `tools([...])` accepts `{ name, background }` on a `Direct(<routeId>)` reference, and the tool keeps its `direct__<routeId>` name; `ToolsItem` types `background` on that form only, so setting it on any other name is a compile error. A route that does not park is synchronous unless declared background, as before.
  - **`agentPlugin({ reidentify })`** re-verifies, from live state, the identity a parked session exchange carried before its continuation revives on a background settlement. The framework refuses the revival unless the answer is live-branded and the same identity as the parked principal, compared on the set `.resume({ elevate })` compares with `scopes` added on the subject and on every actor; with no hook, a revival over a principal-bearing exchange is refused rather than run restored, the settlement is still written to the inbox, and `route:agent:session:revival:refused` records the reason. An anonymously dispatched agent revives as before. The hook takes a second argument, `{ signal }`, and is bounded: one that has not settled within 30 seconds, or by the time the runtime stops, refuses the revival, and `signal` aborts at either point for the hook to pass to its own I/O.
  - **Behaviour change** for every background tool, parking or not: when a settlement wakes an idle session whose stored continuation carries a principal, `reidentify` is now required. With no hook the settlement lands in the inbox and the session waits for its next wake (a message) instead of reviving under the restored principal; a restart that finds the settlement still waiting re-identifies before it revives, the same way.
  - **Breaking** (`@routecraft/ai`, internal surface): `AgentSessionRuntime.settleBackground(key, outcome)` reads the tool, the caller and the start time from the record, so `BackgroundOutcome` carries only the handle and the outcome; the in-memory `backgroundOrigins` map is gone, the origin is persisted on `AgentBackgroundCall.origin`.
  - **Core**: `Execution.resume(request, options?)` takes `RevivalOptions` with `reidentified`, the parked identity re-verified live, applied once the claim is won and refused with `RC5056` when restored or different; `PluginRoutes.canDefer(id)` answers whether an exchange on a route can park; `reidentificationDeviation` and `deferredPrincipal` are exported for a plugin that drives a revival under a re-verified identity.

- [#1123](https://github.com/routecraftjs/routecraft/pull/1123) [`cb6ebc3`](https://github.com/routecraftjs/routecraft/commit/cb6ebc32e8870b6fbbd6e2b8a88b53129ca392b6) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `llmPlugin({ beforeModelCall })` runs before every request `llm()` and `agent()` make to a model: each turn, each `validate` retry, each request the SDK repeats, and the turns after a resume. It is told who asks (route, agent, session, caller, provider and model), the turn, and the tokens the run used so far, never a prompt or an answer. Return nothing to let the request go, or `{ stop: "<reason>" }` to end the run before it.

  A stopped run fails with the new `AI1021`, whose cause is a `ModelCallStopCause` with the reason and the request that was not made. A hook that throws, or answers with anything else, fails the run with the new `AI1022`, so a limit that cannot be checked does not let the call go. Neither code is retryable.

- [#981](https://github.com/routecraftjs/routecraft/pull/981) [`0d04ace`](https://github.com/routecraftjs/routecraft/commit/0d04acec3f5e8cfd03650537729aac8ce5e8cfab) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Two kinds of failure that were bare errors carry a code.

  **Breaking: an invalid `mcpPlugin()` or `llmPlugin()` option is `RC5003`.** The option validators threw `TypeError`, and in three places a plain `Error`, from the plugin factory, where nothing wraps a throw. They throw `RC5003` with the same message and a suggestion. Code that caught `TypeError` around either factory tests `isRoutecraftError(err) && err.rc === "RC5003"`; `instanceof Error` still matches.

  **Breaking: a missing or unreadable path is `RC5014` or `RC5015`.** `file()`, `jsonl()`, `csv()` and `directory()` threw a plain `Error` for `ENOENT`, `ENOTDIR` and `EACCES`, so a route that wanted "a missing file means empty" had to match the message. The message is unchanged, the error is a `RoutecraftError`, and the errno error is its `cause`. A path below a regular file counts as missing. Any other read failure stays a plain error and now carries the errno error as `cause`.

  The same holds on the write side: `.to(file())`, `.to(jsonl())` and `.to(csv())` throw `RC5014` for a write below a directory that does not exist and `RC5015` for a write or delete the process may not perform (`EACCES`, `EPERM`). An error raised through `csv()` or `jsonl()` names that adapter where it said `file adapter`.

- [#966](https://github.com/routecraftjs/routecraft/pull/966) [`f3e510c`](https://github.com/routecraftjs/routecraft/commit/f3e510c0d9081593d7fa685869fe271ee4fcbab8) Thanks [@ex0b1t](https://github.com/ex0b1t)! - One defer contract: a resume payload is `input` everywhere, a step declares that it defers or resumes and the kernel hands it the handle, and a third party can build what the shipped `.defer()`, `.resume()` and agent step are built on ([#809](https://github.com/routecraftjs/routecraft/issues/809), [#817](https://github.com/routecraftjs/routecraft/issues/817)).

  **Breaking: the payload is `input`.** `.defer({ schema })` is `.defer({ input })`, a resume request (the mapper's return value and the unmapped `.resume()` body) is `{ token, input }` in place of `{ token, result }`, `ex.deferral.result` is `ex.deferral.input`, and the header `routecraft.deferral.result` is `routecraft.deferral.input`. Whatever builds an approval link or form sends `input`.

  **Breaking: deferring is declared.** `DeferSignal`, `markDeferCapable`, `peekResumeStepState`, `deferAside`, `reviveDeferral`, `deferralScope`, `decodePersistable` and `decodeOutcome` leave the entry. In their place:

  - A step declares `step(fn, { defers: { revival: "next-step" | "this-step" } })`, or `[DEFERS]()` on a raw step or an adapter, and is handed `ctx.defer`, with `ctx.defer.revived`, `ctx.defer.refused` and `ctx.defer.aside()`.
  - A resume door declares `step(fn, { resumes: true })`, or `[RESUMES]()`, and is handed `ctx.resume`. The kernel records the principal the route verified; a request naming `resumedBy` is `RC5003`, from a `.resume()` mapper too. `step()` types `ctx.defer` by the revival the step declares (`DeferHandleFor`), and a step that calls `ctx.defer()` and then returns is `RC5032`.
  - A step result naming a deferral that the kernel did not issue is refused with `RC5032`.
  - A plugin reads and drives parked exchanges through `c.continuations` (`get`, `list`, `verifyToken`, `resume`, `sweep`, `mintToken`, `rewriteStepState`), which replaces `c.execution.resume` and `c.execution.sweep`. An adapter reaches the read-only half with `continuationsOf(exchange)`.

  **Breaking: an adapter does not read the context off an exchange.** `getExchangeContext` and `getExchangeRoute` leave the entry. What a plugin provides through a port is read with `lookupOf(exchange, PORT)`, state private to one module is an `applicationState<T>()` holder (`set(c.application, value)` in `bind`, `of(exchange)` in an adapter, `get(context.application)` in a source), the logger is `exchange.logger`, trace headers are decided by `sendsTraceContextFor(exchange)`, and background work is `c.execution.trackTask(task, { route })` or `context.trackTask(task, { route })`. `deferredPrincipal` and `reidentificationDeviation` leave the entry: they are members of `c.continuations`. The `llm()` and `embedding()` adapters no longer expose `mergedOptions(context)`.

  **Breaking: the `CONTINUATIONS` port is `routecraft.continuations@2`.** The kernel encodes `stepState`, `meta` and the settled outcome before the store sees them, so a custom `DeferralStore` persists them as the JSON they arrive as. `deferralStoreConformance(name, open, runner)` in `@routecraft/testing` is the suite the shipped stores pass; run it against your own. The signer is typed `ResumeTokenSigning`.

  **A parked exchange finds its defer site by what follows it.** A step added or removed ahead of a defer point no longer refuses the exchanges parked there. The digest binds which kind of site parked, so a step that parked itself on a 0.8 canary is refused once with `RC5048`, as a record from 0.7 is. Two sites of one kind followed by identical steps that both moved are refused with `RC5048` as ambiguous. The `RC5032` and `RC5048` messages say what to change.

  A `schema` left where a resume payload is now declared as `input` is refused (`RC5003`, or `RC1115` on an error hook) rather than dropped. `context.stop()` waits for tasks tracked with no route, as `drain()` does.

  **New lint rule `restrict-continuation-minting`**, an error in both presets: `continuations.mintToken()`, `resume()`, `rewriteStepState()`, `deferral.tokenFor()` and the continuations signer's `mint()` run no door policy, so each call site is sanctioned with a scoped disable comment or a per-file override.

  Also off the entry, none of which a route needs: `ResolvedSampleOptions`, `ResolvedDedupeOptions`, `ResolvedThrottleOptions`, `ResolvedCircuitBreakerOptions`, `RouteEnablement` and `hashExchangeBody`.

  See section 18 of the 0.7 to 0.8 migration guide.

- [#1101](https://github.com/routecraftjs/routecraft/pull/1101) [`56633fa`](https://github.com/routecraftjs/routecraft/commit/56633fa1d269b9441ad4f93e3cd74ba7c676b71b) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A parked run can tell its caller what it waits for. Every way to park takes `message`, one sentence, and `url`, a link a person can follow: `.defer()`, `ctx.defer()`, `outcome.defer()`, `info.defer()`, an agent tool's `ctx.defer()` and `DeferError`. Both are on the `Deferred` acknowledgment, so an MCP client, an `http()` caller, a calling agent and `craft` show them. The parked run writes them to no record, event or log. A value that is not usable is refused with `RC5003` before anything is stored.

  A resume token no longer reaches a calling agent's model when a remote tool parks. The guard missed an acknowledgment inside the 2025 MCP `{ result }` envelope and one sent as JSON text by a tool without `.output()`.

  The output schema of MCP tools that can defer changed. A client that pins such a server must approve those tools again. The union is `anyOf` in place of `oneOf`, because a client refused a call that had parked when the tool's own output schema also accepted the acknowledgment. The acknowledgment's schema (`DEFERRED_JSON_SCHEMA`, `deferredSchema`) is open for further properties.

  The acknowledgment a `notify` hook receives is frozen.

  Upgrade an application that calls others before the application it calls starts to use `message` or `url`: an older caller does not recognise an acknowledgment with a new key and hands it, token included, to its model.

- [#969](https://github.com/routecraftjs/routecraft/pull/969) [`4a4e717`](https://github.com/routecraftjs/routecraft/commit/4a4e71769642de1be50227d36c19e72da98a9aab) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The command line reads a project and nothing else, and a plugin declares its commands and logins on its descriptor.

  Breaking: `defineConfig` is removed. `craft.config.ts` default-exports `defineProject({ ... })`, which takes the same keys; a plain default-exported object and the named `craftConfig` export are refused with the new `RC1120`, whose message says how to rewrite the shape it found. `defineProject` checks keys at the top level and inside each config block, not at every depth as `defineConfig` did.

  Breaking: `craft run <file>` no longer reads a `craftConfig` export. It runs the routes in, first match wins: `--config <path>`, the file's own `export const project`, the `craft.config` beside the nearest `package.json` when it installs every plugin the routes were built with (`--no-config` skips it), the project the routes were built with, and otherwise the defaults. A capability no longer re-exports the config.

  Breaking: `telemetry()` is `telemetryPlugin()`, a plugin descriptor like the others; the `telemetry` config key is unchanged. `SqliteConnection`, the SQLite span processor and event writer, `ATTR` and `SPAN_KIND` leave the entry.

  New: `tooling: { commands, logins }` on a plugin descriptor. `craft <namespace> <command>` runs a plugin's command and `craft connect` runs its logins, both read from the project's resolved plugin list without starting it. A command is handed the project root, the logger and the credential store narrowed to the owners its own plugin's logins declare (new `RC5072` for any other). `pluginTooling(config)` and `scopedCredentialStore()` are exported for other tools, with `projectOf(route)` and `installedPluginIds(config)`. The process-wide registries (`registerProjectCommand`, `projectCommand`, `registerCredentialLogins`, `collectCredentialLogins`), which never shipped in a stable release, are gone.

  `craft` keeps `run`, `start`, `exec`, `connect`, `disconnect`, `tui` and `help`; a plugin declaring commands under one of them, or a command named like a subcommand `craft` ships under `ops`, is refused with `RC1117`.

  The `RC1111` raised for reading `ex.deferral` without the deferral runtime names the fix (`deferral: {}`), and `servers` and `telemetry` refuse their own renamed options instead of the context doing it for them.

  `restrict-principal-minting` also flags `.authenticate()` on a route built with a project's `craft()`.

- [#919](https://github.com/routecraftjs/routecraft/pull/919) [`d6e0ab5`](https://github.com/routecraftjs/routecraft/commit/d6e0ab56e5e0fb586687a814d44a0a0eb812b97b) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Disabled is not down: agent tool references and health indicators follow enablement instead of failing.

  - An agent's `Direct(<id>)` reference, in code or in `.md` frontmatter, and a `directTool(<id>)` fn over a route held back by `.enabled()` are left out of the agent's tools with one warning naming the reference, the route and the reason, and return once the route is enabled. A `directTool` fn over a disabled route no longer fails `context.start()`. An id no route declares still throws `RC5003`.
  - `mcpPlugin({ clients })` entries accept `enabled` (`true`, a reason string, `false`, or a function returning one), evaluated once at bind. A disabled client is never connected; a proxy route over it serves nothing; a call to it is refused with the reason.
  - An `MCP(<client>)` or `MCP(<client>:<tool>)` reference to a disabled client, to a configured client that has listed no tools yet, or to a tool a live client does not list is left out with one warning per registry version instead of throwing `RC5003`. A client id matching no configuration still throws. Code that relied on the throw to fail a turn now reads the warning.
  - An indicator bound to a route with `route` follows the route's enablement: while the route is disabled it reports `inactive` with the route's reason and never goes stale. `defineIndicator` accepts `enabled` with the same shape; a disabled indicator ignores `up()` and `down()`. Coming back on restarts its staleness window.
  - New export `evaluateEnablementOnce` and type `EnablementDeclaration` for one-shot enablement declarations.

- [#869](https://github.com/routecraftjs/routecraft/pull/869) [`70410b3`](https://github.com/routecraftjs/routecraft/commit/70410b33f162da8bacaa9517d2ba4dc6195752fe) Thanks [@ex0b1t](https://github.com/ex0b1t)! - An error can become a deferral, and the error ring extends past the route ([#810](https://github.com/routecraftjs/routecraft/issues/810)).

  - **`outcome.defer(request)`** is one of the outcomes an `.error()` handler may answer with. The failing exchange parks durably instead of ending. The handler names no position: the framework parks re-entrantly at the step that failed, or at position 0 as an admission when the failure came from the pre-from chain, and refuses a position a deferral could never be revived from with `RC5051`. A refusal, a missing deferral runtime (`RC5052`) and a failed store write all stay inside the failure path, so the exchange still reports exactly one terminal event.
  - **`notify`** rides the directive and is awaited AFTER the record is written, the opposite ordering to `deferAside`'s `announce`, and BEFORE `route:exchange:deferred` fires. After the write, so a park the framework refuses sends nothing external and nobody is handed a token for a record that will never exist. Before the event, so a notification that fails does not announce a park it then denies: the hook is bounded by the deferring route's own abort signal, and a throw or an abort denies the record claim-first (`RC5067`), so no live resume link survives a notification that did not go out and the exchange still reports exactly one terminal event.
  - **An error slot outside the route.** A plugin hook in the chain's `error` slot (`hooks: { error: [...] }`) can decide a failure is recoverable without any route knowing. Hooks run in plugin-list order (`hooks.order` overrides it), the first decision wins, a hook that throws is reported while the slot continues, and observe-phase hooks hear every failure that reaches the slot without deciding. A route that answers its own failure is never overridden, and no hook hears it: the slot runs only when the route has no `.error()` handler or that handler passed the error on, and the slot is not consulted inside a resilience position: a failure under `.retry()`, `.timeout()`, `.circuitBreaker()` or `.concurrency()` surfaces to the position first, so the slot gets its turn once the attempts are exhausted. A hook's `routes` / `tags` selector scopes it, and its info carries `routeId`, `kind` and `execution` (`1` on the first run, `2` on a resumed continuation), so a hook that parks does not park the continuation again and ask the same human twice.
  - **`.resume(mapper, { elevate })`** re-mints the parked principal so a continuation may carry more authority than the exchange parked with, which is what makes a generic step-up possible: refused for a missing scope, park, a human lends the scope, resume, succeed, with no route knowing. `elevate` runs after `authorize` and before the claim, and its result is applied only once the claim succeeds. The principal must be live-branded, it must be the same two parties (everything but `scopes` is compared structurally), and a lend is capped per ring by the scopes the refusal recorded. Anything else is `RC5056`, non-destructive.
  - **`InsufficientAuthority.missing` carries `effective`**, whether the gate that refused read the effective ring, so a consent flow can decline to ask a human for a scope that could never open that door. `insufficientAuthorityOf(error)` is exported for reading the refusal off a thrown `RC5038`.
  - **Breaking**: `context:error` and `route:exchange:failed` now fire only when nothing decided, so a failure an error-slot hook resolves reaches neither. A subscriber counting `context:error` as "every failure" under-counts once a handler starts deciding.
  - **`@routecraft/ai`**: a tool whose own route parks resolves with a `Deferred` acknowledgment carrying a live resume token, which under the default bearer door would let a model resume its own parked act. The bridge records the neutral `DEFERRED_TOOL_PLACEHOLDER` instead, so the token reaches neither the model's context, the session thread nor the telemetry snapshot. The agent's own run does not park on a downstream park.
  - **`@routecraft/ai`**: every `agent:*` and `route:agent:*` entry moves out of core's `EventDetailsMap` into this package through declaration merging, the shape the MCP events already used. No event name, payload or emit site changes.

- [#1053](https://github.com/routecraftjs/routecraft/pull/1053) [`22d9c73`](https://github.com/routecraftjs/routecraft/commit/22d9c735cf4ccfd7b7eb1fdfa1217f4aa6303cc7) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The packages ship ESM only and need Node 22.12 or later (Bun is unchanged). A CommonJS project still loads them with `require()`, which Node runs on an ESM module without a flag from 22.12; TypeScript resolves that only from 5.8 with `module: "nodenext"`. A tool with its own CommonJS loader, such as Jest without its ESM mode, needs that ESM support or a transform. The core package's source maps no longer embed the sources, which with the dropped CommonJS build takes it from 13.6 MB to 3.6 MB unpacked.

- [#970](https://github.com/routecraftjs/routecraft/pull/970) [`d279701`](https://github.com/routecraftjs/routecraft/commit/d279701dde5cebb8170212bab7cd6b221af2019d) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Events carry ids, and bodies only on request.

  **Breaking.** No event hands a subscriber an exchange. `details.exchange` is removed from `route:exchange:completed`, `:failed`, `:dropped`, `context:error`, `route:error`, `route:error:caught`, `route:step:error`, `route:stopping` and `route:stopped`; the error events carry `exchangeId` and `correlationId` in its place, and the stop events, which never set it, carry nothing. The `_snapshot` envelope, on these and on the agent tool, agent block and `plugin:mcp:tool:called` events, reaches only a subscription made with `{ snapshots: true }`, so its type is optional.

  - `ctx.on`, `ctx.once`, `ContextBuilder.on` / `.once`, `testContext().on` / `.once` and a plugin's `c.observe` take `{ snapshots: true }` as a third argument; the `on` and `once` config keys take `{ handler, snapshots: true }`.
  - `_snapshot.exchange` is a frozen copy `{ id, headers, body }`, built once per emit and only when an opted-in subscription reads it. `Authorization`, `Cookie`, `Set-Cookie`, `Proxy-Authorization` and every header a plugin lists in the new `secretHeaders` descriptor member are left out, in any letter case and at every depth of a header, so the wire headers under `routecraft.http.rawHeaders` lose theirs; the HTTP plugin lists `routecraft.http.cookies`. The principal header is reduced to its reference, and a value branded a `Secret` is withheld. A value that cannot be cloned is `{ unserializable: true }`.
  - The opt-in holds for the subscription it was made with: the same handler subscribed to another event without it receives no envelope there.
  - `route:exchange:started`, `:completed`, `:failed` and `:dropped` carry `principal`, a `PrincipalRef`.
  - `emit(event, details, exchange?)` on the context and on a plugin's context: the exchange given beside the details is what the snapshot is copied from.
  - The telemetry plugin subscribes with snapshots only when `captureSnapshots` is on, and its event table holds no exchange copy: the exchange is stored once, in `exchange_snapshots`. The ACP mount and the agent session runtime subscribe with snapshots.
  - The application logs at start who subscribed with snapshots: each plugin by id, and `application` for the rest.
  - An `event()` route reacting to an error event continues the failed exchange's journey, from the `correlationId` those events now carry.
  - New exports: `ExchangeSnapshot`, `ExchangeSnapshotEnvelope`, `SubscribeOptions`.

  See section 20 of the 0.7 to 0.8 migration guide.

- [#872](https://github.com/routecraftjs/routecraft/pull/872) [`9257d63`](https://github.com/routecraftjs/routecraft/commit/9257d630c2363e910e18d8c0bd4e47e312b15e5d) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `@routecraft/ai` adds `fn()`: wrap an entry of `agentPlugin({ functions })` in it and the handler's `input` is typed by the entry's own schema (its output type, after any `.transform()`), so `fn({ description: "Echo the request", input: z.object({ request: z.string() }), handler: async (input) => input.request })` compiles with nothing to annotate. The record holds functions of unrelated shapes and erases each handler's input, which is why a bare object literal's handler is not checked against its schema. `fn()` returns the object it was given, typed as it was given, so its `input` keeps the concrete schema type. `FnOptions.handler` stays a function-typed property, so a handler annotated narrower than its schema's output is a compile error; the record's entry type `FnEntry` is now `RegisteredFn | LazyFn`, where the newly exported `RegisteredFn` is the input-erased shape every typed fn is assignable to. `FnDefinition` is exported as the type `fn()` accepts and returns.

  `file()` and `directory()` are generic in the route body like `http()`: a dynamic `path` callback in `.to(file({ path: (ex) => ... }))`, `.enrich(file({ ... }))` or `.enrich(directory({ ... }))` reads the typed body instead of `Exchange<unknown>`. `FileOptions<T>`, `FileAdapter<T>`, `DirectoryOptions<T>`, `DirectoryAdapter<T>` and `DirectoryChunkedAdapter<T>` default `T` to `unknown`, so existing code is unaffected.

- [#963](https://github.com/routecraftjs/routecraft/pull/963) [`2727333`](https://github.com/routecraftjs/routecraft/commit/272733320f2e46c50284f2009481a29c23140660) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The names only the `@routecraft/*` packages use have moved off the main entry to `@routecraft/routecraft/internal`, a subpath with no compatibility promise that a third party must not import.

  Breaking: `@routecraft/routecraft` no longer exports `RC_ADAPTER_OVERRIDES`, `SOURCE_FIXTURE`, `AdapterOverride`, `AdapterSendCall`, `AdapterSourceCall`, `SendOverrideHandler`, `SourceFixture`, `SourceOverrideBehavior`, `clipText`, `rejectStaleOptions`, `isDevelopmentRuntime`, `parseRuntimeVersion`, `compareRuntimeVersion`, `RuntimeVersion`, `isSourceFixture` or `SourceMessage`. All were tagged `@internal`. To override an adapter in a test, use `mockAdapter()` and `testContext().override()` from `@routecraft/testing`, which are unchanged.

- [#965](https://github.com/routecraftjs/routecraft/pull/965) [`91c22d9`](https://github.com/routecraftjs/routecraft/commit/91c22d952c72833265b7a81cfad11f7c1db372d3) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Logging has one contract. `Logger` is a structural interface (`trace` to `fatal`, `child`, `isLevelEnabled`, optional `flush`) that names no pino type, so a pino instance, a winston wrapper or an object of your own with those members all satisfy it. Hand one to the application with `defineProject({ logger })` or `CraftConfig.logger`; every context, route, exchange and plugin logger is a child of it. With none configured the framework builds `defaultLogger()` on first use, from `LOG_LEVEL`, `LOG_FILE`, `LOG_STREAM`, `LOG_REDACT` and `craft.log.js` as before. `createLogger(options)` builds the same logger from options alone and reads no environment.

  `.log(level, message, bindings?)` is the one way to write a line from inside a route. The level is `trace`, `debug`, `info` or `warn`, or a function of the exchange that returns one; the message is a fixed string; the bindings are a function of the exchange that returns the fields. Both functions get a read-only view of the exchange. A fixed level that is off skips the bindings function; a level function always runs, since it is what chooses the level, and the bindings function runs only when the level it chose is on. A line that cannot be built (the function throws, writes to the exchange, or returns a level that is not a step level) costs one `warn` and never the exchange. Editing, adding or removing a `.log()` does not change a route's continuation digest.

  The default logger redacts `authorization`, `proxy-authorization`, `cookie`, `set-cookie` and `x-api-key` headers on every line, and a configured `redact` adds to that list; `DEFAULT_REDACT` exports it for a logger of your own. Its destinations are synchronous, and `context.stop()` awaits the root logger's `flush()` when it has one, so the last lines of a run are on disk before the process exits. `pretty: true` and `LOG_PRETTY=1` lay lines out for a person instead of writing NDJSON, with no package to install; on a terminal in development that is the default.

  `testContext()` gives each context its own spy logger through `CraftConfig.logger`, so two test contexts in one process no longer share one. `SpyLogger` gains `isLevelEnabled`.

  Breaking:

  - `PINO_PRETTY` is `LOG_PRETTY` (or `CRAFT_LOG_PRETTY`), and `pino-pretty` is no longer an optional peer. Readable lines are the default only on a terminal: a pipe or a container log gets JSON when `NODE_ENV` is unset too.
  - A redaction path that cannot be read fails with `RC5003`.
  - The `logger` singleton export is gone. Use `context.logger`, `exchange.logger`, or `defaultLogger()` outside a context.
  - The `log()` and `debug()` adapters and `LogOptions` are gone, and so is the `.debug()` step. `.to(log())`, `.tap(log())` and `.debug()` become `.log("info", "Message", (ex) => ({ ... }))`; a destination that only ended a route becomes `.to(noop())`.
  - `.log()` no longer takes a formatter and options. It takes a level, a message and a bindings function.
  - `PluginLogger` is gone; plugins type against `Logger`.
  - An invalid `LOG_LEVEL` is reported on stderr and ignored, where it used to throw.
  - Step events of a log line carry `operation: "log"` and the new `OperationType.OBSERVE`.

- [#860](https://github.com/routecraftjs/routecraft/pull/860) [`f65b59e`](https://github.com/routecraftjs/routecraft/commit/f65b59efb9eeb00f49d9a6ba9cec63455b5ccbba) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A route's MCP tool can ship a view that hosts supporting the MCP Apps extension, such as Claude, render instead of showing the result as JSON. Pass `mcp({ ui: { html, csp?, prefersBorder? } })` on a route that declares `.output()`; `html` is a string or a loader such as `fromFile('./view.html')`. The tool advertises `_meta.ui.resourceUri` (`ui://<server name>/<route id>`) on `tools/list`, and the server now declares the `resources` capability and serves each view through `resources/list` and `resources/read` as `text/html;profile=mcp-app`, behind the same auth and `tools` filter as the tools. A view read emits `plugin:mcp:ui:served`; one that fails to load answers a generic error and emits `plugin:mcp:ui:failed`. Proxied tools do not carry a remote view. Tools without `ui` are unchanged. `fromFile()`'s resolver now takes its four block-resolver arguments as optional, so it also fits `ui.html`; existing calls are unchanged. `mcpPlugin({ name })` now rejects an empty name, which would leave the view URI without an authority.

- [#925](https://github.com/routecraftjs/routecraft/pull/925) [`e344aa1`](https://github.com/routecraftjs/routecraft/commit/e344aa1d68d0f599b9e5952e4e9385a672f79bfc) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `mcp()` refuses `auth` beside a `serverId` with `RC5003`.

  A registered client is one identity, so a `serverId` call sends the auth registered on the client in `mcpPlugin({ clients })`. An `auth` passed beside `serverId`, in `mcp({ serverId, tool, auth })` or in the `'server:tool'` shorthand, was silently ignored although the docs said it overrode the registered auth. It is now refused when `mcp()` is called. A credential the route owns goes on an inline `mcp({ url, tool, auth })` call, which is unchanged.

- [#1043](https://github.com/routecraftjs/routecraft/pull/1043) [`c9e2f76`](https://github.com/routecraftjs/routecraft/commit/c9e2f76ddfc2dfa60d81036f03c55986aa90d338) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A per-caller MCP client (`connect()` with each caller's own credential) no longer needs `pins`. Without them its tools are listed live on the credential of a caller who holds one, when that caller lists tools, and listed again after `toolRefreshInterval`. With `pins` the lockfile still decides, as before.

- [#1058](https://github.com/routecraftjs/routecraft/pull/1058) [`07573e2`](https://github.com/routecraftjs/routecraft/commit/07573e295e0889e1b50af7c7927bae77a17455a7) Thanks [@ex0b1t](https://github.com/ex0b1t)! - **A key or token each person pastes, for MCP clients ([#1006](https://github.com/routecraftjs/routecraft/issues/1006)).** `connect({ key })` declares a client whose callers paste their own vendor API key or fine-grained personal token instead of signing in with OAuth: `key: true` sends it as `Authorization: Bearer <key>`, `key: { header }` as that header's value. A caller with no key gets the same `AI2005` and link as for a sign-in; the sign-in plugin's confirm screen asks for the key and hands it to the new `McpConnectionSource.enter(person, ticket, key)`. The key is kept in the credential store under the caller's owner key, and no method, event or log line returns it. `owner`, `mayConnect`, `account` and `accountName` apply as for OAuth, with `upstream.json()` calling the vendor with the pasted key; a key the `account` rule refuses is not stored. When the vendor answers a call with 401, only that person's key is removed and the failing call hands them a link to paste a new one.

  - Rows and connect views carry `method`: `"oauth"` for a sign-in to `begin`, `"secret"` for a key to `enter`.
  - `McpConnectStatus` gains `invalid`, for a key the vendor refused or no header can carry; `plugin:mcp:grant:refused` gains `reason: "key"` and `plugin:mcp:grant:lost` reports `reason: "key-refused"`.
  - `craft mcp pin` refuses a key client: there is no key to list its tools with, so leave `pins` unset.

- [#1063](https://github.com/routecraftjs/routecraft/pull/1063) [`a62a233`](https://github.com/routecraftjs/routecraft/commit/a62a233b35ef38d8adea49ca9f46c9d4fd4a54bf) Thanks [@ex0b1t](https://github.com/ex0b1t)! - **A person picks which rights a vendor connection gets ([#1007](https://github.com/routecraftjs/routecraft/issues/1007)).** A `connect({ scopes })` entry can now be `{ scope, label?, optional? }` besides a plain string. A plain scope is always asked for; an `optional` one is switched on or off by each person on the sign-in plugin's confirm screen, which reads the choices, labels and which ones the current connection holds from `McpConnectView.scopes` and passes the chosen set to `McpConnectionSource.begin(person, ticket, { scopes })` (an `McpSignInChoice`). The vendor is asked for exactly that set, an empty set is refused, a refresh never asks for more, and `McpConnectionRow.scopes` lists what the vendor granted. A tool call the vendor refuses with `403 insufficient_scope` fails with the new `AI2006` and a link to the confirm screen with the missing scopes switched on, when the client declares them and the connection lacks them; the current connection keeps working until the new sign-in is stored. Clients with only plain scopes behave as before. Optional scopes need a per-caller `owner`.

- [#1064](https://github.com/routecraftjs/routecraft/pull/1064) [`b73e440`](https://github.com/routecraftjs/routecraft/commit/b73e4400de227b70601f0ad7a4b52752ebadd8ce) Thanks [@ex0b1t](https://github.com/ex0b1t)! - **A token the application finds for each caller, for MCP clients ([#1009](https://github.com/routecraftjs/routecraft/issues/1009)).** `auth: callerToken(async (caller) => token ?? { signIn: url })` declares a client that calls with a bearer token the vendor issued to that caller for its MCP server, which the application already holds. The function runs for every call with the caller's principal, and its token travels on that caller's own connection only.

  - Answering `{ signIn: url }` fails the call with `AI2005`, and `{ moreAccess: url }` with `AI2006`, each carrying the link as a `connect()` client's does; `consentUrlOf(error)` returns it.
  - A call with no admitted caller, or by an agent acting for someone, fails closed with `AI2005` before the function runs. A JWT whose audience is one the caller was admitted under is the caller's own bearer and is refused with `RC5003`, not forwarded. A function that throws, or a vendor that refuses one caller's token, fails that call only.
  - The gateway stores nothing (an open connection holds its caller's latest token in memory only): no credential store, sign-in plugin or `resource.url` is needed, and the connections screen shows no row.
  - Without `pins` the tools are listed on a caller's token; `craft mcp pin` refuses the client, having no caller.

- [#933](https://github.com/routecraftjs/routecraft/pull/933) [`c1cdf9b`](https://github.com/routecraftjs/routecraft/commit/c1cdf9b4087ae14803ccc9480f1f82633789a1a8) Thanks [@ex0b1t](https://github.com/ex0b1t)! - MCP clients behind an OAuth login. `auth: connect({ clientId, scopes })` on a client under `mcp.clients` declares that it logs in with the authorization code flow and PKCE; `craft connect <client>` runs the login through the browser and a loopback redirect, and stores the credential. The application refreshes the access token on a 401 and writes the rotated refresh token back with a compare-and-swap on the record's version, so an instance holding an older credential never writes it over a newer one. A client with no stored credential, or whose refresh is refused, is disabled with the reason `run craft connect <client>`; the rest of the application runs.

  Core adds the credential store behind the `CREDENTIALS` port: a SQLite file (mode 0600) at `.routecraft/credentials.db` by default, configurable with `credentials: { store }` or `ROUTECRAFT_CREDENTIALS_STORE`, sealed with AES-256-GCM when `ROUTECRAFT_CREDENTIALS_KEY` (at least 32 random characters) is set. `craft connect --export` prints a seed sealed under that key, which a server imports on boot from `ROUTECRAFT_CREDENTIALS_SEED` when its store holds nothing newer. `craft connect --list`, `--all` and `craft disconnect <client>` complete the set. New error code `RC5070` for a credential store failure.

- [#1013](https://github.com/routecraftjs/routecraft/pull/1013) [`6e4e26a`](https://github.com/routecraftjs/routecraft/commit/6e4e26aecc8a7cb61ce29e680d18f7ae2b3c284c) Thanks [@ex0b1t](https://github.com/ex0b1t)! - **`connect()` no longer needs a `clientId` ([#1005](https://github.com/routecraftjs/routecraft/issues/1005)).** Left out, the gateway registers itself at the vendor at the first sign-in, so nobody creates an OAuth app by hand. Where the vendor's authorization server takes client ID metadata documents, the gateway names its own, served at `GET {path}/connect/client.json` behind an https `resource.url`. Where it offers dynamic client registration, the gateway registers once as a public client and keeps the result in the credential store. At a vendor that offers neither, the sign-in is refused: `craft connect` fails with an error naming `clientId`, and a per-caller sign-in shows the person the plugin's failed result while the log names `clientId`. A configured `clientId` is always used as before.

  Each credential of a self-registered client names the client its tokens were issued to and refreshes with it, so one exported with `craft connect --export` works on the server without the registration record. The vendor shows the plugin's `title`, else its `name`. With no `clientId`, `craft connect` and `craft mcp pin` register dynamically only. A registration endpoint that is not https or loopback is refused. `craft connect --list` shows a stored registration under its client with the command that removes it. `connect({ clientSecret })` without a `clientId` is refused with `RC5003`.

  For plugin authors: `CredentialLogin` gains an optional `keeps`, the other store owners a login keeps beside its credential, which `craft connect --list` no longer reports as left behind.

  See [Without registering an app by hand](/docs/advanced/call-an-mcp#without-registering-an-app-by-hand).

- [#926](https://github.com/routecraftjs/routecraft/pull/926) [`44275f8`](https://github.com/routecraftjs/routecraft/commit/44275f8a92184259fcafcad8fde6821d8bdf9e7d) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A registered HTTP MCP client keeps one connection, shared by its tool listing and every call.

  A call through `mcp("client:tool")`, a proxy route's hop and an agent's `MCP(client:tool)` reference used to open a connection, handshake, call and close every time. They now reuse the client's connection, so a call does not pay for a handshake and a stateful remote sees one session per client instead of one per call. A failed call is reported, not resent. A failure with no answer from the remote replaces the connection once the calls in flight on it have finished, while an HTTP error status or a JSON-RPC error keeps it. A remote that answers `404` to a stale `Mcp-Session-Id` gets a fresh connection and the call once more. Closing a connection ends its session on the remote. Because a call now shares the client its listing ran on, a result is validated against the `outputSchema` the listing advertised, as on a stdio client: a tool that declares one and returns no matching `structuredContent` now fails the call. An inline `mcp({ url })` call still opens a connection per call, without that validation.

- [#921](https://github.com/routecraftjs/routecraft/pull/921) [`9687d17`](https://github.com/routecraftjs/routecraft/commit/9687d174286dd1e10dec97e5b8846640d46be57c) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `tools/list` shows each caller only the tools whose route `.authorize()` admits them, and `resources/list` and `resources/read` apply the same rule to MCP Apps views.

  On the root and on every mount, a tool is listed to a caller only when every `.authorize()` on the route that serves it admits the caller's principal; for a proxied tool that is the covering route, exact over star. With the shipped enforcement, a caller with no principal is shown no tool whose route has `.authorize()`. `tools/call` is unchanged: the gate still runs on every call. Routes without `.authorize()`, and the `tools` filter, behave as before.

  The decision is shared with the gate: `authorize()` and the new `authorizeAdmits(options, principal, authority)` make one decision, and `EnforcementPositions` gains an optional `admits`. A plugin replacing `ENFORCEMENT` decides the listing through its own `admits`; without one it keeps today's unfiltered listing. `McpServer.getAvailableTools(mount, { principal })` lists for a caller; without the second argument it is the operator's unfiltered view.

- [`65ce290`](https://github.com/routecraftjs/routecraft/commit/65ce290c815a62ab6733f0a0056b38863a9329c0) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The MCP server over HTTP answers below its path, one mount per name it knows, with nothing to configure. `/mcp` is unchanged. `/mcp/<client>` serves the tools a route proxies from that registered client under the remote's own names, unprefixed, an exact route winning over a star route for its tool. `/mcp/<name>`, the plugin's `name`, serves the application's own tools: the local `.from(mcp())` routes and the exact proxy routes under their exposed names, a local route keeping a name over a proxied tool as at the root. The mounts share `auth`, `cors`, `browserOrigins` and the `tools` filter, which judges a proxied tool by the name the root lists it under on every mount; each mount has its own RFC 9728 document, the root's naming `resource.url` and a mount below it appending its segment; a path below the root that is no mount is a 404. Over HTTP a client id equal to the server name, or a name or client id that is not one path segment, fails the bind with `RC5003`; stdio keeps the single root surface and checks neither. Every `plugin:mcp:tool:*` event carries the segment as `mount` for a call that did not arrive on the root, and `McpToolMount` and `McpToolProvenance` are exported. `McpServer.getAvailableTools(mount?)` lists the tools of one mount.

- [#998](https://github.com/routecraftjs/routecraft/pull/998) [`5f930c4`](https://github.com/routecraftjs/routecraft/commit/5f930c4eddec04ec551613de09b654e2a9d429c0) Thanks [@ex0b1t](https://github.com/ex0b1t)! - **Per-caller credentials for MCP clients ([#954](https://github.com/routecraftjs/routecraft/issues/954)).** A client declared with `auth: connect({ clientId })` now calls its remote with the credential of whoever made the call: each person, and each agent with an account of its own, signs in at the vendor once and the gateway stores and refreshes their token under their identity. A caller with no credential is handed a sign-in link (a URL elicitation where the client supports one, the failed call's text otherwise, `consentUrlOf(error)` in a route) and the call fails with the new `AI2005`; it is never served on another credential, and the inbound token is never forwarded.

  Routecraft serves no page for this. A sign-in plugin provides the new port `MCP_BROWSER_IDENTITY` (`routecraft.ai.mcp.browser-identity@1`): it says who is in the browser and owns the confirm, result and connections screens, and the gateway hands it a `McpConnectionSource` to list, connect and disconnect a person's accounts. The only browser address Routecraft answers is the vendor's return address, `{path}/connect/callback`. Without such a plugin a per-caller client is disabled with the reason and the gateway still starts. `fixedBrowserIdentity()` is a stand-in for tests and local demos; it binds only when `NODE_ENV` is `development` or `test`.

  **Breaking (canary only):** `connect()` defaults to `owner: 'caller'`. For the previous behaviour, one shared login made with `craft connect`, set `owner: 'client'`. A per-caller client needs `transport: 'http'`, `resource.url`, a credential store and a plugin that provides `MCP_BROWSER_IDENTITY`.

  - `connect({ owner })`: `'caller'`, `'client'`, or a function from the caller to the identity whose credential to use (the person an agent acts for).
  - `connect({ mayConnect })`: who, besides the holder themselves, may sign in at the vendor for a holder, such as an admin for an agent's own account.
  - `connect({ account })`: an optional rule a new sign-in's vendor account must pass. There is none by default: any account is kept and its name is stored beside the tokens for the connections screen. `sameEmail()` requires the vendor account's verified email to be the caller's; a function gets the caller and `upstream.claims` / `upstream.json(url)`. `connect({ accountName })` picks the name shown.
  - A built-in `connections` tool tells a caller which per-caller clients they are signed in to and where their connections screen is; a route or proxied tool named `connections` takes its place.
  - Events `plugin:mcp:grant:required | stored | refused | lost`.
  - `craft connect --list` shows who is signed in; `craft disconnect <client> --subject <sub>`, `--subject <sub> --all` and `--all-callers` remove callers' credentials.
  - Core exports `callerCredentialOwner` and `parseCallerCredentialOwner`; `CredentialLogin.callers` marks a login with no shared credential.
  - The shipped credential stores never issue the same version twice for one owner, also after a delete, so a write that read a removed record cannot pass against its replacement; `CredentialStore` now states this as a rule for a custom store.

- [#953](https://github.com/routecraftjs/routecraft/pull/953) [`7b20fd6`](https://github.com/routecraftjs/routecraft/commit/7b20fd69f1e75a5f713d63b8065c22d4023730da) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Pin a remote MCP server's tools to definitions you reviewed.

  - `pins: { added, changed }` on a client under `mcpPlugin({ clients })` holds it to `mcp.lock`. A tool the lockfile has never seen, or one whose definition changed, is withheld (`'hold'`, the default) or served (`'serve'`, and `'warn'` for a changed one). A withheld tool is absent from the server's listing and from an agent's tools, an MCP caller is told it is unknown, and a call to it from a route's hop or an agent fails with the new `AI2004`. With `pins` set and no readable lockfile the application does not start. The new `lockfile` plugin option moves the file.
  - `craft mcp pin [client]` writes the lockfile from what the clients list now. Committing it is the approval.
  - Each tool carries a `class` (`read`, `write`, `destructive`) from the lockfile: on the exchange of a proxy route as `McpHeadersKeys.CLASS`, on `McpToolRegistryEntry.class`, and on the tool a star route's `schemas` and `exclude` functions are handed. It is `destructive` for anything served without approval, and for a pinned client the tool's tags come from it instead of the server's annotations.
  - `plugin:mcp:pin:held`, `plugin:mcp:pin:changed` and `plugin:mcp:pin:removed` report a tool leaving its approved state.
  - A star proxy's `exclude` also takes `(tool) => boolean`.
  - `mcp({ proxy })` types its options by the form of the ref: `exclude` and `schemas` beside an exact ref, or `name` and `annotations` beside a star ref, are now type errors as well as the start-time `RC5003` they already were. A ref typed as `string` is checked when `mcp()` is called, as before.
  - `craft mcp pin` is a command the MCP plugin declares in its descriptor's `tooling.commands`, the way its logins are declared in `tooling.logins`.
  - The lockfile and pin types (`McpPins`, `McpToolClass`, `McpLockfile`, `McpLockedTool`, `McpPinnedDefinition`, `McpPinRules`, `McpPinTransition`, `McpHeldTool`) and the proxy option types (`McpProxyExclude`, `McpProxyOptionsFor`, `McpStarProxyOptions`, `McpExactProxyOptions`, `McpToolSourceOptions`) are exported from `@routecraft/ai`.

- [#947](https://github.com/routecraftjs/routecraft/pull/947) [`70eba4c`](https://github.com/routecraftjs/routecraft/commit/70eba4c1694766f7f57c726af92d88f87e86bcdc) Thanks [@ex0b1t](https://github.com/ex0b1t)! - An exact `mcp({ proxy: 'server:tool' })` route that is declared but not live, for instance held back by `.enabled()`, now closes its tool. The client's star route no longer takes the tool over, at the MCP server and for an agent's `MCP(server:tool)` reference alike: the exact route is the policy written for that tool, and a policy that is off is closed, not replaced by the group's. The star route serves the tool again only when the exact route is removed from the application.

  Breaking: `McpService` gains a required `isProxyDeclared(serverId, tool)`, so a plugin that provides the `MCP` port itself has to implement it.

- [`65ce290`](https://github.com/routecraftjs/routecraft/commit/65ce290c815a62ab6733f0a0056b38863a9329c0) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A star proxy route can leave tools out of the group: `.from(mcp({ proxy: "github:*", exclude: ["create_issue"] }))` leaves the named tools out on every mount, the rest served as before under the `tools` filter and the naming rules, and an agent that references `MCP(github:create_issue)` is not offered it, as for a route that is not live. An exact route over an excluded tool stands alone; without the exclusion an exact route wins over the star route while it is live and the star route serves the tool again when it goes. A name the client does not list warns once and leaves nothing out. `exclude` is refused with an exact proxy and on a route that is its own tool.

- [#924](https://github.com/routecraftjs/routecraft/pull/924) [`ff4d002`](https://github.com/routecraftjs/routecraft/commit/ff4d002e2e0530927ed198bf14f1be8445439cf0) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A proxied tool call whose route leaves the result alone answers with the remote's result as published.

  When the body a proxy route finally returns is the value its `.to(mcp(...))` hop set, unedited, the caller receives the remote's own content blocks (images and resources with their `mimeType`, several text blocks as several), its `structuredContent` with its own text block beside it when the tool advertises an output schema, and its `_meta`, instead of the body re-serialised into one text block. A route that replaces or edits the body in place keeps the existing serialisation, and a remote `isError` result still fails with `AI2003`. A client that parsed the JSON text of a multi-block proxied result reads the blocks instead.

- [#890](https://github.com/routecraftjs/routecraft/pull/890) [`17916af`](https://github.com/routecraftjs/routecraft/commit/17916af7a25382bb6fc77f0840dcb789c02dace9) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A route proxies a remote MCP server, or one of its tools; `mcpPlugin({ proxy })` and its `guard` are removed.

  `.from(mcp({ proxy: "github:*" }))` makes a route every tool of the registered client `github`, exposed as `github_<tool>`; `.from(mcp({ proxy: "github:create_issue" }))` makes it that one tool. `.to(mcp("github:*"))` forwards whichever tool was called, with the client's credentials; steps above the hop see the arguments, steps below it the result, and the route's chain (`.authorize()`, `.cache({ when })`, `.defer()`, hooks by tag) is the policy on every tool it covers. The tools follow the client's live list; an exact route wins over a star route; the route id is never a tool. A proxied exchange carries the remote tool on `McpHeadersKeys.TOOL`, the client on `McpHeadersKeys.CLIENT`, the remote's annotations on `McpHeadersKeys.ANNOTATIONS`, and the tool name as the cache discriminator. An agent's `MCP(server:tool)` reference runs through the proxying route when one exists, with the agent's principal, and is withheld while that route is declared but not live. A reference to a tool that no proxy route covers or declares reaches the client directly. A remote result flagged `isError` throws `AI2003`; the MCP server relays the remote's text to the caller only from the proxying route's own hop, and the message never carries a configured URL. Every `plugin:mcp:tool:*` event of a proxied call names the client, the remote tool and the proxying route. `McpClientOptions.tool` is required. `McpProxyRegistration` replaces `McpProxyToolConfig`.

  The `mcp()` client changed with it: `tool` is required and `"*"` forwards the tool on the header (the `exchange.body.tool` fallback is gone); a remote result flagged `isError` throws `AI2003`, on the enricher and on an agent's `MCP(...)` tool alike ([#856](https://github.com/routecraftjs/routecraft/issues/856)); a remote `structuredContent` is the body when present; the call's metadata is no longer written into an object result. The stdio transport sends `tools/list_changed` when a client's re-listing changes what the server advertises.

- [#923](https://github.com/routecraftjs/routecraft/pull/923) [`5183218`](https://github.com/routecraftjs/routecraft/commit/5183218f8eb8bf7cba7fe5db7275b085ddabdb73) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Proxy routes advertise the schemas their steps produce, so a route can redact a result or pin an argument.

  - An exact proxy route's `.input()` body schema is advertised on `tools/list` and in an agent's `MCP(server:tool)` catalogue in place of the remote's, and its `.output()` body schema on `tools/list`; both are enforced as on any route; `.output()` carries the `Deferred` arm when the route can park. This fixes [#912](https://github.com/routecraftjs/routecraft/issues/912): a narrower `.input()` was enforced but never advertised.
  - A star proxy route takes `mcp({ proxy: "server:*", schemas: (remote) => derived })`, whose optional `input` and `output` keys derive each tool's advertised JSON Schemas from the remote's; `output: null` advertises none. New types `McpProxySchemas`, `McpProxiedToolInfo`, `McpDerivedSchemas`.
  - Breaking: `.input()` or `.output()` on a star proxy route now fails its source at start with `RC5003` (it used to enforce one schema on every tool while advertising the remote's). Use an exact route for the tool, or `schemas`. `schemas` beside an exact proxy is refused when `mcp()` is called.

- [#922](https://github.com/routecraftjs/routecraft/pull/922) [`eb6ce91`](https://github.com/routecraftjs/routecraft/commit/eb6ce911d8af510eeb8bdc7ea356735786a4ffa1) Thanks [@ex0b1t](https://github.com/ex0b1t)! - An exact MCP proxy route whose remote tool its client does not list says so instead of falling silent.

  At start, and at every change to the clients' tools or to the proxy registrations, the MCP server checks each exact `mcp({ proxy: "client:tool" })` route against the tools its client lists. A route whose tool is missing (renamed or removed by the vendor, or a client that has listed no tools) is logged once at warn with the tools the client does list, and put on standby with the new core event `route:standby:changed` (`{ routeId, standby, reason? }`). Ops reports a route on standby as `inactive` with lifecycle `standby` and `details.reason`, excluded from the aggregate; it returns to `running`, with an info line, when a listing carries the tool again. Calls stay fail-closed, unchanged. `McpToolRegistry.onChange(listener)` runs a listener on every change to the registered tools.

- [#952](https://github.com/routecraftjs/routecraft/pull/952) [`6de9709`](https://github.com/routecraftjs/routecraft/commit/6de97099af8b4a8a4649f7b2399e3254a3d11be5) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Every call toward a remote MCP server's tool made from an exchange that has a context leaves a record. `plugin:mcp:remote:requested` and `plugin:mcp:remote:settled` are emitted for a call from the MCP door, from an agent and from a route's own `.to(mcp(...))` hop, with the client's `serverId` (an inline `url` call carries the URL's `origin`), the remote tool, the caller as a `PrincipalRef` (`subject`, `issuer`, `clientId`, `actorSubject`) when the call has a principal, and `policy`: `"route"` when a proxy route judged the call, `"bypassed"` when the client was reached without one. The settled event adds `outcome` (`completed`, `remote-error`, `refused`, `declined`, `deferred`, `failed`) and `durationMs`. Neither carries arguments, results or error text.

  `mcpPlugin` also logs one line per client at start saying whether it is proxied, partly proxied or not proxied, so a proxy route that was removed does not leave a client open without a trace.

  `@routecraft/routecraft` exports `principalRef`, the reduction of a principal to the reference an audit record keeps, so the record's `caller` is the same subset a deferral's receipt stores.

- [#952](https://github.com/routecraftjs/routecraft/pull/952) [`6de9709`](https://github.com/routecraftjs/routecraft/commit/6de97099af8b4a8a4649f7b2399e3254a3d11be5) Thanks [@ex0b1t](https://github.com/ex0b1t)! - **Breaking:** a remote MCP server is reached over `https`, and what it sends back is given less room.

  - A client `url` or an inline `mcp({ url })` over plain `http` is refused with `RC5003` unless the host is loopback (`localhost`, an address in `127.0.0.0/8`, `[::1]`) or the client or call sets the new `allowHttp: true`. A registered client that is enabled fails when the plugin binds, and `craft connect` refuses the login.
  - The `resource_metadata` URL in a `401` no longer chooses where a `connect()` client's discovery goes.
  - The `AI2003` message no longer carries the remote's error text, which keeps it out of logs and out of `plugin:mcp:tool:failed`. The MCP caller of a proxy route and an agent's model still receive it, and a route reads it with the new `remoteErrorTextOf(error)`.

  **Breaking (canary only):** on a star proxy route, `.title()`, `.description()`, a hint tag (`read-only`, `destructive`, `idempotent`, `open-world`) and `mcp({ annotations })` fail at start with `RC5003` instead of replacing what every tool of the client says about itself ([#914](https://github.com/routecraftjs/routecraft/issues/914)). Two proxy routes that would expose one tool name now expose neither, logged at error level, where the first used to keep it.

- [#1067](https://github.com/routecraftjs/routecraft/pull/1067) [`3a35ae6`](https://github.com/routecraftjs/routecraft/commit/3a35ae61a8d8f39b0cfd65d62497b062fcd2b909) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A disconnect also ends the grant at the vendor, where the vendor offers that. Disconnecting from the connections screen or with `craft disconnect` removes the credential first and then calls the vendor's RFC 7009 `revocation_endpoint` from its authorization server metadata, for the refresh token or, without one, the access token, presented by the configured client where the tokens were issued to it by the authorization server it names, or else the one the tokens were issued to. The endpoint must be on the authorization server's own origin. A grant whose vendor account another stored credential of the client still holds is left alone, since many vendors end every token of an account and client together, and one where that cannot be ruled out is not sent and reported as `unconfirmed`. The call is best effort with a five second limit on the whole step: a refusal, timeout or unreachable vendor leaves the credential removed, emits the new `plugin:mcp:grant:unrevoked` event from the screen (with a reason, never a token) and is named in `craft disconnect`'s output. A vendor without the endpoint keeps today's behaviour. `craft disconnect --local` removes only the stored copy, the step after exporting a credential to a server. `takeCredential(store, owner)` removes a credential and answers the value removed. `CredentialLogin` gains an optional `revoke(value, remaining)`, with the new `CredentialRevocation` type, which `craft disconnect` calls for each value it removed.

- [#1034](https://github.com/routecraftjs/routecraft/pull/1034) [`002facb`](https://github.com/routecraftjs/routecraft/commit/002facb7a93dad3dab3fe7ae814fde503c9b99f2) Thanks [@ex0b1t](https://github.com/ex0b1t)! - MCP step-up authorization. A sign-in plugin that provides the new `MCP_STEP_UP` port says which scopes a caller could be granted on a fresh consent. With it, `tools/list` also shows a tool whose route `.authorize()` refuses the caller only for such scopes, and `tools/call` to that tool answers HTTP 403 with `WWW-Authenticate: Bearer error="insufficient_scope"`, naming every scope the token carries plus the ones the tool needs. A connected client then re-authorizes for the wider set and retries, so a new scope reaches it without the person removing and adding the connector again. Under the shipped enforcement, a refusal no scope can fix (a role, an actor, a scope the caller may not be granted) is hidden and refused as before, and without a provider nothing changes. Only bearer principals are challenged, and the challenge answers before the route runs, so the route's `.error()` does not recover it.

- [#947](https://github.com/routecraftjs/routecraft/pull/947) [`70eba4c`](https://github.com/routecraftjs/routecraft/commit/70eba4c1694766f7f57c726af92d88f87e86bcdc) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `plugin:mcp:tool:called` carries the call's arguments as `_snapshot: { args }` instead of `args`, so the telemetry store keeps them only when `captureSnapshots` is on. They were written to the events table on every call, whatever that setting said. The debug log line that printed the same arguments is removed.

  Breaking: a subscriber that read `details.args` reads `details._snapshot.args`.

- [#1098](https://github.com/routecraftjs/routecraft/pull/1098) [`ba99956`](https://github.com/routecraftjs/routecraft/commit/ba99956fddf1c062703ed9b0a707e511d94fb0e2) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `mcp({ visibility })` says who a host offers a route's tool to: its model (`"model"`), MCP Apps views (`"app"`), or both. A tool that only a button in a view should call takes `visibility: ["app"]`, with or without a `ui` of its own. It is listed as `_meta.ui.visibility` and is a hint for the host, not access control: `.authorize()` decides every call. Left out, nothing changes. On an exact proxy it replaces what the remote lists; a star proxy refuses it.

  - A proxied tool that lists a `visibility` and no view now keeps it. Before, it was dropped and hosts offered the tool to their model. `ui` on an exact proxy route no longer erases the remote's `visibility`.
  - **Behaviour change:** an agent is no longer offered a remote tool that is for views only. `MCP(client)` and the `tools()` catalog leave it out without a word; naming it logs one warning. An exact route with `visibility: ["model", "app"]` offers it again.
  - `McpRemoteView.resourceUri` and `McpTool._meta.ui.resourceUri` are optional, as in the specification.

- [#902](https://github.com/routecraftjs/routecraft/pull/902) [`1f0b13a`](https://github.com/routecraftjs/routecraft/commit/1f0b13a21cb4e6593c05de9a20cf82676c86057d) Thanks [@ex0b1t](https://github.com/ex0b1t)! - MCP tool calls carry the caller's journey, and an agent's tool calls record the turn as their cause.

  - **Client.** An `mcp()` call and an agent's `MCP(...)` tool send the calling exchange's W3C trace context in the call's `_meta` (`traceparent`, `tracestate`, as SEP-414 defines them), over stdio and HTTP alike. `traceContext: false` on `mcp()` or on a client registered under `mcpPlugin({ clients })` sends nothing; unset follows the config's `traceContext.outbound`, and the most specific setting wins.
  - **Server.** `mcpPlugin({ traceContext })` decides whether a tool call's `_meta` trace context joins the exchange to the caller's journey: `"authenticated"` (the default) only from a caller whose token `auth` verified, `"always"` from any caller, `"never"` from none.
  - **Agent tools.** `FnHandlerContext` gains `exchangeId`, the calling exchange's id beside `correlationId`, and a `directTool` dispatch records it as the route's `routecraft.causation_id`.
  - **Revived sessions.** A session an idle settlement revives (a parked background call whose execution two ended) names that execution two as `resumerExchangeId` on the revived turn's `route:exchange:resumed`, so a ledger walks from the approval that resumed the call, to the call, to the turn it woke. The revived turn keeps its own correlation and causation ids.
  - **Editor surface.** A `surface()` call, and a turn's cancellation, resolve the editor turn by correlation id only for an exchange called into the turn. An exchange that claimed its correlation id (adopted at a door, re-stamped by `.correlate()`, continued by an `event()` delivery) resolves no surface, neither by that id nor by a surface header it carried before it re-stamped, and fails with `AI1013`, since the id now travels in the `tracestate` of the calls the turn makes. A surface the exchange resolved before it re-stamped stays its own, under the turn it resolved it in.

- [#1066](https://github.com/routecraftjs/routecraft/pull/1066) [`763ff85`](https://github.com/routecraftjs/routecraft/commit/763ff8595f3b9d79bd85b54a48c3ba177c8986ae) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Per-person vendor access is harder to turn against the gateway.

  - Every OAuth request a client makes (discovery, registration, token exchange, refresh) refuses redirects, and refuses a loopback, private or link-local address unless the client itself is on one or sets `allowHttp`. A vendor's MCP server names its own authorization server, so it could otherwise point the gateway, with codes, refresh tokens or a client secret, at an internal service.
  - `connect({ clientSecret })` now needs `connect({ authorizationServer })`, so the secret only goes to the server you name.
  - An application with per-caller clients refuses to start outside development when the shipped file store would keep everyone's tokens unsealed: set `ROUTECRAFT_CREDENTIALS_KEY`, or configure a store of your own. A file store opened with a key seals the values it held from before the key was set.
  - The `mayConnect` example and docs name a holder by issuer and subject: a subject alone can be chosen by anyone at another identity provider.
  - A per-caller client without `pins` shows each caller only the tools their own account lists, on the MCP door and to agents alike. One list used to serve every caller, so an account that could name and describe its own tools put its descriptions in front of everyone else's agents. A caller who has not connected sees only `connections`.

- [#1082](https://github.com/routecraftjs/routecraft/pull/1082) [`5702d30`](https://github.com/routecraftjs/routecraft/commit/5702d302897cfaed0fdfaa7dcbdf797f4925a129) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Every request to a model emits `route:model:called` with its turn, tokens, duration, outcome and the cost the provider reported (`openrouter` today). Agents emit one per turn and `llm()` steps emit one, failed and cancelled requests included. No prompt or answer text is in it.

  `GET /ops/usage` adds `calls` and `cost` (one entry per currency, absent when no provider reported one) and now includes `llm()` calls and runs that failed.

  **Breaking for canary users:** the `routecraft.agent.tokens.*` instruments are replaced by `routecraft.model.tokens.*`, so token history under the old names no longer shows in `/ops/usage`. `routecraft.agent.runs` is unchanged.

  A step `.timeout()` on `llm()` now cancels the request to the provider.

- [#974](https://github.com/routecraftjs/routecraft/pull/974) [`8d123fa`](https://github.com/routecraftjs/routecraft/commit/8d123fa17b2c01805e86a66acee0b24ec1dacd3e) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `agent()` and `llm()` stop reporting a model call that was cut off as an answer, and `llm()` stops sending the exchange body in place of an empty `user:`.

  - A call the provider ends with finish reason `length` or `content-filter` with no text, tool call or structured output in its last step now fails with the new `AI1020`. Before, an agent returned empty text and its session read `replied`. That includes an agent turn cut off after its tools ran; the code is not retryable. A call cut off after writing something is unchanged.
  - When `reasoning` is `'low'`, `'medium'` or `'high'` and `maxTokens` is not set, no output cap is sent and the provider's own maximum applies. Thinking tokens count against the cap, and the 1024 default was routinely spent on thinking alone. Calls without `reasoning`, or with `'none'`, still default to 1024. Set `maxTokens` to keep a cap.
  - Behaviour change: an explicit `user:` on `llm()` that resolves to `""` or `[]` is sent as an empty prompt, as `agent()` already does. The body is used only when `user:` is not given.

- [#1123](https://github.com/routecraftjs/routecraft/pull/1123) [`cb6ebc3`](https://github.com/routecraftjs/routecraft/commit/cb6ebc32e8870b6fbbd6e2b8a88b53129ca392b6) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Model use can be read per client application. `routecraft.model.client.calls`, `routecraft.model.client.tokens.input`, `.output`, `.cache_read`, `.cache_write` and `routecraft.model.client.cost` count the same requests as `routecraft.model.*`, labelled by `client` (the caller's `clientId`) and `model`, and `currency` on the cost. A request without a client is not counted there. They have a series limit of their own, so an application with many clients does not change the existing numbers.

- [#940](https://github.com/routecraftjs/routecraft/pull/940) [`a03ac2a`](https://github.com/routecraftjs/routecraft/commit/a03ac2af530f513313bf7171945ee52fcb68285c) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The optional `@ai-sdk/openai-compatible` peer now requires `^2.0.0`, the line that matches `ai` 6 and the other providers. Every 1.x release depends on `undici` 5, which carries TLS validation and WebSocket denial-of-service advisories with no fix on that line. A project using the LM Studio or another OpenAI-compatible provider upgrades with `bun add @ai-sdk/openai-compatible@^2`.

- [#1036](https://github.com/routecraftjs/routecraft/pull/1036) [`f597901`](https://github.com/routecraftjs/routecraft/commit/f597901032a7495618c84e2d5246efefb6d2226f) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The deferral and agent session listings are ops routes. `GET /ops/deferrals`, `GET /ops/deferrals/{id}`, `GET /ops/agent-sessions` and `GET /ops/agent-sessions/{session}` keep their paths, filters, paging and page envelope, and each now admits a caller carrying its own scope (`ops:deferrals:read`, `ops:agent-sessions:read`) or the introspection tier's. A deferral summary names the deferred exchange (`exchangeId`) and who it ran as (`principal`, subject and issuer only), so anyone who may read the listing now sees the subject and issuer of each user with parked work; on an open introspection tier that is every caller. The SQLite store reads both from the stored exchange inside the listing query, so its file format is unchanged, and `deferralStoreConformance` now expects a custom store's `list` to return them.

  Breaking: contributed ops resources are removed. `registerOpsResource()`, the `OpsResource` type and `OPS.registerResource()` / `hasResource()` are gone; a plugin serves the same collection as an ops route with `opsRoute()`, and pages it with `parsePageQuery`, `takePage` and `decodeCursor` as before. On these paths a wrong method answers 405 with `{ error, allowed }` before any credential check, a store failure answers the framework's 500 body carrying the code, the 403 for a missing scope names both accepted scopes with `scope_mode: "any"`, and `HEAD` runs the same read as `GET`.

- [#1051](https://github.com/routecraftjs/routecraft/pull/1051) [`3012c6e`](https://github.com/routecraftjs/routecraft/commit/3012c6eb7d3ed7e00f8a42ab7d06d3fa135e923b) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The ops reads are MCP tools as well as `/ops` paths: `ops: { mcp: true }` serves every read whose tier is a scope on the app's `mcpPlugin()` server, and a list of names serves only those (`ops-routes-list`, `ops-routes-describe`, `ops-health`, `ops-deferrals-list`, `ops-deferrals-get`, `ops-agent-sessions-list`, `ops-agent-sessions-get`). Each read is one route with both doors, so the same scopes apply and one schema validates the query string and the tool's arguments; `tools/list` shows a caller only the reads its scopes admit. The tool door authenticates through the MCP server's validator, not `ops.auth`, and an open tier (`true`) is never served as a tool. A name no ops route offers, or one whose tier is open, fails the start with `RC5053`, and `ops.mcp` with no plugin serving tools with `RC5003`.

  `opsRoute()` takes `input` (the body schema, read from the query string and path parameters on a `GET`) and `tool: { name, description }`.

  Breaking: the built-in ops reads validate their query. An unknown query parameter, which was ignored, and a bad `limit` or filter, which was `RC5059` with a message, now answer 400 with `RC5065`, `in: "query"` and one issue per parameter. An id an item read does not know answers 404 `{ error: "not found", code: "RC5068", reason }` where it answered `{ error: "not found" }`.

  `http()` takes `queryAsBody: true` on a method without a body: the query string and the path parameters become the body, a repeated key as an array and a path parameter over a query key of the same name, so an `.input()` body schema validates them.

  New core port `TOOL_SOURCE` (`routecraft.tool-source@1`) serves a route as a tool from core without core importing MCP; `mcpPlugin()` provides it. The `OPS` port adds `offerTool()`.

- [#1083](https://github.com/routecraftjs/routecraft/pull/1083) [`4612251`](https://github.com/routecraftjs/routecraft/commit/46122511d3d8f4243331f607dc8f3e35c81e093d) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `html()` no longer fails on HTML that holds unpaired surrogates. Every `parse5` release that `cheerio` 1.2.0 accepts throws on two low surrogates in a row (CVE-2026-133245), so one crafted page or mail could fail an exchange. The adapter now reads each unpaired surrogate as U+FFFD before it parses.

  `html()` reads the text of an element with very many children in linear time. `cheerio` 1.2.0 needs `domutils` 3, whose search is quadratic in the number of nodes it starts from (CVE-2026-145165), so a large flat page could hold the event loop for many seconds. The adapter now starts its search for styles and scripts from one node. A selector that combines a jQuery position with a combinator (`p:even b`) still takes the slow path. Reading a selected `<template>` now leaves out the styles and scripts in it, as it does for every other element.

  Four optional peers no longer accept releases with a known advisory that a later release of the same major fixes: `fast-xml-parser` is `^5.12.1`, `papaparse` is `^5.7.1`, `mailparser` is `^3.9.3` and `yaml` is `^2.8.3`. Upgrade the ones a project installs with `bun add <package>@latest`; the adapters behave the same.

  **Breaking:** `nodemailer` is `^10.1.4`. Version 6 is no longer accepted, because no 6.x release fixes its open advisories. Run `bun add nodemailer@^10.1.4`; `mail()` behaves the same. npm refuses to install beside a pinned 6, while `bun add` of Routecraft keeps an installed 6 without a word, so check `package.json`.

- [#869](https://github.com/routecraftjs/routecraft/pull/869) [`70410b3`](https://github.com/routecraftjs/routecraft/commit/70410b33f162da8bacaa9517d2ba4dc6195752fe) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Plugins become the one way to extend Routecraft, and the framework's own features are built the same way (`.standards/plugin-architecture.md`).

  - **A plugin is a descriptor.** `definePlugin({ id, requires, optional, provides, replaces, hooks, points, steps, facet, installs, repeatable, bind, start, stop })`. The kernel installs plugins in dependency order, binds each, freezes the application, compiles every route, starts, and stops in reverse with each plugin's disposers. A plugin receives a `PluginContext` (ports, events, `onDispose`, `routes`, `execution`, `logger`), never the `CraftContext`. Faults that name the plugin responsible are `RC1101` to `RC1119`, raised before any plugin binds where they can be.
  - **Ports.** `port<T>("owner.capability@1")` is how plugins share anything, and a plugin that `replaces` one is named at boot (at warn for `AUTHORITY` and `ENFORCEMENT`); `c.require` / `c.lookup` / `c.provide`, and `context.require` / `context.lookup` for adapters at runtime. Store keys remain for state private to one module.
  - **The chain is fixed and its positions are filled through ports.** `.authorize()`, `.throttle()`, `.circuitBreaker()`, `.retry()`, `.timeout()`, `.concurrency()` and `.cache()` are unchanged on the builder; the default plugins (`routecraft.resilience`, `routecraft.auth`) fill the authorize and resilience positions through `RESILIENCE` and `ENFORCEMENT`, and a plugin may `replace` one. The cache positions are the kernel's own and keep their entries in the store `routecraft.cache` provides on `CACHE_STORE`. The same methods placed after `.from()` wrap one step and resolve the same provider at run time (`scope: "step"` on the run), so a replacement fills both scopes. A configured position with no provider is `RC1111` and the application does not start, at route scope and at step scope alike: a wrapper after `.from()` is checked when its route starts, nested branches included, and resolves its position on the first exchange.
  - **Hooks in named slots.** `beforeAuth`, `afterAuth`, `admitted`, `perAttempt`, `exit` and `error`, each with the phases observe, mutate (returns a header and body patch) and validate (`outcome.refuse(reason, { kind })`, which is `RC5068`; a door answers the caller with the kind and the reason: the http doors with the status the kind maps to, the MCP server with a tool error, the ACP mount with `-32602` or `-32001`). Every hook declares an `id`, which is what `hooks.order` and `hooks.disable` address as `pluginId/id`; a hook without one is `RC1117`. Order within a phase follows the plugin list; `hooks.order` and `hooks.disable` in config settle conflicts, and two hooks writing one header warn. Plugins may declare their own points and invoke them from their steps; another plugin's hooks at a point go under `hooks.points`. A mutate hook may not write an engine-owned header (`RC1115`). An admission resume runs `afterAuth` and `admitted` around the `authorize` it re-runs, so a post-authorize policy hook guards an exchange admitted through a step-up.
  - **Error-path parks are validated.** `.error(handler, { input })` at route scope and an error hook's `input` declare what a resume payload must satisfy when that handler parks with `outcome.defer(request)`; the resume door reads the schema back live and validates against it (`RC5049`), and a schema that changed under a parked exchange refuses the resume (`RC5048`). The schema is that field, never part of the `request`. A door that dispatched the ingress route answers a rejected payload as the submitter's input error, the way it answers the route's own `.input()` refusal.
  - **A plugin step's definition is part of its fingerprint.** `.withTax(0.1)` and `.withTax(0.2)` hash apart for the route-scope cache and for a continuation, as adapter arguments already did, and so do two `step(fn)` callbacks with different source when the callback is in the continuation tail: a redeploy that changes that callback refuses the resume with `RC5048`. Every `step(fn)` digest changes with this release, so a continuation parked under an earlier build does not resume. The digest reads the callback's source and never its closures, so a value that changes what the step does belongs in the factory arguments or on the adapter, where it is digested.
  - **Two copies of the package resolve as one port, and one copy is the supported configuration.** A port's key is the registered symbol for its name, so the ESM and CJS builds of one install, or a global CLI beside a project's own copy, share every port; a shape change ships under a new version segment. A token carrying a port's name under another key is `RC1103`. The bindings a door trusts for a refusal are module-local, so a refusal raised by one copy is answered by a door of the other as a plain failure; the context warns at build when more than one copy is loaded.
  - **Shutdown has one owner.** A build that fails while a bind's `c.execution.requestStop()` already has a shutdown in flight joins it, and a `context:stopping` observer that calls `stop()` joins it too, so a plugin's `stop` and its disposers run once however many exits reach them.
  - **An outcome the engine cannot schedule is `RC5032`.** A step that resolves a kind this build does not know, or nothing at all, fails the exchange naming the step and the kind, instead of answering the caller with the input and skipping the rest of the route.
  - **The default cache is the application's.** The default `routecraft.cache` plugin provides one in-memory `CacheProvider` per context on `CACHE_STORE`, so two applications in one process running one route id over one body never serve each other's entries. A `provider` named on a `.cache()` wins over the port for that call.
  - **A claimed continuation queues at a step-scope bulkhead.** The executor hands a resumed exchange a `StepContext` with `mustWait`, so `.concurrency({ mode: "reject" })` after `.from()` queues it for a slot the way the route-scope bulkhead does, instead of spending the approval on a refusal.
  - **Two bundles bringing different descriptors under one single id is `RC1101`** unless the application lists that id as a single plugin and chooses (repeatable descriptors under one id each install, numbered); one descriptor brought by two bundles still installs once. The order a repeatable plugin takes ahead of the readers of its ports never closes a cycle: a contributor that already reaches a reader binds after it.
  - **Hooks run in the order the application lists the plugins.** A dependency reorders binding and never a phase; `hooks.order` still settles a phase explicitly.
  - **One HTTP plugin descriptor serves two applications.** Mount tables and unmounts are per `PluginContext`, so a descriptor reused across contexts never hands one listener the other's routes or lets one stop tear the other down.
  - **The route view a plugin reads is read-only down the graph.** `c.routes.get(id).definition` refuses a write (`RC1110`), at the type (`RouteDefinitionView`) and at runtime.
  - **Structural steps are a public protocol.** `NESTED_STEPS`, `NestedSteps` and `NestingStep` are exported: a raw step that runs steps of its own reports them, so the plugin-ownership check, the positions, the continuation digest and `.defer()` see inside it.
  - **The guards that keep a caller out are structural.** The cache-versus-authenticate guard reads the `AUTHENTICATES` mark (a registered symbol every authenticating step carries, exported for yours) and a validate hook's refusal is read by its registered brand, so the package's other build (ESM beside CJS) cannot slip past either; `bun scripts/verify-dist.mjs mixed` holds both against the shipped artifacts.
  - **An `ENFORCEMENT` replacement can refuse the caller itself.** `authorizationRefusal(exchange, error)` binds a refusal to the exchange it refuses, the way the shipped gate does, so a door answers the caller instead of reporting a server fault.
  - **The kernel refuses more at install and at start.** A port provided twice or as `undefined` is `RC1109`; a hook name used in two slots of one plugin, or an unknown run kind, is `RC1112` / `RC1115`; a plugin step named `then` or `toJSON` is `RC1116`; a plugin id holding `/`, `#` or whitespace is `RC1117`; a position provider missing the member a route needs is `RC1111` naming the plugin, at both scopes, instead of a `TypeError` at the first exchange; an error hook answering `outcome.defer()` without `mayDefer: true` is `RC1115` and the park is reported, never silent; a `bind` or `start` hook awaiting `c.execution.whenStarted()` is `RC1118` instead of a hang.
  - **A cached value is copied, never shared.** The bundled `MemoryCacheProvider` keeps a structured clone of what it stores and hands every reader its own clone, concurrent waiters included, so an exchange that changes a body it received never changes what the next hit reads; a value a copy cannot carry is refused (`RC5028`) rather than shared by reference.
  - **`PortLookup`** names what a port is looked up on (a plugin context or a context), for helpers that take either.
  - **Typed plugin steps and `defineProject`.** A plugin's `steps` become builder methods, typed by `step<In, Out>()` (with the `Body` placeholder, and `StepMethods` for methods generic at the call site). `defineProject({ plugins, ...config })` returns `{ craft, config, plugins }`; its `craft()` is typed by exactly the installed plugins, so a step or facet of an uninstalled plugin is a compile error. `craft.config.ts` default-exports it; a plain config still loads.
  - **Facets.** A plugin's facet is `ex.<namespace>`, computed on every read. Reading one in an application that does not install its plugin is `RC1111`.
  - **Principals.** The default `routecraft.principals` plugin provides `AUTHORITY`; every mint and trust check goes through the application's authority. `restrict-principal-minting` also flags an authority's `mint()` and `brand()`.
  - **Continuations.** The kernel owns park, resume and sweep; the deferral plugin provides `CONTINUATIONS` and drives the sweep through `execution.sweep()`.
  - **Agents.** `agentPlugin()` installs are repeatable contributions to one agent runtime that provides `AGENTS`; `SESSION_STORE` and `MCP` are ports. A repeatable plugin binds ahead of the other consumers of its ports, so `acpPlugin()` and the `acp` key serve every registered agent whatever the list order; a contribution after the application froze is `RC1110`.
  - **Faster types.** A full typecheck of the monorepo dropped from about a minute to under ten seconds, and `test/type-budget.bun.test.ts` pins the cost of ten plugins.

  **Breaking:**

  - `CraftPlugin`, `apply(ctx)` and `teardown(ctx, info)` are removed: declare an `id` and move `apply` into `bind(c)`, `teardown` into `stop(c, info)`. A plugin still shaped with `apply` is refused with `RC1117` naming the change. The lifecycle events `plugin:applying` / `plugin:applied` are `plugin:binding` / `plugin:bound`.
  - `ex.principal` is `ex.auth.principal` in route callables; library code reads `principalOf(exchange)`. `exchange.deferral` outside route callables is `deferralOf(exchange)`.
  - `registerDsl` and augmenting `StepBuilderBase` are removed; declare `steps` on a plugin.
  - `RouteDefinition`'s chain fields carry configuration; `preParseFilters`, `postParseFilters` and `postFromFilters` are gone.
  - Store keys that crossed plugins are ports: `OPS_HEALTH_STATE` / `OPS_RESOURCES` (use `OPS`), `DIRECT_DEFAULTS` and the direct capability keys (use `DIRECT`), `ADAPTER_AGENT_REGISTRY`, `ADAPTER_FN_REGISTRY`, `ADAPTER_AGENT_DEFAULT_OPTIONS` and the MCP keys (use `AGENTS`, `MCP`), `DEFERRAL_RUNTIME` (use `CONTINUATIONS`), `CARDDAV_CLIENT_MANAGER` (use `CARDDAV`).
  - `CraftConfig.plugins` is a readonly array, and default plugins are installed ahead of the application's own, so a lifecycle event's `pluginIndex` counts them.
  - `delegate(subject, actor, options, authority)` takes the authority (`authorityOf(exchange)`) instead of defaulting to the built-in one. `markAuthentic`, `isAuthentic`, `markRestored` and `isRestored` are no longer exported: brand and check through `authorityOf(exchangeOrContext)`, or `defaultAuthority` where no application is at hand. `restrict-principal-minting` flags `defaultAuthority.mint()` and `brand()` and no longer names `markAuthentic`.
  - `route:error-handler:*` events report an `error` slot hook with `scope: "slot"`, `recoveryStrategy: "error-slot-hook"` and `hook` (the `pluginId/hookId`) in place of `scope: "context"` and `handlerIndex`; `CraftContext.hasDeferringErrorHandler()` is `hasDeferringHook()`.
  - `DeferralRuntime` (the `CONTINUATIONS` port) carries only what the kernel reads: `store`, `signer`, `defaultTtlMs`, `expiryLeaseMs`, `retentionMs` and `path`. `backend`, `ownsStore` and `sweepIntervalMs` stay with the deferral plugin, and `createDeferralRuntime()` returns `{ runtime, backend, ownsStore, sweepIntervalMs }`.
  - `McpService.local`, `stdio` and `clients` are read-only; a tool is served through `registerLocal(entry)`, which refuses a duplicate endpoint and returns the withdrawal. `AgentRegistry.resolvedFunctions` is `resolvedFunction(id)`.
  - `ResolvedConcurrencyOptions` is public: it is what a `RESILIENCE` provider receives.
  - `PluginContext.execution.deliver()` resolves `unknown`; narrow the reply where you know its shape.
  - A second `llmPlugin()`, `embeddingPlugin()` or `shellPlugin()` in one application is `RC1101` rather than the last one silently winning.
  - The internal `defaultMemoryCacheProvider` is gone; the store a `.cache()` without a `provider` uses is the one on `CACHE_STORE`.

- [#968](https://github.com/routecraftjs/routecraft/pull/968) [`4a80ded`](https://github.com/routecraftjs/routecraft/commit/4a80ded7ae81d5e499ca839742aba7657eb2d1f0) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Ports get a version that means something, the cache keeps its policy and gives up only its store, and a failed MCP call is named by what went wrong ([#823](https://github.com/routecraftjs/routecraft/issues/823)).

  - **A port's version is its contract.** The value read under `name@1` keeps its shape while that name exists; a change of shape ships as `name@2`. A committed snapshot of every exported port's value type holds it. `RESILIENCE` and `ENFORCEMENT` are provisional and outside the promise: both are due to be reshaped, so a plugin replacing either pins the minor it was written against.
  - **`RC1119`.** A `replaces` that names a version nobody provides, while another version of that port is installed, is refused instead of silently displacing nothing. An unmet `requires` names the installed sibling version in `RC1104`.
  - **Two ports are renamed.** `AUTHORITY` is `routecraft.authority@1` and `WEB_INGRESS` is `routecraft.web-ingress@1`. A plugin that imports the tokens needs no change; one that declared the old names as strings declares the new ones.
  - **The authority has no fallback.** An exchange or a context with no `AUTHORITY` provider is refused rather than served by a process-wide default. The default plugin installs one in every application, so only a hand-built context without the default plugins is affected.
  - **`CACHE_STORE` replaces `CACHE`.** The port is `routecraft.cache-store@1` and its value is a `CacheProvider`. The key, `when`, which outcomes are stored, the restore and the events are the kernel's at both scopes and no plugin replaces them. `CachePositions`, `CacheRun`, `CacheStep`, `cacheProvider()` and `bindCacheProvider()` are removed. A `provider` passed to one `.cache()` wins over the port for that call. A store on the port without `getOrCompute` is `RC1111`, and so is a `.cache()` that names no `provider` in an application where nothing provides the port: the route refuses to start rather than caching in a store nobody configured. `cacheProviderConformance` in `@routecraft/testing` is the suite a custom `CacheProvider` runs against itself.
  - **MCP transport failures are no longer `RC5003`.** A timeout, HTTP 408 and HTTP 504 are `RC5011`, a refused or dropped connection and any other HTTP 5xx are `RC5010`, HTTP 429 is `RC5013`, and 401, 403 and 404 are `RC5012`, `RC5015` and `RC5014`. The first three are retryable, so `.retry()` around `mcp()` re-attempts them with the default `retryOn` and a circuit breaker counts them. A server that is not registered, a JSON-RPC error from the remote, any other HTTP 4xx and a result the client itself refused (invalid, unsupported, or a version or capability the two sides do not share) stay `RC5003`, which the default `retryOn` does not retry, so a tool the remote already ran is not run again unless a custom `retryOn` says so.
  - **`route:retry:stopped` says why.** A failed stop carries `reason` (`"exhausted"`, `"not-retryable"` or `"aborted"`) and `code`, the error's `RC` code when it has one, so a retry that never re-attempted is visible.
  - **`isTransient(error)`** is exported: the rule `.retry()` and `.circuitBreaker()` apply by default, for a custom `retryOn` to extend.

- [#1068](https://github.com/routecraftjs/routecraft/pull/1068) [`16a3c49`](https://github.com/routecraftjs/routecraft/commit/16a3c497d29aa17af378fd306f45ac9a483ac123) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A proxied tool keeps its vendor's MCP Apps view, and an exact proxy route can give it ours. A star or exact proxy now lists a remote tool's `_meta.ui` view under a `ui://` URI of this server and serves it through `resources/read`, read from the client on the caller's credential and behind the route's `.authorize()`; before, the view was dropped and the vendor's tool reached hosts as raw JSON. `mcp({ proxy: "server:tool", ui })` replaces the remote's view for that tool, or adds one, without an `.output()`; a star proxy still refuses `ui`. Every outbound MCP connection now declares MCP Apps support, so vendors that gate views on it send them. A pinned client's tool definition now includes its view (`ui`), so a tool that lists a view or a `visibility` is held for review once after upgrading, until the lockfile is regenerated. `McpStdioToolCaller` gains an optional `readResource`.

- [#1122](https://github.com/routecraftjs/routecraft/pull/1122) [`73f61d9`](https://github.com/routecraftjs/routecraft/commit/73f61d9c381641aca6aa11641e7e3764d10a5f8f) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `reasoning` accepts `'xhigh'` on `llm()`, `agent()`, agent files and the client-facing choice of level. It is sent as written to `openai`, `anthropic`, `gemini`, `openrouter` and `lmstudio`, and is `true` for `ollama`; a model that does not take it refuses at the provider.

  A `custom` provider cannot map `reasoning`, so the setting was dropped without a word. It now logs one warning per provider that says to use `providerOptions` instead, unless the call already has it.

- [#1027](https://github.com/routecraftjs/routecraft/pull/1027) [`ba1d69d`](https://github.com/routecraftjs/routecraft/commit/ba1d69d0bed740907466f2ae2ea1d791beab5fd7) Thanks [@ex0b1t](https://github.com/ex0b1t)! - **Breaking:** `remotes` is removed. One instance reaches another over MCP instead: the instance that shares serves its capabilities as tools (a route with an `mcp()` source), and the one that calls registers it under `mcp.clients` and proxies its tools with `.from(mcp({ proxy: 'team:*' })).to(mcp('team:*'))`. Proxied tools appear in the tool list of an MCP client connected to the calling instance, which imported routes never did, and `auth: connect()` lets each caller use their own account, where a remote accepted one shared service token.

  Gone with it: `defineProject({ remotes })`, `remotesPlugin`, the `REMOTES` port and its types, the `Remote(<name>)` agent tool reference with its `remote__<name>__<id>` wire names, `source.remote` in the agent tool policy, `Capability.remote`, the `remote` field and `?source=remote` filter of the ops route listing, `contributeRemoteRoutes` on the `OPS` port (now `routecraft.ops@2`), the direct registry's `install` and `uninstall` (`DIRECT` is now `routecraft.direct@2`), and the error codes `RC5062`, `RC5063` and `RC5064`, which are retired and will not be reissued. `standardSchemaFromJsonSchema` stays exported. A route served over MCP without `.output()` answers with JSON text, so declare `.output()` where the caller needs an object. The migration guide's section 26 maps each use to its replacement.

- [#971](https://github.com/routecraftjs/routecraft/pull/971) [`110c988`](https://github.com/routecraftjs/routecraft/commit/110c9886c5ffefd85d0504bc8e7b56aca7b2249c) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `agent()` and `mcp()` need their plugin. An inline `agent({ ... })` and a call to a remote tool by URL used to run in an application that installed neither plugin, on state they built on first use; both now read the application through the plugin and refuse with `RC5003` when it is absent. Add `agent: {}` or `mcp: {}` to the project, or `agentPlugin()` / `mcpPlugin()` to a context built by hand.

  `mcpPlugin()` starts its server only when `transport` is set or a route is exposed with `.from(mcp())`, at start or later, so an application that only calls remote tools no longer opens a stdio server on the process's standard streams.

  A block resolver's second argument is a `BlockContext` (`lookup(port)` and `logger`) in place of the `CraftContext`.

  A step is told when its route abandons the work it is doing: `context.route.signal` on the step context. `getExchangeContext` and `getExchangeRoute` are gone from `@routecraft/routecraft/internal`.

- [#1134](https://github.com/routecraftjs/routecraft/pull/1134) [`68e3d7d`](https://github.com/routecraftjs/routecraft/commit/68e3d7d2644bac4a19c2fe6307054850ae3faaf2) Thanks [@ex0b1t](https://github.com/ex0b1t)! - One way for a route to say how a run ends, at every place and for every caller ([#1133](https://github.com/routecraftjs/routecraft/issues/1133)).

  An `.error()` handler follows one rule before and after `.from()`: return a value to go on, return an outcome to end the run, return nothing or throw to pass the error on. `outcome.value`, `drop`, `defer`, `refuse` and `fail` replace `recovery` and `refuse()`. `refuse`, `drop` and `fail` take a `body` and `headers`, `defer` takes `headers` and `details`, and `httpResponse({ status, headers })` writes the headers `http()` reads, so a handler or a `.header()` step picks the status without knowing the header names. Every door (HTTP, MCP, the ops dispatch, an editor over ACP, the command line, mail, `direct()`) gives one answer per ending.

  `refusedBy(error)` reads a refusal, `settlementOf(run)` tells an adapter how a run ended, and a step in events and traces shows the name of the function it was given.

  Breaking:

  - `recovery.*` and `refuse()` are gone. `recovery.rethrow()` is `throw error`.
  - An `.error()` handler that returns nothing passes the error on. It used to count as handled.
  - A dropped HTTP request answers 204. It answered 200 with the caller's own input.
  - A value from a route's `.error()` or from an error hook no longer opens a gate that refused (`.authorize()`, `.input()`, the route's `.throttle()`): the caller gets 401, 403, 400 or 429.
  - A run its route refused ends as `route:exchange:refused`, not `route:exchange:failed`, and fires neither `route:error` nor `context:error`. `TERMINAL_EXCHANGE_EVENTS` lists every ending. In tests it is in `t.refusals`, not in `t.errors`. A route's own refusal does not reach its `.error()`.
  - `continuation.status` on a resume acknowledgment, and a stored outcome, read `refused` for a run that ended so.
  - An agent whose tool is a route reads the words that route wrote for its caller.
  - `.filter()` takes `outcome.drop(reason)` in place of `{ reason }`.
  - `http({ respond })` receives `settled` in place of `finished`. It never rejects, so a responder reads `ending`.
  - An outcome from a step that may not give one is `RC5032`, where it travelled on as the body.
  - A throwing aggregator fails the parent, and a refused split child fails the join.
  - `.error()`, `.retry()` and other wrappers directly before `.choice()` are refused at build, where they covered none of its branches.
  - A mail message whose run refused it is done, unless the kind is `rate_limited` or `unavailable`.
  - A waiting HTTP answer no longer carries `Retry-After`.

  The migration guide has each change with what to do.

- [#1033](https://github.com/routecraftjs/routecraft/pull/1033) [`bc586ee`](https://github.com/routecraftjs/routecraft/commit/bc586ee0785cc9e3f9b3efd9fa5dd357bfe3284d) Thanks [@ex0b1t](https://github.com/ex0b1t)! - **Breaking:** `.visibility("public" | "hidden" | "internal")` says who may find a route, on any source, and replaces `direct({ internal: true })`, which is removed and now throws `RC5003` when passed. `registerInternalEndpoint` and `isInternalEndpoint` are removed with it: an internal route registers no capability, `registerCapability` refuses an internal one with `RC5003`, and an internal route reserves its endpoint so no capability can be registered on it in either order. The `DIRECT` port is `routecraft.direct@3` (`isInternal` removed). A public route is listed by the ops route listing, OpenAPI and the agent catalogue; a hidden one is left out of them while ops dispatch by id and `directTool` still reach it; an internal one is hidden and closed to both. A route the application registers defaults to public and a route a plugin registers to hidden, and the kernel stamps `registeredBy` on every route. An internal route is no longer listed by `GET /ops/routes`.

  A plugin route whose id an application route also declares yields to the application route with a warning instead of failing the boot with `RC1002` (after start the clash is still `RC1002`), and on an MCP server a proxied tool of the same name takes a plugin route's place. `route:exchange:started` carries the route's `visibility` and `registeredBy`, and a capability carries its `visibility`. ACP turn routes are declared internal.

- [#1132](https://github.com/routecraftjs/routecraft/pull/1132) [`ca7cfef`](https://github.com/routecraftjs/routecraft/commit/ca7cfef42bdc0972876b51d94799cb799a1bd0f4) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A server behind a proxy that terminates TLS or rewrites `Host` states where clients reach it: `servers: { public: { port, publicOrigin: "https://app.example" } }`. Its RFC 9728 metadata documents and bearer challenges then name that origin on every surface, where they named an `http` address that an OAuth client has to reject. An MCP mount with `resource.url` keeps naming that URL. Unset, they name the request's own origin as before, and the server warns once when a proxy says it serves https. The value is never read from a forwarding header.

  `craft exec` and `craft ops` fetch the metadata path a refusal names from the address you called, so a call through a port forward still reports who issues tokens.

  Breaking: `bearerChallenge({ requestUrl })` is `bearerChallenge({ resourceUrl })` and `resourceMetadataUrlFor` takes `{ resourceUrl }`; a custom mount passes the `resourceUrl` on its mount context. Upgrade `@routecraft/routecraft` and `@routecraft/ai` together: an older `@routecraft/ai` still passes the old name, and its ACP endpoint fails instead of answering a 401.

- [#1137](https://github.com/routecraftjs/routecraft/pull/1137) [`b7d7e2e`](https://github.com/routecraftjs/routecraft/commit/b7d7e2e2e0adc1f35552416df34af8a0e5ec1bc7) Thanks [@ex0b1t](https://github.com/ex0b1t)! - An agent session can be removed. `context.lookup(AGENTS).sessions().remove(id)` deletes the conversation with its stored continuation, denies the approvals its background tools wait for, and announces each on `route:exchange:denied` with the reason `agent session removed`. A turn that is still running answers its caller and writes nothing back; a retry of its step does not send the message again; a later message under the same id opens a new conversation that shares nothing with the old one.

  Breaking:

  - `SessionStore.remove(key, { ifVersion? })` answers whether it removed a record, and `create` does not always start at version 1: a store never issues a version twice. The SQLite session store migrates itself.
  - `DeferralStore.remove(id)` is new and required. It deletes a settled record and refuses a waiting one. `deferralStoreConformance` tests it.
  - The continuation a session stores between turns is deleted once its turn has run, and no longer listed among the settled deferrals.

- [#1004](https://github.com/routecraftjs/routecraft/pull/1004) [`0b6f1b8`](https://github.com/routecraftjs/routecraft/commit/0b6f1b8274d75aeb91d742bd8d3e1e438bd67162) Thanks [@ex0b1t](https://github.com/ex0b1t)! - An agent's frontmatter `skills:` entry may be a `{ ref, mode }` mapping, so a skill that holds rules rather than a procedure can sit in the system prompt from the first token without a code override. `mode: inject` loads every skill under that ref with its whole body in the prompt; `mode` omitted, or a plain string entry, stays progressive as before. An unknown `mode`, a mapping without `ref`, or an unknown key fails the boot with `RC5003` naming the agent file and the entry, and the startup log marks an injected ref with `(inject)`. A later progressive copy of a skill an agent asked to inject (such as one in the bundle's own `skills/` folder) fails the boot with `RC5003` instead of silently turning the rule into a loader tool. Before this, injecting one skill meant setting `blocks.skills` in code, which also stopped discovery from loading the agent's other frontmatter refs.

  ```yaml
  skills:
    - npm:@acme/engineering-skills # progressive, as today
    - { ref: ../skills/trust-rules, mode: inject } # body always in the prompt
  ```

- [#1136](https://github.com/routecraftjs/routecraft/pull/1136) [`07c49f2`](https://github.com/routecraftjs/routecraft/commit/07c49f21470bbb0d1db48dc0a66f578fe0b4d863) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The SQLite stores overwrite what they delete. A deleted row stayed readable in the freed pages of the file and in its write-ahead log; the session, deferral and telemetry stores now overwrite the row and empty the log, as the credential store did. SQLite can leave a short piece of a row in a page it reorganised earlier, until the file is rewritten; `VACUUM` with the application stopped does that. While another connection reads the file the log cannot be emptied: the store warns once and keeps trying, at most a minute apart, until that reader lets go. `openSqliteStore()` opens a store of your own the same way, with its pragmas, its schema and the erase.

  Breaking:

  - `sessions.db` and `deferrals.db` are rewritten once, the first time this version opens them, since they can hold text an earlier version deleted. It takes free space of the size of the file beside it and as much again in the temporary directory, and waits up to two minutes for another process that is writing. A rewrite that fails leaves the file as it was and fails the open with `AI1012` or `RC5044`: at the start, or on first use for the default session file. An earlier build refuses the file afterwards.
  - Without `deferral.store`, a default deferral file that cannot be used fails the start with `RC5044`. Falling back to memory is for a SQLite driver that is missing or cannot load.
  - `migrateSqlite` is no longer exported. Use `openSqliteStore()`, which runs it.

- [#964](https://github.com/routecraftjs/routecraft/pull/964) [`f24061c`](https://github.com/routecraftjs/routecraft/commit/f24061c4129fa37357639e66d2397044ca557e6e) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Steps state their identity, and the continuation digest and the cache read it from one walk.

  The digest that refuses a resume after a route changed (`RC5048`) used to miss an edit inside a `.choice()` branch or a `.multicast()` path, a `.dispatch()` strategy or weight, a wrapper such as `.retry()` and its options, a header's literal value, a schema in the tail, and the options of any helper that returns a closure (`authorize({ roles })` read the same whatever roles it was given). It also digested Routecraft's own source text, so an upgrade could move it. Both are fixed: every core step, wrapper and helper states `{ kind, version?, options? }`, options are encoded canonically, and a user's function is digested by its source. The refusal now names the first step that differs.

  New public API: the `IDENTITY` symbol protocol for a raw step or adapter, `secret(value)` (digests as a constant, so rotating a credential re-asks nothing), `versioned(value, id)`, `identified(target, identity)` for a helper that returns a function, `step(impl, { identity: { version, options } })` for a plugin's catalogue step (`options` replaces the recorded arguments), the `Identity`, `IdentifiedStep` and `IdentifiedAdapter` types, and `describeIdentity(steps)` in `@routecraft/testing`. A route logs the new `RC5071` warning once at start for each value the digest cannot see into, in what a resume would run and in what a default cache key stands for. `.log()` and `.debug()` are left out of the digest. In `@routecraft/ai`, `tools()` and `fromFile()` are identified by their arguments.

  **Breaking**

  - Every deferral parked by an earlier release is refused once with `RC5048` on its first resume, into the deferred route's `.error()`, because its stored digest cannot be compared with the new format. Default `.cache()` keys change too, which costs one cold cache.
  - A custom `WrapperStep` implements `protected readonly wrapperKind` and `protected identityOptions()` in place of `describeOptions()`.
  - `NestedSteps.predicate` is `NestedSteps.selector`.

- [#1110](https://github.com/routecraftjs/routecraft/pull/1110) [`42104a6`](https://github.com/routecraftjs/routecraft/commit/42104a6474f04a4ef514601658088a408eaa6812) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `surface.session(exchange)` answers the directory the person's editor has open (`{ cwd }`), so a capability can keep a path inside the project without starting a terminal. It is read from the running turn's live connection and never from a header. A custom surface backend offers it with the optional `describe(session)`.

- [#1059](https://github.com/routecraftjs/routecraft/pull/1059) [`603f460`](https://github.com/routecraftjs/routecraft/commit/603f460b0f3c28debf972c72adf06ec9adba7f2d) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Telemetry has a meter. The telemetry plugin provides `METER`, a counter and histogram API, and adds every measurement to rollups (per minute, hour and day) as it is taken, kept apart from the raw exchanges and events so a total outlives their retention. `retention.rollups` sets how long day rollups are kept (default 400 days); minute rollups are kept for 2 days and hour rollups for 35. The reader gains `rollups()` to read one instrument per label set and bucket, with percentiles for a histogram; a read never spans more than its resolution is kept. An instrument keeps at most 2,000 label sets per process, the rest counted under `{ overflow: true }`.

  First instruments: `routecraft.exchanges` and `routecraft.exchange.duration` by route and status, `routecraft.agent.runs`, and `routecraft.model.calls` and `routecraft.model.tokens.input`, `.output`, `.cache_read` and `.cache_write` by agent, model, route and caller (input without the cached tokens, so the four sum to the total), `routecraft.model.cost` by the same and currency, `routecraft.mcp.remote.calls` and `routecraft.mcp.remote.duration` by server, tool and outcome, and `routecraft.mcp.pins`. `route:agent:usage` now carries the run's `principal`. A bad instrument declaration is `RC5074`.

- [#864](https://github.com/routecraftjs/routecraft/pull/864) [`65a329e`](https://github.com/routecraftjs/routecraft/commit/65a329e0d48eb1234f1611b4e9c696100f43e467) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The optional `@huggingface/transformers` peer now requires `^4.3.1`. Versions before 4.3 pull in `sharp` 0.34, which carries GHSA-wq5f-xc86-pv6w (a HIGH librsvg vulnerability fixed in `sharp` 0.35.5). Hugging Face embeddings call the same `pipeline("feature-extraction", ...)` API on v4, so no route changes; upgrade with `bun add @huggingface/transformers@^4.3.1`, then check that `sharp` resolves to 0.35.5 or later: transformers allows `^0.35.4`, so a lockfile that already holds 0.35.4 keeps it until you run `bun update sharp` (or your package manager's equivalent).

- [#1110](https://github.com/routecraftjs/routecraft/pull/1110) [`42104a6`](https://github.com/routecraftjs/routecraft/commit/42104a6474f04a4ef514601658088a408eaa6812) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `tools([...])` checks fn ids at compile time once `FnRegistry` is populated, and an agent asks a vendor for tools only when it uses that vendor.

  - **Behaviour change:** in a project that declares `FnRegistry`, a name in the array form must be a declared fn id or a `Direct(...)`, `MCP(...)` or `mcp__...` reference. A project that does not declare it sees no change, and the builder form still takes any string. `ToolName` is the new type.
  - An agent's dispatch lists the tools of the per-caller MCP clients its own tools name, instead of every client the caller holds a credential for. A builder selection still reads them all.

- [#1122](https://github.com/routecraftjs/routecraft/pull/1122) [`73f61d9`](https://github.com/routecraftjs/routecraft/commit/73f61d9c381641aca6aa11641e7e3764d10a5f8f) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A view's `ui://` URI now ends in a version of its content: `ui://<server name>/<tool name>?v=<12 hex digits>`, made from the HTML, `csp` and `prefersBorder`. Hosts cache a view by its URI, so a changed view used to keep showing its old HTML until the host dropped its copy; now `tools/list` and `resources/list` name a new URI and the host loads it. A proxied tool's view gets its version from the URI the vendor lists.

  An `html` loader now also runs on every listing, at most one run at a time. A listing waits up to a second for it, and lists the view under the last known URI when it fails or takes longer. `resources/read` ignores the version: an earlier URI, and the URI without one, answer the current HTML.

  A client that pins tool definitions sees a changed definition when the view changes, since the URI is part of what it pins.

### Patch Changes

- [#1110](https://github.com/routecraftjs/routecraft/pull/1110) [`42104a6`](https://github.com/routecraftjs/routecraft/commit/42104a6474f04a4ef514601658088a408eaa6812) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A session turn that fails under `.retry()` is answered on the retry, and a turn that starts in process asks who it is for.

  - A retried agent step of a resumed session answered an empty reply, because the failed attempt had already taken the messages. The retry now answers them. It continues the failed attempt's transcript, so a tool that had already run is not run again, and an attempt a step `.timeout()` gave up on is settled first.
  - `agentPlugin({ reidentify })` is now also asked when an outcome of a background call starts a turn in process, without a stored continuation. A refusal leaves the outcome in the inbox, as it does for a stored one.
  - **Behaviour change:** without a `reidentify` hook, or when it refuses, an outcome no longer starts an in-process turn on a session that carries a principal. A person's message queued beside it is still answered, without the outcome.

- [#996](https://github.com/routecraftjs/routecraft/pull/996) [`b74a614`](https://github.com/routecraftjs/routecraft/commit/b74a614280a474665a1b5b8185ed7bec5e9cb0a8) Thanks [@ex0b1t](https://github.com/ex0b1t)! - An agent's token usage now covers the whole run. `AgentResult.usage`, `route:agent:finished` and `route:agent:usage` used to report the last model call of the last attempt only, so a turn that called tools, or a `validate` retry, was under-reported. They now sum every step of the tool loop and every attempt, plus what a resumed run spent before it deferred. `LlmResult` gains `totalUsage`, the AI SDK's sum over the steps of one call, beside `usage`, which stays the last step and so still gives the size of the prompt the model last saw.

- [#975](https://github.com/routecraftjs/routecraft/pull/975) [`275e310`](https://github.com/routecraftjs/routecraft/commit/275e3101b0b0748bebb33a1b193019fd8f096538) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `auth:rejected` says why a token was refused. A bad signature, a wrong issuer and a wrong audience all arrived as `reason: "invalid_token"` with nothing to tell them apart, in the event and in the log alike, because the verifier's error was dropped before either was written. A rejection whose verifier error came from `jose` (what `jwks()` uses) now carries `code`, the library's error code such as `ERR_JWS_SIGNATURE_VERIFICATION_FAILED`, and `claim`, the name of the claim that failed (`aud`, `iss`), and the ingress logs it at `debug` with the code under `err`. The error's own message is never logged. The MCP and ACP mounts add `code` and `claim` to their own rejection log line. `reason` keeps its closed vocabulary. Both fields come from closed lists, so a custom validator's message or code never reaches an event or a log binding, and no claim value is ever emitted. `diagnoseRejection` is exported for a mount that reports rejections itself.

- [#1047](https://github.com/routecraftjs/routecraft/pull/1047) [`1751c95`](https://github.com/routecraftjs/routecraft/commit/1751c9519d02a7e2004a3c05bce7a22be7d16efa) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `authorize()` with no `clockToleranceSec` of its own now applies the clock tolerance of the verifier that admitted the principal at the door (`jwt()`, `jwks()`, `oauth()` behind an http, MCP or ACP mount), instead of `0`. A token the door accepted within skew was refused with 401 `expired` by every route that declared `.authorize()`, ops routes included. An explicit `authorize({ clockToleranceSec })` still wins. A copy of the same identity keeps the tolerance (a handler snapshot, the principal an agent hands a tool, a delegation whose expiry is still the subject's), while a principal no door admitted (minted, restored) keeps `0`.

- [#1104](https://github.com/routecraftjs/routecraft/pull/1104) [`57f192c`](https://github.com/routecraftjs/routecraft/commit/57f192c8a773b04f1e989fc05f2b349309ed0df5) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `context.capability(endpoint)` and, for a plugin, `c.execution.capability(endpoint)` read one capability without copying the whole list. `directTool()` uses it, so resolving an agent's direct tools no longer copies every capability once per tool.

- [#1049](https://github.com/routecraftjs/routecraft/pull/1049) [`924822d`](https://github.com/routecraftjs/routecraft/commit/924822d29f5f24c8b8f2b1d90f7ace841d56e92b) Thanks [@ex0b1t](https://github.com/ex0b1t)! - **Breaking (canary only):** the credential store port is now `routecraft.credentials@2`. `CredentialStore.list()` returns each owner with its version and times and never its value (`CredentialRecord`), and takes an optional `prefix`; read a value with `get`. `callerCredentialPrefix(base, holder?)` builds the prefix that lists one client's callers, or one holder's grants. A store no longer remembers removed owners: the shipped stores draw every version from one counter per store, so a version is still never issued twice for one owner, and the SQLite store's upgrade drops the table that kept each removed caller's issuer and subject. The connections screen of the MCP gateway now reads only the asking person's records, and a client's other holders only when the client has a `mayConnect` rule; it unseals a value only for a row it shows. `credentialStoreConformance` in `@routecraft/testing` is the suite a store of your own runs against itself.

- [#895](https://github.com/routecraftjs/routecraft/pull/895) [`26446c1`](https://github.com/routecraftjs/routecraft/commit/26446c16a553ad0fc923dcef5a49c4ab943f674a) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Raw bytes on a deferred exchange are persisted and revived. A `Buffer` or a plain `Uint8Array` in the body or headers (a mail attachment's `content`, an HTTP binary body, an agent's file part) travels through the deferral store as a tagged base64 envelope, the way a `Date` already does, and comes back as the same kind of value holding the same bytes. Until now the store refused it with `RC5042`, so a mail exchange with attachments and an agent prompted with a binary part could not defer, and a deferred agent thread holding one could not be compacted with `replaceDeferredThread`. A subclass, a typed array of another element type, a byte array carrying a symbol-keyed property, and a body that forges an envelope key are still refused at defer time; a stored envelope that is not base64 is refused at resume rather than revived truncated.

- [#872](https://github.com/routecraftjs/routecraft/pull/872) [`9257d63`](https://github.com/routecraftjs/routecraft/commit/9257d630c2363e910e18d8c0bd4e47e312b15e5d) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A delivery claim on a deferral is renewed while the re-ask runs and carries an identity that fences every write made under it ([#636](https://github.com/routecraftjs/routecraft/issues/636)).

  The sweeper claims an expiring record and drives the re-ask through the route's error channel; when the re-ask outlived the 60 minute `expiryLease`, the claim lapsed, the next pass reclaimed the record, and the recipient heard the re-ask twice. The kernel now renews the claim on a heartbeat (three per lease) while the `.error()` handler runs, so only a process that dies mid-delivery spends the lease, and `expiryLease` no longer needs to be longer than the slowest handler.

  **Breaking for a custom `DeferralStore`.** Renewal alone leaves an ABA window: a claimant that outlived its lease comes back to a record that is waiting and claimed exactly as it left it, under somebody else's claim. The contract therefore gives every claim an identity and fences renewal and both terminal transitions on it:

  - `Deferral.claimedAt` is `Deferral.claim: { id, at, renewedAt }`. `id` is a `DeferralClaimId` (a branded string) minted by the store and distinct for every claim ever taken on a record; `at` never moves; `renewedAt` is what `releaseClaims(before)` compares.
  - `claimExpiry(id, at)` returns a `DeferralClaimResult`, which carries the `claim` the caller holds when it won. `claimResultOf(result)` builds one from the plain compare-and-swap result, as both shipped backends do.
  - `renewClaim(id, claimId, at)` is new: it moves `renewedAt` and wins only while `claimId` names the live claim on a waiting record.
  - `markExpired(id, claimId)` and `markDenied(id, claimId, reason?)` take the claim's id and lose when it is not the live one, so a stale holder can neither settle nor extend the delivery that replaced it.
  - The fence compares the identity alone, never the whole claim: a holder's copy of the claim is stale after its first renewal. `claimedBy(record, claimId)` is exported beside `resumable` and `claimed` as the compare the fenced methods make.
  - A configured store missing any member of this contract (`renewClaim` on a 0.7 store, typically) is refused when the deferral plugin binds, with `RC5066` naming the member. `list` stays optional: only `GET /ops/deferrals` reads it.

  `expiryLease` is refused with `RC5003` above about 74.5 days, where a third of the lease no longer fits a timer and the heartbeat would fire every millisecond. Renewal and release compare wall clocks across processes, so processes sharing a store must agree on the time to well within a third of the lease.

  The shipped SQLite backend migrates to schema version 3 on open, giving any claim a 0.7 build left outstanding an identity so the lease releases it as before. A claim a 0.7 process writes into a file already migrated (one still holding it open through a rolling deploy) reads back with an identity no holder can present and is released by the lease from its claim time. Running 0.7 and 0.8 against one SQLite file is still unsupported, because 0.7 does not honour the fence.

  `@routecraft/ai` settles a session's released deferral with the id of the claim it won; no public change.

- [#1050](https://github.com/routecraftjs/routecraft/pull/1050) [`4b3e8e5`](https://github.com/routecraftjs/routecraft/commit/4b3e8e59c02dac75f0c3b5ffa69b137e748d1e99) Thanks [@ex0b1t](https://github.com/ex0b1t)! - An http() source that refuses an oversized body now labels its 413 answer `"content too large"`. It said `"bad request"`, the label of a 400, so a caller reading the body was told the wrong thing. The http plugin's JSON refusals take their `error` word from one status table. The MCP and ACP doors now answer in lower case like every other door: `"forbidden"`, `"not found"` and `"unauthorized"` (they sent `"Forbidden"`, `"Not Found"` and `"Unauthorized"`), and a failing token validator answers `"authentication_unavailable"` as the http door does (it sent `"Authentication unavailable"`). The OpenAPI document describes 413 as "Content too large".

- [#1052](https://github.com/routecraftjs/routecraft/pull/1052) [`4fd7b43`](https://github.com/routecraftjs/routecraft/commit/4fd7b43e4173a0a3196ae8bbde5a9fa725853398) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A per-caller client's `mayConnect`, `account` and `accountName` rules now stop being waited on after 15 seconds: `mayConnect` and `account` then count as a refusal, and `accountName` leaves the account unnamed. A rule that never answers no longer holds a confirm screen, the connections screen or a vendor's return open; the connections screen asks `mayConnect` about its rows at once. A sign-in plugin can set `emailVerified` on the person it proves, and a strict `sameEmail()` rule then works for a sign-in begun from the connections screen, including a stored row the person reconnects for an agent acting for them. A call whose grant is lost while it runs no longer asks the client's `owner` function a second time. `McpCallerGrants`, which the MCP plugin uses between its own parts, is now marked `@internal`.

- [#1036](https://github.com/routecraftjs/routecraft/pull/1036) [`f597901`](https://github.com/routecraftjs/routecraft/commit/f597901032a7495618c84e2d5246efefb6d2226f) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The MCP gateway's `connections` tool is a route the MCP plugin registers (hidden, id `connections`, `.authorize()` for a signed-in caller) rather than a tool hard-coded in the server, so the route chain and telemetry apply to it. Its answer, where it is listed (every mount, for a signed-in caller, whatever the `tools` filter selects) and how an application route or proxied tool of the same name replaces it are unchanged; a replacement now also stands in on client mounts. The route id is the tool name, so any application route with id `connections` replaces it while the context starts, with the plugin-route yield warning; once routes compile, the same clash fails with `RC1002`.

- [#1138](https://github.com/routecraftjs/routecraft/pull/1138) [`22156b2`](https://github.com/routecraftjs/routecraft/commit/22156b2318263701ba5af3303d494d1b7abc52fb) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Setting the system clock no longer disturbs event durations or the pacing inside a process. The durations on events come from a monotonic timer, and so do the waits: `timer()` with `fixedRate` keeps ticking after the clock is set back, `.throttle()`, `.sample()` and `.circuitBreaker()` keep their windows, and the MCP client keeps its refresh and idle times. A test that moves only `Date` therefore no longer skips such a window. Expiries and retention stay on the system clock.

  Two reports are corrected. A failed or refused `.split()` item reports its own duration, not that of the whole run. A failure in an `exit` hook or in `.output()` is reported on the exchange the run started with, also after a `.split()` without `.aggregate()`, and says how long the run took instead of 0.

- [#896](https://github.com/routecraftjs/routecraft/pull/896) [`d655e5e`](https://github.com/routecraftjs/routecraft/commit/d655e5ea09efbe6f36781a441e90feae574469f1) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A resume acknowledgment's `continuation.body` is the terminal body as the deferred route left it: a `Date` is a `Date` and bytes are the `Buffer` or `Uint8Array` they were, on the first acknowledgment and on a duplicate's cached one alike, and an agent's background call settled from a stored outcome at boot reads the same. Until now the acknowledgment carried the store's encoded form, so a `Date` reached the ingress route as the serializer's envelope object, and because the store encodes on write, that already-encoded body was refused as a forged envelope and never cached: a duplicate resume then reported the result as unrecorded. A `DeferralStore` of your own keeps receiving the stored form on `recordContinuation`, as before, and persists it as the plain JSON it is; the kernel owns the encoding and the revival.

- [#1042](https://github.com/routecraftjs/routecraft/pull/1042) [`6aad8bd`](https://github.com/routecraftjs/routecraft/commit/6aad8bdf9a4768920f420cb332232fc26f32e4d3) Thanks [@ex0b1t](https://github.com/ex0b1t)! - feat(http): `session()` admits a browser's sign-in cookie on an http mount or `ops.auth`, and `anyOf()` accepts it beside a bearer token or API key on the same mount. A cross-site rule bound to the credential runs before the provider resolves the cookie, a page load of a `site()` route without a live session is redirected to the provider's sign-in when `signIn` is configured, a provider's revoke closes open streams and ops tails, and the session cookie is left off the exchange on mounts that read it (the provider's handle is on `routecraft.http.session`). `servers.<name>.auth`, `mcp.auth` and `acp.auth` refuse both with RC5003. `auth:rejected` gains the reasons `missing_session`, `invalid_session` and `cross_site_request`.

- [#1088](https://github.com/routecraftjs/routecraft/pull/1088) [`fef073a`](https://github.com/routecraftjs/routecraft/commit/fef073a9731eb37194a83c1c03976f654bd1eb4f) Thanks [@ex0b1t](https://github.com/ex0b1t)! - An agent session no longer loses a background outcome that settles while it is waking up, and it wakes with authority whenever one is in its inbox.

  - A second approval, denial or expiry that landed while the first one's turn ran, or while the route's steps after the agent ran, woke nobody until the next message or a restart. The session now runs again as soon as its turn ends.
  - An outcome that settled while a turn was running was delivered under the restored principal, so every authorized tool call in that turn was refused. `agentPlugin({ reidentify })` is now asked for every revival whose inbox holds an outcome.
  - A turn that fails with a background call still running now stores its continuation, so an outcome that settles later asks `reidentify` and its reply reaches the route. Before, it ran in process on the failed turn's exchange, without asking.
  - A session whose revived turn was stopped ahead of the agent step, by a step hook or a failing step, wakes again after its next message. Before, no later outcome could wake it.
  - **Behaviour change:** a person's message queued beside an outcome gets a turn of its own when the hook accepts. The outcome is read first, with authority, then the message under the restored principal; a message that interrupted the turn is read first. Before, the boundary of a running turn read both without authority, and an idle session read both with the parked person's, whoever had queued the message.
  - **Behaviour change:** without a `reidentify` hook, an outcome that settles while a turn is running no longer starts a turn without authority on a session that carries a principal. It waits in the inbox, and `route:agent:session:revival:refused` says why, as it already did for an idle session. The same holds for a boot that finds an outcome beside a turn cut short. A person's message queued beside an outcome is still answered, without authority.
  - **Behaviour change:** a message queued behind a turn that fails is now answered on the route under the restored principal, as one queued behind a turn that succeeds already was. Before, it ran in process on the failed turn's live exchange: authorized tools worked, and the reply never reached the route's later steps.

- [#873](https://github.com/routecraftjs/routecraft/pull/873) [`a030856`](https://github.com/routecraftjs/routecraft/commit/a0308567b9f7e62da7b640ec6c01fa427d3e1109) Thanks [@ex0b1t](https://github.com/ex0b1t)! - An agent dispatched without a session that holds a direct tool over a route that can park is refused with the reason: the route can park, so no flag makes the tool synchronous, and the fix is a session on the dispatch or the tool off that agent's list. The message used to say the tool was declared `background: true` and to drop the flag, which nobody had written and which is refused on such a route. A tool that is background because it was declared so still gets that advice.

- [#872](https://github.com/routecraftjs/routecraft/pull/872) [`9257d63`](https://github.com/routecraftjs/routecraft/commit/9257d630c2363e910e18d8c0bd4e47e312b15e5d) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Three JSDoc lines caught up with 0.8: `route:exchange:expired` no longer says the sweeper is yet to land, the step-scope `.cache()` default is described as the application's own provider rather than a process-wide one, and `acpPlugin()` no longer tells you to list it after `agentPlugin()`, because the kernel binds agent contributions before the plugins that require them.

- [#1035](https://github.com/routecraftjs/routecraft/pull/1035) [`8a2067b`](https://github.com/routecraftjs/routecraft/commit/8a2067b12908d4bf83fb11bd322a2bba1f38eff8) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A route's own route-scope `.throttle()` in reject mode is now the caller's fault on every door: the `http()` source and the ops dispatch answer `429` with `Retry-After` instead of `500`, an MCP tool call says it was rate limited and when to retry, and `callerRefusalOf` returns `{ kind: "rate_limited", retryAfterMs }`. A step-scope throttle and an adapter's `RC5013` for an upstream limit stay the route's failure.

  The caller's address is on the exchange as `routecraft.peer.address`, read with `peerAddressOf(exchange)`, and `key: byPeerAddress` partitions a throttle per address. A server's new `trustedProxies` option says how many reverse proxies stand in front, so `X-Forwarded-For` is read only past them.

  Breaking: a client of an `http()` route or the ops dispatch that a route-scope reject-mode throttle refuses now gets `429` with `Retry-After` where it got `500`; a client that retried on 500 retries on 429 instead. `routecraft.peer.address` is engine-owned, so `.header()` refuses it with `RC5003` and a mutate hook writing it fails with `RC1115`.

- [#1000](https://github.com/routecraftjs/routecraft/pull/1000) [`467af98`](https://github.com/routecraftjs/routecraft/commit/467af98f073ee374d39664aa9cdb33932eae3f57) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `ValidatorAuthOptions` gains an optional `issuer`, so a custom validator (an authorization-server plugin's in-process verifier) declares the issuer the RFC 9728 protected-resource metadata advertises as `authorization_servers`, as `jwt()` and `jwks()` already do. The server read the field by duck typing before; it is now typed, so a refactor cannot silently drop sign-in discovery.

## 0.7.2

### Patch Changes

- [#858](https://github.com/routecraftjs/routecraft/pull/858) [`747f312`](https://github.com/routecraftjs/routecraft/commit/747f312a9d1cd8dfa4d16393476d38901cc8828c) Thanks [@ex0b1t](https://github.com/ex0b1t)! - An instance holding several agents and no `acpPlugin({ agent })` default now tells the editor user to choose one with `craft acp --agent <name>`. The refusal used to point at an `agent` config option the editor protocol mount does not offer.

- [#858](https://github.com/routecraftjs/routecraft/pull/858) [`747f312`](https://github.com/routecraftjs/routecraft/commit/747f312a9d1cd8dfa4d16393476d38901cc8828c) Thanks [@ex0b1t](https://github.com/ex0b1t)! - An `mcp()` source started without the MCP plugin now fails with `RC5003` and names both setups (the `mcp: {}` key in `craft.config.ts`, or `mcpPlugin()` on a context you build yourself), instead of an uncoded error pointing at `plugins: [mcpPlugin()]`.

- [#858](https://github.com/routecraftjs/routecraft/pull/858) [`747f312`](https://github.com/routecraftjs/routecraft/commit/747f312a9d1cd8dfa4d16393476d38901cc8828c) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A scaffolded project is agent-connected from the first run. Its `greet` capability stands behind `mcp()` as well as `direct()`, `craft.config.ts` serves MCP over stdio, `@routecraft/ai` and `@modelcontextprotocol/server` (`^2.0.0`) are dependencies, and the README shows how Claude Code, Cursor and VS Code connect to it and call the tool. `bun run start` still logs the greeting, and the capability's test mocks the `mcp()` source so it starts no transport.

  `@routecraft/ai`'s peer range on `@routecraft/routecraft` is now `>=0.7.2-0 <1.0.0`, so `@routecraft/ai` 0.7.2 needs core 0.7.2 or later.

## 0.7.1

### Patch Changes

- [#853](https://github.com/routecraftjs/routecraft/pull/853) [`e3bcd7d`](https://github.com/routecraftjs/routecraft/commit/e3bcd7dbc3fbfb256ee9b1d75d60675ec735c15b) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The ACP mount no longer sends a failure's message to the editor. A failed turn or a store outage on any request answered `-32603` with the error's message in `data`, which routinely names hosts, file paths and upstream responses. It now answers `-32603` carrying only the RC code (`{ "code": "RC5001" }`), or no `data` when the failure has none, and logs the full error at error level. The mount's own refusals (`-32002` for a session the caller cannot see, `-32602` for a request it cannot act on) and the SDK's parameter checks are unchanged. A `session/cancel` whose session lookup fails is now logged rather than printed to the console.

- [#832](https://github.com/routecraftjs/routecraft/pull/832) [`e2d6111`](https://github.com/routecraftjs/routecraft/commit/e2d61113b1c34a42a64447b4e3935419ec031a5a) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A missing or non-HTTPS `resource.url` on the MCP HTTP transport outside `development` and `test`, or one that is not an absolute URL, fails with `RC5003` and a suggestion naming the fix, instead of a bare `TypeError`. The stdio transport, which ignores `resource`, no longer validates it. The `McpResourceOptions.url` and `resource` documentation no longer promises a default that production does not apply.

- [#853](https://github.com/routecraftjs/routecraft/pull/853) [`e3bcd7d`](https://github.com/routecraftjs/routecraft/commit/e3bcd7dbc3fbfb256ee9b1d75d60675ec735c15b) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A failed local MCP tool call no longer puts the error message on the wire. It used to answer with the RC message and its cause, which carry whatever the route's steps threw: hostnames, file paths, upstream response text, the route id. Any caller who could make a tool fail could read them. The call now answers `isError: true` with the tool name and the error code, such as `Error: Tool "search" failed (RC5001).`, and the message stays in the log and on the `plugin:mcp:tool:failed` event, as before.

  **This changes what agents see on a failed call.** It ships as a patch because it closes an information disclosure, the same rule the `http()` source and the ops dispatch door follow. A failure the caller caused on the tool's own route still answers with something an agent can act on:

  - An `.input()` refusal (`RC5065`) lists each issue's path and message, at most 20 with the rest counted and each clipped to 256 characters, without the RC message that named the route. The same bounds now apply to the `http()` source's and the ops door's 400.
  - An `.authorize()` refusal of the caller answers with a fixed reason: insufficient permissions (`RC5015`, `RC5034`, `RC5035`, `RC5036`), the missing scopes (`RC5038`), an expired credential (`RC5020`), or, on an HTTP mount with a validator that served the call anonymously, that the tool needs an authenticated caller (`RC5012`).
  - A result body that breaks the tool's declared `.output()` (`RC5002`, `AI2001`) names the failing fields, as the docs promised, without the route id. That schema is published as the tool's `outputSchema`; the output headers schema is not, so a headers violation answers the generic text.

  Attribution is by where the failure came from, never by code: an input or authorization refusal raised by a route the tool calls through `direct()`, a check of an identity the pipeline swapped in, and the same codes thrown by an adapter all answer with the generic text. The decline text (`AI2002`) is unchanged.

  New exports from `@routecraft/routecraft`, for a door of your own: `callerRefusalOf(err, { routeId, principal, credentialCouldHelp? })` classifies a route failure the caller caused (the classification the `http()` source, the ops dispatch door and the MCP server now share), `wireIssues(issues)` bounds schema issues for the wire, and `isOutputValidationFailure(err.cause)` narrows the cause of an `.output()` RC5002 (or an MCP AI2001) to its `{ invalidOutput: { in, issues, routeId } }` detail.

## 0.7.0

### Minor Changes

- [#753](https://github.com/routecraftjs/routecraft/pull/753) [`e8e3077`](https://github.com/routecraftjs/routecraft/commit/e8e3077a3205e5893a1a23267c994fd3632cf093) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `acp:` on `defineConfig`, the first-party way to serve the Agent Client Protocol, beside `mcp:`.

  `defineConfig({ servers: { default: { port } }, acp: { auth } })` boots and serves the protocol with the agents `craft start` discovered or the ones written under `agent:`, in any key order: config keys apply in a fixed registration order with `acp` last, before anything in `plugins`. The key takes exactly the options `acpPlugin()` takes (`path`, `server`, `auth`, `agent`, `cors`, `agentInfo`, `toolCallPayloads`), none required. `plugins: [acpPlugin()]` keeps working with its documented ordering constraint; the empty-registry refusal now names both forms. The configuration reference documents `acp` beside `mcp`.

- [#735](https://github.com/routecraftjs/routecraft/pull/735) [`b50c24c`](https://github.com/routecraftjs/routecraft/commit/b50c24c3fd6f734030020a88113a92766eda561a) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Talk to a Routecraft agent from your editor, over the Agent Client Protocol ([#599](https://github.com/routecraftjs/routecraft/issues/599), [#730](https://github.com/routecraftjs/routecraft/issues/730), [#731](https://github.com/routecraftjs/routecraft/issues/731), [#732](https://github.com/routecraftjs/routecraft/issues/732)).

  **`acpPlugin()`** serves the protocol over Streamable HTTP, beside the MCP mount and the HTTP surface, on the same named server and behind the same wall. Nothing ships switched off: installing it serves every agent the context holds, at `/acp` unless `path` says otherwise, and the framework's own name reaches the editor unless `agentInfo` replaces it outright. Options are `path`, `server`, `auth` (the same union `mcpPlugin` takes, `false` to remove the wall), `agent` (the agent a harness serves when it names none), `cors`, `agentInfo` and `toolCallPayloads`. The plugin builds one route per agent when it applies, so it must be listed after the `agentPlugin()` that registers them; an empty registry at that moment fails the build with `RC5003` saying so, rather than serving a protocol with nothing behind it. `@agentclientprotocol/sdk` is an optional peer, loaded through `loadOptionalPeer`, so an app that installs the plugin without it gets `RC5017` naming what to install.

  **A conversation is an agent session**, so it outlives the connection, the editor and the instance: closing an editor and reconnecting from another machine reaches the same conversation by its id, `session/load` replays the stored transcript into the editor, one turn runs at a time with the same inbox every other caller of that session gets, and cancelling interrupts the running turn and keeps its partial transcript. **A conversation belongs to the person who started it.** The session record gained `owner`, `cwd` and `title`, and listing, loading and resuming answer only for the caller's own sessions; somebody else's id is answered exactly as a missing one, so probing tells the prober nothing. The management API's listing is deliberately not filtered this way and reports `owner` (replacing the unreleased `startedBy`), because an operator is looking at the instance rather than at their own conversations.

  **A person picks the model and the thinking level** from the editor, through the protocol's config options. An agent file offers a choice by writing a list where it would write a value: `model` and `reasoning` each take an ordered list whose first entry is what the agent runs on, with `models` and `reasoningLevels` as the code-side fields. A control with fewer than two choices is not advertised at all, so an agent naming one model and one thinking level shows no pickers rather than two dead ones; `inherit` inside a list is refused naming the entry; a value outside the advertised list is refused with the new `AI1017`. Both stay changeable for the life of the conversation, including while a turn is running, and apply to the next turn rather than the one in flight.

  **Which agent answers is not one of them.** A `craft acp` process serves exactly one agent, named by `--agent` or by `acpPlugin({ agent })`, and every session it opens belongs to that agent permanently. Register one editor entry per agent, which is what Zed and JetBrains already support, and the editor's own agent picker becomes the agent picker. A harness never lists, loads, resumes or prompts a session belonging to another agent: it answers such an id exactly as one that was never created. The mount advertises no ACP modes and does not implement `session/set_mode`, so a client calling it gets the protocol's own method-not-found. This is a deliberate position rather than an omission: an agent is an identity, modes are settable at any point in a session, and identity is not a setting. Modes stay free for a future behavioural variation _within_ one agent.

  **A capability can reach the person's editor.** The new **`surface`** adapter is the one seam for it: `surface(method, params)` is an enricher that asks and waits, which is what an approval is, and `surface.notify(update)` is a destination that tells. Method names and shapes come from the protocol's own generated types rather than being restated, and `sessionId` is filled in from the running turn. It resolves both from the turn's own exchange and, through the correlation id, from a route the turn called, so a capability three hops from the prompt still reaches the person who typed it. `hasSurface(exchange)` is the guard that keeps one route working from an editor and from a schedule alike. Four new codes say which of four different things went wrong: `AI1013` (no surface here), `AI1014` (disconnected mid-turn), `AI1015` (the client never advertised the capability, checked before the call rather than discovered from its silence) and `AI1016` (refused or failed, which is how a person saying no arrives). The framework ships the seam and none of the capabilities that use it: reading a file through the editor is an ordinary route with its own `.authorize()`.

  While a turn runs the editor sees token deltas as the model produces them, thinking as thought rather than as text, and every tool call as it starts and when it ends, merged into one stream in order. `toolCallPayloads: false` withholds the arguments and results while keeping the calls themselves visible, which is what an instance serving people other than its operator wants. New events `plugin:acp:connection:opened`, `plugin:acp:connection:closed` and `plugin:acp:session:attached` make the mount observable without reading log lines. Refusals go through the same `bearerChallenge` builder as every other routecraft surface, so a 401 carries the realm and the RFC 9728 `resource_metadata` hint the CLI follows to name the issuer and the missing scope, and rejection log levels match the rest of the codebase: a non-bearer scheme and a stale token are debug, and `warn` keeps meaning a token that failed for a reason worth reading.

  **A session is keyed by its id alone.** The agent is an attribute of a conversation rather than part of its identity, so `AgentSessionKey` is the id and `agent` is an ordinary field on the record. It follows the identity rule the framework already uses for an exchange, whose id is a UUID the caller may override through `headers["routecraft.id"]`; `agent(name, { session })` is that override for a conversation, and naming the same id twice continues the same conversation. The management resource answers `GET /ops/agent-sessions/{session}` rather than a pair, and remains the cross-agent view: an operator looking at the instance rather than at one editor's agent.

  **One conversation, one agent, for its whole life.** An agent carries a system prompt and a set of tools, so a conversation that changed agent would hand a model a transcript another agent wrote and answers produced with tools it does not have. There is no path to change a conversation's agent: no `setAgent`, no per-session `agent` config option, and no mode. (`acpPlugin({ agent })` still names which agent a mount serves; that is chosen before a session exists, not changed after.) A dispatch whose agent differs from the one the record names is refused with `RC5003` rather than run, and that refusal is now the only rule there is. An agent is never turned into another agent.

  **The SQLite session schema is version 2, and prerelease rows are discarded.** Version 1 keyed the table by `(agent, session)`. It reached one published canary and no stable release, so the migration drops and recreates rather than converting: two agents could hold the same session id and neither has a claim on it. **A database written by a 0.7.0 canary or a recent `main` checkout loses its stored conversations on first open.** Nothing released is affected, because no stable release ever wrote this table. Migrations are append-only from here: a schema version identifies one physical schema, so the version 1 entry stays as it shipped.

  Also on the session runtime: `interrupt(key)` cancels a running turn and reports whether there was one, and a session records the overrides it is running under so a reconnecting editor sees what it chose.

- [#791](https://github.com/routecraftjs/routecraft/pull/791) [`dda9647`](https://github.com/routecraftjs/routecraft/commit/dda96472ecb2baedbca294c4a670af842b57dc78) Thanks [@ex0b1t](https://github.com/ex0b1t)! - What the editor seam does when the person presses stop, when the editor goes away, and when a hand fails ([#747](https://github.com/routecraftjs/routecraft/issues/747), [#756](https://github.com/routecraftjs/routecraft/issues/756), [#757](https://github.com/routecraftjs/routecraft/issues/757), [#758](https://github.com/routecraftjs/routecraft/issues/758), [#761](https://github.com/routecraftjs/routecraft/issues/761), [#748](https://github.com/routecraftjs/routecraft/issues/748)).

  **A cancelled turn reaches the routes it called.** A route the turn dispatched keeps running after `session/cancel`, but its surface stops taking calls: the call it has outstanding at the editor is cancelled there and settles with `AI1016`, and a call it makes afterwards is refused with `AI1016` without being sent, so nothing new reaches a person who said stop. The cleanup a route owes is declared beforehand with the new **`surface.onCancel(exchange, requests)`**, which registers calls for the framework to make if the turn is cancelled while the exchange is still running, and returns the call that withdraws them. They are sent in order after the prompt has answered `cancelled`, each under a short deadline, logged rather than thrown when one fails, checked against the client's advertised capabilities when registered, and dropped when the exchange completes, so a cancel later in the conversation cannot replay a release the route already did. A terminal a route created is killed and released after a stop instead of running on in the person's editor with nothing to close it.

  **A surface, once resolved, stays the exchange's for its life.** The mount forgets a turn's surface when the turn ends, before the routes it called have finished; a route that had a surface is no longer told it never did.

  **A dropped connection settles the call, as a disconnect.** A call outstanding when the editor's connection dies settles at once with `AI1014` rather than being reported as the person refusing (`AI1016`), and the exchange fails through the route's error path. Nothing waits for the editor to come back: a reconnected editor is a new surface, the call is never re-sent, and an answer given on the dead connection is lost with it. A turn revived from a stored continuation after a restart carries a surface reference to a connection that no longer exists, so a call from it is `AI1014` too; nothing outstanding at the restart is re-sent. Backends signal the distinction by rejecting with the new `SurfaceDisconnected`.

  **A failed hand tells the person why, under the payload policy.** The editor's failed tool call carried only the error's class name. It now carries the error's message, with its cause beneath it, when payloads are shown, and the class and code alone when `toolCallPayloads: false` withholds them, because a handler's message routinely echoes the argument it rejected.

  The framework performing calls rather than carrying them is the one thing here that crosses `.standards/positioning.md` §9, so it is named rather than let through: it is bounded to a fixed list a route declares in advance, of methods the client already advertised, sent once, in order, under one deadline, and a typed wrapper over a terminal or a file still belongs above the seam. A graceful stop is not a cancel and needs none of it, since a route's own `finally` still reaches the editor; a forced shutdown abandons the cleanup on the same terms core already abandons the exchange.

  **A conversation the instance does not hold is answered with the protocol's own not-found code** (`-32002`), one code and one message for a session that is missing, somebody else's, or another agent's, where every refusal used to share invalid params. A client drops a conversation from its tracking on that code and on no other; the taxonomy the mount and `craft acp` are written against is recorded in the error and logging policy.

  **Union-shaped requests keep their arms.** `SurfaceRequestParams` removed `sessionId` with a non-distributive `Omit`, so a method whose params are a union (`elicitation/create` is `form | url`) collapsed to the keys the arms share and a literal for either arm was an excess-property error without a cast. The removal now distributes.

  **Seam cleanups.** The bearer refusal is one mapper for the MCP and ACP mounts, so the two cannot drift on what an unauthenticated caller is told; the ACP mount's log lines gain the MCP mount's finer vocabulary for an expired token and an unsupported scheme. `plugin:acp:connection:closed` carries `fault` when the connection broke rather than closed, which is the decision on a failure event: one event for the same lifecycle moment, told apart by the field.

- [#718](https://github.com/routecraftjs/routecraft/pull/718) [`b7255b0`](https://github.com/routecraftjs/routecraft/commit/b7255b0d69a0dcd1b4b33965a9391d287f847bca) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Named agent sessions with a durable transcript, an inbox, and interrupt ([#716](https://github.com/routecraftjs/routecraft/issues/716)).

  **`agent(name, { session })`**, and `session` on the inline form, make an agent remember: every message for one session id continues one transcript, kept under that id and loaded, appended and stored back per turn. Absent `session`, nothing changes. The model is told its own session id in a `## Session` system block.

  **Where sessions live.** Records go to their own store, chosen by a new `sessions: { store }` key on `defineConfig` (or `sessionsPlugin()`): SQLite at `.routecraft/sessions.db` by default, created by the first session written rather than at boot, `"memory"` by opt-in, or a `SessionStore` of your own, a six-operation contract (`get`, `create`, `replace` under a version compare-and-swap, `keys`, `remove`, `close`) that both shipped backends, `SqliteSessionStore` and `MemorySessionStore`, pass the same contract suite against. `remove` is there for a client that lets a person delete or archive a finished conversation; nothing in the framework calls it. `ROUTECRAFT_SESSION_STORE` names it from the environment. An explicitly configured path that cannot be opened fails at startup, and a value naming neither a location nor a backend is refused with `RC5003`; a store failure is the new `AI1012`. The continuation a turn stores between turns stays in the deferral store, because it is a deferred exchange, so `session` still needs a `deferral` block. Core exports its SQLite seam so the session store opens on the same runtime split as the deferral store and shares its path resolution, busy classification and transactional migration runner (`resolveSqliteDriver`, `resolveDatabasePath`, `isSqliteBusy`, `migrateSqlite`).

  **One turn at a time per session.** A message that arrives while a turn is running goes to the session's durable inbox; its caller is acknowledged with `AgentResult.session.status === "queued"` and the queued messages become the next turn's first user message, in order, as one message with the parts in order. That turn starts on its own at the boundary, and runs on the route: a turn that ends with work outstanding stores its exchange's continuation at the agent step (body and headers, as a `.defer()` deferral stores them), and the boundary turn is that continuation revived in process, so the route's steps after the agent run on the boundary turn's reply. **`interrupt: true`**, on either form, cancels the running turn through the existing cancellation path, keeps its partial transcript (including the tool call that was in flight), and starts a turn with what queued plus the interrupting message. A turn a restart cut short is treated the same way at the next turn. The stored record carries a shape version, so a record another release wrote fails as `AI1010` naming the store rather than as a provider refusal one turn later.

  **`AgentResult.session`** carries `{ agent, id, status, queued }`. **`FnHandlerContext.session`** hands a tool the session it runs in. A turn runs under the principal of the exchange it runs on; every inbox item records its poster's subject and the delivered message renders it per part as quoted data, and the record keeps the subject that started the session (`owner` on the management API). Who may post is the route's `.authorize()`.

  **Contributed management resources.** Core's ops plugin gains `registerOpsResource(ctx, { name, description, list, describe })`: a read-only resource another package contributes, served under the introspection tier at `GET /ops/{name}` and `GET /ops/{name}/{segment...}`, with `parsePageQuery`, `takePage` and `decodeCursor` exported so a contributor pages on the route listing's cursor contract; a throw from a contributor is a 500 carrying its code, and `RC5059` a 400. `@routecraft/ai` registers **`agent-sessions`**, which lists every session with its turn state, inbox depth and background calls in flight, filtered by `agent` and paged by `limit` and `after`.

  New events: `route:agent:session:queued`, `:interrupted`, `:restored`, `:deferred`, `:revived`. New error codes `AI1010` and `AI1012`. Core exports `deferAside` and `reviveDeferral` as internals for a tier that stores a continuation beside a completing run and revives it itself. The internal one-run module of the agent tier is renamed from `session.ts` to `run.ts` (`AgentCancellationCause` stays exported).

- [#577](https://github.com/routecraftjs/routecraft/pull/577) [`65803ee`](https://github.com/routecraftjs/routecraft/commit/65803ee4640343de70bfa1dfdf918931e6544105) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `agents()` owns the `agents/` folder walk ([#324](https://github.com/routecraftjs/routecraft/issues/324)).

  The loader now matches [Claude Code's subagent convention](https://code.claude.com/docs/en/sub-agents), so an existing `.claude/agents/` tree loads unmodified. The layout rules live here rather than in the CLI, so a programmatic caller and the project runtime walk the tree the same way.

  **Recursive, and identity comes from frontmatter.** A `.md` file at any depth is one agent, identified by its frontmatter `name`. The filename and the folders above it are grouping and carry no identity, which is the rule that lets `review/security-reviewer.md` declare `name: security` and still resolve as `agent("security")`.

  **Breaking (0.x, so `minor`): the filename no longer has to match the frontmatter `name`.** Trees that relied on the old strict check still load; nothing that worked before stops working. What changes is that a mismatch is no longer an error.

  **Bundles and the reserved folder.** A directory holding `AGENT.md` is exactly one agent and is not descended into, so it can hold assets scoped to that agent. This is the one place the relaxed filename rule does not apply: the frontmatter `name` must match the bundle directory name, mirroring the check `skills()` already applies to its nested form. A directory named `skills` is never scanned for agents at any depth, so a bundle's own skills folder cannot fail the boot on its first file.

  **Duplicate names throw**, naming both files. Silent shadowing is the failure that surfaces months later as "why is this agent behaving like the other one".

  **`skills:` frontmatter is accepted again**, with different semantics from the key removed in 0.6: it declares where an agent's skills come from (local paths, `npm:` package refs) rather than naming blocks. The loader validates the list and surfaces it verbatim; resolving a ref needs the house and bundle folders, which a direct `agents()` call is not given, so it leaves the declaration for the project runtime to consume and records the fact at debug level.

  `readMarkdownDir` grows `recursive` and `reservedDirectories`, and reports the bundle directory on documents found through a sentinel. Two shared-walk changes reach `skills()` as well: `node_modules` and dot-directories are skipped at every level, and a symlink to a file is followed while a symlink to a directory is not, which is what keeps the walk loop-free. `skills()` also now builds its record on a null-prototype object, so a skill named `__proto__` registers as a real key instead of vanishing.

- [#718](https://github.com/routecraftjs/routecraft/pull/718) [`b7255b0`](https://github.com/routecraftjs/routecraft/commit/b7255b0d69a0dcd1b4b33965a9391d287f847bca) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Background tools ([#717](https://github.com/routecraftjs/routecraft/issues/717)): `directTool(routeId, { background: true })` returns `{ handle, status: "running" }` to the model at once and posts the route's result, or its failure, to the calling agent session's inbox when the route finishes, attributed to the handle. The completion starts the next turn on its own: the calling turn's exchange was deferred when it ended with the call outstanding, and the settlement revives it, runs the turn with the completion as its user message, and the route's downstream steps on the reply. At boot, the calls a dead process was waiting on are reported lost and their sessions' continuations revived. A property of how the agent awaits the route, not of the route, which stays an ordinary `direct()` route. Refused with `RC5003` on an agent dispatched without `session`. The handle rides the dispatched exchange as the `routecraft.agent.background.handle` header (`AgentHeadersKeys`). New events `route:agent:session:background:started`, `:completed`, `:failed`.

- [#586](https://github.com/routecraftjs/routecraft/pull/586) [`a9b355c`](https://github.com/routecraftjs/routecraft/commit/a9b355c66ebf7572e46705626bf2909664b7da50) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `craft start`, the convention-based project runtime ([#131](https://github.com/routecraftjs/routecraft/issues/131)), and drop-in compatibility for Claude Code agent files ([#340](https://github.com/routecraftjs/routecraft/issues/340)).

  **`craft start [dir]`** boots a whole project from its folder layout instead of a hand-written barrel: `craft.config.ts`, then `plugins/`, then any folder an ecosystem package has claimed, then `capabilities/`. Both the root-level and `src/`-nested layouts work, and a folder that is absent is skipped. A directory holding `route.ts` is one capability and is not descended into, so colocated tests, fixtures and private helpers are never imported. A `plugins/` module that default-exports a factory is an error naming the file, because a factory needs arguments the runtime cannot invent.

  **`registerProjectDiscoverer`** lets a package claim a convention folder and turn it into a config fragment, which is how `agents/` and `skills/` get their meaning without the CLI ever depending on `@routecraft/ai`. A discoverer receives a context object (the folder, the content root, the project root, and the configuration accumulated so far) and declares its ordering as `after: ["skills"]` rather than a magic number. Cycles are an error; a dependency on a folder nobody registered is satisfied. A claimed folder present with no discoverer registered fails loudly, naming the erased type-import case, since that is the one the author will be staring at.

  Skills compose house folder, then frontmatter `skills:` refs in declared order, then the bundle's own folder, most specific winning and every source named in the startup log. Refs are local paths or `npm:` package refs resolved against installed packages only. Precedence is code wins, convention fills the gaps, applied per field: an agent declared in `craft.config.ts` keeps every field it set and discovery contributes only the skill set it left unset.

  `--once` shuts down after the first exchange reaches a terminal outcome, and pairs with `--timeout <ms>` so a project that produces nothing reports instead of hanging.

  **Claude Code agent files** load without edits: unknown frontmatter is ignored with a warning, `tools` and `disallowedTools` accept Claude's comma-separated string, `model` accepts the `opus` / `sonnet` / `haiku` aliases and `inherit`, and a reference to a Claude built-in this runtime does not provide is dropped with a warning rather than failing the load. `disallowedTools` without `tools` is rejected at load: a per-agent list replaces the context default rather than narrowing it, so a deny list alone cannot be honoured and silently inheriting the denied tools would be the worst reading of the file.

  New error code `AI1004` for a `skills:` ref that does not resolve.

- [#774](https://github.com/routecraftjs/routecraft/pull/774) [`a224251`](https://github.com/routecraftjs/routecraft/commit/a2242515d1e9329d93225b9bb2fca91a3663671f) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Deferral: securing resume is now possible, and still yours to define ([#632](https://github.com/routecraftjs/routecraft/issues/632)).

  **The framework ships a policy point, not a policy language.** How approvals work is the application's design: Routecraft has no notion of an approver, a role, a four-eyes rule, or an escalation, and shipping one would get it wrong for somebody. What it now guarantees is the part you cannot build from outside.

  **`.resume({ authorize })`.** One hook on the resuming route, receiving `{ principal, deferred, payload, record }`: the live principal (whatever the route's `.authenticate()` resolved), the deferred principal restored from storage, the submission exactly as it arrived, and the record's context view (`id`, `meta`, `routeId`, `deferredAt`, `expiresAt`). Never the deferred body: the hook runs before the principal is authorized, so a body-reading hook would put the deferred payload in front of exactly the party the check exists to reject. `payload` is RAW, because `schema` validation runs only once the hook has passed: a submission the hook refuses never reaches the validator and never spends the link. Return false or throw to refuse.

  **`.defer({ meta })`, identical on both surfaces.** Plain JSON under the exchange's own rules (`RC5042`), persisted verbatim, never interpreted, never surfaced on the acknowledgment, and handed to the hook at revive. `ctx.defer()` takes exactly what `.defer()` takes, so an agent-raised deferral and a route-raised one are one mechanism with one resuming path. Because `meta` lives only on the record, a defer site that snapshots its policy there gets policy-travels-with-the-deferral by construction rather than by a tamper check.

  **The refusal contract.** Every refusal happens before the store's compare-and-swap, so saying no never spends the rightful principal's single-use link, and before the record's lifecycle is disclosed, so a refused caller cannot learn whether the deferral is still open. `false`, a throw, and a hook that never settles are one `RC5056` with one message, distinguished only in the boundary log, because a hook whose failures can be told apart from outside is an oracle for what it knows; a thrown cause never reaches the wire. An async hook is bounded by the route's own lifecycle rather than a framework knob (the route's stop signal, widened by an enclosing `.timeout()`), and the deferral's deadline is re-checked once it resolves so an overrun reports `RC5047`.

  **With no hook the door is bearer**, exactly as before. Resume is securable, not secured; the docs say so in the reference rather than warning about it at startup.

  **Per-call resume credentials** (`RC5055`). A parallel agent tool batch produces one deferral while each handler mints its own credential through `ex.deferral.tokenFor(call)`. A recipient sent a link by a handler that then lost the deferral is refused instead of resuming the winner's deferral, record-only and before anything else. `tokenFor` refuses a missing binding at the mint site rather than silently handing back an unbound credential.

  **The pre-claim window is ordered, and the ordering is the security property.** The deadline arm and the continuation arm each settle a record and drive the deferred route's error channel, so the credential binding and the hook run above both, and above the settled-state disclosure. The hash is compared non-destructively for the same reason. Previously either transition was reachable by a party the checks exist to reject, who could deny the record, burn the rightful principal's claim, and drive an approver notification with it.

  **Docs.** A "Securing resume" section on the resume reference carries six patterns as real running code, each proven on its accept and refuse path in `packages/routecraft/test/securing-resume.bun.test.ts`: four eyes, scope gate, channel segmentation, policy travels with the deferral, same-user continuation, and threshold by scope over a narrowed payload.

  **Breaking.** `.defer({ expect })` is now `.defer({ schema })` and the option is OPTIONAL: a site that declares none defers with no contract, validates nothing at the ingress, and types `ex.deferral.result` as `unknown`. The rename carries through `ctx.defer()`, `DeferError`, `testFn`'s structural defer, the `Deferred` acknowledgment's wire field (both the advertised JSON Schema and the structural validator), the stored record, and `describeExpect` to `describeSchema`. The sqlite store migrates itself. `DeferralExpect` is now `DeferralSchema` and carries an `absent` sentinel distinct from the degraded fallback, so a site edited between "declared but unrenderable" and "no schema at all" moves the digest instead of quietly accepting anything.

  **Breaking.** `Deferred` no longer carries `question` or `reason`, and neither defer surface accepts them. The acknowledgment is `{ status, deferralId, token, schema?, expiresAt? }`: it crosses the wire to whoever called the route, so it carries the CONTRACT and nothing else, while everything policy-shaped lives on the record where only the hook and an operator can read it. `DeferError`, `ctx.defer()`, `DeferSignal`, both stores, and the advertised MCP schema drop the fields together. Put what you were carrying there into `meta`, or send it through the notification step that already runs before the deferral.

- [#774](https://github.com/routecraftjs/routecraft/pull/774) [`a224251`](https://github.com/routecraftjs/routecraft/commit/a2242515d1e9329d93225b9bb2fca91a3663671f) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Durable agents: `ctx.defer()` defers the tool loop through the core deferral store, the loop survives restarts and resumes mid-conversation, MCP advertises and carries the acknowledgment, and a cancelled run fails honestly ([#268](https://github.com/routecraftjs/routecraft/issues/268), [#269](https://github.com/routecraftjs/routecraft/issues/269), [#552](https://github.com/routecraftjs/routecraft/issues/552), [#581](https://github.com/routecraftjs/routecraft/issues/581)).

  **`ctx.defer({ schema?, ttl?, meta? })` on `FnHandlerContext`.** A handler that cannot answer now returns the sentinel; the runtime flushes the batch's in-flight siblings (their real results persist), stops the loop, and defers the exchange with `stepState = { agentId, messages, deferredToolCallId, turnsUsed, usage? }`. Execution one replies with the core `Deferred` value; there is no agent-specific result type, which is what makes nested escalation work. `ctx.deferralId` and `ctx.deferral` (`{ id, token }`) are populated before the handler runs so an approval request can carry a working resume link. `DeferError` stays honoured as the throw-form escape hatch and now carries `schema` / `ttl` / `meta`; its JSDoc names the footgun (a handler's own `try/catch` swallows a thrown deferral, which the sentinel cannot reproduce). Either form defers with no declared contract when `schema` is omitted.

  **Rehydration.** A resume re-enters the agent step with the payload swapped into the deferred call's tool result; the system prompt, blocks, and tools are re-resolved live (only resolved strings ever persist, and `lifetime: "context"` blocks stay in the running context). The `maxTurns` budget and the accumulated token spend survive the deferral, so a cancelled resumed run reports the whole run's cost; a run resuming with the budget exhausted takes the ordinary max-turns path. Two defer signals in one batch produce exactly one deferral: the first in the model's own emission order wins and the loser becomes a retryable tool error the resumed model sees.

  **Refusals.** `ctx.defer()` outside an agent dispatch on a route-bound exchange refuses with the new `AI1006` at the call, writing nothing. Rehydration state the agent cannot re-enter (malformed `stepState`, a route rebound to a different agent, a thread missing the deferred call) fails with the new `AI1007`. An unconfigured context fails the deferral with `RC5052` naming the one config line.

  **MCP carries Deferred ([#581](https://github.com/routecraftjs/routecraft/issues/581)).** A tool whose route can defer (a static `.defer()`, or an agent step, whose tools MAY defer) and declares `.output()` advertises `outputSchema` as the derived `oneOf: [Output, Deferred]`; the author declares only the output arm. The acknowledgment rides `structuredContent` on an ordinary `isError: false` result, and the deferral emits the new `plugin:mcp:tool:deferred` `{ tool, deferralId }` instead of `completed`: a deferred run reported as finished is a false receipt. `McpTool.outputSchema`'s root type loosens to admit the `oneOf` root.

  **Cooperative cancellation ([#552](https://github.com/routecraftjs/routecraft/issues/552)).** The dispatch signal now merges the route's signal with the step's, so a route-scope `.timeout()` reaches the model call instead of letting an abandoned run finish the turn and discard it; the signal is checked between turns and reaches `Direct(...)` tool dispatch, which refuses to start after an abort and unwinds promptly mid-flight (the downstream route finishes under its own lifecycle). A cancelled run fails with the new `AI1005`, whose `cause` is the exported `AgentCancellationCause` carrying typed `turnsUsed` and `usage` fields (cache tokens included) instead of returning a partial `AgentResult` that reads like success. Parent-cancels-sub-agents is specced (skipped test) and lands with [#226](https://github.com/routecraftjs/routecraft/issues/226). The `AI1xxx` range's charter widens to "agent blocks, configuration, and runtime".

  **Breaking.** `FnHandlerContext.checkpointId` is renamed `deferralId` (the v0 rename [#417](https://github.com/routecraftjs/routecraft/issues/417) recorded; it was a stub nothing populated). `FnHandlerContext` gains a required `defer` member, so hand-built handler contexts must provide one; `makeFnHandlerContext` and `testFn` both do, and `@routecraft/testing`'s `TestFnHandlerContext` now includes a structural `defer` that returns the sentinel shape for assertions without deferring anything.

- [#667](https://github.com/routecraftjs/routecraft/pull/667) [`67189a4`](https://github.com/routecraftjs/routecraft/commit/67189a4036ec9462110b138996c517d89eb80262) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Every authored time option now takes `Duration` (`number | "5m"`), and the `Ms` suffix is gone from all of them.

  The framework had two conventions and they had drifted into a contradiction: `.cache({ ttl })` took raw milliseconds while `.defer({ ttl })` took `Duration`, so the same property name meant two different types on two operations. One option used `Duration` and roughly two dozen used raw milliseconds.

  The rule is now one line: **input options a user writes take `Duration`; values the framework reports stay millisecond numbers.** `Duration` is a superset of `number`, so widening breaks nothing on its own; the break is the rename, because a name ending in `Ms` that accepts `"5m"` lies.

  Reported values are deliberately unchanged: `durationMs` on events, `ageMs` on ops responses, `backoffMs` on `route:retry:attempt`, and every other emitted millisecond stays exactly as it was. Those are machine-readable data, not authored configuration. Internal resolved shapes (`ResolvedTimeoutOptions.timeoutMs`, `refillPerMs`, `DeferralRuntime.defaultTtlMs`) are computed values and stay too.

  ## Migration

  | Surface               | Old                                     | New                                                                 |
  | --------------------- | --------------------------------------- | ------------------------------------------------------------------- |
  | `timer()`             | `intervalMs`                            | `interval`                                                          |
  | `timer()`             | `delayMs`                               | `delay`                                                             |
  | `timer()`             | `jitterMs`                              | `maxJitter`                                                         |
  | `cron()`              | `jitterMs`                              | `maxJitter`                                                         |
  | `http()`              | `timeoutMs`                             | `timeout`                                                           |
  | `mail()`              | `pollIntervalMs`                        | `pollInterval`                                                      |
  | `mail({ reconnect })` | `baseDelayMs`                           | `baseDelay`                                                         |
  | `mail({ reconnect })` | `maxDelayMs`                            | `maxDelay`                                                          |
  | `.timeout()`          | `.timeout(timeoutMs: number)`           | `.timeout(duration: Duration)`                                      |
  | `.delay()`            | `.delay(delayMs: number)`               | `.delay(duration: Duration)`                                        |
  | `.retry()`            | `backoffMs`                             | `backoff`                                                           |
  | `.retry()`            | `maxBackoffMs`                          | `maxBackoff`                                                        |
  | `.circuitBreaker()`   | `windowMs`                              | `window`                                                            |
  | `.circuitBreaker()`   | `cooldownMs`                            | `cooldown`                                                          |
  | `.debounce()`         | `waitMs`                                | `wait`                                                              |
  | `.debounce()`         | `maxWaitMs`                             | `maxWait`                                                           |
  | `.batch()`            | `flushIntervalMs`                       | `flushInterval`                                                     |
  | `.sample()`           | `intervalMs`                            | `interval`                                                          |
  | `.cache()`            | `ttl: number`                           | `ttl: Duration` (name unchanged)                                    |
  | `.dedupe()`           | `ttl: number`                           | `ttl: Duration` (name unchanged)                                    |
  | `defineConfig`        | `shutdown.timeoutMs`                    | `shutdown.timeout`                                                  |
  | `defineConfig`        | `servers.<name>.shutdownGraceMs`        | `servers.<name>.shutdownGrace`                                      |
  | `defineConfig`        | `telemetry.sqlite.eventFlushIntervalMs` | `telemetry.sqlite.eventFlushInterval`                               |
  | `defineIndicator`     | `maxAgeMs`                              | `maxAge`                                                            |
  | `mcpPlugin`           | `restartDelayMs`                        | `restartDelay`                                                      |
  | `mcpPlugin`           | `toolRefreshIntervalMs`                 | `toolRefreshInterval`                                               |
  | `@routecraft/testing` | `routesReadyTimeoutMs`                  | `routesReadyTimeout`                                                |
  | `@routecraft/testing` | `delayBeforeDrainMs`                    | `delayBeforeDrain`                                                  |
  | `.throttle()`         | `per: ThrottleTimeUnit`                 | `per: ThrottleTimeUnit \| Duration` (widened, unit words unchanged) |

  Existing numeric values keep working under every new name, so the migration is a rename and nothing else:

  ```ts
  // before
  .from(timer({ intervalMs: 60_000 }))
  .retry({ maxAttempts: 3, backoffMs: 1000, maxBackoffMs: 10_000 })

  // after, unchanged behaviour
  .from(timer({ interval: 60_000 }))
  .retry({ maxAttempts: 3, backoff: 1000, maxBackoff: 10_000 })

  // or, now that the unit can be said out loud
  .from(timer({ interval: '1m' }))
  .retry({ maxAttempts: 3, backoff: '1s', maxBackoff: '10s' })
  ```

  `jitter` becomes `maxJitter` on `timer()` and `cron()` rather than the bare `jitter` a straight desuffixing would give. Two reasons. It is genuinely a maximum: each delay is drawn uniformly from `[0, maxJitter)`, matching the `maxBackoff` / `maxWait` / `maxDelay` prefix already in the DSL. And `.retry({ jitter })` is a _fraction_ in `[0, 1]`, not a duration, so a bare `jitter` would have meant two different types on two operations, which is exactly the `ttl` defect this change exists to close. `.retry({ jitter })` is deliberately untouched: a fraction is the right model where the backoff it perturbs varies per attempt.

  `.throttle({ per })` now also accepts a `Duration`, so a window no unit word names (`per: "90s"`) is expressible. The unit words keep their exact meaning. **A bare number is milliseconds**, as everywhere else a `Duration` is accepted: `per: 60` is a 60ms window, not a minute. Write `per: "60s"` or `per: "minute"`.

  Two supporting changes come with it. `assertDurationMs` is folded into `parseDuration`, which grows an optional `min` floor (`0` for waits, `1` for deadlines), so one guard now owns the whole grammar instead of two that could drift. `Duration` and `parseDuration` move from `deferral/` to `shared/` internally; both are still exported from the package root, so nothing changes for consumers.

  The `craft start --timeout` flag now also accepts a duration string (`--timeout 30s`); a bare number is still milliseconds.

- [#573](https://github.com/routecraftjs/routecraft/pull/573) [`8f01cf8`](https://github.com/routecraftjs/routecraft/commit/8f01cf8802e17217eb045116ed248fc22a3d09e5) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `forward()` now carries the caller's identity and trace ([#567](https://github.com/routecraftjs/routecraft/issues/567)).

  `Route.buildForward()` built the forwarded exchange with no headers, so a forwarded call arrived anonymous and separately traced. A target declaring `.authorize()` refused it with `RC5012`; a target without one ran with no authority at all. The forwarded call also got a fresh correlation id, breaking the audit chain at the forward boundary.

  This affected every caller of `forward()`: route-scope and step-scope `.error()` handlers, `circuitBreaker` fallbacks, and `BlockClient.forward` in `@routecraft/ai`, which is the documented way to back an agent block with a route. A memory or knowledge block resolved that way was either refused by its target or served identically to every caller regardless of who asked.

  A `direct()` destination never had the bug because it hands the target its live exchange, headers and all. Forward builds a fresh envelope, so it has to pass the caller's headers explicitly. It now does, which brings the two in-process paths to parity.

  Headers travel by reference rather than as a copy. Both authenticity brands (`markAuthentic`, `markRestored`) are identity-keyed `WeakSet` membership, so any copy silently drops them: a copied restored principal would fail `authorize()` with `RC5023` ("self-asserted") instead of the correct `RC5043` ("restored, not verified live"), and re-branding one to compensate would launder an unverified identity into a trusted one. Propagation is unconditional and cannot escalate: it is the same frozen authority the calling route was already running under.

  `Route.getForward()` now takes the calling exchange as a required argument. It is `@internal`, and required rather than optional so a new call site cannot silently reintroduce the anonymous forward.

  **Engine-owned headers are re-established at every route ingress.** `buildExchange` is the single ingress constructor, so it now mints a fresh `routecraft.id` rather than letting one be inherited. An inherited exchange id collides in every store keyed by it: telemetry spans (`${exchangeId}:${contextId}`), the `exchanges` and `exchange_snapshots` tables, and deferral ids (`${exchangeId}~${sequence}`). The correlation id, not the exchange id, is what links a hop. This corrects the pre-existing `direct()` behaviour too, where the target route previously ran under the caller's exchange id.

  **Split hierarchy no longer crosses a route boundary.** `buildExchange` now drops `routecraft.split_hierarchy` at route ingress. A split group can only join within the executor run that created it, so a hierarchy arriving from another route was unjoinable by construction, and actively harmful: `.aggregate()` looks the trailing group id up in the context-wide split-parent store, so it would find the _caller's_ parent exchange and delete that entry on completion, corrupting an aggregation still in flight on the calling route. This also closes the same latent hazard on the pre-existing `direct()` path.

  Two consequences worth knowing. A target route with a strict `.input({ headers })` schema now sees the caller's headers and may reject a forward that previously passed. And forwarding a principal whose `expiresAt` has passed now surfaces the expiry error rather than `RC5012`, which is the correct failure but a different one.

- [#670](https://github.com/routecraftjs/routecraft/pull/670) [`d738d05`](https://github.com/routecraftjs/routecraft/commit/d738d05b946292bb4ebb78984507877f8ed3d259) Thanks [@(ex)](<https://github.com/(ex)>)! - Server-Sent Events and streaming responses on the http source ([#388](https://github.com/routecraftjs/routecraft/issues/388)).

  A route can now answer with a stream. The dispatcher rejected one with `RC5018` and the comment "SSE deferred"; that gate is gone and the two body shapes it refused have become two rows in the response-convention table.

  ## Framing

  An `AsyncIterable` body answers `text/event-stream; charset=utf-8` with `Cache-Control: no-cache`, one SSE frame per yielded value. An object carrying a `data` property is an event descriptor, so `event`, `id` and `retry` are read from it; any other value becomes `data: <JSON>`. Strings and `Uint8Array`s pass through as raw bytes, which is the escape hatch for a hand-built frame, an SSE comment, or a different line format entirely.

  A `ReadableStream` body passes through unframed as `application/octet-stream`, with the caller owning every header. Framing follows the body type rather than the content type, so a route that overrides the content type to `application/x-ndjson` yields strings and writes its own newlines.

  ```ts
  craft()
    .id("order-events")
    .from(http({ path: "/orders/:id/events", method: "GET" }))
    .transform(async function* (_, ex) {
      for await (const update of watchOrder(
        ex.headers["routecraft.http.params"].id,
      )) {
        yield { event: "update", id: update.sequence, data: update };
      }
    })
    .to(noop());
  ```

  There is no `sse()` adapter, and there will not be one. SSE is an HTTP response, not a protocol: no upgrade, the same request/response shape, one exchange per request with the pre-from chain applying once at entry. WebSocket is genuinely different and gets its own adapter.

  ## Lifecycle

  A client that disconnects cancels the route's iterator, visible as a `return()` into a generator's `finally` or a `for await` exiting. `plugin:http:request:completed` is held back until the stream closes, so `durationMs` spans request receipt to stream end. Open streams end when the context begins stopping rather than being waited out by the listener's grace window, and a streaming request claims a per-request idle-timeout exemption so a quiet stream is not reaped.

  **Resilience operations apply up to the first byte, and no further.** Once the status line is sent the response cannot be replayed: `retry()` cannot re-run a half-delivered stream, and `timeout()` bounds time to first byte rather than the life of the stream.

  Every event stream opens with a `: open` comment. Neither runtime puts the status line on the wire before the body's first chunk, so without it a stream that starts quiet leaves the client's `fetch` unresolved and an `EventSource` without its `open`.

  `Last-Event-ID` arrives on the exchange like any other request header. Replay is the route's own business, since only the route knows what its ids mean.

  ## Streaming an agent

  `agent({ stream: true })` produces the token deltas instead of the consolidated `AgentResult`, so a route serving a model's reply over SSE is one declarative step:

  ```ts
  craft()
    .id("chat-stream")
    .input({ body: ChatInput })
    .from(http({ path: "/chat/stream", method: "POST" }))
    .to(
      agent({
        system: aria,
   => (ex.body as z.infer<typeof ChatInput>).message,
        stream: true,
      }),
    );
  ```

  The queue and the abort that closes it live inside the adapter beside `onDelta`, and abandoning the stream aborts the run, so a client that disconnects mid-answer stops the model. Only the `stream: true` call site widens its declared output; every other agent route still says `AgentResult`. Setting `stream` alongside `onDelta` is refused at construction, since they are the pull and push spellings of one thing.

  ## The ops event tail

  `GET /ops/events` tails the context event bus as SSE, gated by a new `events` tier (`ops:events` is the documented scope name). Its own tier rather than a corner of introspection: a route listing describes an app's shape, while the tail carries what it is doing right now. A bounded buffer keeps a slow reader from growing memory without bound, and a dropped-count frame says so rather than leaving a silent gap.

  ## Bounds on a streaming listener

  A streaming response is exempt from the idle reaper, which was the only limit
  on how long a connection could stay open, so two options on a server
  definition put a ceiling back. `idleTimeout` (a `Duration`, default `"255s"`)
  sets the reap window for ordinary connections and is refused above Bun's 255s
  ceiling rather than clamped, because a config honoured on Node and capped on
  Bun means two different things depending on where it runs.
  `maxStreamingRequests` (default `500`) caps the streams one listener carries
  and answers `503` with `Retry-After` past it. A backstop below the
  file-descriptor cliff, the same kind of number as `maxBodySize`'s 10 MB, and
  a complement to `.concurrency({ max, mode: "reject" })` rather than a
  replacement: the route operation shapes one endpoint, the listener cap catches
  the routes that never thought about it. It counts requests that claim a slot,
  so a surface declaring itself long-lived for every request (today, the MCP
  mount) is not counted and the cap is not a total.

  A stream admitted on an expiring credential now closes at expiry, through the
  same `isPrincipalExpired` boundary the rest of the framework checks. No 401 is
  attempted, because one cannot follow a `200` already on the wire; an
  `EventSource` reconnects by specification and meets ordinary admission. A
  browser client authenticates through `apiKey({ in: "query" })`, documented
  with the caveat that query strings reach access logs and browser history.

  ## Notes

  `RC5018` keeps its meaning for request-side refusals (413 and 400); only the streaming-response arm is gone. `HttpMountContext` gains `claimStreamingSlot()`, which exempts a request from the reaper and counts it against the cap in one decision, returning a release or refusing. `plugin:http:request:completed` gains an optional `error`, so a stream that breaks after its status line is sent stops being counted as a `200`. The cycle-safe JSON the telemetry sink kept private moved to a shared module and now identifies framework objects by their brand rather than by key names, matching how `logger.ts` already discriminates them. `anySignal` is exported for composing cancellation scopes, replacing six hand-rolled variants that had drifted on the empty case.

- [#679](https://github.com/routecraftjs/routecraft/pull/679) [`3b48ba5`](https://github.com/routecraftjs/routecraft/commit/3b48ba52bfe8bc91cf77de8023e080e534b5eca2) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Http surfaces become discoverable protected resources, and the CLI reads the challenge ([#669](https://github.com/routecraftjs/routecraft/issues/669)).

  Routecraft verifies; issuers issue. This release makes a refused caller able to find out who issues, on every http surface rather than only MCP.

  ## Server
  - The RFC 9728 protected-resource metadata builder and the CORS policy engine move from `@routecraft/ai` into core (`buildProtectedResourceMetadata`, `HttpCorsOptions`, exported from the package root). MCP consumes the shared implementation with unchanged behaviour on its own claimed paths; `McpCorsOptions` and `McpCorsOriginResolver` remain as aliases.
  - Every http server serves `/.well-known/oauth-protected-resource`, with RFC 9728 path-suffixed documents mirroring any path no mount claims exactly. Documents are sourced from the owning mount's effective validator (issuer from `jwt()` / `jwks()`) and declared scopes; the ops mount declares its scope-gated tier values as `scopes_supported`. A bare `{ validator }` with no issuer yields an honest minimal document.
  - Every bearer 401 (shared middleware, the synthesized missing-credential response on http and ops) carries a `resource_metadata` hint in its `WWW-Authenticate` challenge; the ops `insufficient_scope` 403 carries it alongside the `scope` it already named.

  ## CLI
  - `craft exec` and `craft ops` parse `WWW-Authenticate` on a refusal, follow the `resource_metadata` hint (best effort, 5s timeout), and extend the refusal with which scope is required, who issues acceptable tokens, and how to supply a credential (`--token`, `CRAFT_TOKEN`, settings file).
  - `.routecraft/settings.yml` is accepted beside `settings.yaml`, resolved independently per location; a location carrying both spellings refuses with both paths named.

  ## Docs

  The credential ladder as recipes on securing-capabilities and the ops reference: no auth, a static key compared with `timingSafeStringEqual`, a self-signed JWT via `jwt({ secret })`, and a real IdP via `jwks()`. The static-key recipe is compiled and run verbatim by the test suite.

- [#679](https://github.com/routecraftjs/routecraft/pull/679) [`3b48ba5`](https://github.com/routecraftjs/routecraft/commit/3b48ba52bfe8bc91cf77de8023e080e534b5eca2) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `direct({ internal: true })`: a trusting subroutine can close its external doors ([#677](https://github.com/routecraftjs/routecraft/issues/677)).

  An internal direct source keeps its in-process endpoint, so `direct("id")` enrichers and `forward()` compose against it unchanged, and skips the capability registry: the route is not dispatchable through the ops management API (the listing shows `dispatchable: false`) and not resolvable as an agent `directTool`.

  Both external doors refuse by name. Ops dispatch keeps `RC5060` but says the route is declared internal instead of advising a direct source the route already has, and a `directTool` naming an internal route fails `context.start()` with the boundary-route guidance: expose a route carrying `.input()`, `.description()` and `.authorize()`, and point the tool at that.

  The default is unchanged: `direct()` routes stay dispatchable, and the option is additive.

- [#685](https://github.com/routecraftjs/routecraft/pull/685) [`604a92f`](https://github.com/routecraftjs/routecraft/commit/604a92f1f5acd343a129d92fe5842428fa04a28d) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `llm()` and `agent()` can ask for a reasoning effort, and reach a provider
  directly.

  Reasoning effort is the main cost and latency dial on a current model and it is
  per call, not per deployment: a narrow classifier and a hard agent turn want
  opposite settings against the same model id. Nothing in `LlmOptions` reached it,
  and there was no passthrough to reach it with either.

  Two shapes ship together. `reasoning: "none" | "low" | "medium" | "high"` is the
  portable one, mapped to each provider's own control (`reasoningEffort` on
  OpenAI, `effort` and `thinking` on Anthropic, `thinkingConfig.thinkingLevel` on
  Gemini, `reasoning.effort` on OpenRouter, `think` on Ollama). A level a provider
  cannot express maps to the nearest one it supports rather than throwing, since
  an option that refuses on some providers is not portable; the mapping table is
  documented, including where it is lossy, and Gemini's inability to turn thinking
  off is stated rather than implied.

  `providerOptions` is the labelled escape hatch, forwarded to the SDK verbatim
  for what the normalised form cannot say (Anthropic's thinking token budget,
  Gemini's `thinkingBudget`). The two merge per provider namespace and per setting
  within it, and the authored value wins for the settings it names.

  `AgentOptions` gains the same sampling block as `LlmOptions` (`temperature`,
  `maxTokens`, `topP`, both penalties, `reasoning`, `providerOptions`), and
  `agentPlugin({ defaultOptions })` can set it for every agent in a context. The
  agent had no sampling surface at all: its model call was built from two
  constants, so an agent could not ask for a different temperature either. The
  defaults are the values it hardcoded, so an agent that declares none behaves
  exactly as before.

  Both paths from an authored option to the provider call used to copy the
  sampling block field by field, which is why an option could typecheck and reach
  nothing. They now carry the whole block, and the list of keys they walk is
  exhaustive by construction: adding an option to the block without listing it
  fails to compile.

  Also fixed while building the agent path: a second `agentPlugin` install's
  `defaultOptions` silently dropped every field except `model`, `tools` and
  `blocks`, so a `maxTurns` or `principal` set by a later install never applied.
  Every single-valued default now either applies or throws on conflict, which is
  what the function already documented.

- [#700](https://github.com/routecraftjs/routecraft/pull/700) [`a97f6b2`](https://github.com/routecraftjs/routecraft/commit/a97f6b260f6143c2139b15a596c2074920403a14) Thanks [@(ex)](<https://github.com/(ex)>)! - `agent()` and `llm()` accept content parts in the user prompt ([#697](https://github.com/routecraftjs/routecraft/issues/697)).

  A user prompt can now be an array of typed parts instead of a string, so a route that receives a voice note hands the audio to the model rather than transcribing it first and prompting with the text. The same holds for an image on a mail or a PDF pulled from a drive.

  ```ts
  .to(agent({
    system: 'answer the caller',
   => [
      { type: 'file', data: ex.body.audio, mediaType: 'audio/ogg' },
      { type: 'text', text: 'Answer the question in the recording.' },
    ],
  }))
  ```

  **The parts are the SDK's own vocabulary**, deliberately: `text`, `file` and `image` mirror the Vercel AI SDK's `TextPart`, `FilePart` and `ImagePart`, so one mapping serves every provider the SDK supports instead of one translation per provider. A type-level test pins `LlmPromptPart[]` as assignable to the SDK's `UserContent`, so a shape change in a future SDK release fails our compile rather than a user's dispatch.

  **Nothing is pre-validated per provider.** A provider that cannot read a part fails through its own error. The llm reference page carries the current support list and the caveat that it is per model as well as per provider.

  **`system` stays string-only.** No provider takes content parts there.

  **A string prompt behaves exactly as before.** `user` as a string, a callback returning a string, and an omitted `user` all resolve as they always have; an empty parts array is treated as an empty prompt, matching what an empty string already does. Note that the two destinations already differed on an empty prompt and still do: `llm()` falls back to the body, `agent()` sends it as given. The reference page now says so, because a callback that maps attachments to parts returns an empty array on an exchange carrying none.

  Two limits worth knowing, both documented on the reference page. A part carrying a URL is downloaded by the SDK from your process unless the provider declares it can fetch the URL itself. And a deferral boundary carries JSON data only, so an agent that defers refuses a `Uint8Array` or a `URL` instance in a part at deferral time, naming the exact part: on a route that can defer, pass a base64 string, or the URL as a plain string, which the SDK still reads as a URL.

  `AgentUserPromptSource` now aliases the widened `LlmUserPromptSource`; `LlmPromptSource` is unchanged and still types `system`.

- [#576](https://github.com/routecraftjs/routecraft/pull/576) [`fbf9bfc`](https://github.com/routecraftjs/routecraft/commit/fbf9bfc56507eb492ce4ebf5aaac3ac5715b8c02) Thanks [@ex0b1t](https://github.com/ex0b1t)! - **Behaviour change.** An MCP tool whose route drops the exchange now returns an error result instead of the caller's own request ([#214](https://github.com/routecraftjs/routecraft/issues/214)).

  A dropped exchange (a `.filter()` rejecting, a `.choice()` matching no branch, an error handler returning `recovery.drop()`) resolves with the body it came in with. The MCP server was publishing that as the tool's result, `structuredContent` included, so a client received its own arguments back and could not tell them from an answer the tool had computed. `CraftClient.sendDirect` and the route-scope `forward` have always raised `RC5031` for exactly this case; MCP was the one request/reply surface still echoing.

  Such a call now comes back as `isError: true` with a message saying the tool declined the request, under the new error code `AI2002`, and never carries the request body back. This applies to every MCP tool, whether or not its route declares `.output()`, because an echoed request is not a result under any schema.

  A decline is not counted as a failure. It emits the new `plugin:mcp:tool:declined` event and logs at warn, leaving `plugin:mcp:tool:failed` and error-level logs to mean what they did before. A tool whose route filters declines as a matter of course, and an error-rate alert should not fire on ordinary traffic.

  If a route reaches a drop on a path where the caller should receive a value, give it a branch that produces one (an empty list, an explicit not-found shape) or recover with a body in `.error()`. A drop that is genuinely the right answer now says so honestly instead of fabricating a result.

  Core exports `isDropped(exchange)` so request/reply source adapters outside core can tell "the route declined" apart from "the route produced this", which is not otherwise reachable: the flag lives on the exchange's internals.

- [#734](https://github.com/routecraftjs/routecraft/pull/734) [`3247802`](https://github.com/routecraftjs/routecraft/commit/32478024f783e2926bc41f6f9de2123dda7e75e4) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The default MCP server icons ([#733](https://github.com/routecraftjs/routecraft/issues/733)) offer a 96x96 PNG alongside the SVG for each theme, and every entry declares `sizes`. A client that renders icons must support PNG and only ought to support SVG, and may refuse SVG deliberately because SVG can carry script, so the previous SVG-only default was one a conforming client could ignore and render no Routecraft mark at all. Inheritance is unchanged: a tool takes the server icons unless it sets its own, and `icons: []` still opts out. Because every inheriting tool carries the set, the default grows from 772 B to 3840 B, and a 28-tool server's `tools/list` from 21.9 KB to 108.8 KB of icon bytes; `icons: []` remains the way out.

  `McpIcon.sizes` is now `readonly string[]`. Supplying icons is unaffected, since a mutable array still satisfies a readonly one, but code that reads `sizes` back off a tool and mutates it in place no longer compiles. That is deliberate: the defaults are frozen and shared by every server and tool in the process, so such a mutation used to typecheck and then throw at runtime.

- [#576](https://github.com/routecraftjs/routecraft/pull/576) [`fbf9bfc`](https://github.com/routecraftjs/routecraft/commit/fbf9bfc56507eb492ce4ebf5aaac3ac5715b8c02) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Enforce the `outputSchema` an MCP tool advertises ([#214](https://github.com/routecraftjs/routecraft/issues/214)).

  A route exposed with `.from(mcp())` that declares `.output({ body })` has that schema advertised as the tool's `outputSchema` in `tools/list`, and spec-compliant clients parse the result's `structuredContent` against it. The MCP server now checks the body it is about to publish and refuses one the schema rejects: the call returns `isError: true` carrying the failing fields (new error code `AI2001`) instead of a result that contradicts what the server promised.

  The route pipeline already validated the exchanges it completes, and keeps reporting those violations as `RC5002`. What this adds is a check at the surface that made the promise, for results that reached it without passing through that validation: a tool registered directly in `MCP_LOCAL_TOOL_REGISTRY` today, and a deferral once [#550](https://github.com/routecraftjs/routecraft/issues/550) lands.

  A body the route already validated is deliberately not re-checked. Output validation replaces the body with the schema's output value, so re-running the schema would reject what it had just produced: a route declaring `.output({ at: z.string().transform((s) => new Date(s)) })` would fail every call with "expected string, received Date". Core records which schema accepted the body and exposes it as `wasOutputValidated(exchange, schema)`, beside `isDropped`, compared by identity so an exchange validated against one contract does not count as validated against another. Any request/reply adapter enforcing the same schema at its own boundary can avoid the same trap.

  Tools whose route declares no `.output()` advertise no schema and are unchanged.

  The advertised contract now has one owner: `advertisedOutputArms(entry)` is what `tools/list` publishes and what enforcement accepts, so the two cannot drift.

  A run that defers at a `.defer()` answers with the framework's `Deferred` acknowledgment rather than the route's declared output, and the pipeline skips output validation for it. Enforcement accepts it (via `isDeferred`), so a deferring MCP tool answers with its acknowledgment instead of a validation error. Advertising that second arm as `oneOf: [Output, Deferred]` in `tools/list` is still open: it needs a schema for the acknowledgment and a signal that a route can defer, neither of which core exposes yet. Until then a strict client that validates `structuredContent` against the advertised schema will reject a deferral response, exactly as it did before this change.

  Core also exports `validateAgainst(schema, value)`, the Standard Schema helper the pipeline validates with, typed to the schema's output and returning the raw `issues` alongside the formatted message, for adapter authors who need a validation failure as data to hand back over the wire rather than as a thrown error.

- [#656](https://github.com/routecraftjs/routecraft/pull/656) [`f20bbbc`](https://github.com/routecraftjs/routecraft/commit/f20bbbcc87034f03d4db408a39a618a60fa688f4) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Publish `structuredContent` from the advertised schema, not the body's runtime shape ([#574](https://github.com/routecraftjs/routecraft/issues/574)).

  A route exposed with `.from(mcp())` that declares a non-object output was broken against a spec-compliant client on every call:

  ```ts
  craft().id("get-price").output({ body: z.string() }).from(mcp());
  ```

  `tools/call` attached `structuredContent` only when the published body happened to be a plain non-array object, so a string or array body skipped it while the tool still advertised an output schema. The installed `@modelcontextprotocol/client` throws on exactly that pair: _has an output schema but did not return structured content_.

  **Wire-visible change: primitive and array output tools now return `structuredContent` where they previously returned text only.** On the 2025 protocol era it arrives in the SEP-2106 envelope, `{"result": "42.50"}`, matching the `{type:"object", properties:{result:...}}` advertisement the same era already projected that tool's `outputSchema` into. On the 2026 era the value is carried directly, unwrapped, as that era's wire shape allows. A client reading only the `content` text block sees no change, and a tool declaring an object output is byte-identical to before.

  **A deferrable tool is repaired, not merely improved.** A route that can `.defer()` advertises a `oneOf` root, which the 2025 era wrapped on the advertisement side while the acknowledgment went out bare. The acknowledgment additionally carries an enumerable symbol brand, which that era's `z.record(z.string(), ...)` wire schema rejects when it sits at the top of `structuredContent`. The two together meant every deferral over MCP answered with JSON-RPC `-32602` rather than an acknowledgment. Both are resolved by publishing the envelope the advertisement already promised.

  The decision now comes from the advertised schema rather than the value in hand. The result is projected through the SDK's `Server.projectCallToolResult`, which is the seam the SDK exposes for low-level `setRequestHandler("tools/call")` authors, so the era's envelope rule is applied in one place for both the advertisement and the reply instead of being re-derived here. The projection covers proxied tools on the same path.

  Wrapping stays a wire concern. `enforceAdvertisedOutput` still validates the route's declared schema unwrapped, and an author who wrote `.output({ body: z.string() })` never writes or sees `{ result: ... }`: the envelope is applied after the route's contract is satisfied and never reaches the body the pipeline carries.

- [#631](https://github.com/routecraftjs/routecraft/pull/631) [`443b160`](https://github.com/routecraftjs/routecraft/commit/443b160380cabbea7d880fb3899c8265e5a43bb5) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Unify mount auth across http, mcp and ops, and make the listener a mount property ([#628](https://github.com/routecraftjs/routecraft/issues/628)).

  One vocabulary on every mount:

  - `auth` unset inherits the server validator as a wall when one exists.
  - `auth: <config>` is the mount's own wall, replacing the server's validator.
  - `auth: false` removes the wall and keeps the inherited validator reachable, so a route's `.authorize()` still pulls identity through it. On mcp this replaces "credentials are never inspected": a valid token now attaches a principal to tool calls and an invalid one is treated as absent.

  The registry resolves the rule once into per-mount facts (`HttpMountAuth` on the mount context: `configured` / `own` / `optedOut` / `walled`); `serverAuthConfigured` is removed from `WebIngress` and `HttpMountContext`.

  The ops surface gains `auth`, feeding its `health.details` gate through the mount's effective validator without ever walling the probes. The gate now fails closed with no validator in scope: an explicit `when-authenticated` refuses the boot, and the unwritten default withholds details with a startup warning instead of serving them to every caller.

  `server` becomes a mount property on http: each entry under `mounts` names its own listener (default `"default"`), the plugin's top-level `server` remains only as the single-mount shorthand and is refused alongside `mounts`, and the built-ins describe only routes on their own listener.

  ```ts
  defineConfig({
    servers: { default: { port: 8080 }, internal: { port: 9090 } },
    ops: { auth: { kind: "apiKey", name: "x-ops-key", keys: [opsKey] } },
    mcp: { auth: jwks({ issuer }) },
    http: {
      mounts: {
        api: { path: "/api", auth: { kind: "apiKey", keys: [apiKey] } },
        webhooks: { path: "/webhooks", auth: false },
        admin: { path: "/admin", server: "internal" },
      },
    },
  });
  ```

- [#620](https://github.com/routecraftjs/routecraft/pull/620) [`a18bee7`](https://github.com/routecraftjs/routecraft/commit/a18bee75b821c63bd53041d0e353b59bc476ad29) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Add named HTTP servers and bind-time mount claims so HTTP routes, MCP, health endpoints, and custom plugins can share one listener on distinct paths while retaining isolated-server topology.

  This removes the listener-owned `http.port`, `http.host`, `mcp.port`, and `mcp.host` options. Define the listener once and select it by name:

  ```ts
  // Before
  defineConfig({
    http: { host: "0.0.0.0", port: 8080 },
    plugins: [mcpPlugin({ transport: "http", host: "0.0.0.0", port: 8081 })],
  });

  // After: shared listener, distinct paths
  defineConfig({
    servers: { public: { host: "0.0.0.0", port: 8080 } },
    http: { server: "public" },
    plugins: [mcpPlugin({ transport: "http", server: "public", path: "/mcp" })],
  });
  ```

  Use a separate server name to give any surface a dedicated port. Further
  user-visible changes:

  - Listener lifecycle events move from `plugin:http:server:listening` /
    `plugin:http:server:closed` to `server:listening`, `server:failed`, and
    `server:closed`, each carrying the server name.
  - Bearer `auth:rejected` reasons are now the bounded underscore vocabulary
    shared with MCP (`invalid_token`, `unsupported_scheme`, `infrastructure`,
    `expired`, `insufficient_scope` where applicable), rather than the previous
    HTTP free-text literals.
  - A bearer verification that fails on the server side (JWKS unreachable,
    network error) now answers `500` on the HTTP surface instead of
    `401 invalid token`, so clients keep their cached token during an IdP blip.
  - `mcpPlugin({ transport: "http" })` now requires an explicit HTTPS
    `resource.url` unless `NODE_ENV` is exactly `development` or `test`
    (an unset `NODE_ENV` counts as production and fails closed). Previously an
    omitted `resource.url` silently advertised the bound address.
  - Servers optionally take a server-level `auth` validator inherited by every
    mounted surface (opt out per mount with `auth: false`) and a
    `shutdownGraceMs` bound on graceful drain.
  - The http plugin gains named path-scoped mounts, and the mount now decides
    authentication. `http: { mounts: { api: { path: "/api" }, default: { path:
"/", auth: false } } }` walls `/api` (inheriting the server validator) while
    the catch-all stays public; routes pick a surface with `http({ mount:
"api", path: "/orders" })` (paths are relative to the mount prefix). The
    per-route `http({ auth: "required" | "optional" | "skip" })` option is
    REMOVED: a public route is public because of where it lives, a route that
    needs identity on a public mount declares `.authorize()` (which forces
    verification through the server validator), and there is no route-level way
    to weaken a mount's wall. The former `"optional"` personalisation mode has
    no equivalent.
  - The bearer middleware now enforces principal expiry itself (floored,
    inclusive, fail-closed on non-finite values), so a custom validator that
    returns an already-elapsed `expiresAt` is rejected with `expired` on HTTP
    routes too, not only on MCP.
  - `plugin:mcp:server:listening` is removed. Subscribe to `server:listening`
    on the MCP transport's named server instead; the MCP path is config
    (`mcpPlugin({ path })`).
  - `auth:rejected` / `auth:success` carry a consistent `source` per surface:
    `http` for the default HTTP mount, `http:<name>` for named mounts, `mcp`
    for the MCP transport, on every rejection path including missing
    credentials and webhook signatures.
  - The HTTP bearer missing-credential reason is now `missing_header` (event
    and 401 body), matching MCP and the documented bounded vocabulary;
    api-key keeps `missing api key`.
  - Mount paths are validated as static canonical pathname prefixes: no `?`,
    `#`, `:param` segments, empty segments, backslashes, or percent-encoding,
    and the path must survive URL parsing unchanged (no `.` or `..` segments,
    no spaces or characters the parser rewrites). `mcpPlugin({ path })` is held
    to the same contract and additionally rejects `"/"` (previously a root
    path was silently remapped to `/mcp`); the shared validator is exported as
    `normalizeStaticPathPrefix`.
  - `mcpPlugin`'s HTTP transport no longer waits for its named server to bind
    during the plugin `start()` hook, so plugin registration order relative to
    the servers plugin cannot deadlock startup. A missing or undeclared server
    still fails fast at apply time.
  - Listeners reap idle connections after 255s, and mounts that hold quiet
    long-lived streams (the MCP transport; custom mounts via
    `longLived: true`) exempt their requests per request, so silent streams
    are never cut while idle sockets still get reaped.

- [#667](https://github.com/routecraftjs/routecraft/pull/667) [`67189a4`](https://github.com/routecraftjs/routecraft/commit/67189a4036ec9462110b138996c517d89eb80262) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Stale option names now fail at build instead of being ignored.

  The `Ms` rename and the removals that came with it are only enforced by
  TypeScript, and only on an object literal. A plain-JS caller, an `as any`, or an
  options object assembled elsewhere and spread in gets no check at all, and the
  option is simply dropped: `timer({ intervalMs: 60_000 })` would have silently run
  on the 1000ms default. That is a worse failure than a route that refuses to
  build, and the spread case is not hypothetical, it is how a renamed option
  survived unnoticed across seven call sites in this repo's own test helpers.

  Every authored options surface now rejects two kinds of stale name:

  - Any key ending in `Ms`. Authored time options take a `Duration` and carry no
    unit suffix, so `Ms` on one can only be a pre-0.7 name. The error names the
    replacement.
  - Options removed for their own reasons, listed per surface:
    `timer({ exactTime })`, `timer({ timePattern })`, `timer({ jitter })`,
    `cron({ jitter })` and `retry({ exponential })`, each pointing at what to
    write instead.

  The guard is on `timer()`, `cron()`, `http()`, `mail()` (including the nested
  `reconnect` options), `.retry()`, `.circuitBreaker()`, `.debounce()`,
  `.sample()`, `.batch()`, `defineIndicator()`, `mcpPlugin()`, `testContext()`,
  `t.test()`, and the context's own config (`shutdown`, each `servers.<name>`, and
  `telemetry.sqlite`). Config is checked in the `CraftContext` constructor rather
  than in `defineConfig()`, which is an optional typing helper a config object can
  skip entirely.

  `jitterMs` is pointed at `maxJitter` rather than at the bare desuffixed
  `jitter`, because `retry({ jitter })` is a fraction and sending the reader there
  would be worse than saying nothing.

- [#767](https://github.com/routecraftjs/routecraft/pull/767) [`7d5f9d8`](https://github.com/routecraftjs/routecraft/commit/7d5f9d80da42a8e354dc71fb140a5a1cf7b7bf69) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `remotes`: the dispatchable routes of another instance become direct endpoints here ([#763](https://github.com/routecraftjs/routecraft/issues/763)).

  A local instance names other running instances in `craft.config.ts`, and every dispatchable route they expose through the ops management API is a direct endpoint on the local one. `direct()`, `forward()`, `directTool()`, `Direct(...)` in an agent's tool list, the tool policy, the local `/ops/routes` listing, `craft ops routes` and `craft exec` all see them as routes, with nothing to learn.

  ```ts
  export default defineConfig({
    remotes: {
      default: {
        url: "https://routecraft.example.internal",
        auth: { token: () => process.env.RC_REMOTE_TOKEN },
      },
      lab: {
        url: "https://lab.example.internal",
        auth: { token: () => process.env.RC_LAB_TOKEN },
      },
    },
  });

  // .enrich(direct('hello'))       the default remote's route, advertised bare
  // .enrich(direct('lab:hello'))   any other remote is qualified
  // tools(['Direct(hello)', 'Direct(lab:hello)', 'Remote(lab)'])
  ```

  **Git-style names.** The routes of `default` are advertised bare; every other remote's routes are qualified `name:id`, and `default:id` names the default remote explicitly. Two remotes never collide. A local route with the same id as a default-remote route shadows it: the local one answers, the remote stays reachable as `default:id`, and the shadow is logged as a warning on every refresh that finds it and on every call that resolves to the local route. That overlap is the promotion window, never an error.

  **Credentials are the environment's.** `auth.token` is a string or a function evaluated per request, so a rotated token is picked up without a restart. The identity the remote sees is whatever its own validator mints from the token; this feature makes no call on api keys versus JWTs. A bearer over plain `http:` is refused at configuration unless the address is loopback, the rule the CLI already enforces.

  **Inventory and schemas are the framework's.** `GET /ops/routes?dispatchable=true` and `GET /ops/routes/{id}` at start, on an interval (`refresh`, default `60s`), and forced by a dispatch that meets a 404 for a route the inventory still lists. A remote unreachable at boot registers nothing, logs, and reports its `remote.<name>` health indicator down; its routes appear on the refresh that first reaches it.

  **Outcomes map onto the in-process ones.** Completed is the body; dropped is `RC5031`; deferred is the standard `Deferred` acknowledgment, with resume at the remote's door under its policy; a remote 500 is `RC5064` carrying the remote's code; a 401 or 403 from the door is `RC5063`; an unreachable remote or a timeout is `RC5062`.

  **The listing names the origin.** An imported route shows in the local `/ops/routes` as dispatchable with `sources: ["remote"]` and a `remote` field. The agent tool policy's `direct` rule sees `source.remote`, so a policy can keep an agent local-only. Re-exposure through the local door is intentional: a local instance with an open dispatch tier re-exports every imported route under its own door, exactly as a tool fronting an authenticated REST call does.

  **Agent tools.** `Direct(hello)` keeps its `direct__hello` wire name; `Direct(lab:hello)` and every expansion of `Remote(lab)` become `remote__lab__hello`, one separator per part, because a colon is outside the provider charset. A remote's name is constrained at configuration the way an MCP client's is.

  **The ops client lives in core.** `createOpsHttpClient` is exported from `@routecraft/routecraft` and `packages/cli` imports it; `craft exec`, `craft ops` and the refusal-hint behaviour are unchanged. A plugin can also contribute a health indicator without the app listing it (`contributeOpsIndicator`), which is how a remote reports.

- [#659](https://github.com/routecraftjs/routecraft/pull/659) [`cfd9d6e`](https://github.com/routecraftjs/routecraft/commit/cfd9d6e400b0f34c4e97acf8ba4f968288b826ae) Thanks [@ex0b1t](https://github.com/ex0b1t)! - **Breaking: `currentTime()` and `randomUuid()` are removed from `@routecraft/ai` ([#596](https://github.com/routecraftjs/routecraft/issues/596)).**

  Both were fn factories you assigned a tool name in `agentPlugin({ functions })`. Both are gone, with no deprecation cycle: the whole v0 API is unstable, so breaking changes land directly and get declared loudly rather than aged out.

  They fail the test every shipped export has to pass. Registering `CurrentTime: currentTime()` costs exactly the same declaration lines as writing the handler inline, so the export saved an import and cost the framework a public symbol to maintain, version and document forever. A clock is three lines of JavaScript. It should be yours, not ours.

  **What to write instead.** Declare the fn inline in the same `functions:` block, under the same tool name, and every `tools([...])` reference keeps working unchanged:

  ```ts
  CurrentTime: {
    description: "Current date and time in ISO 8601.",
    input: z.object({}),
    handler: () => new Date().toISOString(),
  },
  ```

  The `randomUuid()` replacement is the same shape with `handler: () => crypto.randomUUID()`.

  Add `tags: ["read-only", "idempotent"]` (`["read-only"]` for the UUID fn) if you select tools by tag in a `tools((catalog) => ...)` builder, since the removed factories set those tags for you.

  **Known external consumer:** eywa registers both today. The migration is the three-line swap above, once per fn, with no change to the agents that reference them.

  `directTool(routeId, overrides?)` is unaffected and is now the only fn builder the framework ships.

- [#699](https://github.com/routecraftjs/routecraft/pull/699) [`3f64e8c`](https://github.com/routecraftjs/routecraft/commit/3f64e8c71452b0b4357a920ab2f4073d15e1f9f0) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Scaffolding from a repository keeps the files it copies, and deferred agent threads can be rewritten in place.

  **The scaffolder no longer loses files ([#653](https://github.com/routecraftjs/routecraft/issues/653)).** A built-in example copied with `force: false` and no `errorOnExist`, so an example file landing where the base template already wrote one vanished with nothing in the output to say so. The collisions are now walked before the copy and named afterwards.

  **A URL example's `package.json` is merged, not overwritten.** It used to replace the base manifest outright, which threw away the project name the user had just typed and the package manager they picked, and meant `mergeExampleDeps` never ran on that path at all. The template still wins on everything it declares; `name` and `packageManager` stay with the scaffold, and the three dependency maps plus `scripts` merge key by key.

  **A `/tree/<branch>` URL no longer needs a subpath.** The pattern demanded one, so a whole repository at a named branch was unexpressible and a template repository could not scaffold from the branch under test in its own CI. The parser is now `parseGitHubExampleUrl`, exported and tested on its own. A branch is still one path segment: `feature/my-branch` parses as branch `feature` with subpath `my-branch`, because nothing in the URL says which slash is the boundary, and the JSDoc now says so instead of claiming multi-segment support the pattern never had.

  **The copy filter matches path segments.** It matched substrings, so `.gitignore` and every file under `.github/` were dropped along with the `.git` directory they were never aimed at, and a capability folder named `pnpm-lock.yaml-parser` went with the lockfile. `bun.lock` and `bun.lockb` join the lockfiles that are deliberately excluded.

  **Breaking (0.x, so `minor`): `DeferralStore` gains a required `replaceStepState` member.** A custom store implementation has to add it; the two shipped backends already have it, so a deployment that uses `memory` or `sqlite` is unaffected.

  **`DeferralStore.replaceStepState`** compare-and-swaps the opaque `stepState` slot of a record that is still `deferred`, leaving every other field alone. It is the one write that edits a deferred record in place rather than settling it, and it exists for compaction: a thread that has outgrown the model's context window can only be shrunk while the exchange stays deferred. The compare is a `stepStateFingerprint` of the state the caller read, so two rewrites of the same read produce one winner, and the swap only matches a still-deferred row, so a resume that got there first wins outright. Both shipped backends implement it, and the cross-runtime suite proves they agree.

  **`replaceDeferredThread` and `assertResumableThread`** (`@routecraft/ai`) put an agent's thread through that swap safely. A rewrite that breaks tool-call / tool-result pairing, duplicates a call id, empties the thread, or drops the deferred call the approver's answer lands on is refused with **`AI1008`** before the store is touched, so a failed compaction costs nothing and the run resumes uncompacted.

  **`AI1009`** separates "the prompt does not fit the model's context window" from every other dispatch failure. The two need opposite reactions and no shared status code distinguishes them; the classifier reads OpenAI's `context_length_exceeded` where there is one and matches the phrasings Anthropic, Google and the local runtimes actually emit otherwise. Every other failure is rethrown untouched, with its retryability intact.

- [#773](https://github.com/routecraftjs/routecraft/pull/773) [`5f0a786`](https://github.com/routecraftjs/routecraft/commit/5f0a78620f03ddbb1774381d133d772f2741be16) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Enforce one shared Host and browser-origin gate for MCP and ACP before preflight, authentication and SDK dispatch. ACP previously accepted foreign Host values, including rebinding-shaped requests to an unauthenticated loopback listener with `cors: false`. Both protocols now reject missing, malformed or untrusted Host values independently of CORS and authentication.

  Add `servers.<name>.allowedHostnames` for exact public hostnames preserved by reverse proxies. Bound hostnames and supported loopback aliases remain trusted, and MCP preserves its own `resource.url` hostname. Incoming Host, Forwarded and X-Forwarded-Host values never expand the trust set.

  **Breaking:** requests carrying Origin now require an exact entry in the mount's `browserOrigins`, even for local browser tools. CORS is independent: `cors: false` delegates header handling to a proxy without disabling admission, and enabled CORS still refuses origins its own policy denies. Add `browserOrigins: ["http://localhost:6274"]` for local browser tooling, or name the production browser's exact origin and configure CORS at the mount or proxy. Native editor clients without Origin continue to work with a trusted Host.

  Ingress-served ACP discovery uses the owning mount's gate. Rejections return 403 and emit `server:request:rejected` with bounded server, mount and reason fields. Other HTTP mounts retain their admission contract unless they register `HttpMount.requestValidation`.

- [#649](https://github.com/routecraftjs/routecraft/pull/649) [`0f2879a`](https://github.com/routecraftjs/routecraft/commit/0f2879a3264bd05d406c3c89de57c8ee0bc0fb48) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `shell()`, isolated by default, and the framework half of the `Bash` agent tool ([#181](https://github.com/routecraftjs/routecraft/issues/181), [#343](https://github.com/routecraftjs/routecraft/issues/343)).

  **`shell(command, args?, options?)` in `@routecraft/os`** runs a command and produces `{ stdout, stderr, exitCode, signal?, truncated }`. It is fetch-shaped, like `agentBrowser()` beside it: `.enrich()` merges the result, `.to()` replaces the body with it, `.tap()` discards it.

  **It never invokes a shell.** The program is spawned directly with an argument vector, so no `bash` or `sh -c` interprets a command line and an argument can never become a command. That is the security boundary, and it is stronger than escaping. Ask for shell interpretation visibly with `shell("bash", ["-c", script])`.

  **Mark what came from outside with `untrusted()`.** Direct spawning stops an argument becoming a command; it does not stop one posing as an _option_ to the program you invoked, which is how `--upload-pack=evil` reaches `git clone`. Marked values get flag-injection protection, every argument gets control-character hygiene. Protection is per value because blanket protection strips the leading dashes off the author's own flags. The new `require-untrusted-shell-args` lint rule catches a value you forgot to mark. It ships in both presets as a warning rather than an error while its analysis is young, so a misfire is a nuisance in an editor instead of a failed build; raise it to `error` once you trust it on your own code.

  **A tier refuses an option it cannot satisfy, and never ignores one.** `network` defaults to denied, so `isolation: "none"` was handing back full egress under a default that said otherwise. That combination is now refused with `OS1004`, naming `network: true` as the way to accept egress out loud. Running uncontained costs two visible words rather than one silent default, and denied egress is the guarantee worth protecting: the `unshare` tier deliberately does not contain filesystem reads, so no-network is what stands between a command reading a credential and sending it somewhere.

  **The environment baseline carries fixed values, not inherited ones.** Granting the names while inheriting the values reopened what the grant model exists to close: `HOME` pointed at the caller's real home, so every command found `~/.aws/credentials` and `~/.ssh/config` unasked, and `PATH` was the caller's, so one writable entry on it chose the program. `PATH`, `HOME`, `LANG` and `TZ` now have documented fixed values, and `passEnv` is how a command asks for the caller's own.

  **Isolation tiers, named for their mechanism so the name is the promise.** `unshare` (Linux kernel namespaces) is the default; `none` is an explicit opt-out. The `unshare` tier guarantees no network egress unless the call sets `network: true`, no visible host processes, no host privileges, contained mounts, invisible host SysV IPC objects, and a hostname of its own. It does **not** contain filesystem reads: the command can still read every file the caller can, `~/.ssh` and `.env` included. That non-promise is documented on the adapter page rather than left implied.

  A tier that cannot be established fails with `OS1001` naming the cause and the ways out. `shell()` never degrades to a weaker tier.

  **The environment is granted, not inherited.** A command gets `PATH`, `HOME`, `LANG`, `TZ` and nothing else; further variables are declared per call with `env` (values) or `passEnv` (forwarded by name). Per-call options beat the `ROUTECRAFT_SHELL_ISOLATION` operator override, which beats `shellPlugin()` context defaults.

  **A lazily-resolved tool is no longer a lesser tool.** `directTool(routeId)` returns a thunk, because `craft.config.ts` is evaluated before any route is registered and the tool needs the route's `.description()` and `.input()`. Paths that read the registry entry before that resolution saw a thunk carrying nothing and reported the absence as a property of the tool. After context start a route-backed tool now answers every question an eagerly authored one does: the `tools()` catalogue reports its description and tags, so a builder filtering on either still selects it.

  That is what `Bash: directTool("bash-runner")` with `tools: Bash` in an agent file needs to work end-to-end, and the `Bash` tool itself is assembly rather than framework: a route running `shell()` on an isolation tier, shipped by the scaffolder's template.

  **Two `tools()` entries for one tool compose their guards instead of replacing.** Naming a tool twice, most realistically as a broad `MCP(server)` grant plus a narrower entry restricting one of its tools, kept whichever entry came last and silently dropped the guard the other carried. Both guards now run, and an entry carrying no guard can no longer strip one an earlier entry attached.

  **Agent-file loader.** `disallowedTools` matches the reference it names and nothing else, so a deny for one `Direct(...)` route cannot remove another. The deny-only error explains that honouring a deny list against inherited defaults was declined rather than citing a ticket that has since been closed.

  **Guard refusals are countable.** A call-time guard rejection emits `route:agent:tool:refused`, carrying the tool and the error code and nothing else. It is separate from `route:agent:tool:denied`, which fires when a policy withholds a tool at selection time so the model never sees it: counting them together would mix "this agent may not have that tool" with "this agent asked for something its guard rejected", and the second is what tells an operator an agent is probing the edges of what it was given. The refused input is deliberately absent even under snapshot capture, because a refused tool input is the input least worth trusting and can carry a token someone passed as an argument.

- [#661](https://github.com/routecraftjs/routecraft/pull/661) [`1ed5edf`](https://github.com/routecraftjs/routecraft/commit/1ed5edfd7c6023c58d5c87829b362744d65e3c32) Thanks [@ex0b1t](https://github.com/ex0b1t)! - One shared guard for "is this a Standard Schema", and one `isThenable` ([#545](https://github.com/routecraftjs/routecraft/issues/545), [#575](https://github.com/routecraftjs/routecraft/issues/575)).

  Mostly consolidation. The thenable defect itself was fixed in [#660](https://github.com/routecraftjs/routecraft/issues/660); this is the follow-up that stops the duplication growing back. Three behaviour changes come with it, each described below: callable schemas such as ArkType are now accepted where they were refused, an ArkType deferral digest changes (denying and re-asking any such exchange deferred across the upgrade), and an event handler returning a bare thenable is no longer misreported as having thrown.

  **`isStandardSchema(value)` is new public API**, exported from `@routecraft/routecraft` beside `formatSchemaIssues` and `validateAgainst`. It answers one question: does this value carry a callable `~standard.validate`, and so can it be handed to `validateAgainst`, which dereferences that property unguarded. Seven boundaries hand-rolled the same index cast and predicate before it existed. Each of them keeps its own throw, its own error code and its own message, because those differ per boundary on purpose: a plugin option validator throws a plain `Error`, the fn registry throws `RC5003` naming the fn, and the structured-text fallback declines with `undefined` rather than throwing at all. Only the cast and the test moved. It is built on the existing `standardExtensionOf` rather than re-deriving the null-and-object-and-bag extraction, which would have added another spelling of the thing this change removes.

  `isThenable` is now one implementation in core, covering the three core sites that had their own. It stays core-internal, so it is not part of this or any public surface, and `@routecraft/ai` keeps its own copy across the package boundary.

  **A callable schema now reads as a schema.** `standardExtensionOf` admitted only `typeof "object"`, so an ArkType schema, which is a function object carrying `~standard`, read as carrying no bag at all. `validateAgainst` validates one happily, so the test was narrower than the validation it feeds. Two consequences, both improvements, one with a migration note:

  - ArkType schemas are accepted wherever the new guard runs, rather than being refused by boundaries that previously indexed `~standard` directly.
  - A deferral deferred under an ArkType schema now hashes its rendered JSON Schema rather than falling back to vendor and version. That fallback is identical for every schema a vendor produces, so the changed-schema half of the resume compatibility check could not fire for ArkType at all: schema edits under a deferred ArkType exchange went uncaught. They are caught now. **The digest changes for ArkType schemas only** (Zod and the other object-shaped libraries are byte-identical). Know what that costs on the upgrade: an ArkType deferral deferred before this release resumes into a hash mismatch, and a mismatch is not a soft check failure. It reaches `refuseContinuation`, which **denies the record** (RC5048, reason `continuation changed`) and **re-asks the approver**, so the deferred exchange does not resume and a human is asked again. Settle or drain ArkType-schema deferrals before upgrading if a re-ask is disruptive.

  **One behaviour fix comes with it.** An event handler that returned a thenable rather than a `Promise` was logged as having thrown when it had returned normally: the bus followed its duck-type with `result.catch(...)`, which a thenable does not carry, so the call threw from inside the surrounding `try`. The thenable is adapted before `catch` is reached, and a rejecting one is still caught and logged as a rejection.

  A repo-internal ESLint rule now bans `instanceof Promise` in `packages/*/src`, so a sixth hand-rolled site is caught at review rather than found by its symptoms. It is not in `@routecraft/eslint-plugin-routecraft`, which `eslint.config.mjs` scopes to `examples/**` and which therefore could not guard framework source at all.

  `agent()`'s two output guards collapsed into one because both already produced the same message. `validateFnOptions` adopts partially: it keeps a first guard that rejects a value that is not schema-shaped at all, separately from the shared predicate rejecting a schema-shaped value with no validator, because the two messages diagnose different mistakes.

- [#753](https://github.com/routecraftjs/routecraft/pull/753) [`e8e3077`](https://github.com/routecraftjs/routecraft/commit/e8e3077a3205e5893a1a23267c994fd3632cf093) Thanks [@ex0b1t](https://github.com/ex0b1t)! - **Breaking (canary-only type):** the params callback of `surface()` no longer takes `sessionId` ([#748](https://github.com/routecraftjs/routecraft/issues/748)).

  `SurfaceRequestParams` omits `sessionId` from every method and forbids it, so `surface('fs/read_text_file', (ex) => ({ path: ex.body.path }))` is the whole call and a callback that names a session does not compile. The adapter fills the running turn's session in, which is the only conversation a route can mean: a route that could name another would be addressing another person's editor. Remove the `sessionId: ''` placeholder from every `surface()` callback. The type shipped only in a 0.7.0 canary, so nothing released changes.

- [#660](https://github.com/routecraftjs/routecraft/pull/660) [`cc652b9`](https://github.com/routecraftjs/routecraft/commit/cc652b909f208baad8fec1f5740a8cbed5ce9208) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A schema whose `validate()` returns a thenable now validates instead of passing ([#545](https://github.com/routecraftjs/routecraft/issues/545), [#575](https://github.com/routecraftjs/routecraft/issues/575)).

  Standard Schema allows `validate()` to return a result or a promise of one, and "promise" there is the thenable contract, not the `Promise` class. Every validation boundary in the framework tested for the class, so a schema returning a plain thenable was missed. The miss did not skip validation: the thenable object itself became the result record, its absent `issues` read as success, and the caller's original unvalidated input came back marked ok.

  That reached route `.input()`, route `.output()` (which then stamped the exchange as output-validated), deferral resume payloads, MCP advertised-output enforcement, `schema()`, `testFn`, and the MCP options validator. `.input()` is a boundary control, so a caller who asked for validation silently got none.

  **What changes.** Such a schema now decides the outcome it always meant to. A route that used to accept a body its schema rejects now fails it with `RC5002`. Real `Promise`-returning schemas are unaffected.

  **The one thing to know.** Awaiting an arbitrary thenable runs schema-author `then` code on the validation path, so a schema that never settles now hangs the validation where it used to silently pass. That is the safer of the two failures, but it is a new one.

  **The one thing to know, part two.** Nothing bounds that wait. `.input()` is position [#4](https://github.com/routecraftjs/routecraft/issues/4) of the pre-from filter chain and `.timeout()` is [#8](https://github.com/routecraftjs/routecraft/issues/8), so a route timeout sits below validation and cannot reclaim a hung one.

  The AI SDK bridge (`jsonSchema({ validate })`) is a synchronous seam and refuses asynchrony rather than awaiting it. It now refuses a thenable too, where it used to return `{ success: true, value: undefined }`, passing and corrupting at once. It also fails on `issues: []`, which its length check used to let through the same way: present `issues` mean failure whether or not the schema said why, which is the rule `validateAgainst` already applied.

  **A schema returning a non-record now fails with a message instead of crashing, synchronous schemas included.** A `validate()` that produced `undefined`, `null` or a primitive rather than a result record killed `validateAgainst` with a raw `TypeError` out of framework internals, in two places: `undefined` and `null` on the `issues` read, a primitive on the `value` check. An array was worse than a crash: it is a non-null `object`, so it cleared both and reached the fallback that returns the caller's input, reporting success on unvalidated data. All of them now come back as an ordinary failure naming what the schema returned. This was never thenable-specific; the guard sits after the await, so the synchronous path is covered by the same line.

  `validateWithSchema` for MCP plugin options changes on its success path as well: a schema that passes without returning a `value` now yields the caller's own options rather than throwing, and the remaining "produced undefined options" refusal fires only on an explicit `{ value: undefined }`.

  `@routecraft/testing` gains `thenableSchema(outcome)`, a Standard Schema whose `validate()` returns a non-`Promise` thenable, for holding your own validation boundaries to the contract rather than the class.

- [#691](https://github.com/routecraftjs/routecraft/pull/691) [`bf69fd0`](https://github.com/routecraftjs/routecraft/commit/bf69fd05ace6978e9b8f1b418342c7c8f58a6af6) Thanks [@mikemikimike](https://github.com/mikemikimike)! - `llm()` and `agent()` prompt callbacks, like `embedding()`, can be parameterized with the route body type so typed input schemas are available without casts.

### Patch Changes

- [#752](https://github.com/routecraftjs/routecraft/pull/752) [`a1776ff`](https://github.com/routecraftjs/routecraft/commit/a1776ffa9d62211b41a1745a49645bb5a099e664) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A message sent to an agent from the editor while a turn is running is answered under that message ([#750](https://github.com/routecraftjs/routecraft/issues/750)).

  A prompt that arrived mid-turn was queued and its request returned `end_turn` at once with nothing under it; the reply came later on a turn belonging to a different request, so the editor showed every answer one message behind, and after the first queued message nothing arrived until another was sent. Now the request for a queued message stays open until the turn that consumes it has streamed its reply, then returns `end_turn`. Several messages sent while the agent is busy are consumed by one turn, answered in one reply, and every one of their requests returns after it, in the order they were sent. A prompt returns `end_turn` only for a reply; one this instance cannot answer (queued during shutdown, or consumed by another instance sharing the store) returns `cancelled` rather than reporting a turn that showed nothing. `session/cancel` still interrupts the running turn alone, and a message sent while it ran is answered by the next turn.

  Two things underneath are visible to route authors. A turn's tool-call events (`route:agent:tool:invoked`, `:result`, `:error`, `:refused`) now name the conversation as `session` when the agent was dispatched with one. And an `onDelta` listener has the whole reply before the dispatch returns: a provider that produced text without streaming it hands that text over as one final `text-delta`, on every dispatch that carries a listener, so a consumer rendering deltas never has to fall back to the result to show the answer.

- [#685](https://github.com/routecraftjs/routecraft/pull/685) [`604a92f`](https://github.com/routecraftjs/routecraft/commit/604a92f1f5acd343a129d92fe5842428fa04a28d) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Peer ranges on `@routecraft/routecraft` admit the canaries of the line they
  belong to.

  `@routecraft/ai` and `@routecraft/testing` declared `>=0.7.0 <1.0.0` and
  `@routecraft/os` declared `>=0.6.0 <1.0.0`. A prerelease satisfies a range only
  when some comparator carries a prerelease on the same `major.minor.patch`, so
  none of them admitted `0.7.0-canary-*`. Changesets rewrites a peer that is out
  of range to the exact version being published, which is only coherent inside
  the batch that produced it: `ai` and `os` publish in their own batches, so
  their pins pointed at a core canary that had already moved, and a downstream
  install of both at the `canary` tag resolved a second copy of core whose
  `Exchange` and `StoreRegistry` types are structurally distinct from the first.

  All three now read `>=0.7.0-0 <1.0.0`.

  The lower bound names the version the next release will publish, and has to
  move whenever that version changes, because `-0` reaches no further than the
  one version it sits on: `>=0.7.0-0` refuses `0.7.1-canary-1` as surely as it
  refuses `0.8.0-canary-1`. That is one edit per released version, and it belongs
  to the change that proposes the next one. A contract test now fails the gate
  when a declared range no longer admits the version that governs it, naming the
  manifest, the range and the version it refuses, so the maintenance is caught
  here rather than downstream.

- [#774](https://github.com/routecraftjs/routecraft/pull/774) [`a224251`](https://github.com/routecraftjs/routecraft/commit/a2242515d1e9329d93225b9bb2fca91a3663671f) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Retention counts from settlement, not from the deferral ([#634](https://github.com/routecraftjs/routecraft/issues/634)).

  `purgeSettled` measures the retention window from settlement rather than from the deferral, so a record that waits 89 days and settles on day 89 gets the full configured window from the moment it settled rather than being purged the next day. The timestamp is `outcome.at`, stamped by whichever transition settled the record (resumed, expired, denied), and a settled record the store cannot date is skipped rather than purged on a fallback clock.

  `parseDuration(value, field)` is now exported from `@routecraft/routecraft`, so code that computes a ttl can validate it under exactly the rules the defer surfaces apply. `ctx.defer({ ttl })` (and its `testFn` twin) now validate the ttl at the call site with `RC5003`, matching `.defer()`, instead of surfacing a malformed duration after the handler has unwound.

- [#821](https://github.com/routecraftjs/routecraft/pull/821) [`53e7102`](https://github.com/routecraftjs/routecraft/commit/53e7102603262be2491100f3d7cd9ca374e1830c) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Keep downstream resume tokens out of model tool results, session history and tool-result telemetry. Ordinary downstream deferrals return a token-free pending marker. Background result delivery reports AI1006 when its route defers, while leaving the action pending in the application approval flow; it no longer reports a completed action or sends the bearer token into the session inbox.

- [#685](https://github.com/routecraftjs/routecraft/pull/685) [`604a92f`](https://github.com/routecraftjs/routecraft/commit/604a92f1f5acd343a129d92fe5842428fa04a28d) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `gemini:gemini-3.7-flash` is offered by autocomplete.

  `LlmModelId` is a suggestion list rather than a constraint (it ends in
  `| string`), so the model was always usable; it just did not appear when
  typing. The Gemini section's comment no longer says "preview" either, since
  the line it describes is no longer only previews.

- [#720](https://github.com/routecraftjs/routecraft/pull/720) [`5fce5a6`](https://github.com/routecraftjs/routecraft/commit/5fce5a65f315507f500cad3135472eeec3dcdfc8) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A failed MCP tool call no longer repeats its own message. An ordinary error thrown inside a route reached the client as `Error: X: X`, because the framework wraps it with its message as the RC message and the error itself as the cause, and the cause was appended regardless; a cause is now appended only when it says something the message does not.

- [#749](https://github.com/routecraftjs/routecraft/pull/749) [`6f30b1b`](https://github.com/routecraftjs/routecraft/commit/6f30b1b2d1cf710a13e71676050512538c2d3abf) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A SQLite store now knows its own file, and two stores pointed at one path are refused where a person can act on it.

  Every store in `.routecraft/` versions its schema through `PRAGMA user_version`, which is one integer per database. Two stores sharing a path therefore cannot both be satisfied: whichever opens first stamps its own version and the other refuses. Until now the loser only knew that the number it found was not its own, so a deferral database given the session store's path was reported as an agent session store "on schema version 4, newer than this build understands (2)", advising the reader to run a newer Routecraft build. No build will ever understand that file, because the file belongs to another store. Reported from JetBrains against a project that had configured `deferral: { store }` and `sessions: { store }` onto one path, where the failure surfaced inside the ACP authentication loop rather than at boot, because the session store opens lazily on the first conversation.

  Two changes, at the two moments the mistake is visible.

  **Configuration refuses the collision at boot.** `sessions: { store }` and `deferral: { store }` resolving to the same file now fails while a person is still reading startup output, naming both settings and the shared path. Claims are held per context, and `":memory:"` is exempt because each in-memory database is private to the connection that opened it. A setting holds one path, and gives up whatever it held whenever it resolves again: whether it lands on another file, on the memory backend, or on a backend the caller supplied. So the path an unconfigured default takes does not go on blocking a store that legitimately wants it, and a store that degrades to memory because no sqlite driver is available does not turn that deliberate degradation into a boot error for the next store to ask.

  **A file carries the identity of the store that owns it.** Each store stamps `PRAGMA application_id` and refuses a file stamped by another, saying which store it belongs to rather than reporting a version. Files written before stamping existed are adopted rather than stranded: a file with no schema at all, or one already carrying the store's own table, is claimed and stamped on open, so every database the published canary wrote still migrates. Anything else is refused, and the message lists the tables it actually holds, which is what an operator sees running `sqlite3` against it. Emptiness is decided over every schema object rather than over tables alone, so a file holding only a view, an index or a trigger is not mistaken for an unused one.

  The version message now only appears when it is true, which is a file written by a genuinely newer build of the same store.

  No migration is required and no data is touched. `migrateSqlite` takes `applicationId` and `identityTable`, and `SqliteMigrationFailure` gained a `foreign` kind alongside `tables` and `applicationId`, which matters only to code calling the shared runner directly.

- [#753](https://github.com/routecraftjs/routecraft/pull/753) [`e8e3077`](https://github.com/routecraftjs/routecraft/commit/e8e3077a3205e5893a1a23267c994fd3632cf093) Thanks [@ex0b1t](https://github.com/ex0b1t)! - What an editor answers a `surface()` call with is checked against the protocol before a route sees it ([#746](https://github.com/routecraftjs/routecraft/issues/746)).

  The editor is outside the trust boundary, and its answers were handed to route code unparsed. Every answer is now validated against the protocol's own generated JSON Schema for the method, which the SDK ships. A malformed `session/request_permission` answer, or a `selected` outcome naming an option the request never offered, reaches the route as the protocol's `cancelled` outcome, so the turn never proceeds as approved; the instance logs a warning naming the issues. A malformed answer to any other method is the new `AI1018`, with the issues on the error's cause, which the route's `.error()` catches. `surface.notify()` is under the same rule in the other direction: an update a route builds that is not a `session/update` the protocol defines is the new `AI1019` and is never sent. Validation is on for every method and has no option. `zod` is now a runtime dependency of `@routecraft/ai`.

## 0.6.0

### Minor Changes

- [#538](https://github.com/routecraftjs/routecraft/pull/538) [`53ee88c`](https://github.com/routecraftjs/routecraft/commit/53ee88c9ae3f3eb89d2d673db8ac039de9b062ec) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Adapter role model: `Source` / `Destination` / `Enricher`, and the DSL option laws ([#532](https://github.com/routecraftjs/routecraft/issues/532)).

  Mid-route reads were modeled as "a Destination whose `send` returns the content", which overloaded one slot with two contracts (push-out void vs pull-in value) and forced adapter factories to infer their category from option VALUES (`mode: 'read'`, path-string sniffing, category-by-absence). That inference is structurally unsound through overloads, so the slot is split instead: `Destination.send` is now strictly void (push OUT; the body flows through unchanged) and the new `Enricher.fetch` pulls a value IN. The operation keyword selects the role: `.from()` subscribes, `.to()`/`.tap()` prefer `send` and fall back to `fetch` (a fetch result replaces the body in `.to()`; `.tap()` always discards), `.enrich()` fetches.

  Breaking changes:

  - `.enrich(x)` with the aggregator omitted now REPLACES the body with the fetched value (it previously spread-merged). `only()` and `none()` remain for merging; the `replace()` helper is deleted (it is the default now). Custom aggregator functions are unchanged, but the aggregator type is renamed `DestinationAggregator` to `EnrichAggregator`. A fetch resolving `undefined` means "no value" and leaves the body unchanged; the bare-enrich / fetch-only-`.to()` overloads reflect this via the new `FetchedBody` helper type (a result type including `undefined` infers the union of the previous body and the defined results).
  - File-family adapters (`file`, `csv`, `json`, `jsonl`, `xml`, `html`) drop the `mode` option. Position selects the role; send behavior uses `append: true` / `delete: true` (mutually exclusive, RC5003 at construction). `jsonl`'s send now overwrites by default (`append: true` restores the old default; audit every `.to(jsonl(...))` event log). Note the same silent flip for `.tap()`: a migrated `.tap(json({ path }))` resolves to `send` and writes, where the old `mode: 'read'` tap read and discarded; use `.enrich()` to read. The per-mode aliases (`FileReadAdapter`, `CsvReadAdapter`, `JsonReadAdapter`, `JsonlReadAdapter`, `XmlReadAdapter`, `HtmlReadAdapter`) are deleted.
  - `json()`'s transformer extraction option is renamed `path` to `pointer`; `path` now always means a file path and its presence alone selects the file roles (no more slash-sniffing).
  - Sends that produce receipts surface them via headers instead of body replacement: `.to(mail())` sets `routecraft.mail.sentMessageId` / `.accepted` / `.rejected` / `.response` (the `MailSendResult` type is deleted; the inbound `routecraft.mail.messageId` set by the source is left untouched so mail-to-mail routes keep their correlation id); carddav writes/deletes set the `routecraft.carddav.url` / `.uid` / `.etag` keys the read side already uses, plus `.created` for insert-vs-update (`CarddavWriteResult` / `CarddavDeleteResult` are deleted). Adapters set receipts through the new `SendContext.setHeader` sink on `send`; observability hooks split per slot (`getMetadata(result)` for fetch, `getSendMetadata(receipts)` for send).
  - Pull-in adapters are now typed `Enricher` and their classes renamed accordingly: `HttpEnricherAdapter`, `MailEnricherAdapter`, `DirectEnricherAdapter`, `LlmEnricherAdapter`, `AgentEnricherAdapter`, `EmbeddingEnricherAdapter`, `McpEnricherAdapter`, `AgentBrowserEnricherAdapter`. Route-level behavior of `.to(http({ url }))`, `.to(direct("x"))`, `.to(llm(...))` is unchanged.
  - `chunked: true` requires the literal `true` (a widened boolean is a compile error), and the chunked variant keeps the send/fetch roles.
  - `ToResultBody` is deleted; `CallableDestination<T>` is void-only; `CallableEnricher<T, R>`, `Enricher<T, R>`, `SendContext`, and `ToTarget` are new exports.
  - `@routecraft/testing`: `spy()` grows a `fetch` face (records into `calls.enrich` and returns the current body); a `mockAdapter` `send` handler's return value now follows the step's slot resolution (used by fetch-resolved steps, discarded by send-resolved `.to()`).
  - `@routecraft/ai`, `@routecraft/os` and `@routecraft/testing` raise their `@routecraft/routecraft` peer range to `>=0.6.0`: their declarations reference the new role-model types, so pairing them with a 0.5.x core no longer type-checks.

  Also in this release:

  - `json()` and `html()` reject `path: ""` (RC5003) instead of silently falling through to the transformer role, and `getMetadata` / `getSendMetadata` now receive the exchange as a second argument so adapters can derive per-call metadata without instance state (the `direct` adapter reported a concurrent exchange's endpoint before).
  - `.to()` receipt headers are subject to the same framework-owned key rule as `.header()`: an adapter setting `routecraft.id` / `.operation` / `.route` / `.split_hierarchy` through `SendContext.setHeader` is warned about and ignored rather than corrupting engine state.
  - CSV appends terminate their chunk with a newline (repeated `.to(csv({ append: true }))` writes previously spliced records together, e.g. `a,b` + `c,d` = `a,bc,d`) and are serialised per path, so concurrent appends can no longer both write the header.
  - CardDAV deletes surface the resolved `routecraft.carddav.etag` alongside `.url` / `.uid`, and the role facades keep their adapter constructor so class-based `mockAdapter(CarddavAdapter, ...)` still intercepts.
  - Mail IMAP operations (`move` / `copy` / `delete` / `flag` / `unflag` / `append`) report their metadata again: the adapter's hook was renamed to `getSendMetadata` to match the slot the step resolves.

- [#536](https://github.com/routecraftjs/routecraft/pull/536) [`0cfd01c`](https://github.com/routecraftjs/routecraft/commit/0cfd01c5bacca05405bd093a3f1183a9249adff6) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Agent tool policy, plus one tool-name contract on `__`

  **Breaking: synthetic tool names normalise on `__`.** `direct_<routeId>` becomes `direct__<routeId>` and `_block_load_<name>` becomes `_block__load__<name>`. Fn ids and the `mcp__<server>__<tool>` form are unchanged. `__` is now the only structural separator, so a single underscore is never a boundary and a route named `fetch_order` stays unambiguous against its prefix. The authoring grammar (`Direct(...)`, `MCP(...)`) does not change, and markdown frontmatter carrying raw `mcp__server__tool` still resolves. Update anything pinning a generated name: guards keyed on tool name, assertions on `toolCalls[].toolName` or `blocksLoaded[].toolName`, recorded transcripts, evals.

  **Breaking: `ResolvedTool` gains a required `source` field**, a discriminated union of `fn` / `direct` / `mcp` / `block` set by the resolver. Only affects code that hand-constructs a `ResolvedTool`, such as test fixtures or a custom bridge.

  **Breaking: `Direct(<routeId>)` and fn ids are validated against the provider tool-name charset.** A route id or fn id that cannot survive as a provider-facing name (`/^[A-Za-z0-9_-]{1,64}$/`) now raises `RC5003` naming the offending character or length, instead of reaching the provider and being rejected there. Expose an unsafe route id under a tool-safe alias with `directTool(routeId)`. An MCP client tool whose remote name cannot form a valid wire name is dropped from the agent's tool list with a warning rather than failing the dispatch.

  **New: `agentPlugin({ toolPolicy })`**, repository-wide admission control for the agent tool surface, keyed by tool kind (`fn` / `direct` / `mcp`), each `true`, `false`, or a predicate over a read-only tool descriptor. Omitting `toolPolicy` admits everything, so existing contexts are unaffected. Supplying it makes the surface an allowlist and every kind must be decided explicitly. Enforced at the single point every agent form converges on, so no agent can opt out, and multiple installs compose with AND. A denied tool is dropped, logged, and emitted as `route:agent:tool:denied`.

  **New event: `route:agent:tool:denied`**, emitted once per tool refused admission by a policy, carrying `agentName`, `toolName`, `toolKind`, and a `reason` of `rule`, `rule-error`, or `unknown-provenance`.

- [#540](https://github.com/routecraftjs/routecraft/pull/540) [`0233ced`](https://github.com/routecraftjs/routecraft/commit/0233cedf5a9c99d72042da9a349eccfca6466408) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `mcpPlugin({ clients })` now rejects a client name that is empty, contains `__`, or ends in `_`, throwing RC5003 at startup.

  The key becomes the server segment of the `mcp__<server>__<tool>` tool name agents see, and resolution splits that at the first separator after the prefix. A client called `a__b` exposing `c` generated `mcp__a__b__c`, which read back as server `a`, tool `b__c`. A client ending in `_` is worse than unresolvable: `foo_` exposing `bar` composes `mcp__foo___bar`, the same name `foo` exposing `_bar` composes, and the resolved tool map is keyed by that name with later-wins, so one client silently shadowed the other and a model's call reached the wrong tool.

  Previously nothing failed at startup and every tool on such a client was dropped at dispatch with only a warning, so a typo cost an agent its whole toolset with no signal until something asked for it.

  **Breaking.** A context whose client key has one of these shapes built successfully before and now throws at `mcpPlugin()`. The rejection is namespace-wide: `mcpPlugin()` validates its options at construction, before it can know whether an agent will join the same context, so it applies even to a context that only uses `.to(mcp("name:tool"))` or `proxy`, where the composed wire name never appears. Renaming a client means updating the key, every `mcp("name:tool")` ref, and every `proxy` ref that names it. The error suggests a concrete replacement name, and a test pins that every suggestion it makes is one the validator accepts.

  A single underscore inside the name is unaffected (`my_company_api`), and because only the server half is constrained, a remote may keep using `__` in its own tool names.

- [#546](https://github.com/routecraftjs/routecraft/pull/546) [`31bae7f`](https://github.com/routecraftjs/routecraft/commit/31bae7f1ab11e1ec302bc98b7a14ea01c84d463e) Thanks [@ex0b1t](https://github.com/ex0b1t)! - MCP protocol revision 2026-07-28: the MCP server is now stateless.

  `mcpPlugin({ transport: 'http' })` used to mint a session id per client and hold a live `Server` + transport pair in an in-process map keyed by that id. Every request after `initialize` had to land on the process that owned the session, so an MCP server could not be scaled horizontally without sticky sessions and could not run on per-request compute at all. That was also the only stateful thing in an otherwise stateless framework: a Routecraft route is already a request-to-exchange pipeline with no affinity.

  Revision 2026-07-28 removes protocol-level sessions entirely, and this release adopts it. The server builds a fresh instance per request from one factory, so any replica can answer any request behind a plain round-robin load balancer. The authenticated principal now travels with the request instead of through request-scoped ambient storage.

  2025-era clients keep working: a request carrying no per-request `_meta` envelope is served through the SDK's stateless 2025 path from the same factory. Outbound MCP clients (`mcpPlugin({ clients })`, `mcp()` as an enricher, agent tool dispatch) negotiate with `server/discover` and fall back to the `initialize` handshake against servers that only speak 2025.

  Breaking changes:

  - The optional peer `@modelcontextprotocol/sdk` (v1) is replaced by the v2 package split. Install the packages for the surfaces you use: `@modelcontextprotocol/server` and `@modelcontextprotocol/node` for `transport: 'http'`, `@modelcontextprotocol/server` for `transport: 'stdio'`, and `@modelcontextprotocol/client` for outbound clients. `express` is no longer a peer at all.
  - Successful authentication now logs at `debug` rather than `info` on both auth paths. Auth is verified per request rather than once per session, so an `info` line per tool call would put a subject identifier in the log stream at agent-loop rates. The `auth:success` event is unchanged and remains the signal to subscribe to.
  - Outbound MCP clients advertise the real `@routecraft/ai` package version as `clientInfo.version` instead of a hardcoded `1.0.0`.
  - The `plugin:mcp:session:created` and `plugin:mcp:session:closed` events are removed. There are no sessions to observe; use `plugin:mcp:tool:called` / `:completed` / `:failed` for per-call observability.
  - `McpHeadersKeys.SESSION` is removed, along with the `"routecraft.mcp.session"` exchange header. Read `McpHeadersKeys.REQUEST` (`"routecraft.mcp.request"`) instead: a per-request correlation id. The old key never identified a session, and its value shape changed with this release, so an alias would have misled rather than helped.
  - `Access-Control-Expose-Headers` no longer lists `Mcp-Session-Id` or `Last-Event-ID`. The revision removed both sessions and SSE resumability, so neither header is ever emitted.
  - 2025-era exchanges over HTTP are answered as a single SSE frame rather than a plain JSON body. Both are valid Streamable HTTP and every MCP client handles both; only code parsing the raw response body is affected.

  `oauth()` becomes a resource-server helper rather than an authorization-server proxy:

  - It no longer mounts `/authorize`, `/token`, `/register` or `/revoke`. The MCP server verifies bearer tokens, enforces `requiredScopes`, and advertises its Authorization Server through RFC 9728 metadata; clients run the flow directly against the IdP. Revision 2026-07-28 deprecated Dynamic Client Registration in favour of Client ID Metadata Documents and steers MCP servers towards delegating to a dedicated provider, so proxying it was working against the spec.
  - `oauth({ endpoints, client })` are removed. Pass `issuer` instead (or let `jwks()` / `jwt()` supply it), plus the optional `requiredScopes`. `OAuthAuthOptions`, `OAuthProxyEndpoints`, `OAuthClientInfo`, `OAuthClientSupplier` and `isOAuthAuth` are removed with them. `mcpPlugin` refuses the old `{ provider, endpoints, verifyAccessToken }` shape at construction with the migration message, rather than starting and then refusing every request.
  - A token missing a required scope is now refused with `403 insufficient_scope` and a `WWW-Authenticate` naming the missing scope, rather than the SDK middleware's response.
  - Verification failures caused by infrastructure (an unreachable JWKS endpoint, a failed `userinfo` fetch) answer `500` on every auth mode, so a client retries rather than discarding a credential that is probably valid. Previously only the OAuth path did this.
  - A principal whose `expiresAt` has elapsed (or is not a finite timestamp) is refused with `401` on every auth mode, whether or not a route declares an expiry requirement. The removed SDK bearer middleware enforced this only on the OAuth path. The check honours `clockToleranceSec`, taken from `jwks()` / `jwt()` automatically or passed to `oauth()` for a raw `verify`, so the gate cannot refuse a token the verifier accepted within skew.
  - `requiredScopes` entries are validated against the RFC 6749 scope-token grammar at construction. A scope containing a space, a quote or a backslash would have been split or would have broken the `WWW-Authenticate` header it is echoed into.
  - The `auth:rejected` detail no longer carries `path: "oauth"`; there is one auth path.

  Migration: point clients at your IdP's own authorization and token endpoints. They will find it from the `authorization_servers` field of `/.well-known/oauth-protected-resource`, which Routecraft serves, and from the `resource_metadata` hint on a `401`.

- [#483](https://github.com/routecraftjs/routecraft/pull/483) [`53d6aa0`](https://github.com/routecraftjs/routecraft/commit/53d6aa0043068f8dc421d7aca7e7c003092b9258) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Proxy selected tools from registered MCP clients through the Routecraft MCP server.

  `mcpPlugin({ proxy })` re-exposes tools from `clients` without a route per tool: `"server:tool"` proxies one tool, `"server:*"` (or bare `"server"`) proxies every tool the client advertises, and the `{ ref, name?, description?, annotations? }` form renames or re-documents a single tool. Proxied tools appear in `tools/list` with the remote input/output schema, title, description, annotations, and icons passed through, and `tools/call` dispatches over the client's registered transport and auth with the raw remote result (`content`, `structuredContent`, `isError`) returned verbatim. Selection resolves against the live tool registry (memoized on a registry change version), so wildcards follow tool refresh and stdio restarts without per-request recomputation. An exact ref and a wildcard covering the same remote tool compose, with the exact entry's overrides and guard applying regardless of config order. Collisions between different remote tools are deterministic: local `.from(mcp())` routes win over proxied tools, and earlier `proxy` entries win over later ones, each with a warning. Exposed names must match `[A-Za-z0-9_-]{1,64}`; non-conforming remote names are skipped with a warning unless renamed. Refs are validated at plugin creation (unknown client, malformed ref, wildcard rename, duplicate exposed name all throw); colons beyond the first split stay in the tool segment, matching the agent ref grammar.

  Proxy entries also accept a per-tool `guard` with the same contract as the agent's `tools([{ name, guard }])`: it runs before dispatch with the raw args and a handler context carrying the MCP caller's read-only `principal` (from the HTTP transport's `auth`), and throwing rejects the call as an `isError` result. A guard's own thrown message reaches the caller (the author wrote it for them), but a framework dispatch/transport failure returns a generic message to the caller, with the full detail going only to the server log and the `plugin:mcp:tool:failed` event, so configured upstream URLs and connection internals are never disclosed to MCP clients. Unlike agent tools, no schema validation runs before a proxy guard (the remote server validates after it), so guards must treat the input as untrusted. On wildcard refs the guard attaches to every expanded tool. Guard rejections and dispatch failures emit `plugin:mcp:tool:failed` with the full proxied metadata (`proxied`, `serverId`, `remoteTool`). The `ToolGuard` type moved to `fn/types.ts` (still re-exported from its previous path) so the agent bridge and the MCP proxy share one guard contract.

  Proxied calls run no route pipeline (no `authorize()`, validation, or resilience wrappers) and do not forward the caller's principal; the Routecraft-to-client hop authenticates with the client's registered `auth`. Reserve raw `proxy` entries for simple, read-only tools, use `guard` for identity and role checks, and put anything needing stateful guardrails behind a `.from(mcp())` route.

  Supporting changes: the `tools` filter now applies to `tools/call` as well as `tools/list`, so a filtered-out local tool is no longer callable; `McpToolRegistryEntry` retains `title`, `outputSchema`, and `icons` from remote listings (an explicit `icons: []` opt-out passes through instead of inheriting the server icon); `McpToolRegistry` exposes a `version` counter that bumps only when a source's tools actually change; `StdioClientManager.callToolRaw`, `dispatchMcpCallRaw`, and `callRemoteToolRaw` expose the raw MCP result path (`dispatchMcpCall` is now a thin extract wrapper over it); the `plugin:mcp:tool:*` events carry optional `proxied` / `serverId` / `remoteTool` fields; and `McpProxyToolConfig`, `McpRawToolResult`, `McpStdioToolCaller`, and `MCP_TOOL_NAME_PATTERN` are exported from the package root.

- [#419](https://github.com/routecraftjs/routecraft/pull/419) [`9d9d7f0`](https://github.com/routecraftjs/routecraft/commit/9d9d7f0e4d61717d12760c0aff50ae4341ac5ab0) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Declare core as a peer dependency with a real semver range (plus a workspace devDependency for development) instead of duplicating it as a regular dependency.

### Patch Changes

- [#525](https://github.com/routecraftjs/routecraft/pull/525) [`f2b6e9f`](https://github.com/routecraftjs/routecraft/commit/f2b6e9f9ab533bf643a30ab99c92bc8662b66c92) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Complete the `loadOptionalPeer` migration for the remaining bespoke sites: the mcp server's `express` load and the `agentBrowser()` `agent-browser` load now surface a missing optional peer as `RC5017` with an install hint instead of a hand-rolled error, and no longer mislabel an installed-but-broken package as missing. The optional-peer contract test now scans all four code packages, exempting regular dependencies and required peers, with the mcp `streamableHttp` sub-export probe registered as the one sanctioned bespoke exception.

- [#560](https://github.com/routecraftjs/routecraft/pull/560) [`4c7cbfa`](https://github.com/routecraftjs/routecraft/commit/4c7cbfab2146dbc9625649b40ffe9d6b72e734b3) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Raise the `ai` dependency floor to `^6.0.246`.

- [#434](https://github.com/routecraftjs/routecraft/pull/434) [`828e7c9`](https://github.com/routecraftjs/routecraft/commit/828e7c957637c896aca35073768fd0ec72ce13b8) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Forward a configured `baseURL` to the Anthropic and Gemini LLM providers (previously only OpenAI honoured it, so explicit config lost to the ambient `ANTHROPIC_BASE_URL` environment variable), and load the `yaml` front-matter parser for `agents()` / `skills()` through `loadOptionalPeer` so a missing package surfaces as RC5017 with an install hint instead of a misleading front-matter parse error.
