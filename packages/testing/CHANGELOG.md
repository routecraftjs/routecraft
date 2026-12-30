# @routecraft/testing

## 0.8.0

### Minor Changes

- [#977](https://github.com/routecraftjs/routecraft/pull/977) [`7c6425e`](https://github.com/routecraftjs/routecraft/commit/7c6425eacf4572b559145630a68af141994f7509) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Three gaps in the defer contract are closed.

  **Breaking: a deferral record carries its format.** `Deferral.format` is an integer the kernel writes, and a resume refuses a record in any other format, older or newer, with `RC5048` ("record format changed") and re-asks through the deferred route's `.error()`. A custom `DeferralStore` persists the field as given; the shipped SQLite store moves to schema version 4 on open, and a row written before the column reads as format `0`. The store conformance suite checks the round trip.

  **A deferral parks the exchange it was raised for, once.** The signal `ctx.defer()` rejects with could be kept by a step and thrown on a later exchange, parking that exchange at a site it never reached. It is now `RC5032`.

  **Only `.log()` is left out of the step digest.** The exemption was a registered symbol any step could carry, which let a step change what runs after an approval without the digest moving. It is now held by the kernel and set by the route builder alone.

  `restrict-continuation-minting` also flags `lookupOf(exchange, CONTINUATIONS).signer.mint()`.

- [#1049](https://github.com/routecraftjs/routecraft/pull/1049) [`924822d`](https://github.com/routecraftjs/routecraft/commit/924822d29f5f24c8b8f2b1d90f7ace841d56e92b) Thanks [@ex0b1t](https://github.com/ex0b1t)! - **Breaking (canary only):** the credential store port is now `routecraft.credentials@2`. `CredentialStore.list()` returns each owner with its version and times and never its value (`CredentialRecord`), and takes an optional `prefix`; read a value with `get`. `callerCredentialPrefix(base, holder?)` builds the prefix that lists one client's callers, or one holder's grants. A store no longer remembers removed owners: the shipped stores draw every version from one counter per store, so a version is still never issued twice for one owner, and the SQLite store's upgrade drops the table that kept each removed caller's issuer and subject. The connections screen of the MCP gateway now reads only the asking person's records, and a client's other holders only when the client has a `mayConnect` rule; it unseals a value only for a row it shows. `credentialStoreConformance` in `@routecraft/testing` is the suite a store of your own runs against itself.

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

- [#1137](https://github.com/routecraftjs/routecraft/pull/1137) [`b7d7e2e`](https://github.com/routecraftjs/routecraft/commit/b7d7e2e2e0adc1f35552416df34af8a0e5ec1bc7) Thanks [@ex0b1t](https://github.com/ex0b1t)! - An agent session can be removed. `context.lookup(AGENTS).sessions().remove(id)` deletes the conversation with its stored continuation, denies the approvals its background tools wait for, and announces each on `route:exchange:denied` with the reason `agent session removed`. A turn that is still running answers its caller and writes nothing back; a retry of its step does not send the message again; a later message under the same id opens a new conversation that shares nothing with the old one.

  Breaking:

  - `SessionStore.remove(key, { ifVersion? })` answers whether it removed a record, and `create` does not always start at version 1: a store never issues a version twice. The SQLite session store migrates itself.
  - `DeferralStore.remove(id)` is new and required. It deletes a settled record and refuses a waiting one. `deferralStoreConformance` tests it.
  - The continuation a session stores between turns is deleted once its turn has run, and no longer listed among the settled deferrals.

- [#964](https://github.com/routecraftjs/routecraft/pull/964) [`f24061c`](https://github.com/routecraftjs/routecraft/commit/f24061c4129fa37357639e66d2397044ca557e6e) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Steps state their identity, and the continuation digest and the cache read it from one walk.

  The digest that refuses a resume after a route changed (`RC5048`) used to miss an edit inside a `.choice()` branch or a `.multicast()` path, a `.dispatch()` strategy or weight, a wrapper such as `.retry()` and its options, a header's literal value, a schema in the tail, and the options of any helper that returns a closure (`authorize({ roles })` read the same whatever roles it was given). It also digested Routecraft's own source text, so an upgrade could move it. Both are fixed: every core step, wrapper and helper states `{ kind, version?, options? }`, options are encoded canonically, and a user's function is digested by its source. The refusal now names the first step that differs.

  New public API: the `IDENTITY` symbol protocol for a raw step or adapter, `secret(value)` (digests as a constant, so rotating a credential re-asks nothing), `versioned(value, id)`, `identified(target, identity)` for a helper that returns a function, `step(impl, { identity: { version, options } })` for a plugin's catalogue step (`options` replaces the recorded arguments), the `Identity`, `IdentifiedStep` and `IdentifiedAdapter` types, and `describeIdentity(steps)` in `@routecraft/testing`. A route logs the new `RC5071` warning once at start for each value the digest cannot see into, in what a resume would run and in what a default cache key stands for. `.log()` and `.debug()` are left out of the digest. In `@routecraft/ai`, `tools()` and `fromFile()` are identified by their arguments.

  **Breaking**

  - Every deferral parked by an earlier release is refused once with `RC5048` on its first resume, into the deferred route's `.error()`, because its stored digest cannot be compared with the new format. Default `.cache()` keys change too, which costs one cold cache.
  - A custom `WrapperStep` implements `protected readonly wrapperKind` and `protected identityOptions()` in place of `describeOptions()`.
  - `NestedSteps.predicate` is `NestedSteps.selector`.

- [#1121](https://github.com/routecraftjs/routecraft/pull/1121) [`8f5837e`](https://github.com/routecraftjs/routecraft/commit/8f5837edc19f13161778729df27dd00d3e1dcca3) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Parked runs can be listed by deadline: `continuations.listByDeadline({ state, routeId, limit, after })` starts with the run that expires first and puts those without a deadline last. `continuations.pending()` says how many runs wait and since when the oldest one does, without listing them. Both are also on `continuationsOf(exchange)`.

  **Breaking for a custom `DeferralStore`:** it implements `listByDeadline(query)`. The store conformance suite covers the order, the page boundary at the runs without a deadline, and both filters. The SQLite store adds two indexes the first time it opens an existing file; an earlier 0.8 canary refuses that file afterwards.

### Patch Changes

- [#873](https://github.com/routecraftjs/routecraft/pull/873) [`a030856`](https://github.com/routecraftjs/routecraft/commit/a0308567b9f7e62da7b640ec6c01fa427d3e1109) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `ContextBuilder.routes()` and the test context's `routes()` take any number of arguments, each a route, a builder, or a list of either, so `routes(a, b, c)` registers all three. It read only the first and dropped the rest without a word wherever types are not checked: plain JavaScript, esbuild, `node --experimental-strip-types`. The argument type is exported as `RoutesArgument`. `craft exec --help` now says typed input is piped as JSON on stdin.

- [#1138](https://github.com/routecraftjs/routecraft/pull/1138) [`22156b2`](https://github.com/routecraftjs/routecraft/commit/22156b2318263701ba5af3303d494d1b7abc52fb) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Setting the system clock no longer disturbs event durations or the pacing inside a process. The durations on events come from a monotonic timer, and so do the waits: `timer()` with `fixedRate` keeps ticking after the clock is set back, `.throttle()`, `.sample()` and `.circuitBreaker()` keep their windows, and the MCP client keeps its refresh and idle times. A test that moves only `Date` therefore no longer skips such a window. Expiries and retention stay on the system clock.

  Two reports are corrected. A failed or refused `.split()` item reports its own duration, not that of the whole run. A failure in an `exit` hook or in `.output()` is reported on the exchange the run started with, also after a `.split()` without `.aggregate()`, and says how long the run took instead of 0.

- [#1036](https://github.com/routecraftjs/routecraft/pull/1036) [`f597901`](https://github.com/routecraftjs/routecraft/commit/f597901032a7495618c84e2d5246efefb6d2226f) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The deferral and agent session listings are ops routes. `GET /ops/deferrals`, `GET /ops/deferrals/{id}`, `GET /ops/agent-sessions` and `GET /ops/agent-sessions/{session}` keep their paths, filters, paging and page envelope, and each now admits a caller carrying its own scope (`ops:deferrals:read`, `ops:agent-sessions:read`) or the introspection tier's. A deferral summary names the deferred exchange (`exchangeId`) and who it ran as (`principal`, subject and issuer only), so anyone who may read the listing now sees the subject and issuer of each user with parked work; on an open introspection tier that is every caller. The SQLite store reads both from the stored exchange inside the listing query, so its file format is unchanged, and `deferralStoreConformance` now expects a custom store's `list` to return them.

  Breaking: contributed ops resources are removed. `registerOpsResource()`, the `OpsResource` type and `OPS.registerResource()` / `hasResource()` are gone; a plugin serves the same collection as an ops route with `opsRoute()`, and pages it with `parsePageQuery`, `takePage` and `decodeCursor` as before. On these paths a wrong method answers 405 with `{ error, allowed }` before any credential check, a store failure answers the framework's 500 body carrying the code, the 403 for a missing scope names both accepted scopes with `scope_mode: "any"`, and `HEAD` runs the same read as `GET`.

## 0.7.2

## 0.7.1

## 0.7.0

### Minor Changes

- [#695](https://github.com/routecraftjs/routecraft/pull/695) [`2ad7da5`](https://github.com/routecraftjs/routecraft/commit/2ad7da560cc1fd885095b1c563e65631ccdf473c) Thanks [@mikemikimike](https://github.com/mikemikimike)! - Expose context-level logger calls through a separately restored `t.contextLogger` spy.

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

- [#774](https://github.com/routecraftjs/routecraft/pull/774) [`a224251`](https://github.com/routecraftjs/routecraft/commit/a2242515d1e9329d93225b9bb2fca91a3663671f) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Deferral store, records, and signed resume tokens ([#549](https://github.com/routecraftjs/routecraft/issues/549), slice 1 of [#417](https://github.com/routecraftjs/routecraft/issues/417)).

  The persistence and identity layer for deferred exchanges. No DSL and no executor changes yet: `.defer()` and `.resume()` arrive in [#550](https://github.com/routecraftjs/routecraft/issues/550), and TTL plus the expiry sweeper in [#551](https://github.com/routecraftjs/routecraft/issues/551). This slice ships the foundation those build on, in core rather than in `@routecraft/ai`, because the store is shared by plain capabilities, human approvals, and the agent tier alike.

  **The record and the contract.** `Deferral` is a deferred exchange plus everything needed to revive it: route, position, continuation hash, serialized exchange, resume-payload schema, action fingerprint, state, and the resume receipt. `stepState` is one opaque slot the store never interprets, which is what lets the agent tier share this store instead of growing a second one. `DeferralStore` is async throughout and its state transitions are compare-and-swap rather than read-then-write, so a resume racing the sweeper has exactly one winner and multi-node coordination stays addable later.

  **Two backends, one contract suite.** `MemoryDeferralStore` for tests and ephemeral use; `SqliteDeferralStore` as the durable default. The sqlite backend runs on a per-runtime driver split: `bun:sqlite` under Bun, `better-sqlite3` as a new optional peer under Node via `loadOptionalPeer` (`RC5017` with an install hint). `node:sqlite` is deferred; the version matrix behind that call and its graduation condition are recorded in the driver's JSDoc. Both backends pass the same contract suite, and the sqlite one passes it under Bun and Node.

  **Signed resume tokens.** HMAC-SHA256, base64url, mintable before the deferring step runs so a notification step can send a working resume link. The signing secret is required configuration, read from `ROUTECRAFT_DEFERRAL_SECRET` or `deferral: { secret }`, and its absence is a build-time `RC5040` rather than a surprise on the first defer. At least 32 bytes are required, because a token holder can guess the secret offline without limit. It is never generated into the store. `testContext()`, `NODE_ENV=development` and `NODE_ENV=test` mint an ephemeral in-memory key.

  **Continuation hashing.** `continuationHash` covers steps `N+1` to the end plus the resume-payload schema, not the whole pipeline, so a deploy that touches code before the defer point does not invalidate approvals in flight while a change to what the approval authorizes still does. A step contributes its inline lambdas, its adapter's options, and the arguments its factory was called with, so repointing a destination after the defer point (`file({ path: a })` to `b`, or a dynamic path callback) invalidates a deferred approval rather than resuming it into a write somewhere else. It covers step definitions only, never the behaviour of what the tail calls. `actionFingerprint` binds an approval to the exact operation it authorized.

  **Serialization is a security boundary.** `serializeExchange` refuses anything but plain JSON data with `RC5042`, naming the path that failed, which is what keeps live resolvers out of the store; `Date` round-trips faithfully through a reserved envelope that body data cannot forge. Symbol-keyed properties are refused rather than silently dropped, and `__proto__` is written without going through the inherited setter, so a field named that survives the round trip instead of vanishing. Values carrying the reserved `Secret` brand are refused ahead of [#526](https://github.com/routecraftjs/routecraft/issues/526). A rehydrated principal is marked restored rather than authentic ([#355](https://github.com/routecraftjs/routecraft/issues/355)), so `authorize()` rejects it with the new `RC5043` instead of trusting a shape read off disk.

  **Running a 0.7.0 canary? Your deferral database does not come with you.** A canary kept deferred exchanges under the suspension name, so on defaults the release reads a different file (`.routecraft/deferrals.db` rather than `.routecraft/suspensions.db`), creates it empty, and never opens the old one: those records are abandoned rather than migrated, and the old file is yours to delete. If you carried a configured path over to `deferral: { store }` or `ROUTECRAFT_DEFERRAL_STORE` unchanged, the release opens that file, does not recognise it as a deferral store, and refuses at boot with `RC5044`; delete that database or point the setting at a new path. Either way no canary record is carried into the release.

  New config key `deferral`, new store key `DEFERRAL_RUNTIME`, new error codes `RC5040` to `RC5045`, and new exports `markRestored` / `isRestored`. `DeferralStore` carries a `purgeSettled(before)` retention method so a long-running process does not accumulate every exchange that ever deferred; the sweeper wires it up in the lifecycle slice.

- [#774](https://github.com/routecraftjs/routecraft/pull/774) [`a224251`](https://github.com/routecraftjs/routecraft/commit/a2242515d1e9329d93225b9bb2fca91a3663671f) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Durable agents: `ctx.defer()` defers the tool loop through the core deferral store, the loop survives restarts and resumes mid-conversation, MCP advertises and carries the acknowledgment, and a cancelled run fails honestly ([#268](https://github.com/routecraftjs/routecraft/issues/268), [#269](https://github.com/routecraftjs/routecraft/issues/269), [#552](https://github.com/routecraftjs/routecraft/issues/552), [#581](https://github.com/routecraftjs/routecraft/issues/581)).

  **`ctx.defer({ schema?, ttl?, meta? })` on `FnHandlerContext`.** A handler that cannot answer now returns the sentinel; the runtime flushes the batch's in-flight siblings (their real results persist), stops the loop, and defers the exchange with `stepState = { agentId, messages, deferredToolCallId, turnsUsed, usage? }`. Execution one replies with the core `Deferred` value; there is no agent-specific result type, which is what makes nested escalation work. `ctx.deferralId` and `ctx.deferral` (`{ id, token }`) are populated before the handler runs so an approval request can carry a working resume link. `DeferError` stays honoured as the throw-form escape hatch and now carries `schema` / `ttl` / `meta`; its JSDoc names the footgun (a handler's own `try/catch` swallows a thrown deferral, which the sentinel cannot reproduce). Either form defers with no declared contract when `schema` is omitted.

  **Rehydration.** A resume re-enters the agent step with the payload swapped into the deferred call's tool result; the system prompt, blocks, and tools are re-resolved live (only resolved strings ever persist, and `lifetime: "context"` blocks stay in the running context). The `maxTurns` budget and the accumulated token spend survive the deferral, so a cancelled resumed run reports the whole run's cost; a run resuming with the budget exhausted takes the ordinary max-turns path. Two defer signals in one batch produce exactly one deferral: the first in the model's own emission order wins and the loser becomes a retryable tool error the resumed model sees.

  **Refusals.** `ctx.defer()` outside an agent dispatch on a route-bound exchange refuses with the new `AI1006` at the call, writing nothing. Rehydration state the agent cannot re-enter (malformed `stepState`, a route rebound to a different agent, a thread missing the deferred call) fails with the new `AI1007`. An unconfigured context fails the deferral with `RC5052` naming the one config line.

  **MCP carries Deferred ([#581](https://github.com/routecraftjs/routecraft/issues/581)).** A tool whose route can defer (a static `.defer()`, or an agent step, whose tools MAY defer) and declares `.output()` advertises `outputSchema` as the derived `oneOf: [Output, Deferred]`; the author declares only the output arm. The acknowledgment rides `structuredContent` on an ordinary `isError: false` result, and the deferral emits the new `plugin:mcp:tool:deferred` `{ tool, deferralId }` instead of `completed`: a deferred run reported as finished is a false receipt. `McpTool.outputSchema`'s root type loosens to admit the `oneOf` root.

  **Cooperative cancellation ([#552](https://github.com/routecraftjs/routecraft/issues/552)).** The dispatch signal now merges the route's signal with the step's, so a route-scope `.timeout()` reaches the model call instead of letting an abandoned run finish the turn and discard it; the signal is checked between turns and reaches `Direct(...)` tool dispatch, which refuses to start after an abort and unwinds promptly mid-flight (the downstream route finishes under its own lifecycle). A cancelled run fails with the new `AI1005`, whose `cause` is the exported `AgentCancellationCause` carrying typed `turnsUsed` and `usage` fields (cache tokens included) instead of returning a partial `AgentResult` that reads like success. Parent-cancels-sub-agents is specced (skipped test) and lands with [#226](https://github.com/routecraftjs/routecraft/issues/226). The `AI1xxx` range's charter widens to "agent blocks, configuration, and runtime".

  **Breaking.** `FnHandlerContext.checkpointId` is renamed `deferralId` (the v0 rename [#417](https://github.com/routecraftjs/routecraft/issues/417) recorded; it was a stub nothing populated). `FnHandlerContext` gains a required `defer` member, so hand-built handler contexts must provide one; `makeFnHandlerContext` and `testFn` both do, and `@routecraft/testing`'s `TestFnHandlerContext` now includes a structural `defer` that returns the sentinel shape for assertions without deferring anything.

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

### Patch Changes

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

- [#678](https://github.com/routecraftjs/routecraft/pull/678) [`4f6e503`](https://github.com/routecraftjs/routecraft/commit/4f6e503d3bf4d6d85cad89aec0352496d7954b5b) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `startAndWaitReady()` no longer rejects when a startup exchange fails while another source is still coming up.

  `awaitRoutesReady` rejected on any `context:error`, which treated two different things as one: a route or plugin that failed to START, and an exchange that failed while RUNNING. The distinction was already in the payload, since the pipeline attaches the exchange it was executing and every start-path emitter leaves it undefined, so the guard now settles only on the bare form.

  The conflation made a whole shape of route untestable. A route with a startup-firing source (`simple()` alongside a `cron()`, the usual way to run a scheduled probe once at boot) emits its first exchange immediately, while a sibling source that readies behind a lazy driver import does not. `route:started` waits for every source, so a failing startup exchange lands first, and the caller got a rejection out of `startAndWaitReady()` rather than a started context. The failure was in `errors` the whole time; a test asserting on it never reached the assertion.

  It also read as a flake rather than as this. Which side won depended on whether the sibling's driver import was already warm, so the same test passed alone, passed in one file order, and failed in another.

  A route or plugin that genuinely fails to start still rejects, and still fails fast rather than timing out with no cause named.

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
