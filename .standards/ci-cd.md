# CI/CD

What `.github/workflows/ci.yml` and `.github/workflows/release.yml` enforce, what the scheduled security workflows watch, and the policies contributors must know to work with them.

---

## 1. Job graph

```
  ci.yml (push + pull_request + merge_group):

  validate, test, isolation-smoke

  build  ─┬─►  scaffolder-smoke
          ├─►  embedding-smoke
          ├─►  outsider-tarballs
          ├─►  adapter-cross-runtime (bun + node)
          └─►  security

  changes  ──►  docs-site, docs-release-shape, site-image-security
               (and the `if` of every job above except validate, test, build)

  every job  ──►  ci-passed (the one required check)

  release.yml (workflow_run: CI completed on a main push):

  release (CI green: Version Packages PR  ───┬─►  publish-canary (CI green)
           / stable publish, tags, Releases) │
  site-checks (the site's CI jobs passed)  ──┴─►  build-and-deploy-docs

  scheduled: codeql.yml (also on PRs), scorecard.yml, security-rescan.yml
```

Every ci.yml job that installs workspace dependencies restores bun's package cache (`~/.bun/install/cache`, key: `hashFiles('**/bun.lock')`) and then runs `bun install --frozen-lockfile`, which is seconds against a warm cache. Every such job goes through `.github/actions/bun-install`, which pins bun, restores the cache and installs. `validate` passes `save: true` and is the one job that saves it, since nothing waits on it, keyed on the exact lockfile and restoring on that exact key only, so an archive holds only its packages; every other job restores read-only with a prefix fallback, so a lockfile change costs each job a download of the difference rather than a queue behind one install. The install stays seconds only while nothing compiles during it, so `trustedDependencies` stays minimal: a package goes in only when its lifecycle script is required, and a native dependency the workspace installs must ship a binary for the CI runner (linux-x64, glibc) under the `.nvmrc` Node rather than build one. One that compiles costs every job with Node set up a minute or more. `changes` installs nothing and `embedding-smoke` is deliberately node + npm (see the § 2 table), so neither restores it; release.yml's install steps are cold by design, since a publish is rare and correctness there outranks a minute. The linked `**/node_modules` tree is deliberately **not** cached: several dependencies ship a nested `node_modules` inside their own `dist` or test fixtures, nitro vendors `defu` there and imports it without declaring it, and a `**/node_modules` glob matches those nested trees separately from the tree containing them, so the archive carries overlapping paths and the restore silently drops files. Cache the packages, link them fresh. Build output is passed differently: `build` uploads `packages/*/dist` and `examples/dist` as a run artifact (`build-dist`) that the smoke and cross-runtime jobs download. Artifacts are guaranteed within the run that produced them, which a cache key is not. `changes` skips downstream jobs when the diff doesn't touch package or workflow paths, on a pull request or a push; in the merge queue every job runs.

The split between the two files is exact: **ci.yml validates and never publishes to npm; release.yml owns every npm publish** (stable releases AND canary snapshots). This is forced by npm Trusted Publishing, which allows one trusted publisher per package, pinned to a single workflow filename, so all publishes must originate from one file. release.yml triggers on `workflow_run` when CI completes for a push to `main`; the npm jobs run only when that CI run succeeded, so nothing is published from a commit whose tests or smokes failed. ci.yml's only involvement is uploading a `push-base` artifact (the push's `before` sha, unavailable in `workflow_run` payloads) that the canary job diffs against.

Docs deployment (`build-and-deploy-docs`) is the LAST job of release.yml, after the release job has pushed any fresh `v*` tag: the docs freeze always sees the version that was just released, a failed release attempt never moves the docs, and a release is self-contained end to end (publish, tag, canary, docs). On a push, the docs deploy needs both `release` and `site-checks`, which reads the site's own CI jobs (`changes`, `docs-site`, `docs-release-shape`, `site-image-security`). A failed `release` job, a tag this run published that could not be pushed included, blocks the deploy. A CI failure outside those site jobs skips both npm jobs (`release` and `publish-canary`), while the site still deploys, so a failure elsewhere never freezes it. Docs-only pushes still deploy on the main cadence; manual redeploys go through release.yml's `workflow_dispatch`, which runs only the docs job (never a publish).

## 2. The PR gates

Every ci.yml job below must pass before merge, or be skipped by the `changes` paths filter; `changes`, `validate`, `test` and `build` run on every event and must always succeed. The first column matches the GitHub status check name shown in the PR. With "Require merge queue" enabled in the `main` ruleset (a repository setting, not in this tree), merges go through the merge queue, which runs ci.yml (`merge_group`) on the exact result of the merge with every job, paths filter or not, so a check whose inputs moved since the PR last ran (a CVE in the live database, a release-shaped commit) fails in the queue and never on `main`. Pull-request and merge-queue runs execute code that has not landed, so ci.yml gives them no secrets; the only ones it references (the public PostHog keys in `build`) are injected on a push to `main`. Branch protection requires one check, `ci-passed`, which needs every ci.yml job and fails when any of them failed or was cancelled, or when one of the jobs that run on every event (`changes`, `validate`, `test`, `build`) did not succeed, so a run whose jobs never got a runner cannot pass. Requiring the jobs themselves does not work: GitHub counts a skipped check as passing, and a job whose dependency failed is skipped. A new ci.yml job goes into `ci-passed`'s `needs`, never into the ruleset; `validate` fails when one is missing. ci.yml has no `paths-ignore` on `pull_request` for the same reason: a PR the workflow never runs on never reports `ci-passed`. Checks from other workflows (CodeQL, cubic) do not gate merge.

| Job | Runs | Catches |
|-----|------|---------|
| `validate` | `bun install --frozen-lockfile`, saving the package cache on a new lockfile; a check that `ci-passed` needs every other ci.yml job; then `bun run format && bun run typecheck && bun run lint && bunx madge --circular .` | Lockfile drift, install failures, a job left out of the merge gate, Prettier drift, TS errors, ESLint violations, circular imports. |
| `test` | `bun run test:coverage` (runs `bun:test` for `*.bun.test.{ts,tsx}` then vitest for `*.vitest.test.{ts,tsx}`; the `bun:test` output goes to `coverage/bun-output.txt` and is printed after the run, because a suite that leaves its stdout non-blocking makes Bun fail the coverage table write to the runner's pipe with `WriteFailed`) | Unit-test regressions, coverage report uploaded as artifact. |
| `build` | `bun run build` and `bun run limit:size` | Build failures, bundle size regressions (size-limit). |
| `docs-site` | The site's own `typecheck` and `lint`, `check-examples`, a build, `check-links`, then the Playwright acceptance suite against that build | The site's checks are not in the root `validate` job, which typechecks the packages only. Catches broken app types, an example naming an option, symbol or literal that does not exist, dead internal links and anchors, and the URL space, channel, metadata and rendering contracts the migration was held to. `check-examples` runs before the build because it needs neither the build nor the browser. Runs on the `docs` paths filter in ci.yml: `apps/routecraft.dev/**`, `packages/**` (the reference catalogues are generated from them), `bun.lock` and `.github/workflows/**`. |
| `docs-release-shape` | The docs freeze a release performs, its verification, a build and the link check | A link that resolves on `main` and is a 404 in the released `/docs`. Runs on the `docs` filter. |
| `scaffolder-smoke` | `log-flags.bun.test.ts` and `relaunch.bun.test.ts` against the built CLI (`CRAFT_CLI_ENTRY=packages/cli/dist/index.js`), then `bun run test:integration` twice (`TEST_PACKAGE_MANAGER=bun`, then `=npm`) | The built CLI honours `--log-level` and `--log-file` (the bundle can load core ahead of the flags with no source change; 0.7.0 shipped that way), and `craft run` on a file outside any project runs on the CLI's own core (the lone-file cases need core's `dist/`, which the `test` job never builds, so they skip there). End-to-end scaffolder flow: `create-routecraft` -> install -> `bunx tsc --noEmit` -> `bunx craft run` (npm arm skips the run since `craft` is Bun-only). Catches CLI binary regressions, scaffolder template drift, package-manager-specific install failures. |
| `embedding-smoke` | `node .github/scripts/smoke-test-embedding.mjs` | Library embeds into a plain Node app: `npm pack` + `npm install` + `node --experimental-strip-types runner.ts`. Includes a negative arm asserting `RC5017` fires when `cron()` is used without `croner` installed. Also loads the package through `require()` from a CommonJS runner, and the whole script runs a second time on Node 22.12.0, the `engines` floor. Catches Node compatibility regressions in the core library and the optional-peer contract. |
| `outsider-tarballs` | `bun .github/scripts/outsider-tarballs.mjs` | The outsider suites (`packages/routecraft/test/outsider/`) in an empty project that installs the packed tarballs of core, testing, ai and os. `test` runs the same files against the workspace sources; only here does a dropped export or a missing `exports` entry fail, and only for an export a suite imports: today that is core and testing, while ai and os are installed and not yet imported. It runs the suites and does not type-check them. |
| `adapter-cross-runtime (bun)` | `bun run test:cross-runtime` (matches `**/test/cross-runtime/**/*.test.ts`) | Adapter tests that must produce identical observable behaviour under Bun and Node. Bun arm runs the suite under Bun. |
| `adapter-cross-runtime (node)` | `npm run test:cross-runtime:node` (resolves to `node node_modules/vitest/vitest.mjs run --passWithNoTests test/cross-runtime/`) | Same suite as above, run under Node. New adapters with a runtime-specific code path (`Bun.sql` vs `pg`, `Bun.s3` vs `@aws-sdk/client-s3`, etc.) drop a sibling test in `packages/<pkg>/test/cross-runtime/*.test.ts` and both arms must pass. |
| `isolation-smoke` | `bun run test:isolation`, after enabling unprivileged user namespaces and checking for a Docker daemon | `shell()`'s isolation tiers (`unshare`, `docker`) against a real runner, which unit tests mock. |
| `security` | Builds the reference projects (`.github/scripts/security-reference-project.ts`), the starter image from the Dockerfile `create-routecraft` scaffolds, the SBOMs and SARIF, then gates with Trivy (`.github/scripts/trivy.sh`): the image, the adapters lockfile and the rendered Dockerfile | A fixable HIGH or CRITICAL vulnerability or a secret in what a user ships, and a Dockerfile misconfiguration. Accepted findings live in `.trivyignore.yaml`; the rules are in [security.md § 13](./security.md#13-vulnerabilities-and-the-supply-chain). The gate reads a live vulnerability database, so a CVE published today fails a PR that did not cause it: fix it or waive it in that PR or a separate one, as § 13 describes. The gate enforces on pull requests and in the merge queue (`merge_group`); on a push to `main` the gate steps only report (`continue-on-error`), so a new CVE never blocks a release. |
| `site-image-security` | Builds the docs-site image and gates it and its Dockerfile with the same Trivy flags | The same, for the image release.yml deploys. Runs on the `docs` filter. |
| `CodeQL` | `codeql.yml`, `security-extended` queries over the TypeScript | Security-relevant code patterns; results land in code scanning. Informational on PR; does not gate merge. |
| `cubic · AI code reviewer` | External AI reviewer | Dual-use review signal; informational on PR but does not gate merge. |

The `validate` job is the cheapest signal: if it's red, fix that first. The `test` job uploads `coverage-report` as an artifact; reviewers can download to inspect uncovered lines.

## 3. Rules contributors must follow

### 3.1. Hooks must succeed; never `--no-verify`

Husky + lint-staged run `eslint --fix`, `prettier --write`, and `bun run typecheck` on every commit. If a hook fails, fix the underlying issue. Bypassing hooks (`--no-verify`, `--no-gpg-sign`) is forbidden unless the user explicitly asks for it. A hook failure is a green light to investigate, not a green light to skip.

### 3.2. New commits, never `--amend` after a hook failure

If a pre-commit hook fails, the commit didn't happen. `--amend` would modify the previous commit (which DID happen) and discard work. Re-stage and commit anew.

### 3.3. The `changes` filter governs whether package jobs run

`changes` checks paths against the `packages` filter: `packages/**`, `examples/**`, `bun.lock`, `tsconfig*.json`, `.github/workflows/**`, `.github/scripts/**`, `.github/actions/**`, `.changeset/**`, `.trivyignore.yaml`. The `docs` filter also carries `.trivyignore.yaml` and `.github/scripts/trivy.sh`, so a waiver change re-runs `site-image-security`.

Docs-only PRs skip the smoke jobs. If you add a new code path that should gate on CI, add it to the filter.

### 3.4. PR trigger

CI runs on `pull_request`, so a PR's CI run uses the workflow definition from the PR's merge ref; workflow file changes in a PR take effect for that PR's own run.

### 3.5. Jobs name a runner version

Every job runs on a named image (`ubuntu-24.04`, or `ubuntu-24.04-arm` for the release image built for ARM), never a `-latest` label, and `validate` fails on one, whether the label is written on the job or reaches it through a matrix. A `-latest` label moves when GitHub moves it, so a runner image change arrives mid-day on an unrelated PR; a named version makes it a reviewed diff. Moving to a newer image is one PR that changes every job together, except a job a comment pins lower for a stated reason.

## 4. Adding a new package (the checklist)

Packages are created by hand; there is no generator. Copy the shape of an existing package (`packages/ai` is the worked example for an ecosystem package that peers on core). CI, versioning, and publishing all discover packages automatically, so the checklist is short:

1. Create `packages/<name>/` with:
   - `package.json`: ESM-only `exports` (`types`/`default` pointing at `dist/`; a `default` condition, never `import` alone, so `require(esm)` resolves), `"main"` at the same ESM file, `engines.node` `>=22.12.0`, `"files": ["dist"]`, `"publishConfig": {"access": "public"}`, repository/homepage/bugs fields, scripts `build` (tsup), `test`, `prepublishOnly: "bun run build"`. Dependency shape per section 5.
   - `tsup.config.mjs` (or build script flags) with `format: ["esm"]` and `external: ["@routecraft/routecraft"]` so core is never bundled.
   - `vitest.config.mjs` with aliases mapping `@routecraft/{routecraft,testing}` and the package's own name onto `src/` entry points (copy `packages/ai/vitest.config.mjs`). This serves the vitest arm only (cross-runtime suites and the deliberate exceptions in `testing.md` § 1); unit tests default to bun:test.
   - `src/index.ts` barrel. If the package contributes `defineProject` keys or DSL, follow the cross-package pattern in `packages/ai/src/config.ts` (`declare module "@routecraft/routecraft"` + `registerConfigApplier` + side-effect import from the barrel).
   - Tests under `test/` per `.standards/testing.md` (JSDoc on every test).
2. Never add a `sideEffects` allowlist to a package that registers anything via side-effect imports (config appliers, DSL sugar, adapter registries). Core shipped this bug: its allowlist named only the dist entry points, so esbuild pruned every `registerConfigApplier` side-effect import out of the bundle and `defineConfig({ mail: {...} })` silently no-opped at runtime. Bundle-size wins must come from somewhere else. If the package relies on side-effect registration, add a post-build guard that imports the built bundles and asserts the registrations are live (core's `packages/routecraft/scripts/verify-dist.mjs`, which also loads both entries through `require()` under Node, is the reference).
3. `bun install` (the root `workspaces` glob picks the directory up automatically; `bun run --filter '*' build`, `bun run test`, typecheck, and `changeset publish` all walk the workspace).
4. Add a size-limit entry in the root config if the package ships to users.
5. Add a docs page under `apps/routecraft.dev/app/content/docs/` and a row to the CLAUDE.md package table.
6. Add an introducing changeset: `bunx changeset` (minor, "Introduce @routecraft/<name>"). Decide whether the package joins the fixed core train in `.changeset/config.json` or versions independently (default: independently).

Nothing needs registering in workflows: there are no per-package publish loops or version scripts anymore.

## 5. Dependency policy on `@routecraft/*`

Publishable manifests never use the `workspace:` protocol. An ecosystem package that builds on core declares:

```jsonc
"peerDependencies": {
  "@routecraft/routecraft": ">=0.7.0-0 <1.0.0"   // published contract: real semver range
},
"devDependencies": {
  "@routecraft/routecraft": "workspace:*"  // local dev: always the in-tree copy
}
```

Why this shape:

- The `peerDependencies` range is what users see after publish. Bundling or hard-depending on core would cause duplicate-instance bugs (two `RoutecraftError` classes, two adapter registries); the peer forces a single instance, and the real range documents compatibility.
- The range form is version-era specific. Pre-1.0 it must be `>=<current minor>.0-0 <1.0.0`: in 0.x semver, `^0.7.0` excludes 0.8.0, so every core minor would leave the range and changesets major-bumps peer dependents whose range is left (`onlyUpdatePeerDependentsWhenOutOfRange` controls WHEN that cascade fires, not its size). At v1, tighten to `^1.0.0`; minors then stay in range and the cascade only fires on real majors.
- **The `-0` suffix is load-bearing, and the lower bound names the version the NEXT release will publish rather than the last one.** A prerelease satisfies a range only when some comparator carries a prerelease on the same `major.minor.patch`, and the suffix reaches no further than that one version. Executed:

```
>=0.7.0 <1.0.0     satisfies 0.7.0-canary-20260830132156   false
>=0.6.0-0 <1.0.0   satisfies 0.7.0-canary-20260830132156   false
>=0.7.0-0 <1.0.0   satisfies 0.7.0-canary-20260830132156   true
>=0.7.0-0 <1.0.0   satisfies 0.7.1-canary-20260901120000   false
>=0.7.0-0 <1.0.0   satisfies 0.8.0-canary-1                false
```

  A range that refuses the version being published is rewritten by changesets to that exact snapshot version, which is only coherent inside the batch that produced it, so `ai` and `os` (which publish in their own batches, per the pipeline table in section 9) end up pinned to a core canary that has already moved.

  The last two rows are the maintenance cost, and it is **one edit per released version, not per minor**: once 0.7.0 ships, `>=0.7.0-0` refuses the canaries of 0.7.1 just as it refuses 0.8.0's. The edit belongs to the change that proposes the next version, because that is the first moment the right bound is known: a tree with no pending changeset has no proposed next version, and no bound can be chosen for one.

  `packages/routecraft/test/core-version-range-contract.bun.test.ts` is the gate. It asserts the canary form only while a changeset actually proposes a release, so it fails the change that moves the line and never the "Version Packages" PR, and it names the manifest, the declared range and the version refused.

  This is a chore, and the durable fix is to have the canary job rewrite the ranges for the snapshot it is about to publish rather than have contributors keep the committed ranges ahead of the line; that is tracked separately.
- The `devDependencies` `workspace:*` keeps local development synced: Bun resolves it to the in-tree package, so editing core is immediately visible. `workspace:*` (not `workspace:^x.y.z`) so version bumps never touch devDependencies.
- The CLI is the one exception: it keeps core in `dependencies` with a plain `^` range on the LAST RELEASED version (`^0.6.0` while 0.6.0 is out), because `craft` needs core at runtime and users install the CLI standalone. A regular dependency is a different contract from a peer in both directions. Changesets rewrites it on every release rather than only when it leaves the range (`updateInternalDependencies` is `patch`), so it never reaches npm stale and never needs the `-0` a peer needs. And `bun install` resolves it against the workspace, so a range that names the NEXT version instead (`^0.7.0-0` against a 0.6.0 workspace) stops matching the in-tree core and silently links a published canary into `packages/cli/node_modules` instead. Leave it naming the released line; the release moves it.

The range itself is enforced by `packages/routecraft/test/core-version-range-contract.bun.test.ts`; the rest of the shape is enforced by review. When adding a new internal package that other packages depend on, mirror this pattern.

## 6. Optional peer dependencies (provider SDKs)

External SDKs that a package only needs when a specific feature is used (Vercel AI SDK adapters, `@huggingface/transformers`, `@modelcontextprotocol/server`, `croner`, `cheerio`, etc.) live in `peerDependencies` AND `peerDependenciesMeta.<name>.optional = true`. The adapter dynamically imports them via `loadOptionalPeer` (`packages/routecraft/src/adapters/shared/optional-peer.ts`) and throws **`RC5017`** with an install hint when the import fails. `loadOptionalPeerSync` is the same contract for a caller that cannot await (the default logger loading `pino-pretty` while it is being built, the csv parser loading `papaparse` inside a synchronous transform); reach for it only when the call site is synchronous by contract. Don't add such deps to `dependencies`; that bloats every install.

**`loadOptionalPeer` is not adapter-only: `shared/sqlite/driver.ts` calls it on behalf of the deferral store and the telemetry SQLite sink, and neither is an adapter. A new SQLite consumer goes through that shared driver rather than calling `loadOptionalPeer` itself. Pass `consumer` (who is asking, used verbatim in the RC5017 message, so it carries its own noun: `"cron adapter"`, `"deferral store (sqlite)"`) and `packageName`. New code MUST use `loadOptionalPeer`, or `loadOptionalPeerSync` at a call site that cannot await.** The cron source (`packages/routecraft/src/adapters/cron/source.ts`) and the html adapter (`packages/routecraft/src/adapters/html/shared.ts`) are the canonical references; copy the shape (lazy import via the thunk, RC5017 message, type-only `import type` at the top of the file).

The pre-existing migration backlog tracked in [#287](https://github.com/routecraftjs/routecraft/issues/287) is closed: every dynamic-import optional-peer site now goes through `loadOptionalPeer`. `loadOptionalPeer` is exported from `@routecraft/routecraft` so cross-package adapters (`@routecraft/ai`'s mcp suite, `@routecraft/cli`) reuse the same helper. New code MUST follow the same shape and is reviewed against this contract. A repo-wide contract test (`packages/routecraft/test/optional-peer-contract.bun.test.ts`) enforces it across core, ai, os, and cli: any bare dynamic import of an optional peer fails the suite (regular dependencies and required peers are exempt).

**`@routecraft/cli` declares only what it imports, so it never re-declares an adapter's optional peer.** `craft start` is the production runtime, so the CLI's dependencies are what every deployed image carries; a re-declared peer ships an adapter's runtime to projects that never use the adapter. It also does not serve the case it looks like it serves: routes run on the project's copy of core, which resolves peers from the project, and a lone file under `craft run` runs on the CLI's core and finds peers beside the file or beside the CLI (`packages/cli/src/relaunch.ts`). The one exception is `pino-pretty`, which core's logger loads by name as a transport for the CLI's own output. `packages/cli/test/dependencies.bun.test.ts` enforces it.

## 7. Bun command conventions

- Use `bun run <script>` for any `package.json` script (root or workspace). E.g. `bun run lint`, `bun run --filter routecraft.dev dev`.
- Use `bunx <bin>` for one-shot binary execution from a `node_modules/.bin` entry. E.g. `bunx madge --circular .`, `bunx create-routecraft`.
- Don't mix conventions in the same doc or script. If you find an inconsistency, fix it and call it out in the PR description.

## 8. Local pre-PR checklist

The user-facing copy of this checklist lives in the contribution guide (`apps/routecraft.dev/app/content/docs/community/contribution-guide/index.mdx`); keep the two in sync.

Run before opening a PR; matches what CI runs:

```sh
bun run format     # prettier --check
bun run typecheck  # tsc --noEmit
bun run lint       # eslint
bun run test       # unit tests
bun run build      # all packages
```

Or the bundled `bun run all`, which runs `lint --fix`, `format:write`, `typecheck`, `build`, `test` in one pass.

Touching the docs site adds one more, run from `apps/routecraft.dev`:

```sh
bun run check:examples  # compiles the docs' TypeScript examples
```

It is not in `bun run all`, because it needs the site's own dependencies and
`all` is the packages' gate. A fenced `ts` block must compile, or its fence must
say why it cannot:

````
```ts skip="fragment: dest is illustrative"
```ts expect-error="json() takes path, not file"
````

Both markers need a non-empty reason, and both are audited: a `skip` on a block
that does compile fails the build, so a marker cannot be carried through a
rewrite and quietly leave the block unchecked.

Integration tests require a tarball + global CLI install and aren't expected to run locally for every PR. CI covers that path.

## 9. Release flow (changesets)

Versioning and publishing are owned by [changesets](https://github.com/changesets/changesets); model: vercel/ai. Never hand-edit `package.json` versions.

The core invariant: **`package.json` always holds the LAST RELEASED version**, never the upcoming one. Pending changesets describe what the next release will contain, and the auto-maintained "Version Packages" PR is the release gate: nothing stable ships until a human merges it. Canaries are calculated previews of that upcoming release (pending changesets included), so the canary channel always shows where the next stable will land.

### Contributor side

Every PR with a user-facing change adds a changeset: run `bunx changeset`, pick the affected package(s) and bump level, describe the change. Internal-only changes skip it (or use `bunx changeset add --empty` if a status check demands one).

**Bump levels during v0: breaking changes are `minor`, never `major`.** The whole 0.x line is the breaking window (see `api-stability.md`), so a conventional-commit `!` does NOT translate to a `major` changeset. A `major` bump would compute the next version as 1.0.0 and stamp every canary `1.0.0-canary-*` (this happened: a stray `major` computed 1.0.0 and shipped `1.0.0-canary-*` releases that had to be unpublished and deprecated). `major` is reserved for the deliberate 1.0.0 release and requires explicit maintainer sign-off in the PR.

### Versioning model

- `.changeset/config.json` declares a `fixed` group, the **core train**: `@routecraft/routecraft`, `@routecraft/cli`, `@routecraft/testing`, `create-routecraft`, `@routecraft/eslint-plugin-routecraft`, `@routecraft/prettier-plugin-routecraft`, and `routecraft.dev`. These always share one version number.
- `routecraft.dev` rides the train PASSIVELY: it is private (never published; `privatePackages` versions it and publish skips it) and sits in the group only so its manifest version tracks releases, because the docs site reads it as a fallback version source at runtime. Never name `routecraft.dev` in a changeset: a changeset naming any fixed-group member bumps the whole train, so a docs-site changeset would force an empty release of every core package. Docs-site changes ship on the main cadence with no changeset at all. (`fixed` is the only changesets mechanism that moves a changeset-less member with the train; the app has no `@routecraft/*` dependency edge, so plain versioning would never move it.)
- Everything else (`@routecraft/ai`, `@routecraft/os`, future vendor packages) versions independently.
- `examples` is under `ignore`, so changesets neither versions nor publishes it. Its version is hand-set in its own `package.json` and never moves with a release, which is the point: it stands in for a user's own project, and `craft.config.ts` reads that version as what its MCP server advertises. Note that this is a different arrangement from the bullet above: those packages are versioned independently BY changesets, while `examples` is versioned by hand.
- `onlyUpdatePeerDependentsWhenOutOfRange` is on, so a core bump that stays inside ecosystem peer ranges does not cascade at all. When a bump DOES leave the range, changesets major-bumps the dependents, which is why the pre-1.0 peer range form is `>=<current minor>.0-0 <1.0.0` (see section 5). The flag lives under changesets' `___experimentalUnsafeOptions_WILL_CHANGE_IN_PATCH` key, so re-check the changesets release notes for it whenever bumping `@changesets/cli`.

### Pipeline

All rows below run inside `release.yml`, which triggers via `workflow_run` after CI completes for a push to `main` (a red CI run publishes nothing). **Security never blocks a release**: the Trivy gates enforce on pull requests and in the merge queue, and only report on `main` and in the release, so a CVE published after the merge cannot stop a publish halfway.

| Trigger | Job | Result |
|---------|-----|--------|
| Main push with pending changesets | `release` (changesets action) | Opens/updates the "Version Packages" PR: runs `bun run version-packages` (= `changeset version` + `scripts/sync-derived-versions.mjs`, which patches the `.claude-plugin/{plugin,marketplace}.json` versions from core, + `scripts/finalise-changelog.mjs`, which rewrites the changelog's in-development heading to its released form). The branch is force-pushed on every regeneration, so never hand-commit to it; anything that must appear in the Version Packages PR belongs in the `version-packages` script. |
| Merging the "Version Packages" PR | `release` | `bun run release` (= build + `changeset publish`) publishes to npm with provenance and tags each package (`@routecraft/routecraft@0.7.0`). `scripts/create-github-releases.mjs tags` then pushes those tags and the `v<core-version>` tag, and `scripts/create-github-releases.mjs releases` creates one GitHub Release per package. Both run on every main push whose CI passed, not only on a publish, and finish, with a warning on failure, a current version that is on npm but lacks a tag or Release (an older version superseded by a newer release is left for a person); a missing tag goes on the commit npm recorded as the version's `gitHead`. A tag this run's publish needs that cannot be pushed, or that is already on origin at a different commit (a tag is never moved), fails the job, so `build-and-deploy-docs` never freezes the docs to a stale tag, and a re-run of the job finishes it. A changelog section over GitHub's 125000-character body limit is cut at the last whole entry and ends in a link to the full changelog. A Release that still fails is a warning, never a job failure. |
| Main push touching packages | `publish-canary` (after `release`) | Publishes canaries of the packages CHANGED by the push (`0.6.0-canary-<datetime>`, calculated from the last release plus pending changesets) under the npm `canary` dist-tag, no git tags. A synthetic changeset is generated from the git diff (base sha handed over from CI as the `push-base` artifact), so canaries flow on every merge whether or not the PR carried a changeset. The fixed core train always moves together (a change to any train member canaries the whole train, lockstep); independent packages (ai, os) canary when they themselves changed, and also join any canary that ships the scaffolder (every canary of the core train) while they carry a pending changeset, because `create-routecraft` pins every `@routecraft/*` package at its snapshot version and one left out would scaffold at its last stable release. A package the registry is behind on (its current version never published, or changed since its newest canary was cut) is folded in too, which is what makes a missed canary self-healing. `scripts/lib/canary-selection.mjs` holds the keep-set rules and `canary-selection.bun.test.ts` covers them. |

npm auth is tokenless: **Trusted Publishing** (OIDC) is configured on npmjs.com per package, and `npm publish` picks it up via the job's `id-token: write` permission (requires npm >= 11.5; Node 24 from `.nvmrc` bundles it). Provenance is generated automatically. Two operational notes:

- npm allows **one trusted publisher per package**, pinned to a single workflow filename. Every package's trusted publisher must be `release.yml` (this repo). This constraint is WHY all publishing lives in release.yml; never add an npm publish step to ci.yml or any other workflow.
- A brand-new package cannot authenticate this way for its FIRST publish (npm requires the package to exist before a trusted publisher can be configured). Publish a new package once with a granular token or manually from a maintainer machine, then set `release.yml` as its trusted publisher.

The CLI's `--version` needs no syncing: `packages/cli/src/index.ts` imports the version from its own package.json and tsup inlines it at build.

The publish goes through `changeset publish` (npm under the hood) even though the workspace is Bun, because npm publishing remains the canonical registry path and `prepublishOnly` hooks call `bun run build` to assemble dist.

### After the tag

Three things are part of every release and are not owned by the pipeline, so they are written down here and checked off in the release's own tracking issue.

- **The README is refreshed every release.** It is the page most readers see first and the one nothing regenerates. It went stale enough once to show a DSL that never existed (#766). Before the Version Packages PR merges, read it as a first-time visitor: the quick start runs, the feature list names what the release adds, the package table is true.
- **The benchmark is run against the last stable tag before the Version Packages PR merges.** Build a checkout of that tag (`bun install && bun run build`), then `bun run bench --base <that checkout>/packages/routecraft/dist/index.js`, on a quiet machine, with the table pasted into the tracking issue. A scenario over its budget ([Testing § 15](./testing.md#15-benchmarks)) holds the release until it is explained or fixed.
- **Every supporting repository is bumped off the pre-release after the tag, never before.** craft-harness and the other starters pin a canary or the previous release while a release is in flight; a person following any of their READMEs must land on the version just tagged. Bumping before the tag points them at a version that does not exist. One issue per release, one checkbox per repository (#798 is the 0.7.0 instance).

---

## References

- Workflow sources: `.github/workflows/ci.yml`, `.github/workflows/release.yml`, `.github/workflows/codeql.yml`, `.github/workflows/scorecard.yml`, `.github/workflows/security-rescan.yml`
- Scripts: `scripts/sync-derived-versions.mjs`, `scripts/finalise-changelog.mjs`, `scripts/prepare-canary-snapshot.mjs` (with `scripts/lib/canary-selection.mjs`), `scripts/create-github-releases.mjs`, `.github/scripts/smoke-test-embedding.mjs`, `.github/scripts/security-reference-project.ts`, `.github/scripts/trivy.sh`, `packages/routecraft/scripts/verify-dist.mjs`
- Changesets config: `.changeset/config.json`
- Definition of Done: `DEFINITION_OF_DONE.md`
- Testing standards: `./testing.md`
- Security standard (the vulnerability gate and waivers): `./security.md`, `.trivyignore.yaml`
