# Plugin Architecture

Routecraft is a small kernel and a set of plugins. Every feature we ship is a
plugin that reaches the kernel through the same sockets a third party uses,
and no first-party package reaches the kernel through a path a third party
cannot. This standard is the contract that claim rests on: what the kernel
owns, what a plugin declares, how the route chain is ordered, and where every
first-party feature now lives.

The [plugins reference](../apps/routecraft.dev/app/content/docs/reference/plugins/index.mdx)
explains the model to a consumer. This standard says how it is built, and
records every migration decision the design left open.

---

## 1. The kernel and its boundary

The kernel lives in `packages/routecraft/src/kernel/`. It owns five things and
implements none of what plugs into them:

| The kernel owns                                                     | Where                                      |
| ------------------------------------------------------------------- | ------------------------------------------ |
| Lifecycle: install, order, bind, freeze, start, stop                | `kernel/host.ts`, driven by `CraftContext` |
| Resolution: every required port resolved to one provider            | `kernel/host.ts`                           |
| Ordering: hooks placed in the slots of the fixed chain              | `kernel/hooks.ts`                          |
| Execution: one exchange through a route                             | `pipeline/executor.ts` (unchanged home)    |
| Continuation: how a parked exchange is written, claimed and resumed | `kernel/continuation/`                     |

The kernel never imports a plugin module. `test/kernel-boundary.bun.test.ts`
reads the direct import edges of `kernel/`, `pipeline/`, `context.ts`,
`route.ts`, `builder.ts`, `step-builder-base.ts`, `exchange.ts`, `project.ts`
and `config-applier.ts`, and fails on any edge into `plugins/`, `auth/` or
`adapters/direct/`. A new kernel file joins the check by living in one of
those places. Where the kernel needs a plugin's service, the contract lives in
the kernel and the plugin provides it: `kernel/direct.ts` declares `DIRECT`,
and a route forwards from an error handler through `DIRECT.send()`.
`DirectChannel.subscribe` still takes the `CraftContext`: the one place the
context crosses into an interface a plugin may provide, so a `DIRECT`
replacement's channels receive it.

`CraftContext` stays the runtime host a route and an adapter run inside. It is
not handed to plugins.

## 2. A plugin

A plugin is a plain descriptor, built with `definePlugin()`. Only `id` is
required; every other field is a capability the plugin adds, and a plugin
that adds none of them is still a plugin:

| Field                        | Declares                                                                                                                                                                                                                                                                                                                                                | Read                                |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| `id`                         | identity, dotted (`routecraft.deferral`, `acme.approvals`)                                                                                                                                                                                                                                                                                              | before anything binds               |
| `namespace`                  | the prefix its strings live under; default: last id segment                                                                                                                                                                                                                                                                                             | before anything binds               |
| `requires`                   | ports it cannot run without                                                                                                                                                                                                                                                                                                                             | resolution                          |
| `optional`                   | ports it uses when present                                                                                                                                                                                                                                                                                                                              | resolution                          |
| `provides`                   | ports it offers                                                                                                                                                                                                                                                                                                                                         | resolution                          |
| `replaces`                   | ports whose default provider it displaces                                                                                                                                                                                                                                                                                                               | resolution                          |
| `points`                     | moments it declares and invokes from its own steps                                                                                                                                                                                                                                                                                                      | before anything binds               |
| `facet`                      | `(exchange) => view`: `ex.<namespace>`, computed on every read                                                                                                                                                                                                                                                                                          | static                              |
| `steps`                      | step factories; each key becomes a builder method                                                                                                                                                                                                                                                                                                       | static                              |
| `installs`                   | plugins it brings along: placed ahead of it; a single plugin is installed once per id and never when the application lists that id itself, and two bundles bringing different descriptors under one single id the application does not list as a single plugin is `RC1101`; a repeatable plugin is installed once per descriptor instance wherever it appears, so two bundles bringing their own instances of one id both install, and one instance brought by two bundles installs once | before anything binds               |
| `secretHeaders`              | header names carrying a secret the plugin puts on exchanges; left out of every event snapshot, at any depth of a header (`security.md` section 10) |
| `repeatable`                 | several installs coexist (`id#1`, `id#2`, in list order), listed and brought alike, each distinct descriptor counting once; such a plugin contributes through another plugin's port and may not provide, replace, or declare hooks, points, steps or a facet                                                                                            | before anything binds               |
| `hooks`                      | handlers and wrappers in the chain's slots, each with a phase                                                                                                                                                                                                                                                                                           | static, placed when routes compile  |
| `keepsAlive`                 | the plugin owns a lifetime past the routes (a listener)                                                                                                                                                                                                                                                                                                 | at completion                       |
| `tooling`                    | `{ commands, logins }` for the tools around an application: `craft <namespace> <command>` and `craft connect`. Read off the resolved plugin list without binding |
| `bind(c)`                    | requires, provides, observes, registers routes                                                                                                                                                                                                                                                                                                          | in dependency order                 |
| `start(c)` / `stop(c, info)` | acquires and releases what needs a running application                                                                                                                                                                                                                                                                                                  | after routes start; reverse at stop |

`CraftPlugin` and its `apply` are removed. There is one plugin shape.

`tooling` is the one field no application reads. `pluginTooling(config)`
resolves the plugin list the way the application does and reads it off each
descriptor, so a command or a login works from the options the plugin's
factory closed over, with nothing bound. The kernel validates its shape
(`RC1117`) and learns no verb: which namespaces the command line keeps for
itself is the command line's table (`packages/cli/src/tooling.ts`), checked
there. A command is handed the credential store narrowed to the owners its
own plugin's `logins` declare (`RC5072` for any other), so one plugin's
command does not read another's credential through the tooling surface. That
is a guard against accident, not a sandbox: code in the process is trusted
and can open the store itself. The store tooling opens is the configured
one (`credentials.store`); a plugin that `replaces` `CREDENTIALS` is not
bound when a command runs, so its store is not the one a command or
`craft connect` reaches. Nothing is started, so tooling emits no events: a
command reports through its result and the project's logger. A verb the
command line adds later takes that namespace from plugins, so it is a
breaking change. There
is no process-wide registry of commands or logins: a registry is the second
copy of the plugin list, and it is the one that disagrees.

### The plugin context

`bind`, `start` and `stop` receive a `PluginContext`, never the `CraftContext`:

| Member                                             | What it reaches                                                                                                                |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `require(port)` / `lookup(port)`                   | a declared port's provider; `require` throws, `lookup` answers `undefined`                                                     |
| `provide(port, value)`                             | in `bind` only, a port this plugin declared in `provides`                                                                      |
| `observe(event, handler, options?)` / `emit(event, details, exchange?)` | the event bus                                                                                                                  |
| `onDispose(fn)`                                    | released at stop, LIFO, every one run even when another throws; also when this plugin's own `bind` throws after registering it |
| `routes`                                           | `register(...definitions)` in `bind`; `list()`, `get(id)` and `hooksOf(id)` read views, read-only down the graph (a write is `RC1110`); `canDefer(id)`, whether an exchange on that route can park (false for an unknown id; complete from `start` on, since hooks are placed after `bind`) |
| `execution`                                        | `deliver` (resolves `unknown`; the caller narrows), `trackTask`, `capabilities`, `capability`, `whenStarted`, `requestStop` |
| `continuations`                                    | the read view of parked exchanges and the acts on them: `resume(request, options?)` (a plugin that re-verified the parked identity passes `reidentified`, see section 6), `sweep`, `mintToken`, `rewriteStepState` |
| `application`                                      | the key `applicationState()` files a value under                                                                               |
| `frozen`                                           | true once the last `bind` returned; a provider collecting contributions through its port refuses later ones with `RC1110`      |
| `logger`, `id`, `namespace`                        |                                                                                                                                |

**Adapters** keep their per-context state in `CraftContext.getStore()` /
`setStore()`; that is adapter memory, not a plugin contract. State a plugin
resolves in `bind` for its own adapters is an `applicationState<T>()` holder:
`set(c.application, value)` in `bind`, `of(exchange)` in the adapter. That
holder is for state private to one module: it knows nothing of `replaces`.
Whenever a plugin offers something an adapter or another plugin uses, it is a
port, and the port is the only registry it lives in: a source calls
`context.require(PORT)` or `context.lookup(PORT)`, and an adapter handed an
exchange calls `lookupOf(exchange, PORT)`. An adapter never reads the
`CraftContext` off an exchange, and no store key crosses a plugin boundary.

### Ports

`port<T>("name@version")` returns a token. The identity is the name: the
token's key is `Symbol.for(name)`, so two copies of a contract module in one
process (two installs of one package, a global CLI beside a
project's install) resolve as one port. The version segment carries the
contract: a shape change ships under a new version. A token carrying a port's
name under another key is `RC1103`, at install when a plugin declares it
and at lookup when it is presented at runtime. A plugin requires a
capability, never a plugin.

**The version is a promise.** From the 0.8.0 release the value a consumer
reads under `name@N` keeps its shape for as long as that name exists.
Removing or retyping a member, adding a member a provider must implement, or
changing what a member means ships as `name@N+1`, declared as a new token
beside or instead of the old one. Two versions of one port are two ports: a
`replaces` naming a version nobody provides while a sibling version is
installed is `RC1119`, and an unmet `requires` names the installed sibling
in `RC1104`. `test/port-contracts.bun.test.ts` holds every port exported
from an entry against a committed snapshot of its value type's members, so a
change of shape fails until the version is bumped and the snapshot
regenerated (`UPDATE_PORT_CONTRACTS=1`). The snapshot reads one level:
a change inside a type a member names is the reviewer's to catch.
`RESILIENCE@1` and `ENFORCEMENT@1` are provisional and outside the promise;
see [API Stability](./api-stability.md#port-versions).

**Known equal-reach exception.** The shipped throttle and authorize
providers return raw `Step`s and read route and context internals
(`pipeline/synthetic-steps.ts`), which a third-party provider cannot do with
public exports. This is one place a first-party plugin has more reach
than an outsider, it is why the two ports are provisional, and it closes when
they are reshaped. The kernel's own cache policy reads exchange internals
too; that is kernel code, not a provider.
The ops plugin's dispatch route is the other: it reaches the http door
through an internal source (`dispatchingHttpSource`) that lets the door answer
the dispatched route's caller refusals as its own. No public option sets it,
because naming which route's refusals a door answers is a trust decision.
The third is `LOG_SINK`, the internal port through which the context hands
every log line to telemetry: a plugin that replaces telemetry gets the lines
only from the `logger` the application passes.

**`@routecraft/routecraft/internal` is not part of equal reach.** It holds
what sibling `@routecraft/*` packages share (the adapter-override hooks
behind `@routecraft/testing`, shared build helpers) and nothing a plugin
needs to be written: the outsider suites build against the main entry alone.
A capability an outsider needs gets a public export there; see
[API Stability](./api-stability.md).

One copy of the kernel per process is the supported configuration. Ports
resolve across copies, but the bindings a door trusts for a refusal
(`RC5068`, `RC5065`, `RC5049`, `RC5038`) are module-local, so a refusal
raised by one copy is answered by a door of the other as a plain failure.
The context warns at build when it finds more than one copy loaded.

### Lifecycle

1. **Identity.** One plugin per id (`RC1101`), one per namespace (`RC1102`),
   one key per port name, the one `port()` mints (`RC1103`).
2. **Resolution.** Every required port resolves to one provider (`RC1104`). Two
   providers neither of which declares `replaces` is `RC1105`, naming both. A
   `replaces` for a port the plugin does not also `provides`, or two plugins
   replacing one port, is `RC1106`.
3. **Order.** A topological sort over requires and optional edges; ties keep
   list order. A repeatable plugin also binds ahead of every other consumer of
   the ports it uses, so a plugin reading what was contributed (ACP building a
   route per registered agent) sees every contribution wherever it was listed.
   A contributor that already reaches a consumer, through the declared edges
   or a contributor edge added before it, binds after that consumer instead,
   which then does not see its contribution: the edge would close a cycle the
   declared graph does not have. A cycle is `RC1107` with the edges.
4. **Bind**, in that order. `require` of an undeclared port is `RC1108`; a
   declared `provides` left unprovided after `bind`, or a `provide` of an
   undeclared port, is `RC1109`.
5. **Freeze.** Anything a plugin context is asked to accept after the last
   `bind` is `RC1110`.
6. **Compile.** Routes register; every hook is placed; a route that needs a
   port nobody provides is `RC1111`; a hook naming a slot or point that does
   not exist is `RC1112`.
7. **Start.** Routes start and signal readiness, then each plugin's `start`.
8. **Stop.** Reverse order, consumers before providers, failures aggregated.

The unwind, readiness and teardown guarantees of
[Plugin Lifecycle](./plugin-lifecycle.md) hold: a failed bind or start tears
down exactly what bound, in reverse, and the original error surfaces
unchanged. A start refused before any route runs (`RC1111`, `RC5052`) stops
the plugins bound at build, since its caller has no reason to.

Events: `plugin:binding`, `plugin:bound`, `plugin:starting`,
`plugin:started`, `plugin:stopping`, `plugin:stopped`, each carrying the
plugin's real `id`.

### Config keys

`registerConfigApplier(key, factory)` stays: a config key is how an
application installs a plugin with options in one line (`deferral: {}`,
`http: {...}`). The factory returns a plugin descriptor and is pure, because
`defineProject` and the application each call it. A key and an explicit
plugin with the same id is `RC1101`. A key whose plugin adds steps or a facet
merges its plugin type into `ConfigKeyPlugins` beside the applier, so a
project that sets the key is typed by it without naming the plugin.

### Default plugins

Installed in every application, ahead of its own plugins:
`routecraft.direct`, `routecraft.resilience`, `routecraft.cache`,
`routecraft.principals`, `routecraft.auth`, `routecraft.credentials`. An application plugin with the
same id takes a default's place; a plugin that `replaces` a default's port is
selected over it. Each shipped plugin's module registers it once when the
package loads (`registerShippedPlugin(factory, { default })`, internal): the
id, steps and facet are read from the descriptor, so nothing restates them.
They are defaults because they are installed by default, not because the
kernel knows their names. The registry is module-local, so a second copy of
the package never installs its defaults into the first copy's applications.
Ahead, so the application's plugins keep their relative order: a plugin that
requires a default binds after it either way.

A third party cannot be a default plugin. It reaches any position a default
fills by naming that port in `replaces`, one port at a time, and an application opts into it by listing it. A
shipped plugin that is not a default and whose steps or facet a route can
reach registers a remedy sentence (`registerShippedPlugin(factory, { remedy
})`), which the `RC1111` raised for its facet quotes, so the fault names the
config key to add.

## 3. The chain

The chain around every route has a fixed order. Two kinds of place:

- A **position** belongs to the framework and holds one thing. A plugin may
  replace what fills it through the position's port. It cannot move, remove or
  add one.
- A **slot** sits between positions. Any number of plugins add hooks there.

| In order                              | Kind      | Filled by                                    |
| ------------------------------------- | --------- | -------------------------------------------- |
| `error`                               | slot      | hooks; the route's own `.error()` runs first |
| `beforeAuth`                          | slot      | hooks                                        |
| `authorize`                           | position  | `ENFORCEMENT` (auth plugin)                  |
| `afterAuth`                           | slot      | hooks                                        |
| `parse`, `input`                      | positions | the kernel; not replaceable                  |
| `admitted`                            | slot      | hooks                                        |
| `throttle`, `circuitBreaker`, `retry` | positions | `RESILIENCE`                                 |
| `perAttempt`                          | slot      | wrappers                                     |
| `timeout`, `concurrency`              | positions | `RESILIENCE`                                 |
| `cacheCheck`                          | position  | the kernel, over `CACHE_STORE` |
| the pipeline                          |           | the route's steps; `step` hooks around each  |
| `cacheStore`                          | position  | the kernel, over `CACHE_STORE` |
| `exit`                                | slot      | hooks, over completed exchanges only         |

### Phases and order

A hook names a slot and a phase, never another plugin.

| Phase      | May                                    | Enforced                                       |
| ---------- | -------------------------------------- | ---------------------------------------------- |
| `observe`  | read                                   | returning anything but `undefined` is `RC1115` |
| `mutate`   | return a changed exchange              |                                                |
| `validate` | allow, or refuse with `outcome.refuse(reason)` | returning a changed exchange is `RC1115`       |

A slot runs observe, then mutate, then validate. A refusal in `exit` stops the
reply. In the `error` slot `mutate` is the deciding phase: a
hook answers with a value or an outcome, or `undefined` to pass, and the first
answer decides. It does not hear a refusal the route itself decided; an
`observe` hook does. Inside a phase, hooks run in
the order the application lists the plugins.

A refusal throws `RC5068` naming the hook (or, for a route's own `.validate()` step or a plugin step declared `step(fn, { refuses: true })` answering `outcome.refuse()`, the step's label), its kind and its reason, which reaches the
`error` slot like any failure. Those three check. An
`.error()` handler, or a deciding `error` hook, is the fourth place a refusal
is written and the only one that may give it a `body` or `headers`; an
outcome from any other step is `RC5032`. A refusal is not retryable, so a refusing step should throw an
outage as a plain error, which `.retry()` still retries.

The `step` slot is the one slot inside the pipeline. Its hooks declare `when:
"before" | "after"` and run around every step the author wrote, nested branches
included, and around none of the framework's own steps (positions, slot steps,
`parse`, `input`). A wrapped step is one step. The hook sees what enters the
step and what it produced, never what the adapter does inside: adapters stay
black boxes, and nothing is asked of them beyond the factory arguments they
already record (`info.step.args`). A `before` `validate` hook that declares
`mayDefer` parks through `info.defer()` at the step's error-path site, so the
resume re-runs the step and the parking hook decides it first
(`info.resumed`). The park reuses the error-path record (`origin: "step"`,
`handler` the hook id), so the resume door reads the hook's `input` back live
exactly as it does an error hook's.

Two mutate hooks writing the same header in one slot: the later wins and the
framework warns once per route naming both. A hook that declares `writes`
moves that warning to start. A mutate hook may not write an engine-owned
header (`routecraft.id`, `routecraft.route`, `routecraft.operation`,
`routecraft.source`, `routecraft.split_hierarchy`,
`routecraft.correlation_id`, `routecraft.causation_id`, `routecraft.trace.parent`,
`routecraft.journey.joined`): that is `RC1115`, the contract `.header()`
enforces.

Hooks at a point another plugin declares go under `hooks.points`, keyed by
point name, so the slot keys stay closed and a misspelled slot is a compile
error.

Points ship with no shipped consumer, which the positioning check
challenged. Overruled by Jaco on 2026-10-08: a point is the extension
point a third-party plugin offers to other plugins, and the framework's own
plugins not needing one yet says nothing about an ecosystem plugin's need.
The check's holder watches for the pattern: a second concept kept on the
same reasoning is the signal, not this one.

Every hook names itself with `id`, and `hooks.order` and `hooks.disable`
address it as `pluginId/id`; a hook without one is `RC1117`. The name is
part of the plugin's public surface, so it is stable across releases. The
application settles conflicts, in config:

```ts
hooks: {
  order: { "beforeAuth/mutate": ["legacy", "tenancy"] },
  disable: ["legacy/setTenantFromPath"],
}
```

A name in `order` or `disable` that matches no hook is `RC1112`. A name
repeated in one `order` list is `RC1112` too: a hook runs once per exchange. `disable`
applies to slots; a position is never switched off.

### Selecting by source

A hook narrows to the exchanges some sources admitted with `sources`, a
non-empty list of adapter ids matched against `sourceOf(exchange)`. It is
ANDed with `routes` / `tags`. `perAttempt` cannot take it (`RC1115`): its
wrappers are placed when the route is built, before an exchange exists. The
selector exists so a hook that supplies a principal for one door, the
command line, does not supply it for every other door on the route. It is
not authentication: it names a door, not a caller.

### Survival

Every hook declares the run kinds it applies to (`normal`, `resume`,
`debounce`, `errorChannel`) with `runs`, defaulting to `normal` only. The
`error` slot is the exception and defaults to every kind: a failure on a
resumed or released run is still the route's failure, and a handler that
heard only first runs would miss exactly the failures a park produces. The
per-position table in `pipeline/chain-policy.ts` stays the source for
positions.

The run carries its kind, independent of which hooks exist: a resume, a
debounce release and an error-channel re-entry each report their own kind to
the `error` slot, to points and to `perAttempt`. Detached runs re-enter below
admission, so `beforeAuth`, `afterAuth` and `admitted` never run on them,
with one exception: an admission resume (a park raised before the route
admitted the exchange) completes the admission its first run never reached,
so it runs `afterAuth` and `admitted` around the `authorize` it re-runs.
`beforeAuth` ran on the first run and does not run again. Those two slots
see the admission as kind `normal`, so a hook keeping the default `runs`
guards it, while the `error` slot, points and `perAttempt` see the same run
as kind `resume`. A hook in `beforeAuth`, `afterAuth` or `admitted` whose
`runs` leaves `normal` out could never run, so it is refused at install
(`RC1115`).

A `perAttempt` wrapper calls `proceed()` once. A second call is `RC1115`, and
an attempt the wrapper started is settled before the slot settles even when
the wrapper did not await it, so retry never runs two attempts at once.
A wrapper surrounds the attempts of the route-scope chain: a `.retry()`
placed after `.from()` is a step inside the route's work, so its attempts run
inside one wrapper call. Wrappers run in plugin list order; `hooks.order` has
no entry for `perAttempt`, which has no phases.

## 4. Steps, the project, and facets

```ts
export const dedupe = definePlugin({
  id: "acme.dedupe",
  steps: {
    dedupe: (opts: { key: (body: Order) => string }) =>
      step<Order, Order>(async (exchange) => ...),
  },
});

export const { craft } = defineProject({ plugins: [dedupe] });
craft().id("orders").from(source).dedupe({ key: (o) => o.id }).to(sink);
```

- `step<In, Out>(execute)` builds a typed step. The method exists when the
  current body is assignable to `In` and returns the builder at `Out`.
- `Body` is a placeholder type: `step<Body, Body>` with `(fn: (b: Body) => ...)`
  in the factory's arguments gives a body-preserving method typed at whatever
  the body is when it is called.
- A step whose type depends on a call-site generic (`.defer<Schema>()`)
  declares its method type by merging into `StepMethods<S, This>` under its
  namespace. The `steps` entry still provides the runtime.
- `defineProject({ plugins, ...config })` returns `{ craft, config, plugins }`.
  It composes the plugins exactly as the application does (the defaults
  first, then the config-key plugins and the listed ones, each brought
  plugin placed ahead of the first plugin that brings it), so its
  `craft` has exactly the installed steps. Its types are the listed plugins,
  the plugin each set config key brings that declares itself in
  `ConfigKeyPlugins`, the defaults no listed or config-key plugin displaces
  by literal id, and what all of those bring through `installs` unless the
  application already holds that id. A plugin typed with a plain `string`
  id displaces nothing and keeps nothing out, the way an unknown id does at
  runtime; two different brought single plugins with one id are `RC1101` at
  install unless the application lists that id as a single plugin itself,
  and then the listed one is the type, so the union the types would otherwise carry never reaches a
  running application (repeatable descriptors each install). A step or facet of an uninstalled plugin is a
  compile error; a plugin step's callables typed with `Exchange<Body>` see
  the route's facets, as the built-in callables do.
- The root `craft()` export is typed by the catalogue `@routecraft/routecraft`
  ships. A route using an uninstalled plugin's step refuses to start
  (`RC1111`); reading an uninstalled plugin's facet fails with `RC1111` at
  the read.
- A step factory builds a new step per call: the method labels and tags what
  it returns, and a step it already returned (or a frozen one) is `RC1116`.
  A step named like a builder method or field is `RC1116` too.
- `wrappers` and `routeOptions` give a plugin the reach of the core dual-mode
  wrappers. A `wrappers` entry returns the fold `wrapper(run, identity)` builds
  (a `WrapperStep`, so `RC5003`, stacking order and the identity walk are the
  core wrappers'), pushed onto the pending-wrapper stack after `.from()`. A
  `routeOptions` entry returns a value stored per call under
  `RouteDefinition.pluginOptions[pluginId][name]`, a non-chain field the
  declaring plugin reads in its own hooks. One name in both is one method
  whose position picks the mode; a name that is also a step or another
  plugin's method is `RC1116`. A hook declared `uses: true` applies only to
  routes that call one of its plugin's methods, so a `mayDefer` hook behind
  a route method leaves every other route undeferrable.
- `stepOptions` attach a value to the next step instead of folding around
  it: stamped on the outermost fold, read by the declaring plugin's `step`
  hooks as `info.step.options[pluginId][name]`, folded into the continuation
  digest. Use one when the plugin must refuse or park at the step, which a
  wrapper cannot. A pending one with no step after it is `RC2001`, as a
  pending wrapper is, in a branch too. One name in `routeOptions` and
  `stepOptions` is one method; one in `wrappers` and `stepOptions` is `RC1116`.
- `test/type-budget.bun.test.ts` installs ten plugins and fails when `tsc` over
  the fixture exceeds its time budget or a wrong argument stops producing a
  readable error.

Facets: a plugin's facet is `ex.<namespace>`, typed in project routes,
computed from body and headers on every read, never stored. The kernel defines
the getter; the exchange's own fields (`id`, `headers`, `body`, `logger`,
`context`) and its prototype's members are reserved (`RC1114`).
`ex.principal` is removed: it is `ex.auth.principal`, and library code reads
`principalOf(exchange)`. An adapter option callback (`http()`'s `headers`,
`llm()`'s `user`) gets a plain `Exchange` even when written inline in a
route, because the adapter is built before the builder sees it; it reads a
plugin's state through the plugin's exported `xxxOf(exchange)`, which a
plugin offering a facet such a callback needs must export.

`registerDsl` and the `StepBuilderBase` augmentation are removed. The sugar
`.log()`, `.map()` and `.schema()` are ordinary builder methods.

A raw step that runs steps of its own reports them through `NESTED_STEPS`
(`NestingStep`, `NestedSteps`), a registered symbol the walks of a route's
step tree read: plugin ownership (`RC1111` at start), the positions a route
needs, the continuation digest and the defer-site resolver. A step that
hides its nested steps hides them from all four, and a park inside it is
`RC5051`; a step-scope wrapper forwards the protocol. A step that
establishes the principal carries `AUTHENTICATES`, the registered mark the
builder reads to refuse a route-scope `.cache()` above it (`RC5003`). Both
are registered symbols rather than classes so the package's other build, or
a step of yours, is seen the same way.

## 5. Where every first-party feature lives

| Plugin                                                                   | Provides                                                             | Steps / hooks / facet                             |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------- | ------------------------------------------------- |
| `routecraft.direct`                                                      | `DIRECT` (endpoint registry, options)                                |                                                   |
| `routecraft.resilience`                                                  | `RESILIENCE` (throttle, circuitBreaker, retry, timeout, concurrency) |                                                   |
| `routecraft.cache`                                                       | `CACHE_STORE` (where `.cache()` keeps its entries) |                                                   |
| `routecraft.principals`                                                  | `AUTHORITY` (mint, brand, isAuthentic, restore, isRestored, read)    |                                                   |
| `routecraft.auth`                                                        | `ENFORCEMENT`                                                        | steps `authenticate`, `delegate`; facet `ex.auth` |
| `routecraft.credentials`                                                 | `CREDENTIALS` (upstream credentials by owner, compare-and-swap)      |                                                   |
| `routecraft.deferral`                                                    | `CONTINUATIONS` (store, signer, default deadline)                    | steps `defer`, `resume`; facet `ex.deferral`      |
| `routecraft.telemetry`                                                   | `TRACE_SPANS` (live exchange span for an outbound `traceparent`), `TELEMETRY` (store reader), `METER` (counters and histograms kept as rollups), `LOG_SINK` (internal: the context copies its log lines to it) | observes                                          |
| `routecraft.servers`                                                     | `WEB_INGRESS`                                                        |                                                   |
| `routecraft.http`                                                        | `HTTP`                                                               |                                                   |
| `routecraft.ops`                                                         | `OPS` (health, the ops mount and its scopes, indicators)              |                                                   |
| `routecraft.cron`, `.mail`, `.carddav`                                   | their adapter port                                                   |                                                   |
| `routecraft.ai.llm`, `.embedding`, `.mcp`, `.agent`, `.sessions`, `.acp` | their ports                                                          |                                                   |
| `routecraft.os.shell`                                                    | `SHELL`                                                              |                                                   |

Every mint and every trust check goes through the application's authority,
`authorityOf(exchangeOrContext)`. Nothing defaults to the built-in one:
`delegate()`, the ingress mounts and the AI handler contexts take the
authority as an argument, so a replaced `AUTHORITY` cannot be bypassed by an
omitted parameter. `isAuthentic` is never true for a restored record. The
standalone `markAuthentic` / `isAuthentic` / `markRestored` / `isRestored`
helpers are the default authority's internals.

Position config stays on the builder (`.retry()`, `.authorize()`, `.cache()`
and the rest) because positions are the framework's; the builder method
configures the position and the provider fills it. A route that configures a
position whose provider is missing refuses to start (`RC1111`).

### What a replacement must preserve

Replacing a security-relevant port moves the invariants written against the
shipped provider. The kernel keeps what it can enforce structurally; the rest
is the replacement's obligation, and delegating to the exported default
(`defaultAuthority`, `enforcementProvider`) keeps it.

| Port            | The kernel still guarantees                                                                                                               | The replacement must guarantee                                                                                                                                                                                                                                                                                                              |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AUTHORITY`     | every mint, brand, restore and trust check goes through the one provider (`authorityOf`); restored principals come back through `restore` | `isAuthentic` is true only for what it minted or branded, and never for a `restore`d record (`keep()` and `delegate()` trust on `isAuthentic` alone); `restore` returns a new object `isRestored` recognises                                                                                                                                |
| `ENFORCEMENT`   | the position runs where the chain puts it, and on the run kinds `CHAIN_SURVIVAL` allows                                                   | the refusal codes keep their meaning (`RC5012` no principal, `RC5023` not authentic, `RC5043` restored, `RC5015` role or predicate, `RC5038` scope, `RC5034`-`RC5036` actor); a door maps a refusal to the caller only when it was bound to the exchange at the raise site with `authorizationRefusal(exchange, error)`, which the shipped gate uses, so a replacement binds the refusals it raises itself or composes `enforcementProvider`'s gate |
| `CACHE_STORE` | the whole policy: the key (principal and route included), `when`, which outcomes are stored, the restore and the events; check after `authorize` and `input`, store after the pipeline | an entry is returned only under the key it was stored under, and `getOrCompute` runs one loader per key |
| `CONTINUATIONS` | the door order, the compare-and-swap, the continuation hash, the outcome cache and expiry through the error channel                       | the signer refuses a forged or expired token, and the secret policy holds: no secret is `RC5040` outside a named `NODE_ENV`                                                                                                                                                                                                                 |

The application names every replaced port at boot, at warn for `AUTHORITY`
and `ENFORCEMENT`, because a dependency's `installs` can bring a replacement
the application's own config never mentions.

## 6. The continuation protocol

The kernel owns park, resume and sweep (`kernel/continuation/`): the record
write, the site and tail hash, the door order, the compare-and-swap, the
outcome cache, expiry through the error channel, claim healing and retention.
It reaches storage only through `CONTINUATIONS` (`routecraft.continuations@2`),
and it encodes `stepState`, `meta` and the settled outcome before the store
sees them, so a store persists JSON and `c.continuations.get()` hands back
the values the route held.

Only the kernel parks or revives. A step asks by declaring it and is handed
the handle: `DEFERS` (`step(fn, { defers })`) gives it `ctx.defer`, `RESUMES`
(`step(fn, { resumes: true })`) gives it `ctx.resume`.
`step(fn, { refuses: true })` is the third declaration: it turns an
`outcome.refuse()` the callback throws or returns into `RC5068`, inside the step, so
wrappers around it see the code. `"next-step"` is the shape of `.defer()`: the step always parks and a revival continues after it,
with the payload validated against the declared `input` before the claim.
`"this-step"` is the shape of the agent step: it may park, a revival runs it
again with `ctx.defer.revived`, and it validates its own payload. A step
result that names a deferral the kernel did not issue is `RC5032`, so the
builder's positional refusals and the digest see every site. The shipped
`.defer()`, `.resume()` and the agent step use exactly this, and the outsider
suite `continuations.bun.test.ts` holds that a third party can.

A parked exchange finds its site by the digest of what follows it, with the
stored position as the tie-break and the fallback, so an edit ahead of the
defer point refuses nothing. The digest binds which kind of site parked,
because a `"this-step"` site and a `.defer()` directly ahead of it are
followed by the same steps. Two candidate sites with one digest that both
moved are refused as ambiguous (`RC5048`).

The acts a plugin holds outside a step (`mintToken`, `resume`,
`rewriteStepState`) run no door policy. They are in-process capabilities, as
principal minting is, and `restrict-continuation-minting` makes each call
site a sanctioned exception.

### Step identity

What a resume would run is compared with what was parked by a digest of
step identities, and the same walk (`describeSteps`,
`kernel/continuation/identity.ts`) gives `.cache()` its default key at
both scopes, so the three cannot disagree about what a step is. A changed
tail refuses the resume with `RC5048`, naming the first step that differs.

A step's identity is `{ kind, version?, options? }`:

| What | Where its identity comes from |
| --- | --- |
| A core step or wrapper | It states it: `[IDENTITY]()` on the step, `wrapperKind` and `identityOptions()` on a wrapper. Kinds are `routecraft.<method>`. |
| A plugin's catalogue step | Derived: kind `<pluginId>.<stepName>`, options the arguments the method was called with and the callback given to `step()`. `step(impl, { identity: { version, options } })` lays a version over that, and `options` in place of the arguments: an author who states options restates every argument that defines the step, as `secret()` or `versioned()` where the digest should not read it. The callback stays. On a raw step that states `[IDENTITY]()` the same option replaces its version and its options. |
| A raw step implementing `[IDENTITY]()` | What it returns. |
| Any other raw step | Kind `step.<operation>`, options its adapter. |
| An adapter | `[IDENTITY]()` when it has one, else the factory arguments `tagAdapter` recorded, else its own enumerable properties. |

Options are encoded canonically, each value under its own tag:

| Value | Encoded as |
| --- | --- |
| `null`, string, boolean, number, bigint | Itself, with `-0` as `0` and the non-finite numbers by name |
| `undefined` | Its own tag, so it never equals `null` or a missing key |
| `Date`, `URL`, `RegExp` | ISO time, href, source and flags |
| Array, `Map`, `Set` | Members in order |
| Plain object | Own enumerable string keys, sorted; an accessor is not invoked |
| Standard Schema | Its JSON Schema rendering (draft 2020-12, pinned apart from the dialect a route is described in), else its vendor and version, reported as inferred. A refinement or transform callback is not in a rendering: `versioned(schema, id)` pins a schema whose checks live there |
| A function that states an identity (every core helper that returns one) | That identity, never its source |
| Any other function | Its source as the runtime reports it |
| `secret(value)` | A constant: rotation moves nothing. For a value that configures without deciding the result; a credential that selects whose data comes back is `versioned(value, accountId)`, or two accounts share one cache key |
| `versioned(value, id)` | `id` alone |
| A class instance, a native or bound function, a symbol, an accessor property, a cycle, anything nested more than five deep | A placeholder, and the value is reported as inferred |
| A symbol-keyed property | Left out, the string keys still digested, and the object is reported as inferred |
| An adapter that is a class instance with methods on its prototype | Its own properties, and reported as inferred: the methods are not read |

Three rules follow. Core never lets its own source text into a digest, so a
release, a minifier and the module format do not move it; a helper that
returns a closure wraps it with `identified()` (public, for a third
party's helper as for core's), because the closure reads the same whatever
it was given. A core step or wrapper digests its options as they were
given, never with its defaults filled in, and bumps `version` when a
default or its own behaviour changes. A user's function is digested verbatim:
normalising it could fold two behaviours onto one digest, and a missed
change resumes an approval into behaviour nobody approved, while a spurious
one costs a re-ask. And the digest never covers what a function captured,
what a `direct()` target or a registered resource (a named agent) does, or
an environment variable: anything that changes what a step does belongs in
its arguments or on its adapter.

A route logs `RC5071` once at start for every inferred value in a digest
it compares: what a resume would run after each defer site, the whole
pipeline when the error path declares a park (`.error(handler, { input })`
or a hook with `mayDefer`), and the pipeline a default cache key stands
for at either scope. Each entry says which (`affects: "resume" | "cache"`).
An `.error()` handler that parks without declaring a schema is not walked. `.log()` is exempt from the digest, by the symbol its step carries and
not by its label. The stored `continuationHash` is `d2:<sha256>/<per-step digests>`;
a record in an older format is refused with `RC5048`. The deferral plugin provides
that port over the memory or SQLite store, mints and verifies resume tokens,
sets the default deadline, calls `continuations.sweep()` on its cadence, and
contributes `.defer()`, `.resume()`, the `ex.deferral` facet and the
`/ops/deferrals` ops routes.

The door stays on the ingress route: `.resume(mapper, { authorize, elevate })`.
Its order: token, call binding, `authorize`, lifecycle disclosure, deadline,
live tail, payload, compare-and-swap, `elevate` applied after the claim, the
suffix, the recorded outcome.

A plugin can also revive a continuation itself, through
`continuations.resume(request, { reidentified })`, when it has re-verified the
parked identity from live state (the agent plugin does this when a background
settlement wakes a session). The kernel applies the re-identified principal
after the claim, in the slot `elevate` uses, and only when it is live-branded
and identical to the parked one including `scopes` (`RC5056` otherwise; the
rule is in `security.md` section 3). A door never carries both: `elevate` and
`reidentified` together are refused.

A delivery claim is fenced and leased: `claimExpiry` hands its winner a claim
id, `renewClaim`, `markExpired` and `markDenied` win only while that id is the
live claim, and the kernel renews it three times per lease while a re-ask
runs, so the lease lapses only under a claimant whose renewals stopped
landing (it died, its store kept refusing, or its event loop stalled for a
lease). A custom store must honour the fence itself: the bind check refuses a
store missing any required member with `RC5066`, but it cannot see whether
the members it finds compare the claim id.

## 7. Migration decisions

The rows the design left open, decided:

| Question                             | Decision                                                                                              | Why                                                                                                                           |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Which shipped positions become ports | authorize and the five resilience positions; the cache positions, parse and input stay kernel-owned, with the cache's store a port (`CACHE_STORE`) | parse and input are properties of the route's source and schema; no consumer needs to replace them                            |
| The operations plugin                | the route grammar (`from`, `to`, `transform`, `filter`, `split`, `choice`, ...) stays on the builder  | it holds no state and needs no port; equal reach is the `steps` socket, which a third party uses with the same outcomes we do |
| Door location                        | on the ingress route, `.resume(mapper, { authorize, elevate })`                                       | the door is where the token arrives; a deferred-route door would need a second ingress anyway                                 |
| Default door policy                  | bearer, unchanged                                                                                     | changing it is a separate security decision with its own consumer impact                                                      |
| Event names                          | unchanged, except the plugin lifecycle events                                                         | renaming every event buys nothing a payload field does not                                                                    |
| Error codes                          | the existing `RC` numbering stays; a new code is reserved in the ledger in `error-and-logging-policy.md` before use, and a retired one is never reused                 |                                                                                                                               |
| Context error handlers (#818)        | become `error` slot hooks; `registerHandler` and the `handlers` config key are removed before release | one mechanism, not two                                                                                                        |
| How the CLI finds the project        | `craft.config.ts` default-exports `defineProject(...)`, and nothing else is read (`RC1120`); `defineConfig` is removed | two shapes meant two code paths and a config that typed no routes; `craft run` resolves `--config`, the file's `project`, the nearby config that extends the routes' project, the routes' project, the defaults |
| Roles, actors, delegation            | stay on the principal, owned by the principals plugin                                                 | the spike's `subject` / `grants` / `lent` shape was a spike simplification                                                    |
| Packages                             | first-party plugins stay in the package they ship in                                                  | the boundary is the import graph test, not the package count                                                                  |

## 8. Error codes

| Code   | Fault                                                                                                                                                                                                                                             |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| RC1101 | two plugins share an id, or two bundles bring different descriptors under one id the application has not listed |
| RC1102 | two plugins share a namespace                                                                                                                                                                                                                     |
| RC1103 | a port name is malformed, or two keys carry one port name                                                                                                                                                                                         |
| RC1104 | a required port has no provider                                                                                                                                                                                                                   |
| RC1105 | two providers of one port, neither a replacement                                                                                                                                                                                                  |
| RC1106 | an invalid replacement                                                                                                                                                                                                                            |
| RC1107 | a dependency cycle                                                                                                                                                                                                                                |
| RC1108 | `require` of an undeclared port                                                                                                                                                                                                                   |
| RC1109 | a declared port left unprovided, or an undeclared port provided                                                                                                                                                                                   |
| RC1110 | a contribution after freeze                                                                                                                                                                                                                       |
| RC1111 | a route needs a port nobody provides                                                                                                                                                                                                              |
| RC1112 | a hook, order or disable entry names nothing that exists                                                                                                                                                                                          |
| RC1113 | two plugins declare one point                                                                                                                                                                                                                     |
| RC1114 | a facet not named by its namespace, or named after a reserved field                                                                                                                                                                               |
| RC1115 | a hook broke its phase                                                                                                                                                                                                                            |
| RC1116 | two plugins declare one step, or a step shadows a builder method                                                                                                                                                                                  |
| RC1117 | an invalid plugin descriptor: a missing plugin or hook id, the pre-0.8 `apply` shape, a non-port in a port list, or a repeatable plugin declaring what only a single install may: `provides`, `replaces`, `hooks`, `points`, `steps` or a `facet` |
| RC1118 | a `bind` or `start` hook awaited `c.execution.whenStarted()`, which resolves only once every hook returned, so the hook was waiting on itself |
| RC1119 | a `replaces` that displaces nobody while an installed plugin provides the same `owner.capability` at another version |
| RC1120 | the command line read a `craft.config` whose default export is not a project, or a `craft run` file that still exports `craftConfig` |
| RC5068 | a `validate` hook, a route's `.validate()` step, an `.error()` handler or a step declared `refuses: true` refused the exchange with `outcome.refuse()`                                                                                                                             |

## Related

- [Plugin Lifecycle](./plugin-lifecycle.md) -- unwind, readiness, teardown
- [Pre-from Filter Chain](./pre-from-filter-chain.md) -- positions and survival
- [Exchange State Model](./exchange-state-model.md) -- facets are derivations
