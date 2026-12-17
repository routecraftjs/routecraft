# Definition of Done

Every change -- feature, fix, refactor -- must satisfy the checklists below before it can be merged. CI enforces builds, linting, formatting, and type checking automatically. The checklists here cover what CI **cannot** catch.

## Scope

The checklists below apply to **packages that ship code**: anything under `packages/*` whose published artefact contains executable JavaScript or TypeScript declarations. Documentation-only packages (no `.js`, `.ts`, or `.d.ts` files in their `files` allowlist) are exempt from the General Checklist test rule and the per-surface checklists. (The repo-root `skills/` directory is not a package at all and is likewise exempt.) They must still satisfy: Conventional Commits, the no-em-dashes rule, and any policy that applies to documentation prose.

## General Checklist (every change)

- [ ] New or changed behavior has corresponding tests in `packages/*/test/**/*.bun.test.ts` (bun:test, the default runner; the vitest-to-bun:test migration is complete, and the only deliberate vitest files are the scaffolder integration test, the `test/cross-runtime/` suites, and the AI SDK prompt-assembly test that needs the real `ai` module, per `.standards/testing.md`)
- [ ] Bug fixes include a regression test that fails without the fix
- [ ] Every test has JSDoc with `@case`, `@preconditions`, and `@expectedResult`
- [ ] JSDoc on any public API you touched is accurate and up to date (`@param`, `@returns`, `@example`)
- [ ] No `@ts-ignore` or `@ts-expect-error` without an explanation comment
- [ ] No `any` types in production code (test files are exempt)
- [ ] No per-symbol stability tiers in 0.x (the whole public API is unstable). Mark implementation details `@internal` and scheduled removals `@deprecated`; `@experimental` / `@beta` / `@stable` are introduced at v1
- [ ] New `@internal` symbols are not added to a package's public entry point (`index.ts`). Pre-existing `@internal` re-exports are tracked for removal (see [`.standards/api-stability.md`](.standards/api-stability.md))
- [ ] Magic strings (header keys, store keys, event prefixes) used by consumers are exported as named constants or enums from the package's public entry point so users get autocomplete and type safety
- [ ] Any meaningful behavior (lifecycle transition, operation execution, success, failure) emits a typed event via `CraftContext`. See the **Events and Tracing** checklist below
- [ ] A user-visible change ships a changeset at the right bump level: in 0.x a breaking change is `minor`, never `major`, and a fix is `patch`. See [`.standards/ci-cd.md` § 9](.standards/ci-cd.md#9-release-flow-changesets)
- [ ] Write commit messages following [Conventional Commits](https://www.conventionalcommits.org/); use the `/git-commit-message` slash command for detailed formatting
- [ ] Do not use em-dashes in documentation, JSDoc, comments, or written output
- [ ] Coverage for modified packages does not regress against the base branch. The `test` job uploads a coverage report on every PR; reviewers compare against the `main` baseline. A net decrease for any package touched by the change requires either added tests or an explicit rationale in the PR description (e.g. removing dead code with its tests). New error paths and new public surfaces are covered by tests, not measured only as side-effect coverage of existing tests.
- [ ] The PR body follows [`.github/pull_request_template.md`](.github/pull_request_template.md): TLDR, before and after, and the DSL as a route reads it sit above the rule; everything else goes under the fixed headings below it
- [ ] Any new default that affects authentication, network exposure, or trust boundaries is safe in production by construction. Dev or local relaxations must be explicit opt-ins, named or gated (loopback check, `NODE_ENV` guard, dedicated config field). Never invert the polarity (no `secure: true` flag whose absence is insecure). See [`.standards/security.md` §6a "Security defaults policy"](.standards/security.md).
- [ ] A fixable vulnerability the `security` gate reports is fixed, not waived, whenever the fix is ours to make (a lockfile bump or a widened peer range). A waiver in `.trivyignore.yaml` states why it cannot be fixed here, is scoped to its package with `purls`, and expires within 30 days. A Dockerfile this repository ships follows the image rules. See [`.standards/security.md` § 13](.standards/security.md#13-vulnerabilities-and-the-supply-chain)

## Events and Tracing (every change that introduces observable behavior)

> Routecraft's event system is the foundation for metrics, tracing, alerting, and auditing.
> Every meaningful thing that happens must be observable through events.
> Event types live in `packages/routecraft/src/types.ts`.
> Event docs are at `apps/routecraft.dev/app/content/docs/reference/events/index.mdx`.

- [ ] New behavior emits events for at least: started, completed/stopped, and failed states
- [ ] Event names are a fixed set that follows the existing hierarchy (e.g., `route:operation:choice:matched`); identity such as the route id lives in the payload, never in the name
- [ ] Event payloads are type-safe: add a new entry to the `EventDetailsMap` interface in `types.ts` with a typed payload shape (`EventDetailsMapping` is a derived lookup alias and cannot receive entries)
- [ ] Payloads include enough context for correlation: `contextId`, `routeId`, `exchangeId`, or `correlationId` as appropriate
- [ ] Duration-sensitive operations include timing information (start timestamp at minimum; duration where practical)
- [ ] Failure events include the error or reason for failure
- [ ] Adapter operations expose structured `metadata` in their event payloads (IDs, status codes, counts -- not large bodies)
- [ ] Wildcard subscriptions still work: new event names must be compatible with `*` and `**` glob patterns
- [ ] New events are documented on the events reference page with their payload shape and when they fire
- [ ] If the change removes or renames an event, treat it as a breaking change and document the migration path
- [ ] No event payload carries an exchange, a body or a header. An event about an exchange names it by `exchangeId` and hands the exchange to `emit(event, details, exchange)` as the third argument, from which the bus builds the frozen, credential-free copy that only a `{ snapshots: true }` subscription receives. Any other payload data a plugin gates the same way rides in `_snapshot`, declared optional. A plugin that puts a credential on an exchange under a header of its own names it in `secretHeaders`. See [`.standards/security.md` § 10](.standards/security.md).

## When you add or modify an adapter

> Adapters live in `packages/routecraft/src/adapters/` and `packages/ai/src/`.
> Reference docs are at `apps/routecraft.dev/app/content/docs/reference/adapters/index.mdx`.
> Conceptual docs are at `apps/routecraft.dev/app/content/docs/introduction/adapters/index.mdx`.

- [ ] Add the adapter to the overview table on the reference page
- [ ] Add a dedicated section with: function signature, description, code example(s), options table (Field | Type | Default | Required | Description)
- [ ] If the adapter has options, document every property in the options table
- [ ] Add or update the conceptual guide if the adapter introduces a new pattern
- [ ] Export the adapter from the package's `index.ts`
- [ ] If it is an AI adapter (`packages/ai/`), also update the AI package exports
- [ ] New adapter factory functions carry no per-symbol stability tier in 0.x (see General Checklist); mark internal helpers `@internal` and scheduled removals `@deprecated`
- [ ] If the adapter depends on a third-party package, follow the optional-peer checklist below
- [ ] If the adapter has a runtime-specific code path (e.g. `Bun.sql` under Bun + `pg` under Node, or `Bun.s3` + `@aws-sdk/client-s3`), add a `packages/<pkg>/test/cross-runtime/<name>.cross.test.ts` that exercises the same observable contract on both runtimes. The `adapter-cross-runtime (bun)` and `adapter-cross-runtime (node)` CI jobs run the suite on each runtime; both must pass.
- [ ] Adapter implementations do not mutate the exchange parameter. Processor / Destination / aggregator code builds a derived exchange via spread or `DefaultExchange.rewrap`; direct assignment to `exchange.body`, `exchange.headers[...]`, or `exchange.principal` is absent. Drop signalling uses `markDropped(exchange)`. (See `.standards/type-safety-and-schemas.md` § Exchange Immutability.)

## When you load an optional peer dependency

> Not only adapters. Any module that reaches for a third-party package
> through `loadOptionalPeer` is covered: the deferral store and the
> telemetry SQLite sink are neither adapters nor in an adapter directory,
> and both load one.

- [ ] The package is an optional `peerDependency` (with `peerDependenciesMeta.<name>.optional = true`) in the package that loads it
- [ ] The package is **not** added to `@routecraft/cli`'s dependencies. The CLI declares only what it imports, because its dependencies are what every deployed image carries; a project that uses the adapter declares the peer itself (`.standards/ci-cd.md` § 6, enforced by `packages/cli/test/dependencies.bun.test.ts`)
- [ ] The adapter's reference page says which package to install, with the `bun add` line, and whether `RC5017` fires when the route starts or when the adapter is first used
- [ ] The peer loads via `loadOptionalPeer` (`packages/routecraft/src/adapters/shared/optional-peer.ts`), not a bespoke `try/catch`. The missing-peer error is `RC5017` with an install hint naming the subsystem that wanted it. See `.standards/ci-cd.md` § 6 for the contract; cron and html are the canonical references.
- [ ] A runtime-specific code path (e.g. `bun:sqlite` under Bun + `better-sqlite3` under Node) carries a `packages/<pkg>/test/cross-runtime/<name>.cross.test.ts` exercising the same observable contract on both runtimes

## When you add or modify an operation

> Operations live in `packages/routecraft/src/operations/`.
> Reference docs are at `apps/routecraft.dev/app/content/docs/reference/operations/index.mdx`.
> Conceptual docs are at `apps/routecraft.dev/app/content/docs/introduction/operations/index.mdx`.

- [ ] Add the operation to the overview table on the reference page (with correct category)
- [ ] Add a dedicated section with: method signature (including generics), description, code example(s), key behaviors
- [ ] Document any incompatibilities (e.g., `batch()` is incompatible with `direct()`)
- [ ] Add or update the conceptual guide if needed
- [ ] If the operation is work-in-progress, say so in the page's `titleBadges` frontmatter (see `reference/operations/loop/index.mdx`)

## When you add or modify a consumer

> Consumers live in `packages/routecraft/src/consumers/`.

- [ ] Document configuration options (e.g., `size`, `time`, `merge` for batch)
- [ ] Document emitted events (e.g., `batch:started`, `batch:flushed`, `batch:stopped`)
- [ ] Update the operations reference if the consumer is selected via an operation (like `.batch()`)

## When you add or modify configuration/context options

> Reference docs are at `apps/routecraft.dev/app/content/docs/reference/configuration/index.mdx`.

- [ ] Add new properties to the configuration reference page with type, default, and description
- [ ] Update code examples to show the new option in use
- [ ] If it affects lifecycle behavior, update `apps/routecraft.dev/app/content/docs/reference/events/index.mdx`

## When you add or modify error codes

> Error reference is at `apps/routecraft.dev/app/content/docs/reference/errors/index.mdx`.

- [ ] Add the error code with description, cause, and suggested fix
- [ ] Use the code format of the namespace you are adding to: `RC****` for core, or your ecosystem package's registered namespace (`AI****`). Every code is its namespace followed by exactly four digits. An ecosystem code takes the next number in the range its subsystem owns, per the range-allocation table on the error reference page, and claims a new range there before using one. An `RC` code has no subsystem range: it is the next number in its series and is reserved in [the `RC` code ledger](.standards/error-and-logging-policy.md#the-rc-code-ledger) before any code uses it; its reserved row leaves the ledger in the change that registers it, and a removed code moves to the retired rows, never back into use
- [ ] Add a row to `apps/routecraft.dev/app/content/docs/_data/errors.json` so the code appears in the interactive table, not only in the page prose. The row is checked against the page: a code with no `## RC****` heading fails the build

## When you add or modify a plugin

> Reference docs are at `apps/routecraft.dev/app/content/docs/reference/plugins/index.mdx`.
> Conceptual docs are at `apps/routecraft.dev/app/content/docs/advanced/plugins/index.mdx`, and how the kernel fits together at `apps/routecraft.dev/app/content/docs/advanced/architecture/index.mdx`.

- [ ] Add to the reference page with interface, options, and example
- [ ] Update the conceptual guide if it introduces new plugin patterns
- [ ] `requires` and `optional` cover every port `bind`, `start` or `stop` reads with `c.require()` / `c.lookup()`, and `provides` matches what `bind` calls `c.provide()` for (`RC1108` / `RC1109` fire otherwise); a plugin that replaces `AUTHORITY` or `ENFORCEMENT` is named at boot
- [ ] Every hook declares an `id` and the `runs` kinds it applies to; a validate hook's refusal picks the kind the caller can act on
- [ ] A new kernel fault has an `RC11xx` row in `error.ts`, `errors.json` and the errors page
- [ ] A change to the value a port carries ships under the next version of its name, and the port snapshot (`packages/routecraft/test/port-contracts.snapshot.json`) is regenerated only for a new port, a new version, or a change to one of the two provisional ports (`RESILIENCE`, `ENFORCEMENT`), which may change shape in a minor release without a new version. The snapshot reads one level, so a change inside a type a member names is checked by hand against the same rule (see [`.standards/api-stability.md`](.standards/api-stability.md#port-versions))
- [ ] `test/type-budget.bun.test.ts` still passes with the plugin's steps and facet

## When you touch authentication, authorization, or token handling

> Auth contract lives in `.standards/security.md`. Code in
> `packages/routecraft/src/auth/` (`jwt.ts`, `jwks.ts`, `authorize.ts`,
> `authenticate.ts`, `delegate.ts`, `jwt-utils.ts`, `authentic.ts`,
> `restored.ts`), the principal type in
> `packages/routecraft/src/principal.ts`, the authority port in
> `packages/routecraft/src/kernel/authority.ts`, and the OAuth surface in
> `packages/ai/src/mcp/` (`oauth.ts`, `userinfo.ts`, `connect.ts`, `consent.ts` and the modules split from it (`pending-sign-ins.ts`, `vendor-return.ts`, `connection-listing.ts`, `grant-support.ts`, `upstream-account.ts`), `browser-identity.ts`).

- [ ] Changes are reviewed against `.standards/security.md`. Any relaxation (algorithm allowlist, `iss` / `aud` requirement, `exp` requirement, `sub` invariant, HTTPS-in-production guard, fail-closed posture) includes the rationale, a bounding test, and a docs update -- see § 9 of the standard
- [ ] Bearer tokens are not logged anywhere: not in pino bindings, not in event payloads, not in error causes, not as cache keys (hash with SHA-256 if you need a key)
- [ ] New in-memory token-keyed caches have a hard upper bound and in-flight coalescing (mirror `UserinfoCache` in `packages/ai/src/mcp/userinfo.ts`)
- [ ] New cryptographic dependencies load via `loadOptionalPeer`; missing-peer reports as `RC5017` with an install hint
- [ ] If a new error code is added in the auth surface, it is distinct enough that clients can react meaningfully (refresh vs deny vs investigate); collapse only when the action is identical

## When you add or modify a CLI command

> Reference docs are at `apps/routecraft.dev/app/content/docs/reference/cli/index.mdx`.

- [ ] Document the command, flags, and usage examples on the CLI reference page
- [ ] Ensure the CLI smoke test in CI still passes

## When you touch the docs site

> The site is `apps/routecraft.dev`: content under `app/content/`, everything else shell.
> It ships as a container image built on every main push. Conventions live in
> [`.standards/content-and-docs.md`](.standards/content-and-docs.md); how to run it is in the
> [app README](apps/routecraft.dev/README.md).

- [ ] Content uses only the components registered in `app/components/mdx.tsx`. No imports inside a content file, no ad-hoc inline JSX. A component the page needs is registered first
- [ ] `bun run check:examples` passes. Every fenced `ts` block compiles against the workspace packages, or its fence carries `skip="reason"` (not a complete program) or `expect-error="reason"` (meant to be wrong, as a migration guide's "before" block is). Both markers are audited: one on a block that does compile fails the build
- [ ] New versioned content is under `app/content/docs` (pages, and row data under `_data`), not in a component. Anything else a docs page renders builds from main and is not pinned to a release
- [ ] A surface the released channel must pin is added to `PINNED` in `scripts/freeze-docs.ts` and given a next-channel mirror, the way `public/screenshots` has one
- [ ] A change to the release path (freeze, generators, prerender list, Dockerfile) is exercised locally as a production build: `bun scripts/freeze-docs.ts <tag>`, `docker build`, `docker run`, then `bun scripts/freeze-docs.ts --restore`. Commit docs edits first: `--restore` checks the pinned paths out of git and discards uncommitted changes to them
- [ ] A URL that has to move ships its redirect in the same change; prefer repurposing the page in place
- [ ] Changed figures are re-exported (`bun run figures:export`) and their PNGs committed
