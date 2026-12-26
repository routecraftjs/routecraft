# Testing

Authoritative rules and conventions for tests in Routecraft.

---

## 1. Runners and layout

Routecraft has completed its migration from vitest to `bun:test`. New tests must use `bun:test`. Three vitest surfaces remain, all deliberate: the scaffolder integration test (`packages/create-routecraft/test/integration.test.ts`), the cross-runtime suites (`packages/*/test/cross-runtime/*.cross.test.ts`, which must run under Node and therefore cannot use `bun:test`; see § 12), and the `packages/ai/test/*-sdk.vitest.test.ts` files, which need the real `ai` module that a sibling bun:test file stubs process-wide. Any new vitest file beyond those requires a justification from the known-gaps table in § 1.2.

### 1.1. File placement and naming

- Unit tests: `packages/<name>/test/<feature>.bun.test.ts` (bun:test). The `<feature>.vitest.test.ts` (vitest) form exists only for the deliberate exceptions above.
- Integration tests (real network, real subprocesses, slow setup): `packages/<name>/test/integration.test.ts`, run via `bun run test:integration`. The default `bun run test` excludes them.
- Kernel guarantee tests: `packages/<name>/test/<feature>.integration.test.ts` (bun:test), run via `bun run test:isolation` in their own CI job. The default `bun run test` excludes them too. See § 16.
- **One feature per file.** Group tests around the unit they exercise, not by category. A test file maps to a code file (or a closely related cluster), not to "all the validation tests in the package".

The filename suffix selects the runner, and lint refuses a `*.test.ts` that carries none of them (`.bun`, `.vitest`, `.cross`, `.integration`), because no runner would pick it up. `bun run test` runs both:

```sh
bun run test           # both runners (test:bun + test:vitest)
bun run test:bun       # bun:test files only (`*.bun.test.{ts,tsx}`)
bun run test:vitest    # vitest files only (`*.vitest.test.{ts,tsx}`)
```

### 1.2. Choosing a runner

Default to `bun:test`. Three unit tests use vitest, for the last row of the table below; a new vitest file is justified only when the test hits a known bun:test gap:

| Reason | Workaround / Status |
|---|---|
| `vi.hoisted` / `vi.importActual` complex module mocks | Different hoisting semantics; per-file workaround needed. |
| `toMatchObject` followed by access to matched fields | Bun:test mutates the actual object, replacing matched fields with matcher refs. Use a shallow-copy match or restructure the test. |
| `jose` remote JWKS over real HTTP | `fetchImpl` resolves differently under Bun. Investigate later. |
| A test needing the REAL module that a sibling file replaces with `mock.module` | Needed for the runs on Bun before 1.5, where `bun test` shares one module registry across the run, so whichever file loads first wins and the loser gets the other's stub. A file that must exercise the genuine module cannot be protected against it: `packages/ai/test/llm-prompt-parts-sdk.vitest.test.ts` drives the real `generateText`, which `stream-llm.bun.test.ts` stubs, and under bun:test it fails with `Export named 'generateText' not found` whenever the stubbing file sorts first. It passes only by filename luck, which is worse than failing. Vitest isolates the registry per file, and so does the pinned Bun 1.5, so a new test does not need vitest for this. |

Ink-testing-library renderers and ESLint `RuleTester` both work under bun:test with the binding pattern shown in `packages/eslint-plugin-routecraft/test/*.bun.test.ts`. They are no longer blockers.

When migrating a vitest file: rename `.vitest.test.ts` → `.bun.test.ts`, swap `from "vitest"` → `from "bun:test"`, replace `vi.fn` → `mock`, `vi.spyOn` → `spyOn`, `vi.mock` → `mock.module`, `vi.restoreAllMocks` → `mock.restore`, `vi.clearAllMocks` → `mock.clearAllMocks`. Run `bun run test:bun` to verify.

When a migrated file hits a gap, revert it (`mv foo.bun.test.ts foo.vitest.test.ts` and restore the vitest imports). Add a row to the table above so the next contributor knows why.

## 2. Every test gets a JSDoc header

Each `test(...)` block must carry a JSDoc with three tags so a reader can scan a file and understand intent without reading bodies. Enforced by convention; PR review rejects tests missing it.

```ts
/**
 * @case Single resolved tool produces one Vercel tool keyed by name
 * @preconditions Resolved tool with name "echo"; SDK execute called with input only
 * @expectedResult Returned map has key "echo"; handler receives the input as the first arg
 */
test("single resolved tool builds a Vercel tool that runs the handler", async () => {
  // ...
});
```

| Tag | Purpose |
|-----|---------|
| `@case` | What scenario the test covers, in user terms (one short sentence). |
| `@preconditions` | The setup that distinguishes this case from neighbours. |
| `@expectedResult` | The observable outcome the assertions check. |

The `test(...)` string itself is the searchable label. Keep it short and declarative; the JSDoc carries the explanation.

**Exception -- ESLint `RuleTester` files.** RuleTester registers its own `describe`/`test` blocks by calling the bound runner hooks synchronously when `.run(...)` executes. Because bun:test does not allow new test registrations from inside a running `test()` callback, `.run(...)` must be called at module top-level -- wrapping it in a `test()` would cause registration-after-execution errors. For these files, place a single JSDoc block immediately above the `ruleTester.run(...)` call (not inside any `test()`) covering all cases in that run. The three required tags still apply; `@case` describes the full rule surface, `@preconditions` describes the input classes exercised, and `@expectedResult` describes what the valid/invalid partition asserts.

## 3. Test helpers from `@routecraft/testing`

| Helper | Use for |
|--------|---------|
| `testContext()` | Build an isolated `CraftContext` with plugins, routes, and stores. Returns a `TestContext` with `start()` / `stop()` lifecycle and an in-memory event log. Default for any test that touches routes or plugins. |
| `t.test()` | Run the routes once and wait for completion. Errors raised inside route handlers do not reject; inspect `t.errors` instead, and `t.refusals` for a run its route refused. |
| `t.startAndWaitReady()` | Start the context without running routes (e.g. to assert on side effects of plugin init or to interact via direct endpoints). |
| `spy()` | Spy destination that records every received exchange. Use as the terminal `.to()` when you want to assert on what reached it. |
| `pseudo()` | Configurable adapter that you fully control (source, destination, both). Use when no real adapter fits the test scenario. |
| `mockAdapter()` + `testContext().override()` | Replace a real adapter with a mock for one test run. Use when you need to assert on adapter-level interactions without standing up the real implementation. |
| `testFn(spec, input)` | Exercise a fn-shaped spec (`{ input, handler }`) directly. Validates input, builds a synthetic `FnHandlerContext`, and calls the handler. Use for unit-testing fns registered via `agentPlugin({ functions: { ... } })` without touching the agent loop. |
| `thenableSchema(outcome)` | Standard Schema fixture whose `validate()` returns a non-`Promise` thenable, in an accepting (`{ value }`) or rejecting (`{ issues }`) flavour. Use to hold a validation boundary to the thenable contract rather than the `Promise` class. |
| `fixture(path)` | Load a JSON fixture file. `fixtureEach(path, test, run)` runs one test per array entry, using `entry.name` as the test name; pass your runner's `test` function as the second argument (e.g. `test` from `bun:test`). |
| `createSpyLogger(fn?)` / `createNoopSpyLogger(fn?)` | Capture or silence log output. `testContext()` builds the spy logger and hands it to the context as `CraftConfig.logger`, so two contexts in one process never share a spy; assert via `t.logger.warn.mock.calls`, or pass your runner's mock factory (`testContext({ fn: mock })` for bun:test, `{ fn: vi.fn }` for Vitest) for native matcher support. |

A plugin's hook or step has no helper of its own: test a hook through `testContext().with({ plugins: [definePlugin({ id, hooks })] })` over a route built with `craft()`, which exercises the slot order and the phase checks. The door mapping of a refusal (the status or JSON-RPC code its kind maps to) lives in the ingress door, not in the route: a `direct()` route only propagates the `RC5068`, so a test of the mapping drives the door itself (an `http()` source through `fetch`, the MCP server). A hook's `run` is an ordinary function and may be called directly for its pure parts. A plugin step is tested through a route that places it, built with the `craft()` of `defineProject({ plugins: [plugin] })` and with that project's `config` passed to `.with()`, since the root `craft()` does not carry the step and a step whose plugin is not installed is `RC1111`.

## 4. After a public option rename, the gate does not prove the sweep

A green `bun run all` proves nothing about the places a renamed option can still
appear, because several of them are never typechecked. The 0.7.0
millisecond-to-`Duration` migration hit this five separate times in one lane, so
the sweep is written down rather than rediscovered.

After renaming any public option, the rename is not finished until all of these
have been checked:

| Surface | Why the compiler misses it |
|---|---|
| JSDoc `@example` and `@param` blocks | Comments. Never compiled, but they are what hover documentation and the published reference show. |
| Package `README.md` files | Prose in every package, not just the one that owns the option. |
| Docs site content under `apps/routecraft.dev/app/content/` | **Mostly covered since the example typecheck landed:** `bun run check:examples` compiles every fenced `ts` block and every `<CheatCode>` block against the workspace packages, so a renamed option fails CI there. What it still misses is the blocks carrying a `skip="reason"` marker, which are not complete programs and are never compiled; the marker is audited, so a stale one fails the build, but the code inside a genuine fragment is unchecked prose. It also misses `bash`, `json` and `text` fences. **Excludes `baseline/`, which is a frozen historical capture consumed by `compare-baseline.ts`; rewriting it corrupts the baseline, and the gate never reads it.** |
| ESLint `RuleTester` fixtures | The route code in those tests is a STRING. No compiler ever reads it, so a fixture happily teaches an API that no longer exists. |
| Test JSDoc `@case` / `@preconditions` / `@expectedResult` | Section 2 makes these documentation. A tag naming a removed option is a wrong doc, not a cosmetic slip. |
| **Any test helper that redeclares an options shape** | See below. This is the one that silently changes behaviour. |

### A test helper takes the real exported option type, never a hand-copied shape

This is the durable rule, and it is the only item above that can make a test pass
for the wrong reason rather than merely read badly.

A local helper that declares its own inline option type and spreads it into the
real one defeats excess-property checking, so a renamed option passes straight
through the compiler and is then dropped on the floor at runtime:

```ts
// WRONG: a hand-copied shape. After `eventFlushIntervalMs` was renamed to
// `eventFlushInterval`, this still compiled, and `telemetryPlugin()` silently
// ignored the option. Seven call sites went on asserting flush behaviour
// against the 1000ms default instead of the 100ms they asked for.
function sqliteTelemetry(
  dbPath: string,
  sqliteOpts?: { eventBatchSize?: number; eventFlushIntervalMs?: number },
) {
  return telemetryPlugin({ sqlite: { dbPath, ...sqliteOpts } });
}

// RIGHT: derive from the real type, so a rename breaks the build here.
function sqliteTelemetry(
  dbPath: string,
  sqliteOpts?: Omit<NonNullable<TelemetryOptions["sqlite"]>, "dbPath">,
) {
  return telemetryPlugin({ sqlite: { dbPath, ...sqliteOpts } });
}
```

The spread is what hides it: TypeScript applies excess-property checking to
object literals, not to spread values, so the wrong key never surfaces. Deriving
the parameter type from the exported one puts the failure back where it belongs,
at the rename.

## 5. Lifecycle pattern

```ts
let t: TestContext | undefined;

afterEach(async () => {
  if (t) await t.stop();
  t = undefined;
});

test("...", async () => {
  t = await testContext().with({ ... }).routes(...).build();
  await t.test();
  expect(t.errors).toHaveLength(0);
});
```

Rules:

- Always assign to a single `let t` declared in the `describe` scope; the `afterEach` then handles teardown unconditionally.
- Always `await t.stop()`; not awaiting leaks timers, http servers, and background tasks across tests.
- Prefer `t.test()` over `t.startAndWaitReady()` when you want the routes to actually run. Use `startAndWaitReady` for tests that drive interaction through direct endpoints or that assert on plugin-init side effects.
- `startAndWaitReady()` rejects when a route or plugin fails to START, and not when an
  exchange fails while running. A route with a startup-firing source can emit a failing
  exchange before `route:started`, which waits on every source; that failure lands in
  `t.errors` and is asserted on there, exactly as it would be after `t.test()`.

## 6. Asserting on `RoutecraftError`

Prefer structural matchers over regex. Routecraft errors carry stable `rc` codes; assert on those.

```ts
expect(rcError).toMatchObject({ rc: "RC5003" });
// or
expect(rcCodeOf(err)).toBe("RC5003");
```

When asserting on the error message, use a tight regex anchored to the actionable phrase, not the full sentence (which is more likely to be reworded).

```ts
expect(t.errors[0]?.message).toMatch(/no "model"/i);
```

Avoid full string equality on error messages; the wording is not part of the API and small changes will churn tests.

## 7. Asserting on dispatch errors

Errors thrown inside route handlers are caught by the runtime, logged at the boundary, and surfaced on `TestContext.errors` rather than rejecting `t.test()`. The pattern is:

```ts
await t.test();
expect(t.errors[0]?.message).toMatch(/.../);
```

A run the route refused (a gate, a check, `outcome.refuse()`) is no error and is not in `t.errors`: read `t.refusals`, which holds each `route:exchange:refused`, and `refusedBy(error)` for the kind and the reason.

Errors thrown at construction (e.g. `validateAgentOptions` running inside `agent({...})`) DO reject the `await ... .build()` call. Use `await expect(builder).rejects.toThrow(...)` for those.

## 8. Negative-path logging is expected

Tests that exercise an error path through the framework boundary will produce error-level log output. This is deliberate: the framework's own logger ran. Do not treat such output as a test failure or filter it from CI logs. If a test produces noisy output but passes, leave it: the noise is the framework working as designed.

## 9. Holding a rejection while other things happen

`expect(promise).rejects.toThrow()` **blocks** on Bun before 1.5 (the pinned version no longer does). There it does not hand back a promise you can hold and await later, and the per-test timeout does not apply to whatever it does inside, so a test that reaches for it while something else still has to happen hangs with no output and no failure.

That shape comes up whenever a test has to start an operation, let a second one run to completion, and only then read the first one's refusal. Hold the outcome as a value instead:

```ts
// Hangs: nothing else runs, and the timeout never fires.
await expect(pending).rejects.toThrow(/refused/)

// Holds the rejection without awaiting it, so the rest of the test runs.
const outcome = pending.then(
  () => undefined,
  (err: unknown) => err,
)
await somethingElseThatMustHappenFirst()
expect(String(await outcome)).toMatch(/refused/)
```

The `then(onFulfilled, onRejected)` form also marks the rejection handled at the moment it is created, so a rejection that lands while the test is busy elsewhere does not surface as an unhandled one.

## 10. Snapshots

Avoid snapshot tests as a default. They make refactors painful and tend to be rubber-stamped on update. Use them only when:

- The output is large but structurally stable (e.g. generated TypeScript types).
- The assertion would otherwise require dozens of brittle `expect(...).toEqual(...)` lines that would all need to change together.

If you reach for a snapshot, prefer inline (`toMatchInlineSnapshot()`) over a separate `__snapshots__` file so the expected value lives next to the test.

## 11. Mocking guidance

- **Mock at the boundary.** Mock `mock.module("../src/llm/providers/index.ts", ...)` to stub `callLlm` rather than mocking the Vercel AI SDK; the boundary is more stable than the dependency's API.
- **Mock the SDK only when testing the boundary itself.** E.g. `stream-llm.bun.test.ts` mocks `ai`'s `streamText` to exercise the real `streamLlm` containment behaviour.
- **Mirror real behaviour in mocks.** If the real code catches listener errors, the mock should too; otherwise the test passes for the wrong reason.
- **`mock.module()` at module top-level is idiomatic.** In bun:test, `mock.module()` is hoisted like `vi.mock()`. Calling it at the top of the file (before the imports that depend on it) is the correct pattern.
- **`mock.module()` is process-global on Bun before 1.5.** The pinned version gives each test file its own registry; on an older one the registry is shared across all test files in a single `bun test` run. If two test files mock the same path, the last registration wins and may break the other file. Authors must ensure test files mock non-overlapping paths, OR add an `afterAll` that restores the original module. To restore, call `mock.module(path, factory)` again with a factory that returns the real module (capture the real module before the mock takes effect using a sibling file or separate export). See `packages/ai/src/llm/providers/stream-llm.ts` for an example of structuring production code to avoid cross-file mock collisions.
- **Reset mock state between tests with `mock.clearAllMocks()`, not `mock.restore()`.** `mock.restore()` tears down spy implementations (those set by `spyOn` or `mock.mockImplementation`); use it in `afterAll` for spies on shared singletons. `mock.clearAllMocks()` resets call counts and recorded arguments without removing implementations -- use it in `beforeEach` when you have top-level `mock()` instances that need fresh counts each test (see `stdio-client-manager.bun.test.ts`). `mock.module()` has no automatic restore; manage it manually as described above.

## 12. Cross-runtime adapter tests

Some adapters have runtime-specific code paths -- for example, a Postgres source might use `Bun.sql` under Bun and the `pg` driver under Node, or an S3 destination might use `Bun.s3` under Bun and `@aws-sdk/client-s3` under Node. The cross-runtime test suite verifies that the observable behaviour is identical on both runtimes.

**Layout.** Place these tests at `packages/<pkg>/test/cross-runtime/<name>.cross.test.ts` (lint refuses a file there without the `.cross.test.ts` suffix, and the suffix anywhere else). The default `bun run test` and `bun run test:coverage` scripts exclude this directory; only the dedicated `adapter-cross-runtime` CI job picks them up.

**Local execution.** From the repo root:

```sh
bun run test:cross-runtime
```

This runs vitest under Bun against the cross-runtime suite. To verify under Node:

```sh
npm run test:cross-runtime:node
```

The `:node` script resolves to `node node_modules/vitest/vitest.mjs run --passWithNoTests test/cross-runtime/` -- one canonical invocation referenced by both the workflow and these docs. CI runs both invocations as separate jobs (`adapter-cross-runtime (bun)` and `adapter-cross-runtime (node)`).

**When to add one.** New adapters with a Bun-vs-Node driver split, or library code that touches runtime-specific APIs (`Bun.file`, `bun:sqlite` direct usage, `worker_threads`, etc.). For pure type-only code or code that uses the same driver under both runtimes, the regular unit tests are sufficient.

**Reference.** The first live entry is `packages/routecraft/test/cross-runtime/http-signature.cross.test.ts`, which proves byte-for-byte raw-body fidelity and identical webhook-signature decisions on the `Bun.serve` path and the `node:http` shim. The upcoming Postgres ([#294](https://github.com/routecraftjs/routecraft/issues/294)) and S3 ([#295](https://github.com/routecraftjs/routecraft/issues/295)) adapters will add further entries (`Bun.sql` vs `pg`, `Bun.s3` vs `@aws-sdk/client-s3`). Packages without a cross-runtime directory still pass thanks to `--passWithNoTests`.

## 13. What runs in CI

- The main `test` job runs `bun run test:coverage` (which selects files by suffix, so the integration and cross-runtime suites are not in it, and uploads a `coverage-report` artifact). Locally, `bun run test` runs the same files without the coverage instrumentation.
- `scaffolder-smoke` first runs `packages/cli/test/log-flags.bun.test.ts` and `packages/cli/test/relaunch.bun.test.ts` against the built CLI (`CRAFT_CLI_ENTRY=packages/cli/dist/index.js`), then runs `bun run test:integration` twice -- once with `TEST_PACKAGE_MANAGER=bun` (full scaffold + `craft run` dispatch) and once with `TEST_PACKAGE_MANAGER=npm` (install + typecheck only; the dispatch test skips because the CLI is Bun-only).
- `embedding-smoke` runs `node .github/scripts/smoke-test-embedding.mjs` to verify the Node embedding path, including a negative arm asserting `RC5017` fires when `cron()` is used without `croner` installed.
- `adapter-cross-runtime (bun)` and `adapter-cross-runtime (node)` run the cross-runtime suite under each runtime; both arms must pass for a PR to be mergeable.
- `outsider-tarballs` runs the outsider suites (section 14) against the packed tarballs.
- `isolation-smoke` runs the kernel guarantee tests (section 16) with `bun run test:isolation`, on a runner it first proves can create namespaces and reach a Docker daemon.
- `docs-release-shape` runs the release's docs freeze, build and link check on a pull request, so a link that only breaks in the released docs fails before the merge.
- `docs-site` typechecks, lints and builds the docs site, compiles every documentation example (`check:examples`), checks the links and runs the Playwright acceptance suite.
- See [CI/CD](./ci-cd.md) for the full job graph.

## 14. Outsider suites

`packages/routecraft/test/outsider/` holds what a third party can build with the published packages: a plugin, a step, an adapter, written the way someone outside this repository would write them. A contract is public when a suite here exercises it, and a first-party feature that an outsider could not have written is a finding.

- A suite imports `bun:test` and the published package names (`@routecraft/routecraft`, `@routecraft/testing`, `@routecraft/ai`, `@routecraft/os`) and nothing else: no relative path, no `/src/`, no `/internal`, no `Symbol.for("routecraft.` and no name whose declaration is tagged `@internal`. `outsider-guard.bun.test.ts` fails on each.
- The suites run twice: in `test` against the workspace sources, and in `outsider-tarballs` against the packed tarballs in an empty project. Keep each file self-contained, with no helper outside the directory, so it can be copied there as is.
- One file per contract. A change that makes a contract public adds or extends its suite in the same PR.
- A contract a third party implements ships its conformance suite in `@routecraft/testing`, taking the runner's `describe` / `test` / `afterEach` / `expect` as an argument so it binds to no runner. `deferralStoreConformance` is the reference: the shipped stores and the outsider suite's store run the same cases. `cacheProviderConformance` holds a `CacheProvider` to the same standard.

## 15. Benchmarks

`bun run bench` times the costs a contract change can move: an exchange through the hot path, the same with a listener attached, and building and starting a corpus of routes. `packages/routecraft/bench/run.ts` is the list.

- **Compare, never assert.** Two separate runs differ by 10% or more on a shared machine. `bun run bench --base <path to another checkout's packages/routecraft/dist/index.js>` loads both builds into one process, alternates between them round by round and judges the median of the per-round ratios; two builds of the same commit then agree within about 2%.
- **Each scenario carries a budget**, the largest slowdown against the base before the run exits 1: 3% on the hot path, 5% with a listener, 100% on build.
- **Nothing runs it for you.** It is no CI job: a shared runner is too noisy for a 3% budget to mean anything. A PR that touches the pipeline executor, the event emitter or route compilation runs it against `main` and reports the table in its description, and it is run against the last stable tag before a Version Packages PR merges ([CI/CD § 9](./ci-cd.md#9-release-flow-changesets)).

## 16. Kernel guarantee tests

Some promises are kept by the operating system rather than by our code: `shell()`'s isolation tiers promise no egress, no visible host processes and no host privileges. A mock can prove that we asked for them, never that we got them. A kernel guarantee test runs the real thing on a real kernel and asserts the promise itself.

**Layout.** `packages/<pkg>/test/<feature>.integration.test.ts`, written with `bun:test`, selected by that suffix in the root `test:isolation` script and run by the `isolation-smoke` job. The unit tests that mock the engine stay beside it as `<feature>.bun.test.ts`.

**Rules.**

- **Fail, never skip.** A host that cannot provide the capability fails the suite in `beforeAll`, with a message that says which guarantee was not proven and what to grant. A skipped test reports success for something nobody checked, and this suite is the only place it is checked.
- **Assert both sides.** First prove that the thing is reachable without the tier, then that the tier withholds it. A one-sided test passes on a runner with no network to deny.
- **Refuse a host that makes the proof hollow.** Running as root is the known case: the identity assertions would pass while proving less than they say.
- **Prepare the runner in the job, not in the test.** The job grants the privilege and pulls the image; the suite only checks.

**When to add one.** When the documentation promises something only the kernel, a container engine or a hypervisor can enforce. Ordinary subprocess behaviour (exit codes, output, timeouts) is a unit test.

**Reference.** `packages/os/test/shell-isolation.integration.test.ts` (the `unshare` tier) and `packages/os/test/shell-docker.integration.test.ts` (the `docker` tier).

---

## References

- Test helpers source: `packages/testing/src/`
- Vitest config: `vitest.config.mjs` at the workspace root
- CI workflow: `.github/workflows/ci.yml`
- Definition of Done: `DEFINITION_OF_DONE.md`
