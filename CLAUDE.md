# Routecraft

Open source AI automation platform. Monorepo with Bun workspaces (>=1.1.0).

## Quick Reference

- Install: `bun install`
- Build: `bun run build`
- Test: `bun run test`
- Lint: `bun run lint`
- Typecheck: `bun run typecheck`
- Format: `bun run format` (uses `@routecraft/prettier-plugin-routecraft` for compact DSL chains)
- Run examples: `bun run craft run ./examples/dist/hello-world.js`
- Run docs site: `bun run docs`
- All-in-one pre-PR check: `bun run all`

## Key Rules

- No `any` in production code (test files are exempt)
- No `@ts-ignore` or `@ts-expect-error` without an explanation comment
- No em-dashes in documentation, JSDoc, comments, or written output
- Use Standard Schema (`@standard-schema/spec`), not Zod/Valibot directly in shared code
- Follow Conventional Commits for commit messages; use `/git-commit-message` for detailed formatting
- Source/Destination for interfaces; Server/Client for option type names only (two-sided adapters)
- Every test must have JSDoc with `@case`, `@preconditions`, and `@expectedResult`
- The published `craft` CLI binary uses `#!/usr/bin/env bun` and `engines.bun >= 1.1.0`; the core library targets both Node 22.12+ and Bun and ships ESM only (CommonJS consumers load it through `require(esm)`). The root `bun run craft` workspace shortcut invokes the built `dist/index.js` via `bun`, matching the binary's runtime requirement (the CLI refuses to start under node).
- Every optional-peer dynamic import MUST go through `loadOptionalPeer`, or `loadOptionalPeerSync` where the call site cannot await (`packages/routecraft/src/adapters/shared/optional-peer.ts`) and emit `RC5017` with an install hint. The migration of legacy bespoke try/catch sites is complete (see [`.standards/ci-cd.md` § 6](.standards/ci-cd.md#6-optional-peer-dependencies-provider-sdks)); no bespoke shape remains. New code is reviewed against this contract.
- Use `bun run <script>` for `package.json` scripts and `bunx <bin>` for one-shot binary execution (e.g. `bunx madge`, `bunx create-routecraft`)

## Internal Standards

Detailed coding standards for contributors live in `.standards/`:

- [Positioning](.standards/positioning.md) -- what Routecraft is for and what it is not: the platform enables a capability and never owns it; protocols and cross-cutting operations earn platform time, products and vendors get connected; the three questions before any addition, the four homes a capability lands in, a named consumer as the demand test, and the check as a challenge a consumer may overrule with a recorded reason, never a veto
- [Adapter Architecture](.standards/adapter-architecture.md) -- patterns, file structure, facade, authoring guide
- [Runner Contract](.standards/runner-contract.md) -- the seam between a runner (`craft run`) and the `argv()` source: who owns what, `RUNNER_INVOCATION`, every outcome and its exit code, what a second runner must do
- [Agent Tools](.standards/agent-tools.md) -- authoring something an agent can call: route or fn, the `FnOptions` contract, naming, tags, guard composition, testing
- [Exchange State Model](.standards/exchange-state-model.md) -- where state lives on an exchange (`body`/`headers` vs derivations), halt/continue contract
- [Naming Policy](.standards/naming-policy.md) -- Source/Destination vs Server/Client conventions
- [Error and Logging Policy](.standards/error-and-logging-policy.md) -- throw/boundary rules, log levels, error codes and the `RC` code ledger, what crosses the wire at every door (code not message, caller faults mapped by origin)
- [Type Safety and Schemas](.standards/type-safety-and-schemas.md) -- type flow, Standard Schema, plugin vs config
- [Plugin Architecture](.standards/plugin-architecture.md) -- the kernel and its import boundary, the plugin descriptor, ports, the fixed chain with its slots and phases, typed steps, facets and `defineProject`, the continuation protocol, the default plugins, and the RC1101-RC1120 faults
- [Plugin Lifecycle](.standards/plugin-lifecycle.md) -- the three hooks (`bind` and `start` in dependency order, `stop` in reverse), which work belongs in each, ordering and failure semantics, readiness via `whenStarted()`
- [Testing](.standards/testing.md) -- runner conventions, JSDoc-on-every-test, helpers, lifecycle, assertion patterns, outsider suites, benchmarks
- [CI/CD](.standards/ci-cd.md) -- PR gates, hook policy, peer-dependency rules, release flow
- [Package Boundaries](.standards/package-boundaries.md) -- standards-in-core vs vendors-grouped-by-ecosystem, bounded package count, core dependency policy (minimal-dependency ambition with pragmatic exceptions), packages created on first adapter
- [Resilience Wrappers](.standards/resilience-wrappers.md) -- dual-mode wrapper pattern (`.error()` and future resilience ops), authoring contract
- [Pre-from Filter Chain](.standards/pre-from-filter-chain.md) -- fixed ordered chain at route scope (`error` / `authorize` / `parse` / `input` / `throttle` / `circuitBreaker` / `retry` / `timeout` / `concurrency` / `cacheCheck` / pipeline / `cacheStore`); the platform picks the order; the `authorize` and resilience positions are filled through a port by a provider, the shipped defaults unless a plugin replaces one, the cache positions are the kernel's own over a replaceable store (`CACHE_STORE`), while the `error` slot runs the route's own handler first and then any plugin hooks, and `parse` and `input` are the kernel's own
- [Security](.standards/security.md) -- JWT / JWKS verification, principal propagation, bearer-token handling, `userinfo` enrichment, RFC 9728 metadata, `authorize()` semantics, and the vulnerability gate: scanned images, SBOMs, expiring waivers in `.trivyignore.yaml`
- [API Stability](.standards/api-stability.md) -- the v0 policy: the whole public API is unstable, so we tag only `@internal` and `@deprecated`; per-symbol `@experimental` / `@beta` / `@stable` tiers arrive at v1; the `/internal` subpath, for first-party packages only and unsupported for anyone else
- [Content and Docs](.standards/content-and-docs.md) -- where content belongs across docs and blog (the five surfaces), introduction-vs-advanced defaults axis (sidebar: Fundamentals and Beyond the defaults), code-lives-once, nav-matches-folders, the `route.ts` and management-surface naming exceptions, constrained-MDX authoring rule, the compile-or-say-why rule for code examples, redirect constraint

## Merge Checklist

See [DEFINITION_OF_DONE.md](DEFINITION_OF_DONE.md) for what must be satisfied before any change can be merged.

## Packages

| Package | Path | Description |
|---------|------|-------------|
| `@routecraft/routecraft` | `packages/routecraft` | Core library (builder, DSL, context, adapters, consumers) |
| `@routecraft/ai` | `packages/ai` | AI and MCP integrations |
| `@routecraft/cli` | `packages/cli` | CLI (`craft`) to run routes and contexts |
| `@routecraft/testing` | `packages/testing` | Test utilities (spy logger, testContext, pseudo, fixtures) |
| `@routecraft/eslint-plugin-routecraft` | `packages/eslint-plugin-routecraft` | ESLint plugin |
| `@routecraft/os` | `packages/os` | System-native host adapters (isolated subprocess execution via `shell()`) |
| `@routecraft/prettier-plugin-routecraft` | `packages/prettier-plugin-routecraft` | Prettier plugin (compact DSL formatting) |
| `create-routecraft` | `packages/create-routecraft` | Project scaffolder |

## Agent Skills

Routecraft ships Agent Skills (open standard, any agent) at the repo root in `skills/` for authoring adapters, capabilities and agents. Install with the Vercel `skills` CLI: `bunx skills add routecraftjs/routecraft`. See [skills/README.md](./skills/README.md). The repo root also doubles as a Claude Code plugin (`.claude-plugin/plugin.json` + `.claude-plugin/marketplace.json`); install via `/plugin install routecraft-skills@routecraft`.

## Documentation

- Docs site content: `apps/routecraft.dev/app/content/docs/` (MDX; see the [app README](apps/routecraft.dev/README.md) to run it)
- Key reference pages: adapters, operations, configuration, events, errors, plugins, CLI
- Source of truth is always the code under `packages/*/src/`
