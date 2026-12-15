import { BRAND, isRoutecraftError, setBrand } from "./brand.ts";

/**
 * Well-known error categories used by core codes. Ecosystem packages may
 * use their own category strings; the `(string & {})` arm keeps
 * autocomplete on the known set while accepting any value.
 */
export type KnownErrorCategory =
  "Definition" | "DSL" | "Lifecycle" | "Adapter" | "Runtime";

export type RCMeta = {
  category: KnownErrorCategory | (string & {});
  message: string;
  suggestion?: string;
  docs: string;
  /**
   * Whether this error should be retried by the retry wrapper.
   * - `true`: Transient error, retry may succeed (e.g., network issues)
   * - `false`: Permanent error, retry will not help (e.g., validation, config)
   */
  retryable: boolean;
};

/**
 * Open error-code registry. Core declares its own `RC####` codes here;
 * ecosystem packages add namespaced codes via declaration merging plus a
 * runtime {@link registerErrorCodes} call:
 *
 * ```typescript
 * declare module "@routecraft/routecraft" {
 *   interface ErrorCodeRegistry {
 *     AI1001: RCMeta;
 *   }
 * }
 * registerErrorCodes("AI", { AI1001: { ... } }, "@routecraft/ai");
 * ```
 *
 * The `RC` namespace is reserved for core. Each namespace is claimable by
 * exactly one owner package, which makes cross-package code collisions a
 * detectable package-identity conflict instead of a silent numbering
 * accident (TypeScript merges identical `X: RCMeta` declarations without
 * complaint, so the compiler alone cannot catch them).
 */
export interface ErrorCodeRegistry {
  RC1001: RCMeta;
  RC1002: RCMeta;
  RC1003: RCMeta;
  RC1004: RCMeta;
  RC1101: RCMeta;
  RC1102: RCMeta;
  RC1103: RCMeta;
  RC1104: RCMeta;
  RC1105: RCMeta;
  RC1106: RCMeta;
  RC1107: RCMeta;
  RC1108: RCMeta;
  RC1109: RCMeta;
  RC1110: RCMeta;
  RC1111: RCMeta;
  RC1112: RCMeta;
  RC1113: RCMeta;
  RC1114: RCMeta;
  RC1115: RCMeta;
  RC1116: RCMeta;
  RC1117: RCMeta;
  RC1118: RCMeta;
  RC1119: RCMeta;
  RC1120: RCMeta;
  RC2001: RCMeta;
  RC2002: RCMeta;
  RC3001: RCMeta;
  RC3002: RCMeta;
  RC5001: RCMeta;
  RC5002: RCMeta;
  RC5003: RCMeta;
  RC5004: RCMeta;
  RC5010: RCMeta;
  RC5011: RCMeta;
  RC5012: RCMeta;
  RC5013: RCMeta;
  RC5014: RCMeta;
  RC5015: RCMeta;
  RC5016: RCMeta;
  RC5017: RCMeta;
  RC5018: RCMeta;
  RC5019: RCMeta;
  RC5020: RCMeta;
  RC5021: RCMeta;
  RC5022: RCMeta;
  RC5023: RCMeta;
  RC5024: RCMeta;
  RC5025: RCMeta;
  RC5026: RCMeta;
  RC5028: RCMeta;
  RC5029: RCMeta;
  RC5030: RCMeta;
  RC5031: RCMeta;
  RC5032: RCMeta;
  RC5033: RCMeta;
  RC5034: RCMeta;
  RC5035: RCMeta;
  RC5036: RCMeta;
  RC5037: RCMeta;
  RC5038: RCMeta;
  RC5039: RCMeta;
  RC5040: RCMeta;
  RC5041: RCMeta;
  RC5042: RCMeta;
  RC5043: RCMeta;
  RC5044: RCMeta;
  RC5045: RCMeta;
  RC5046: RCMeta;
  RC5047: RCMeta;
  RC5048: RCMeta;
  RC5049: RCMeta;
  RC5050: RCMeta;
  RC5051: RCMeta;
  RC5052: RCMeta;
  RC5053: RCMeta;
  RC5054: RCMeta;
  RC5055: RCMeta;
  RC5056: RCMeta;
  RC5057: RCMeta;
  RC5058: RCMeta;
  RC5059: RCMeta;
  RC5060: RCMeta;
  RC5061: RCMeta;
  RC5062: RCMeta;
  RC5063: RCMeta;
  RC5064: RCMeta;
  RC5065: RCMeta;
  RC5066: RCMeta;
  RC5067: RCMeta;
  RC5068: RCMeta;
  /** Cache condition failed: `cache({ when })` threw or returned a promise */
  RC5069: RCMeta;
  /** Credential store failure: a stored credential could not be read, written or opened */
  RC5070: RCMeta;
  RC5071: RCMeta;
  RC5072: RCMeta;
  RC9901: RCMeta;
}

/** All known error codes: core `RC####` plus registered ecosystem namespaces. */
export type RCCode = keyof ErrorCodeRegistry;

export const DOCS_BASE = "https://routecraft.dev/docs/reference/errors";

/**
 * Core codes only: the `RC####` keys declared in this file. Ecosystem keys
 * merged into {@link ErrorCodeRegistry} are excluded so the `RC` const
 * below stays exhaustively checked against what core actually defines.
 */
type CoreErrorCode = keyof ErrorCodeRegistry & `RC${number}`;

export const RC: { [K in CoreErrorCode]: RCMeta } = {
  RC1001: {
    category: "Definition",
    message: "Route definition failed validation",
    suggestion: "Ensure a source is defined: start with from(adapter)",
    docs: `${DOCS_BASE}#rc-1001`,
    retryable: false, // Config error - won't change on retry
  },
  RC1002: {
    category: "Definition",
    message: "Duplicate route id",
    suggestion: "Ensure each route id is unique or set routeOptions.id",
    docs: `${DOCS_BASE}#rc-1002`,
    retryable: false, // Config error - won't change on retry
  },
  RC1003: {
    category: "Definition",
    message: "Error code registration failed",
    suggestion:
      "Namespaces must match /^[A-Z][A-Z0-9]{1,7}$/, 'RC' is reserved for core, each namespace is claimable by exactly one package, and every code must be the namespace followed by exactly four digits. If two packages claim the same namespace, report the collision to both package owners.",
    docs: `${DOCS_BASE}#rc-1003`,
    retryable: false,
  },
  RC1004: {
    category: "Definition",
    message: "Context already stopped",
    suggestion:
      "A CraftContext is single-use: once stopped, its routes and controllers are gone for good. Build a fresh context from your config instead of restarting a stopped one.",
    docs: `${DOCS_BASE}#rc-1004`,
    retryable: false,
  },
  RC1101: {
    category: "Definition",
    message: "Two plugins share an id",
    suggestion:
      "Every plugin id is installed once. A config key and an explicit plugin for the same feature count as two installations of one id: keep one. The message names both positions.",
    docs: `${DOCS_BASE}#rc-1101`,
    retryable: false,
  },
  RC1102: {
    category: "Definition",
    message: "Two plugins share a namespace",
    suggestion:
      "A namespace is the prefix a plugin's facet, options and events live under, by default the last segment of its id. Give one of the two plugins an explicit namespace.",
    docs: `${DOCS_BASE}#rc-1102`,
    retryable: false,
  },
  RC1103: {
    category: "Definition",
    message: "Port name invalid, or two keys under one port name",
    suggestion:
      "A port is named owner.capability@version and declared with port(), whose token's key is the registered symbol for the name, so two copies of the declaring module resolve as one port. A token carrying that name under another key was built by hand; declare the port with port() and share the exported token.",
    docs: `${DOCS_BASE}#rc-1103`,
    retryable: false,
  },
  RC1104: {
    category: "Definition",
    message: "Required port has no provider",
    suggestion:
      "Something required a port that no installed plugin provides. Install a plugin that provides it, or, for a plugin you wrote, declare the port optional and use lookup().",
    docs: `${DOCS_BASE}#rc-1104`,
    retryable: false,
  },
  RC1105: {
    category: "Definition",
    message: "Two providers of one port",
    suggestion:
      "Two installed plugins provide the same port and neither declares replaces for it. Remove one, or declare replaces: [port] on the provider that should be selected.",
    docs: `${DOCS_BASE}#rc-1105`,
    retryable: false,
  },
  RC1106: {
    category: "Definition",
    message: "Invalid port replacement",
    suggestion:
      "A plugin may replace a port only when it also provides it, and only one plugin may replace a given port. The message names the plugins involved.",
    docs: `${DOCS_BASE}#rc-1106`,
    retryable: false,
  },
  RC1107: {
    category: "Definition",
    message: "Plugin dependency cycle",
    suggestion:
      "The plugins require each other in a cycle, so no order can bind them. The message lists the edges; break one by making a requirement optional or by moving the shared part into its own port.",
    docs: `${DOCS_BASE}#rc-1107`,
    retryable: false,
  },
  RC1108: {
    category: "Definition",
    message: "Port required without being declared",
    suggestion:
      "A plugin called require() or lookup() for a port it did not list in requires or optional. Declare it, so the kernel can order the plugin after its provider.",
    docs: `${DOCS_BASE}#rc-1108`,
    retryable: false,
  },
  RC1109: {
    category: "Definition",
    message: "Port provision does not match the declaration",
    suggestion:
      "A plugin provided a port it did not declare in provides, or its bind returned without providing one it did declare. Declarations and provisions must match, so consumers can rely on what resolution promised.",
    docs: `${DOCS_BASE}#rc-1109`,
    retryable: false,
  },
  RC1110: {
    category: "Definition",
    message: "Contribution after the application froze",
    suggestion:
      "Ports, routes and hooks are accepted only while plugins bind. Move the contribution into bind(c).",
    docs: `${DOCS_BASE}#rc-1110`,
    retryable: false,
  },
  RC1111: {
    category: "Definition",
    message: "Route needs a port nobody provides",
    suggestion:
      "A route uses something only a plugin can provide (a position, a step) and no installed plugin provides it. Install the plugin the message names.",
    docs: `${DOCS_BASE}#rc-1111`,
    retryable: false,
  },
  RC1112: {
    category: "Definition",
    message: "Hook target does not exist",
    suggestion:
      "A hook names a slot or point that does not exist, or hooks.order or hooks.disable names a hook no installed plugin declares. Check the spelling against the chain's slots and the installed plugins.",
    docs: `${DOCS_BASE}#rc-1112`,
    retryable: false,
  },
  RC1113: {
    category: "Definition",
    message: "Two plugins declare one point",
    suggestion:
      "A point name is declared by one plugin. Rename one of the two, under its own namespace.",
    docs: `${DOCS_BASE}#rc-1113`,
    retryable: false,
  },
  RC1114: {
    category: "Definition",
    message: "Facet name not allowed",
    suggestion:
      "A plugin's facet is named by its namespace, and may not shadow an exchange field (id, headers, body, logger).",
    docs: `${DOCS_BASE}#rc-1114`,
    retryable: false,
  },
  RC1115: {
    category: "Definition",
    message: "Hook broke its phase",
    suggestion:
      "An observe hook returned something, a validate hook changed the exchange, or a hook declared a phase its slot does not have. Return nothing from observe, decide only in validate, and change the exchange only in mutate.",
    docs: `${DOCS_BASE}#rc-1115`,
    retryable: false,
  },
  RC1116: {
    category: "Definition",
    message: "Two plugins declare one step",
    suggestion:
      "A builder method name is declared once. Two plugins declared the same step, or a step shadows a method the builder already has.",
    docs: `${DOCS_BASE}#rc-1116`,
    retryable: false,
  },
  RC1117: {
    category: "Definition",
    message: "Invalid plugin descriptor",
    suggestion:
      "A plugin is a descriptor built with definePlugin({ id, ... }). The message names the field that is wrong: a missing plugin or hook id, the pre-0.8 apply() shape, a port list holding something other than ports, a repeatable plugin declaring what only one install may, a malformed tooling field, or tooling commands under a verb or subcommand the command line ships.",
    docs: `${DOCS_BASE}#rc-1117`,
    retryable: false,
  },
  RC1118: {
    category: "Definition",
    message: "Lifecycle hook awaits the start it is part of",
    suggestion:
      "A bind or start hook awaited c.execution.whenStarted(), which resolves only once every hook returned, so the hook would wait on itself. Return from the hook and await whenStarted() from the work it schedules (a timer, a task), or let the kernel start the plugin first and begin the work in start().",
    docs: `${DOCS_BASE}#rc-1118`,
    retryable: false,
  },
  RC1119: {
    category: "Definition",
    message: "Port replacement targets another version",
    suggestion:
      "A plugin declares replaces for a port nobody provides, while an installed plugin provides the same owner.capability at another version. The replacement would displace nobody and the application would run both. Build the replacement against the version that is installed, or upgrade the plugin that provides the other one.",
    docs: `${DOCS_BASE}#rc-1119`,
    retryable: false,
  },
  RC1120: {
    category: "Definition",
    message: "No project export",
    suggestion:
      "The command line read a craft.config file whose default export is not a project. Write `export default defineProject({ ... })`: a plain object, a `defineConfig(...)` result and a named `craftConfig` export are the pre-0.8 shapes and are no longer read. Move the same keys into the defineProject call.",
    docs: `${DOCS_BASE}#rc-1120`,
    retryable: false,
  },
  RC2001: {
    category: "DSL",
    message: "Invalid operation type",
    suggestion: "Use a supported operator and verify the step name",
    docs: `${DOCS_BASE}#rc-2001`,
    retryable: false, // DSL error - won't change on retry
  },
  RC2002: {
    category: "DSL",
    message: "Missing from step",
    suggestion: "Start the route with from and a valid source adapter",
    docs: `${DOCS_BASE}#rc-2002`,
    retryable: false, // DSL error - won't change on retry
  },
  RC3001: {
    category: "Lifecycle",
    message: "Route failed to start",
    suggestion: "Ensure the route is not aborted and adapters are configured",
    docs: `${DOCS_BASE}#rc-3001`,
    retryable: false, // Lifecycle error - requires intervention
  },
  RC3002: {
    category: "Lifecycle",
    message: "Context failed to start",
    suggestion: "Validate plugin exports and global configuration",
    docs: `${DOCS_BASE}#rc-3002`,
    retryable: false, // Lifecycle error - requires intervention
  },
  RC5001: {
    category: "Adapter",
    message: "Step execution failed",
    suggestion:
      "Read the error message and suggestion; check adapter documentation",
    docs: `${DOCS_BASE}#rc-5001`,
    retryable: true, // Per instance; adapter may override
  },
  RC5002: {
    category: "Adapter",
    message: "Validation failed",
    suggestion: "Adjust the schema or coerce input; check data shapes",
    docs: `${DOCS_BASE}#rc-5002`,
    retryable: false,
  },
  RC5003: {
    category: "Adapter",
    message: "Adapter misconfigured",
    suggestion:
      "Check required options and correct role usage (.from() vs .to())",
    docs: `${DOCS_BASE}#rc-5003`,
    retryable: false,
  },
  RC5004: {
    category: "Adapter",
    message: "No handler available",
    suggestion:
      "Ensure the consumer route is running before sending. Check route startup order.",
    docs: `${DOCS_BASE}#rc-5004`,
    retryable: false,
  },
  RC5010: {
    category: "Adapter",
    message: "Connection failed",
    suggestion:
      "Check network, DNS, ports, and firewall; verify service is running",
    docs: `${DOCS_BASE}#rc-5010`,
    retryable: true,
  },
  RC5011: {
    category: "Adapter",
    message: "Request timeout",
    suggestion: "Increase timeout or configure retry with backoff",
    docs: `${DOCS_BASE}#rc-5011`,
    retryable: true,
  },
  RC5012: {
    category: "Adapter",
    message: "Authentication failed",
    suggestion: "Verify API keys, tokens, and credential configuration",
    docs: `${DOCS_BASE}#rc-5012`,
    retryable: false,
  },
  RC5013: {
    category: "Adapter",
    message: "Rate limited",
    suggestion: "Reduce request frequency or configure retry with backoff",
    docs: `${DOCS_BASE}#rc-5013`,
    retryable: true,
  },
  RC5014: {
    category: "Adapter",
    message: "Resource not found",
    suggestion:
      "Check that the resource exists (model ID, endpoint, queue name)",
    docs: `${DOCS_BASE}#rc-5014`,
    retryable: false,
  },
  RC5015: {
    category: "Adapter",
    message: "Permission denied",
    suggestion: "Check access control, IAM, and scopes",
    docs: `${DOCS_BASE}#rc-5015`,
    retryable: false,
  },
  RC5016: {
    category: "Adapter",
    message: "Source payload parse failed",
    suggestion:
      "Check the input data matches the adapter's expected format (JSON, CSV, JSONL, HTML, MIME). Wire .error() on the route to recover, or set onParseError to 'abort' (stop the source) or 'drop' (emit route:exchange:dropped) on the adapter.",
    docs: `${DOCS_BASE}#rc-5016`,
    retryable: false,
  },
  RC5017: {
    category: "Adapter",
    message: "Optional peer dependency missing",
    suggestion:
      "Install the optional peer the adapter requires (the error message names the package).",
    docs: `${DOCS_BASE}#rc-5017`,
    retryable: false,
  },
  RC5018: {
    category: "Adapter",
    message: "HTTP source request rejected",
    suggestion:
      "Check that the request method and path match a registered http() source. 404 means no route is bound to that path; 405 means the path exists but the method differs; 413 means the body exceeded http.maxBodySize; 400 means it could not be parsed for its declared Content-Type.",
    docs: `${DOCS_BASE}#rc-5018`,
    retryable: false,
  },
  RC5019: {
    category: "Adapter",
    message: "HTTP server bind failed",
    suggestion:
      "Check that the configured port is free and the host is reachable. EADDRINUSE means another process owns the port; EADDRNOTAVAIL means the host is not one this machine can bind to.",
    docs: `${DOCS_BASE}#rc-5019`,
    retryable: false,
  },
  RC5020: {
    category: "Adapter",
    message: "Authorization failed: token expired during processing",
    suggestion:
      "The verified principal carried an `expiresAt` that is now in the past; a long-running step (LLM call, slow downstream) outlived the credential. The client should refresh and retry. Distinct from RC5012 (no principal) and RC5015 (wrong roles/scopes) so callers can react accordingly.",
    docs: `${DOCS_BASE}#rc-5020`,
    retryable: false,
  },
  RC5021: {
    category: "Adapter",
    message: "Principal enrichment failed",
    suggestion:
      "The `userinfo` option on `mcpPlugin({})` could not enrich the verified principal. The cause names the underlying problem (HTTP status, network error, malformed JSON, missing `userinfo_endpoint` in the OIDC Discovery document). Verify the userinfo endpoint URL, IdP availability, and the bearer token's scope grants. Fail-closed: the request is rejected to prevent silent identity gaps.",
    docs: `${DOCS_BASE}#rc-5021`,
    retryable: false,
  },
  RC5022: {
    category: "Adapter",
    message: "Userinfo sub invariant violated",
    suggestion:
      "Per OIDC Core §5.3.2, the userinfo response MUST carry a `sub` matching the verified token's `sub`. A mismatch (or missing `sub`) indicates a compromised userinfo endpoint or a configuration error mapping the wrong userinfo URL to the bearer's issuer. The request is rejected to prevent identity confusion.",
    docs: `${DOCS_BASE}#rc-5022`,
    retryable: false,
  },
  RC5023: {
    category: "Adapter",
    message: "Authorization failed: principal is not authentic",
    suggestion:
      'A principal was present but was not established by a trusted origin (a plain object written onto headers["routecraft.auth.principal"] is self-asserted). Mint identity with the .authenticate() operation or the authenticate() helper, or let a source verifier (jwt/jwks/oauth) attach it. Distinct from RC5012 (no principal) and RC5015 (wrong roles/scopes).',
    docs: `${DOCS_BASE}#rc-5023`,
    retryable: false,
  },
  RC5024: {
    category: "Adapter",
    message: "authenticate() called with invalid claims",
    suggestion:
      "authenticate() (and the .authenticate() operation) require a non-empty `subject` naming the verified identity, and reject delegation state (`actor`, `grantId`): minting establishes identity, delegate() establishes who is acting for it. This is a programming error at the mint call, distinct from RC5023 (a principal that reached authorize() without being established by a trusted origin).",
    docs: `${DOCS_BASE}#rc-5024`,
    retryable: false,
  },
  RC5025: {
    category: "Runtime",
    message: "Circuit breaker is open",
    suggestion:
      "The route or step exceeded its failure threshold and is failing fast to prevent cascading failures against a downstream that is known to be unhealthy. Wait for the cooldown to elapse (the breaker then probes with a half-open call), configure a `fallback` to return a degraded result instead of throwing, or raise `failureThreshold` / `cooldownMs` if the breaker is too sensitive. Not retryable: an immediate retry would hit the same open breaker.",
    docs: `${DOCS_BASE}#rc-5025`,
    retryable: false,
  },
  RC5026: {
    category: "Runtime",
    message: "Concurrency limit exceeded",
    suggestion:
      "The route or step is at its `.concurrency({ max })` bulkhead limit and is failing fast (reject mode, or a full `maxQueue`) instead of admitting more simultaneous work. Retryable: a slot frees as soon as in-flight work completes, so an outer `.retry()` (which sits outside the bulkhead) can back off and re-acquire one. Raise `max`, switch to the default queue mode to apply backpressure instead, or shed load (e.g. return 503) in `.error()`.",
    docs: `${DOCS_BASE}#rc-5026`,
    retryable: true,
  },
  RC5028: {
    category: "Adapter",
    message: "Cache provider failed",
    suggestion:
      "Inspect the underlying cache backend (in-memory, Redis, etc.); transient backend errors may resolve on retry.",
    docs: `${DOCS_BASE}#rc-5028`,
    retryable: true,
  },
  RC5029: {
    category: "Adapter",
    message: "Cache key derivation failed",
    suggestion:
      "The default key needs a JSON-serialisable body. It fails when the body is undefined (a bodiless request such as an http() GET, whose input lives in the routecraft.http.params / routecraft.http.query headers) or cannot be serialised (a top-level function or symbol, a circular reference, a BigInt; nested functions and symbols are silently omitted, not rejected). Supply an explicit `key` function in cache({ key: ... }); a custom key is used verbatim, so include the route and caller identity when they matter. Retrying will not help: the same exchange fails the same way.",
    docs: `${DOCS_BASE}#rc-5029`,
    retryable: false,
  },
  RC5030: {
    category: "Adapter",
    message: "Resource changed (precondition failed)",
    suggestion:
      "A conditional write failed because the resource changed on the server since it was read (HTTP 412 / ETag mismatch, a mid-air collision). Re-read the resource and re-apply the change; a blind retry with the same precondition will keep failing, so this is not retryable.",
    docs: `${DOCS_BASE}#rc-5030`,
    retryable: false,
  },
  RC5031: {
    category: "Runtime",
    message: "Exchange dropped before completion",
    suggestion:
      "The target route discarded the exchange instead of completing it (a filter rejected it, the source's onParseError was 'drop', or an error handler returned recovery.drop()), so there is no response body for a request/reply caller. If the caller should receive a value, recover with a body in .error() or let the exchange pass the filter.",
    docs: `${DOCS_BASE}#rc-5031`,
    retryable: false,
  },
  RC5032: {
    category: "Runtime",
    message: "Unsupported step outcome",
    suggestion:
      "A step returned a StepOutcome the engine cannot schedule. Either the kind is one this build does not know, a 'defer' outcome arrived without a ticket the kernel issued, or a step called `ctx.defer()` and then returned. A step defers by declaring `DEFERS` and calling `ctx.defer()`, which carries where the exchange resumes; a hand-built defer outcome is refused, and so is a call whose rejection the step caught or never awaited. If you wrote a custom step, return a supported outcome (continue, complete, drop, branch, fanOut). Retrying will not help.",
    docs: `${DOCS_BASE}#rc-5032`,
    retryable: false,
  },
  RC5033: {
    category: "Adapter",
    message: "Dedupe key derivation failed",
    suggestion:
      "The default `.dedupe()` key hashes the caller's principal and JSON.stringify(body); it fails when the body is undefined (a bodiless request such as an http() GET, whose input lives in the routecraft.http.params / routecraft.http.query headers) or cannot be serialised (functions, symbols, circular refs, BigInt). Supply an explicit `key` function in dedupe({ key: ... }); a custom key is used verbatim, so include the caller's identity when callers must not dedupe each other. Retrying will not help: the same exchange fails the same way.",
    docs: `${DOCS_BASE}#rc-5033`,
    retryable: false,
  },
  RC5034: {
    category: "Adapter",
    message: "Actor not permitted",
    suggestion:
      "The principal carries an actor (a delegate acting on the subject's behalf) that this route's authorize({ actor }) does not accept. The default is actor: 'none' (not agent-reachable). Declare the permitted actor(s) on the route, or have the caller act directly. Permanent under the current declaration.",
    docs: `${DOCS_BASE}#rc-5034`,
    retryable: false,
  },
  RC5035: {
    category: "Adapter",
    message: "Subject not permitted",
    suggestion:
      "The principal's subject does not match this route's authorize({ subject }) constraint (subject id, issuer, or profile). Permanent under current credentials.",
    docs: `${DOCS_BASE}#rc-5035`,
    retryable: false,
  },
  RC5036: {
    category: "Adapter",
    message: "Delegation chain too deep",
    suggestion:
      "The principal's actor chain is longer than the route's maxDelegationDepth (default 1). Re-delegation through further agents is not accepted here; have an agent closer to the subject perform the call, or raise maxDelegationDepth deliberately.",
    docs: `${DOCS_BASE}#rc-5036`,
    retryable: false,
  },
  RC5037: {
    category: "Adapter",
    message: "Delegation refused by mayAct",
    suggestion:
      "delegate() was asked to mint an actor the subject has not permitted (no matching mayAct entry). Obtain the subject's consent (record a grant, which populates mayAct) and retry. Never widen mayAct without an explicit consent event.",
    docs: `${DOCS_BASE}#rc-5037`,
    retryable: false,
  },
  RC5038: {
    category: "Adapter",
    message: "Insufficient authority (recoverable)",
    suggestion:
      "The identity is valid but lacks scope for this capability. The error's `missing` detail lists what is absent (RFC 9470 / RFC 6750 insufficient_scope shape). Obtain the missing grant via your consent flow, then retry.",
    docs: `${DOCS_BASE}#rc-5038`,
    // "Recoverable" describes the AUTHORIZATION outcome (a consent flow can
    // add the scope), not the request. Retrying the same call with the same
    // credential fails identically, so the retry wrapper must not treat this
    // as transient.
    retryable: false,
  },
  RC5039: {
    category: "Adapter",
    message: "HTTP webhook signature verification failed",
    suggestion:
      "A route with http({ signature: {...} }) rejected a request whose signature header was missing, invalid, or expired. Check that the secret matches the provider's signing secret, the header name matches what the provider sends (e.g. x-hub-signature-256), and the prefix matches the provider's format (e.g. \"sha256=\" for GitHub). If the provider's deliveries pass through a proxy that re-encodes the body, the signed bytes no longer match; verification must see the exact wire bytes.",
    docs: `${DOCS_BASE}#rc-5039`,
    retryable: false,
  },
  RC5040: {
    category: "Definition",
    message: "Resume-token signing secret not configured",
    suggestion:
      "A route in this context can reach a durable .defer(), so resume tokens must be signable. Set the ROUTECRAFT_DEFERRAL_SECRET environment variable, or pass deferral: { secret } to defineProject; generate one with `openssl rand -base64 32`. At least 32 bytes are required, because a resume token is a bearer capability and its holder can guess the secret offline without limit. The secret is never generated into the store: a store compromise must not yield forgeable resume tokens. testContext() and NODE_ENV=development or test mint an ephemeral in-memory key, so tests and local iteration need no setup.",
    docs: `${DOCS_BASE}#rc-5040`,
    retryable: false,
  },
  RC5041: {
    category: "Runtime",
    message: "Resume token rejected",
    suggestion:
      "The token presented to .resume() was malformed, carried a bad signature, or named a deferral this context cannot verify. Resume with the exact token minted at defer time. If the token is genuine, check that every node shares one signing secret: a token signed with a different secret is indistinguishable from a forged one.",
    docs: `${DOCS_BASE}#rc-5041`,
    retryable: false,
  },
  RC5042: {
    category: "Runtime",
    message: "Exchange cannot be persisted for deferral",
    suggestion:
      "Deferral serializes the exchange to durable storage, so its body and headers must be plain JSON data. A function, symbol, bigint, class instance, circular reference, or secret-bearing value cannot be written. Move the offending value out of the exchange before the defer point: resolve it to a string, keep it in context.store (which outlives the exchange and is not persisted), or recompute it after resume.",
    docs: `${DOCS_BASE}#rc-5042`,
    retryable: false,
  },
  RC5043: {
    category: "Adapter",
    message: "Principal restored from a deferral",
    suggestion:
      "authorize() rejected a principal that came back from durable storage with a resumed exchange. It is a recorded shape with no live credential behind it: nothing re-checked the signature, the expiry, or revocation. Re-verify the identity after resume with .authenticate() from a checked credential, or put the authorization on the resume ingress route, where the resuming principal is verified live. Distinct from RC5023 (self-asserted) because the fix differs: re-verify, do not mint.",
    docs: `${DOCS_BASE}#rc-5043`,
    retryable: false,
  },
  RC5044: {
    category: "Runtime",
    message: "Deferral store operation failed",
    suggestion:
      "The deferral store could not complete a read or write. Common causes: a duplicate deferral id (a bug in id derivation, since ids are minted per defer), a store file that is unwritable or out of disk, a store written by a newer Routecraft build than the one now running, and a path shared with another store. Each store needs its own file: every sqlite store versions itself through one PRAGMA user_version per database, so two pointed at one path are refused rather than made to work. Deliberately not retryable: none of these clear on a second attempt, so a .retry() wrapper must not burn its budget on them.",
    docs: `${DOCS_BASE}#rc-5044`,
    retryable: false,
  },
  RC5045: {
    category: "Runtime",
    message: "Deferral store busy",
    suggestion:
      "Another writer held the deferral store's write lock for longer than the busy timeout. Unlike RC5044 this is transient: the competing write finishes and the same call succeeds, so it is registered retryable and a .retry() wrapper re-attempts it. Persistent contention means more than one process is writing the same store file; give each its own store, or move to a backend built for concurrent writers.",
    docs: `${DOCS_BASE}#rc-5045`,
    retryable: true,
  },
  RC5046: {
    category: "Runtime",
    message: "Deferral not found",
    suggestion:
      "The resume token verified, but the store holds no deferral under that id. The record was purged by retention, the process is pointed at a different store than the one that deferred the exchange (an in-memory store after a restart, a different sqlite path), or the id was resumed against the wrong deployment. Check `deferral: { store }` names the same location on every node.",
    docs: `${DOCS_BASE}#rc-5046`,
    retryable: false,
  },
  RC5047: {
    category: "Runtime",
    message: "Deferral expired",
    suggestion:
      "The resume arrived after the deferral's `ttl` elapsed, so the deferred exchange is no longer resumable. This is catchable: the deferred route's own `.error()` handler receives this error and can notify and re-ask. Raise `ttl` on `.defer()` if the window is genuinely too short for the people it waits on.",
    docs: `${DOCS_BASE}#rc-5047`,
    retryable: false,
  },
  RC5048: {
    category: "Runtime",
    message: "Deferral continuation changed",
    suggestion:
      "The steps after the defer point, or the `input` schema the resume payload is validated against, changed while the exchange was deferred, so the stored approval no longer authorizes what would now run. The message names the first step that differs. A step added or removed before the defer point moves nothing the approval covered and is not refused, unless the route has several defer sites followed by the same steps and all of them moved, which the message reports as a site that cannot be told apart. Resuming is refused before any of those steps execute. This is catchable: the deferred route's `.error()` handler receives it and can re-ask with a fresh deferral. A record parked by a release before 0.8 is refused the same way, once. The digest also moves when a user function's emitted text changes without a behaviour change (a formatting pass, a transpiler or runtime upgrade) or a schema library renders its JSON Schema differently, so deployments that defer approvals for days should pin those. It does not see what a function captured, what a `direct()` target does, or a value `RC5071` warned about.",
    docs: `${DOCS_BASE}#rc-5048`,
    retryable: false,
  },
  RC5049: {
    category: "Runtime",
    message: "Deferral result rejected",
    suggestion:
      "The payload handed to `.resume()` failed the `input` schema declared at the deferring site: the `.defer()` step, or the route-scope `.error(handler, { input })` or error hook `input` that parked it. The deferral is left resumable, so a corrected payload still works. Check the mapping function in `.resume((ex) => ({ token, input: result }))`: it owns the SHAPE of the payload, while validation happens at revival because only the deferral knows the schema. Unlike an expiry or a changed continuation, this is raised in the RESUME INGRESS route only: a malformed payload is a per-request input error, not a change the deferred route has to re-ask about. Handle it with an `.error()` on the ingress route if the caller deserves a reply.",
    docs: `${DOCS_BASE}#rc-5049`,
    retryable: false,
  },
  RC5050: {
    category: "Runtime",
    message: "Deferral denied",
    suggestion:
      "The deferral was marked denied before this resume arrived, typically because the run carrying the deferred exchange was cancelled. A denied deferral is terminal; the work must be re-submitted as a new exchange rather than resumed.",
    docs: `${DOCS_BASE}#rc-5050`,
    retryable: false,
  },
  RC5051: {
    category: "Definition",
    message: "Defer not supported at this position",
    suggestion:
      "A `.defer()` was declared where the framework cannot durably defer and revive the exchange: inside a `.split()` fan-out between the split and its `.aggregate()` (a durable aggregator would have to track N outstanding children across restarts), or inside a `.multicast()` path or `.dispatch()` target (those exchanges are isolated side flows rather than the route's primary flow, so a resumed continuation would have nowhere to rejoin). Move the defer out of the fan-out, or split the work into per-item child capabilities, each its own exchange deferring independently; on the main flow or a `.choice()` branch of it, a defer is fine. A `.defer()` under a step-scope wrapper is refused separately, as RC5003.",
    docs: `${DOCS_BASE}#rc-5051`,
    retryable: false,
  },
  RC5052: {
    category: "Definition",
    message: "Deferral runtime not configured",
    suggestion:
      "A route in this context can reach a durable `.defer()`, but nothing configured where deferred exchanges are stored or how resume tokens are signed. Add `deferral: {}` to `defineProject` to take the defaults (sqlite plus the `ROUTECRAFT_DEFERRAL_SECRET` environment variable), or `deferral: { store, secret }` to be explicit. It is deliberately not implicit: a durable defer that silently defers into memory loses everything it promised on the next restart.",
    docs: `${DOCS_BASE}#rc-5052`,
    retryable: false,
  },
  RC5053: {
    category: "Definition",
    message: "Ops plugin misconfigured",
    suggestion:
      "Check the `ops` config. Common causes: an indicator bound to a `route` id no route declares (the message lists the known ids), two indicators sharing a name (names are the keys of the health report, so they must be unique), a value in `ops.indicators` that `defineIndicator()` did not produce, or an invalid `health.details` value.",
    docs: `${DOCS_BASE}#rc-5053`,
    retryable: false,
  },
  RC5054: {
    category: "Runtime",
    message: "Deferral cancelled by run abort",
    suggestion:
      "The run raised a durable deferral while it was being cancelled (a route stop or an elapsed .timeout()). If the abort won the race the exchange was never deferred; if the deferral won, the just-created deferral was immediately denied so its resume link is dead, and a presented token reads RC5050. Either way the caller sees this error instead of a resumable acknowledgment, which keeps the two stories consistent: a run reported as cancelled must not be resumable later. This is about the cancellation race only; a deferred exchange whose process merely stops SURVIVES the stop, which is the store's entire purpose.",
    docs: `${DOCS_BASE}#rc-5054`,
    retryable: false,
  },
  RC5055: {
    category: "Runtime",
    message: "Resume credential not bound to this call",
    suggestion:
      "The token verifies and names a real deferral, but it was minted for a different call than the one the record is deferred on. A batch of parallel tool calls mints one credential per call against a single record, and only the call that actually deferred may be resumed; a losing sibling's credential is refused here. Re-ask on the credential minted for the winning call, and do not route two recipients to one deferral. The refusal is non-destructive: the record is left exactly as it was found, still resumable by the rightful credential.",
    docs: `${DOCS_BASE}#rc-5055`,
    retryable: false,
  },
  RC5056: {
    category: "Runtime",
    message: "Resume refused for this principal",
    suggestion:
      "One of three checks refused the principal a deferred run would resume under, and the message names which. The `.resume({ authorize })` hook on the ingress route refused the resuming principal: who may resume is the application's policy, so the hook receives the live principal, the deferred principal snapshot, the raw submitted payload, and the record's context (including whatever `meta` the defer site attached), and decides. The `.resume({ elevate })` hook refused, or re-minted the parked principal outside its rule (not verified live, a difference outside `scopes`, or a lent scope the parking refusal never named). Or a plugin reviving the exchange on its own behalf handed over a re-identified principal that is not the parked identity verified live (restored, or different from the parked one in any identity or policy field, `scopes` included; how it was verified, such as its expiry and claims, is not compared). Within each check a false, a throw, a hook that does not settle before the route's own `.timeout()` and a principal that breaks the rule produce the same message, deliberately: a check whose failures can be told apart from outside is an oracle for what it knows. The cause is in the boundary log, never on the wire, and a thrown cause is never returned. The refusal is non-destructive, so the record stays resumable by whoever does qualify.",
    docs: `${DOCS_BASE}#rc-5056`,
    retryable: false,
  },
  RC5057: {
    category: "Runtime",
    message: "Deferral sequence header unusable",
    suggestion:
      "The framework-owned `routecraft.deferral.sequence` header carries a value the deferral counter cannot use, so no deferral id was derived. Headers are a writable bag, and this one is refused rather than reset because a reset counter re-derives an id an earlier deferral already used, and resume tokens sign the id: an old unspent link would then act on the new deferral. If the message says the value is malformed, find the step that overwrote or mangled the framework header (spreading headers through an external system is the usual culprit) and stop it. If it says the counter is exhausted, this exchange has deferred more times than a counter can count; that is not reachable by deferring in a loop within a ttl, so treat it as the same corruption with a plausible-looking value.",
    docs: `${DOCS_BASE}#rc-5057`,
    retryable: false,
  },
  RC5058: {
    category: "Definition",
    message: "Invalid shutdown configuration",
    suggestion:
      '`shutdown.timeout` must be a positive, finite duration. It is refused rather than clamped because the two plausible readings of `0` are opposites: it looks like "no bound" and would behave as "force immediately", abandoning in-flight work the moment a stop begins. Omit the key to take the 30-second default, and set it below your platform\'s kill timer so the process\'s own policy decides the outcome.',
    docs: `${DOCS_BASE}#rc-5058`,
    retryable: false,
  },
  RC5059: {
    category: "Runtime",
    message: "Management API request refused",
    suggestion:
      "The management API refused a paging argument rather than interpreting it. A `limit` must be a positive integer within the server-side maximum: it is refused rather than clamped because a caller that asked for 10000 and silently received a bounded page cannot tell a truncated answer from a complete one. A cursor must be the `nextCursor` from the previous page, passed back unchanged, and it is valid only for the filter that produced it: a cursor pages one result set, so changing a filter starts a new listing rather than resuming an old one under new terms.",
    docs: `${DOCS_BASE}#rc-5059`,
    retryable: false,
  },
  RC5060: {
    category: "Runtime",
    message: "Route is not dispatchable",
    suggestion:
      "`POST /ops/routes/{id}/exchanges` creates an exchange on a route, and only a `direct()` ingress makes a route id into a door that can accept one. A cron-, mail- or http-sourced route runs from its own trigger and has no such door, so a dispatch against it is refused here rather than failing somewhere less legible. Add `.from(direct())` to the route if it should be callable, or dispatch to one that already is; `GET /ops/routes?dispatchable=true` lists exactly the routes that will accept this call.",
    docs: `${DOCS_BASE}#rc-5060`,
    retryable: false,
  },
  RC5061: {
    category: "Adapter",
    message: "HTTP client response body exceeds maxBodySize",
    suggestion:
      "The response to an `http({ url })` call is larger than the route allows, so it was refused rather than read. The cap defaults to 10 MB, matching the http plugin's inbound `maxBodySize`; raise it with `http({ url, maxBodySize })` when the endpoint genuinely returns more, or ask the endpoint for less (a narrower query, a page, a range request). The body is never truncated to fit: half a JSON document parses as though it were whole, and a route acting on it would be wrong rather than failed. A declared `Content-Length` over the cap is refused before any byte is read; a body that declares nothing is abandoned mid-stream the moment the count crosses the ceiling, so the message names whichever number was seen.",
    docs: `${DOCS_BASE}#rc-5061`,
    retryable: false,
  },
  RC5062: {
    category: "Runtime",
    message: "Remote instance unreachable",
    suggestion:
      "A dispatch to a route imported through `defineProject({ remotes })` never got an answer from the remote instance: the connection was refused or the name did not resolve, the connection was lost after the request was sent, or the request timed out. Check the remote's `url` and that the instance is running and serving its ops surface. Only a connection that never opened is safe to retry; a lost connection or a timeout is not, because the remote may still be running the work it accepted, and the error carries `retryable: false` for those. The message says which it was.",
    docs: `${DOCS_BASE}#rc-5062`,
    retryable: true,
  },
  RC5063: {
    category: "Runtime",
    message: "Remote instance refused the credential",
    suggestion:
      "The remote answered 401 or 403 to a dispatch on an imported route, so the problem is the identity the dispatch carried and not a fault in the route. The message carries the remote's own reason: no credential was presented (`remotes.<name>.auth.token` is unset or resolved to nothing), the credential was rejected or expired, it is valid but lacks the dispatch tier's or the route's scope, which needs a token carrying that scope rather than a new sign-in, or the route's own `.authorize()` does not admit the identity with the claims its credential carries (`insufficient_permissions`), which a retry with the same credential cannot change but a refreshed token carrying newly granted claims can. When the remote advertises RFC 9728 metadata the message also names who issues acceptable tokens.",
    docs: `${DOCS_BASE}#rc-5063`,
    retryable: false,
  },
  RC5064: {
    category: "Runtime",
    message: "Remote dispatch failed",
    suggestion:
      "The remote instance answered a dispatch on an imported route with an error. Its own error code rides in the message and on `cause`, and is what to read first: the ops door sends the code and never the message, so the remote's logs hold the detail. A `RC5060` from the remote means the route stopped being dispatchable there (it declared `direct({ internal: true })`, or lost its direct source); anything else is the route's own failure, exactly as it would have surfaced to a caller on the remote.",
    docs: `${DOCS_BASE}#rc-5064`,
    retryable: false,
  },
  RC5065: {
    category: "Runtime",
    message: "Request validation failed",
    suggestion:
      "The payload a caller supplied did not satisfy the route's `.input()` schema. Read the issues: each names a field (`path`) and the rule it broke (`message`); in process they are on the error's cause (`isInputValidationFailure(err.cause)`), and over HTTP the `http()` source and the ops dispatch mount answer 400 carrying them, with `in` naming the body or the headers. This is the caller's fault rather than the instance's, which is what separates it from `RC5002`. Issue messages are the schema's own text and reach the caller verbatim.",
    docs: `${DOCS_BASE}#rc-5065`,
    retryable: false,
  },
  RC5066: {
    category: "Definition",
    message: "Deferral store is missing a contract member",
    suggestion:
      "The deferral store this context was given does not implement a member of the `DeferralStore` contract. The two shipped backends (sqlite and memory) implement all of it; a store supplied through `deferral: { store }` is the caller's own, and one written against an earlier version of the contract can be missing a member added since. The message names the member. The deferral plugin refuses at start a store missing any member the kernel calls (a 0.7 store has no `renewClaim`), and `GET /ops/deferrals` refuses one without the optional `list` when asked, rather than answering empty, because an empty listing and a listing the store cannot produce look identical to whoever is reading it. Implement the member, or drop back to a shipped backend.",
    docs: `${DOCS_BASE}#rc-5066`,
    retryable: false,
  },
  RC5067: {
    category: "Runtime",
    message: "Deferral notification failed",
    suggestion:
      "An error handler answered with `recovery.defer({ notify })`, the exchange parked, and then the `notify` hook threw or did not settle before the deferring route's abort signal fired. Nobody was successfully told the work is waiting, so the deferral was denied claim-first and its resume link is dead: a token that did go out reads RC5050 rather than reviving work whose caller was told it failed. The hook's own failure is the cause. Notify by forwarding to a route the application owns rather than calling a mailer inline, so the send is a route like any other: retryable, observable, and testable without the handler. A hook that legitimately takes longer than the route allows needs the route's `.timeout()` widened, not the bound removed.",
    docs: `${DOCS_BASE}#rc-5067`,
    retryable: false,
  },
  RC5068: {
    category: "Runtime",
    message: "Refused by a validate hook or a step",
    suggestion:
      "A plugin's validate hook, the route's own .validate() step, or a plugin step declared refuses: true refused this exchange with refuse(); the message names which and its reason. A refusal reaches the error slot like any failure, so a route can answer it. If a hook's refusal is wrong for this route, the application can disable the hook by id with hooks.disable.",
    docs: `${DOCS_BASE}#rc-5068`,
    retryable: false,
  },
  RC5069: {
    category: "Adapter",
    message: "Cache condition failed",
    suggestion:
      "The cache({ when }) condition threw, or returned a promise where a boolean is expected: it decides synchronously, before the key is derived. Make it return true or false from what the exchange already carries, and move any lookup it needs into a step above the cache. Retrying will not help: the same exchange fails the same way.",
    docs: `${DOCS_BASE}#rc-5069`,
    retryable: false,
  },
  RC5070: {
    category: "Adapter",
    message: "Credential store failure",
    suggestion:
      "The credential store could not open, read or write a credential, or a sealed credential or seed did not open under ROUTECRAFT_CREDENTIALS_KEY. The message names which. A sealed value needs the key it was sealed under; a seed needs the key it was exported under; a file that belongs to another store needs its own path in credentials: { store }.",
    docs: `${DOCS_BASE}#rc-5070`,
    retryable: false,
  },
  RC5071: {
    category: "Runtime",
    message: "Step digest does not cover a value",
    suggestion:
      "A warning at start, never thrown. A route that defers, or caches under the default key, has among the steps its digest covers a value the digest cannot see into: a class instance, a native or bound function, a schema with no JSON Schema rendering, a symbol-keyed or accessor property, a value that contains itself, or something nested more than five deep. Editing that value refuses no parked approval (`RC5048`), so the approval can resume into behaviour its approver did not see, and misses no cached entry. The warning names each path. Pass plain data, or have the step or adapter state its identity with `[IDENTITY]()`: `versioned(value, id)` for a value whose author knows when it changed, `secret(value)` for one that configures without defining.",
    docs: `${DOCS_BASE}#rc-5071`,
    retryable: false,
  },
  RC5072: {
    category: "Adapter",
    message: "Credential outside a plugin's tooling scope",
    suggestion:
      "A plugin's tooling command asked the credential store for an owner none of that plugin's own tooling.logins declares. A command reaches only its own plugin's credentials. Declare the login on the plugin whose command needs it, or move the command to the plugin that owns the credential.",
    docs: `${DOCS_BASE}#rc-5072`,
    retryable: false,
  },
  RC9901: {
    category: "Runtime",
    message: "Unknown error",
    suggestion: "Check logs and enable debug level",
    docs: `${DOCS_BASE}#rc-9901`,
    retryable: true, // Unknown - optimistic default
  },
};

export class RoutecraftError extends Error {
  /**
   * Whether this error should be retried by the retry wrapper.
   */
  public readonly retryable: boolean;

  constructor(
    public readonly rc: RCCode,
    public readonly meta: RCMeta,
    cause?: unknown,
  ) {
    super(meta.message, { cause });
    this.name = "RoutecraftError";
    this.retryable = meta.retryable;
    setBrand(this, BRAND.RoutecraftError);
  }

  override toString(): string {
    let result = `[${this.rc}] ${this.meta.message}`;
    if (this.meta.suggestion) {
      result += `\nSuggestion, ${this.meta.suggestion}`;
    }
    result += `\nDocs, ${this.meta.docs}`;
    if (this.cause instanceof Error) {
      result += `\nCaused by: ${this.cause.message}`;
      if (this.cause.stack) {
        result += `\nStack trace:\n${this.cause.stack}`;
      }
    }
    return result;
  }

  /**
   * Used by pino and other serializers so log output includes rc, message, suggestion, docs, causeMessage, causeStack as searchable fields.
   */
  toJSON(): Record<string, unknown> {
    const causeMessage =
      this.cause instanceof Error
        ? this.cause.message
        : this.cause !== undefined
          ? String(this.cause)
          : undefined;
    const causeStack =
      this.cause instanceof Error ? this.cause.stack : undefined;
    return {
      type: "RoutecraftError",
      name: this.name,
      rc: this.rc,
      message: this.meta.message,
      suggestion: this.meta.suggestion,
      docs: this.meta.docs,
      causeMessage,
      causeStack,
      retryable: this.retryable,
      stack: this.stack,
    };
  }

  static parse(cause: unknown): { message: string; error: Error } {
    return cause instanceof Error
      ? { message: cause.message, error: cause }
      : { message: String(cause), error: new Error(String(cause)) };
  }
}

/**
 * Standard Schema issue shape (subset of StandardSchemaV1.Issue).
 * Used to format validation errors into human-readable messages.
 */
interface SchemaIssue {
  readonly message: string;
  readonly path?: ReadonlyArray<PropertyKey | { key: PropertyKey }>;
}

/**
 * Formats Standard Schema validation issues into a human-readable string.
 * Each issue becomes "path: message" (or just "message" when there is no path).
 *
 * @param issues - The raw issues value from a Standard Schema validation result
 * @returns A formatted string describing what failed
 *
 * @example
 * ```
 * formatSchemaIssues([{ message: "Required", path: ["name"] }])
 * // => '"name": Required'
 * ```
 */
export function formatSchemaIssues(issues: unknown): string {
  if (!Array.isArray(issues) || issues.length === 0) {
    return typeof issues === "object" ? JSON.stringify(issues) : String(issues);
  }

  return (issues as SchemaIssue[])
    .map((issue) => {
      const path = formatIssuePath(issue.path);
      const msg = issue.message ?? "unknown error";
      return path ? `"${path}": ${msg}` : msg;
    })
    .join("; ");
}

/**
 * Converts a Standard Schema path array into a dot-separated string.
 *
 * @internal
 */
export function formatIssuePath(
  path: SchemaIssue["path"] | undefined,
): string | undefined {
  if (!path || path.length === 0) return undefined;
  return path
    .map((segment) =>
      typeof segment === "object" && segment !== null && "key" in segment
        ? String(segment.key)
        : String(segment),
    )
    .join(".");
}

/**
 * Creates a RoutecraftError with the given code and optional cause/overrides.
 *
 * @param rc - Error code from the RC registry (e.g. "RC5001", "RC1002")
 * @param cause - Optional underlying error (stored as cause, message can be overridden)
 * @param overrides - Optional overrides for message, suggestion, docs, or
 *   retryable (e.g. an adapter that knows a specific occurrence of a
 *   normally-permanent code is transient, or vice versa)
 * @returns A RoutecraftError instance (branded, with retryable from RC meta)
 *
 * @example
 * ```typescript
 * throw rcError("RC5002", new Error("Invalid payload"), { message: "Validation failed" });
 * ```
 */
export function rcError(
  rc: RCCode,
  cause?: unknown,
  overrides?: Partial<
    Pick<RCMeta, "message" | "suggestion" | "docs" | "retryable">
  >,
): RoutecraftError {
  const base = getErrorMeta(rc);
  const meta: RCMeta = {
    ...base,
    ...(overrides || {}),
    docs: overrides?.docs ?? base.docs,
  };
  const parsed =
    cause !== undefined ? RoutecraftError.parse(cause).error : undefined;
  return new RoutecraftError(rc, meta, parsed);
}

/**
 * Cross-instance runtime registry of error codes (core + ecosystem) and
 * claimed namespaces. `Symbol.for` so multiple copies of the package in a
 * workspace share one registry, mirroring the config-applier registry.
 */
const ERROR_REGISTRY_KEY: unique symbol = Symbol.for(
  "routecraft.error-code-registry",
);

type ErrorRegistryState = {
  codes: Map<string, RCMeta>;
  /** namespace -> owner package name */
  namespaces: Map<string, string>;
};

type GlobalWithErrorRegistry = typeof globalThis & {
  [ERROR_REGISTRY_KEY]?: ErrorRegistryState;
};

function getErrorRegistry(): ErrorRegistryState {
  const g = globalThis as GlobalWithErrorRegistry;
  let state = g[ERROR_REGISTRY_KEY];
  if (!state) {
    state = { codes: new Map(), namespaces: new Map() };
    state.namespaces.set("RC", "@routecraft/routecraft");
    for (const [code, meta] of Object.entries(RC)) {
      state.codes.set(code, meta);
    }
    g[ERROR_REGISTRY_KEY] = state;
  }
  return state;
}

/** Namespace shape: 2-8 chars, uppercase alphanumeric, starts with a letter. */
const NAMESPACE_PATTERN = /^[A-Z][A-Z0-9]{1,7}$/;

/**
 * Register ecosystem error codes under a claimed namespace.
 *
 * Call once at module load time (typically from a side-effect import next
 * to the matching `declare module` augmentation of {@link ErrorCodeRegistry}).
 * Each namespace is claimable by exactly one owner package; a second claim
 * throws RC1003 naming both packages so consumers know which two packages
 * collide (they cannot fix the collision themselves). Re-registration by
 * the same owner is idempotent and replaces the previous codes, so module
 * re-evaluation (test runners, HMR) is safe.
 *
 * @param namespace - Unique uppercase prefix, e.g. "AI" (`RC` is reserved for core)
 * @param codes - Map of `${namespace}${4 digits}` codes to their metadata
 * @param owner - Owning package name, used in collision diagnostics
 *
 * @example
 * ```typescript
 * registerErrorCodes(
 *   "AI",
 *   { AI1001: { category: "Adapter", message: "...", docs: "...", retryable: false } },
 *   "@routecraft/ai",
 * );
 * ```
 */
export function registerErrorCodes(
  namespace: string,
  codes: Record<string, RCMeta>,
  owner: string,
): void {
  if (!NAMESPACE_PATTERN.test(namespace)) {
    throw rcError("RC1003", undefined, {
      message: `Error namespace "${namespace}" is invalid: must match ${String(NAMESPACE_PATTERN)}.`,
    });
  }
  if (namespace === "RC") {
    throw rcError("RC1003", undefined, {
      message: `Error namespace "RC" is reserved for @routecraft/routecraft core codes.`,
    });
  }
  const state = getErrorRegistry();
  const existingOwner = state.namespaces.get(namespace);
  if (existingOwner !== undefined && existingOwner !== owner) {
    throw rcError("RC1003", undefined, {
      message:
        `Error namespace "${namespace}" is already claimed by "${existingOwner}" and cannot be claimed by "${owner}". ` +
        `Two installed packages picked the same namespace; report this collision to both package owners.`,
    });
  }
  const codePattern = new RegExp(`^${namespace}\\d{4}$`);
  for (const code of Object.keys(codes)) {
    if (!codePattern.test(code)) {
      throw rcError("RC1003", undefined, {
        message: `Error code "${code}" does not match its namespace: expected "${namespace}" followed by exactly four digits.`,
      });
    }
  }
  state.namespaces.set(namespace, owner);
  // Replace, not merge: drop codes from a previous registration so a
  // same-owner re-registration (test runners, HMR) cannot leave stale
  // codes behind.
  for (const code of state.codes.keys()) {
    if (codePattern.test(code)) {
      state.codes.delete(code);
    }
  }
  for (const [code, meta] of Object.entries(codes)) {
    state.codes.set(code, meta);
  }
}

/**
 * Look up the metadata for a code, or `undefined` when this process has
 * never registered it.
 *
 * A miss is a normal outcome rather than a fault: an ecosystem code is
 * registered by the package that defines it, and a reader's process is
 * often not the one that imported it. Callers that can degrade (a docs
 * link, a rendered hint) take this; callers for which a miss is a bug take
 * {@link getErrorMeta}.
 *
 * @internal
 */
export function findErrorMeta(rc: string): RCMeta | undefined {
  return getErrorRegistry().codes.get(rc);
}

/**
 * Look up the metadata for a code in the runtime registry (core +
 * registered ecosystem codes). Throws RC9901 for unknown codes, which in
 * practice means the package that registers the code was never imported.
 *
 * @internal Exposed for docs tooling and conformance tests.
 */
export function getErrorMeta(rc: string): RCMeta {
  const meta = findErrorMeta(rc);
  if (!meta) {
    throw new RoutecraftError(
      "RC9901" as RCCode,
      {
        ...RC.RC9901,
        message: `Unknown error code "${rc}". If this is an ecosystem code, import the package that registers it before use.`,
      },
      undefined,
    );
  }
  return meta;
}

/**
 * Snapshot of all registered codes (core + ecosystem), for docs tooling
 * and conformance tests.
 *
 * @internal
 */
export function getRegisteredErrorCodes(): ReadonlyMap<string, RCMeta> {
  return new Map(getErrorRegistry().codes);
}

/**
 * Normalize an operation error into a RoutecraftError.
 * If the error is already a RoutecraftError, it is returned unchanged.
 *
 * @param error - The thrown value (Error or RoutecraftError)
 * @returns A RoutecraftError (existing or RC5001-wrapped)
 * @private
 */
export function processError(error: unknown): RoutecraftError {
  if (isRoutecraftError(error)) {
    return error;
  }
  const msg = error instanceof Error ? error.message : String(error);
  return rcError("RC5001", error, { message: msg });
}
