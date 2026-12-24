/**
 * Post-build guard for the config-applier registrations (issue #423).
 *
 * The first-class config keys (`http`, `cron`, `direct`, `mail`, `carddav`,
 * `telemetry`) are wired through bare side-effect imports in `src/index.ts`.
 * Side-effect imports are exactly what packaging misconfiguration silently
 * drops: a `sideEffects` allowlist in package.json that omits the src config
 * modules made esbuild prune all of them from the published bundles, so
 * `defineProject({ mail: {...} })` typechecked but did nothing at runtime.
 *
 * This script derives the expected applier keys from the source (any
 * `registerConfigApplier("key", ...)` call under `src/`), imports the built
 * bundle, and asserts every key is present in the live registry. Modes:
 * `esm` (the bundle), `internal` (the `./internal` subpath) and `require`
 * (both entries loaded through `require(esm)`, run under Node, the path a
 * CommonJS consumer takes).
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// fileURLToPath (not URL.pathname) so the root is a real filesystem path
// on every platform; the dist import below converts back to a file URL,
// which the ESM loader requires for absolute specifiers on Windows.
const pkgRoot = fileURLToPath(new URL("..", import.meta.url));

// Anchored to line start so indented JSDoc examples do not match; real
// registrations are top-level statements.
const APPLIER_CALL = /^registerConfigApplier\(\s*"([^"]+)"/gm;
const SHIPPED_CALL = /^registerShippedPlugin\(/gm;

function collectSourceKeys(dir, found = { keys: new Set(), shipped: 0 }) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectSourceKeys(path, found);
    } else if (entry.name.endsWith(".ts")) {
      const source = readFileSync(path, "utf8");
      for (const match of source.matchAll(APPLIER_CALL)) {
        found.keys.add(match[1]);
      }
      found.shipped += [...source.matchAll(SHIPPED_CALL)].length;
    }
  }
  return found;
}

const found = collectSourceKeys(join(pkgRoot, "src"));
const expected = [...found.keys].sort();
if (expected.length === 0 || found.shipped === 0) {
  const empty = [
    ...(expected.length === 0 ? ["registerConfigApplier()"] : []),
    ...(found.shipped === 0 ? ["registerShippedPlugin()"] : []),
  ];
  console.error(
    `verify-dist: found no ${empty.join(" or ")} calls under src/; the scan is broken.`,
  );
  process.exit(1);
}

// Reject an unrecognised mode instead of defaulting to ESM, so a typo in the
// build script cannot report success while checking nothing.
const MODES = ["esm", "internal", "require"];
const mode = process.argv[2] ?? "esm";
if (!MODES.includes(mode)) {
  console.error(
    `verify-dist: unknown mode "${mode}"; expected one of ${MODES.join(", ")}.`,
  );
  process.exit(1);
}

/**
 * One route over every wrapper, the nesting steps and the helpers that
 * return functions, built by the given main entry.
 */
function identityCorpus(m) {
  return m
    .craft()
    .id("identity")
    .from(m.direct())
    .transform((body) => body)
    .header("literal", "value")
    .validate(m.authorize({ roles: ["admin"] }))
    .enrich(
      m.http({ url: "https://a.example" }),
      m.only((r) => r.id, "id"),
    )
    .enrich(m.http({ url: "https://b.example" }), m.none())
    .transform(m.keep({ id: true }))
    .transform(m.mask({ id: () => "x" }))
    .transform(
      m.group({ comparator: m.cosine({ field: "e" }), from: (body) => body }),
    )
    .split()
    .aggregate()
    .retry({ maxAttempts: 2 })
    .timeout("1s")
    .throttle({ rate: 1, per: "1s" })
    .circuitBreaker({ failureThreshold: 2 })
    .concurrency({ max: 2 })
    .delay("1s")
    .cache({})
    .error(() => null)
    .to(m.noop())
    .choice(
      m.when(
        () => true,
        (branch) => branch.to(m.noop()),
      ),
      m.otherwise((branch) => branch.halt()),
    )
    .multicast(
      (branch) => branch.to(m.noop()),
      (branch) => branch.to(m.noop()),
    )
    .dispatch("round-robin", m.noop(), m.noop())
    .dedupe({ key: (exchange) => exchange.id })
    .defer({ ttl: "1h" })
    .log("info", "Seen", (exchange) => ({ id: exchange.id }))
    .to(m.noop())
    .build()[0].steps;
}

/**
 * The `./internal` subpath is a second bundle, so the package `exports` map
 * and its output are checked against the shipped artifacts: a sibling
 * package resolves it by package name and gets nothing if either is missing.
 */
if (mode === "internal") {
  const internal = await import("@routecraft/routecraft/internal");
  const main = await import("@routecraft/routecraft");
  const expected = Object.keys(
    await import(pathToFileURL(join(pkgRoot, "src/internal.ts")).href),
  ).sort();
  const actual = Object.keys(internal).sort();
  if (expected.length === 0 || expected.join() !== actual.join()) {
    console.error(
      `verify-dist: ./internal exports [${actual.join(", ")}]; src/internal.ts names [${expected.join(", ")}].`,
    );
    process.exit(1);
  }
  let raised;
  try {
    internal.rejectStaleOptions({ intervalMs: 1 }, "verifyDist");
  } catch (error) {
    raised = error;
  }
  if (!main.isRoutecraftError(raised) || raised.rc !== "RC5003") {
    console.error(
      "verify-dist: an error raised through ./internal is not recognised by the main entry.",
    );
    process.exit(1);
  }
  const described = internal.describeSteps(identityCorpus(main));
  if (described.inferred.length > 0) {
    console.error(
      `verify-dist: the build leaves step identity inferred at ${described.inferred.map((node) => node.path).join(", ")}.`,
    );
    process.exit(1);
  }
  // What ./internal describes must be what the main entry's kernel compares,
  // so a step the main entry left out of the digest is left out here too.
  const tail = (route) => route.to(main.noop()).build()[0].steps;
  const plain = tail(main.craft().id("logged").from(main.direct()));
  const logged = tail(
    main.craft().id("logged").from(main.direct()).log("info", "Seen"),
  );
  if (
    internal.describeSteps(plain).digest !==
    internal.describeSteps(logged).digest
  ) {
    console.error(
      "verify-dist: a .log() step built by the main entry is digested by ./internal.",
    );
    process.exit(1);
  }
  console.log(
    `verify-dist: ./internal resolves with ${expected.length} runtime exports, and step identity is explicit.`,
  );
  process.exit(0);
}

/**
 * A CommonJS consumer loads the ESM build through `require(esm)`, unflagged
 * from Node 22.12. Run under Node: both entries must load from `require()`
 * and expose what `import` exposes. The registry itself is the esm mode's
 * check: `require(esm)` loads the same module graph.
 */
if (mode === "require") {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (
    typeof globalThis.Bun !== "undefined" ||
    major < 22 ||
    (major === 22 && minor < 12)
  ) {
    console.error(
      "verify-dist: the require mode needs a real Node >= 22.12 on PATH, not bun or an older node.",
    );
    process.exit(1);
  }
  const { createRequire } = await import("node:module");
  const require = createRequire(import.meta.url);
  for (const specifier of [
    "@routecraft/routecraft",
    "@routecraft/routecraft/internal",
  ]) {
    const required = Object.keys(require(specifier)).sort();
    const imported = Object.keys(await import(specifier)).sort();
    if (required.length === 0 || required.join() !== imported.join()) {
      console.error(
        `verify-dist: require("${specifier}") exposes [${required.join(", ")}]; import exposes [${imported.join(", ")}].`,
      );
      process.exit(1);
    }
  }
  console.log(
    `verify-dist: require(esm) loads both entries on Node ${process.versions.node}.`,
  );
  process.exit(0);
}

const entry = "dist/index.js";
await import(pathToFileURL(join(pkgRoot, entry)).href);

const registry = globalThis[Symbol.for("routecraft.config-applier-registry")];
const missing = expected.filter((key) => !registry?.has(key));
if (missing.length > 0) {
  console.error(
    `verify-dist: ${entry} does not register config applier(s): ${missing.join(", ")}. ` +
      "The side-effect imports in src/index.ts were tree-shaken out of the bundle " +
      "(check the tsup config and any package.json sideEffects field).",
  );
  process.exit(1);
}

// The shipped-plugin registry is module-local by design, so the bundle is
// read for the registration calls themselves: one per `registerShippedPlugin`
// statement under src/, each at the top level of its module.
const bundle = readFileSync(join(pkgRoot, entry), "utf8");
const shippedInBundle = [
  ...bundle.matchAll(/(?<!function )registerShippedPlugin\(/g),
].length;
if (shippedInBundle < found.shipped) {
  console.error(
    `verify-dist: ${entry} carries ${shippedInBundle} registerShippedPlugin() call(s); src/ has ${found.shipped}. ` +
      "A default plugin's registration was tree-shaken out of the bundle, so an application would start without it.",
  );
  process.exit(1);
}

// The logger is an interface of Routecraft's own, so a consumer's types
// never need pino's to resolve.
const types = readFileSync(join(pkgRoot, "dist/index.d.ts"), "utf8");
if (/\bpino\b/.test(types.replace(/\/\*[\s\S]*?\*\//g, ""))) {
  console.error(
    "verify-dist: dist/index.d.ts names pino outside a comment. The public Logger type must not depend on pino's.",
  );
  process.exit(1);
}

// pino is a dev dependency: a bundle that imports it fails for everyone else.
if (/(?:from|import|import\s*\(|require\s*\()\s*["']pino["']/.test(bundle)) {
  console.error(
    `verify-dist: ${entry} imports pino, which consumers do not have installed.`,
  );
  process.exit(1);
}

console.log(
  `verify-dist: ${entry} registers ${expected.length} config appliers (${expected.join(", ")}) and ${found.shipped} shipped plugins.`,
);
process.exit(0);
