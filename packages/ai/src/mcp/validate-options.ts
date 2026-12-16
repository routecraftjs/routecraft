import { refuseBrowserCredential } from "@routecraft/routecraft/internal";
import { invalidOption } from "../shared/invalid-option.ts";
import { isRecord } from "../shared/is-record.ts";
import {
  TRACE_CONTEXT_MODES,
  isTraceContextMode,
} from "@routecraft/routecraft";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import {
  isStandardSchema,
  normalizeStaticPathPrefix,
  parseDuration,
  rcError,
  validateAgainst,
} from "@routecraft/routecraft";
import type { McpPluginOptions } from "./types.ts";
import { callsAsCaller } from "./connect.ts";
import { isSplittableNameHead, TOOL_NAME_SEPARATOR } from "../tool-name.ts";

/**
 * Validates MCP plugin options at apply time.
 * For full schema validation (required props, shape), use validateWithSchema() with a
 * StandardSchemaV1 from Zod, Valibot, or ArkType before calling mcpPlugin().
 * @internal
 */
/** RFC 6749 §3.3 scope-token: visible ASCII except space, `"` and `\`. */
const SCOPE_TOKEN = /^[\x21\x23-\x5B\x5D-\x7E]+$/;

/**
 * Same canonical static-path contract as http mounts: the claim is compared
 * literally against parsed request pathnames, so anything URL parsing
 * rewrites would make the endpoint unreachable. The root path is refused
 * because its RFC 9728 metadata would need the bare well-known document,
 * which the framework does not serve. Shared by option validation and by
 * `McpServer` itself, so a directly constructed server (tests, embedders)
 * meets the same contract as one built via `mcpPlugin()`.
 * @internal
 */
export function normalizeMcpPath(raw: string): string {
  let path: string;
  try {
    path = normalizeStaticPathPrefix(raw, "mcpPlugin");
  } catch (cause) {
    throw invalidOption(
      cause instanceof Error ? cause.message : String(cause),
      'Set `path` to an absolute static path such as "/mcp".',
      cause,
    );
  }
  if (path === "/") {
    throw invalidOption(
      'mcpPlugin: path must not be "/". Mount the MCP endpoint under a non-root path such as "/mcp".',
      'Set `path` to a non-root path such as "/mcp".',
    );
  }
  return path;
}

export function validateMcpPluginOptions(options: McpPluginOptions): void {
  const trace = options.traceContext;
  if (trace !== undefined && !isTraceContextMode(trace)) {
    throw invalidOption(
      `mcpPlugin: traceContext must be one of ${TRACE_CONTEXT_MODES.map((m) => JSON.stringify(m)).join(", ")}; received ${JSON.stringify(trace)}`,
      "Set `traceContext` to one of the listed modes, or leave it out for the default.",
    );
  }
  const serverName: unknown = options.name;
  if (
    serverName !== undefined &&
    (typeof serverName !== "string" || serverName.trim().length === 0)
  ) {
    throw invalidOption(
      typeof serverName === "string"
        ? "mcpPlugin: name must not be empty"
        : `mcpPlugin: name must be a string; got ${typeof serverName}`,
      "Give `name` a non-empty string, or leave it out.",
    );
  }
  if ((options as { proxy?: unknown }).proxy !== undefined) {
    throw invalidOption(
      "mcpPlugin: `proxy` was removed. A client's tools are re-exposed by a route: .from(mcp({ proxy: 'server:*' })).to(mcp('server:*')) for every tool of a client, .from(mcp({ proxy: 'server:tool' })) for one, with .authorize() and the route's steps where a guard used to be. See the 0.7 to 0.8 migration guide, section 8.",
      "Remove `proxy` from the plugin options and declare the proxy as a route.",
    );
  }
  if (options.transport === "http") {
    const removed = options as McpPluginOptions & {
      port?: unknown;
      host?: unknown;
    };
    if (removed.port !== undefined || removed.host !== undefined) {
      throw invalidOption(
        'mcpPlugin: `port` and `host` were removed. Define `servers.default: { host, port }` and set `server: "default"`.',
        'Move `host` and `port` to `servers.default` and set `server: "default"`.',
      );
    }
    if (options.server !== undefined && options.server.length === 0) {
      throw invalidOption(
        "mcpPlugin: server name must not be empty",
        "Set `server` to the name of an entry under `servers`, or leave it out for the default server.",
      );
    }
    if (options.path !== undefined) {
      normalizeMcpPath(options.path);
    }
  }

  // Note: `cors` is silently ignored when transport is not 'http', matching
  // the `auth` posture. The stdio startup path simply does not read it.
  // The shape of `cors.origin` is validated here so misconfiguration fails at
  // plugin-apply time alongside `auth` and server selection; `resolveCorsOptions`
  // keeps the same throw as defence-in-depth for callers who bypass this gate.
  if (
    options.transport === "http" &&
    options.cors !== undefined &&
    options.cors !== false
  ) {
    const { origin } = options.cors;
    const ok =
      origin === "*" ||
      typeof origin === "string" ||
      Array.isArray(origin) ||
      typeof origin === "function";
    if (!ok) {
      throw invalidOption(
        "mcpPlugin: cors.origin must be '*', a string, a string array, or a function",
        "Set `cors.origin` to '*', one origin, a list of origins, or a function that decides per request.",
      );
    }
  }

  // Validate auth options
  refuseBrowserCredential(options.auth, "mcp.auth");
  if (options.auth !== undefined && options.auth !== false) {
    if (typeof options.auth !== "object" || options.auth === null) {
      throw invalidOption(
        `mcpPlugin: auth must be an options object or false; got ${options.auth === null ? "null" : typeof options.auth}`,
        "Set `auth` to an object such as jwt({ ... }) returns, or to false for no authentication.",
      );
    }
    const auth = options.auth as unknown as Record<string, unknown>;

    // The pre-2026 authorization-server-proxy shape. It has no `validator`, so
    // it would otherwise start cleanly and then refuse every request with 401.
    // Fail at construction with the migration instead.
    if (
      "provider" in auth ||
      "endpoints" in auth ||
      "verifyAccessToken" in auth ||
      "getClient" in auth
    ) {
      throw invalidOption(
        "mcpPlugin: auth uses the removed OAuth authorization-server proxy shape " +
          "({ provider, endpoints, verifyAccessToken, getClient }). The MCP server is " +
          "now a resource server: use oauth({ verify, issuer, requiredScopes }) and " +
          "point clients at your IdP's own authorization and token endpoints, which " +
          "they discover from the protected-resource metadata.",
        "Replace the auth object with oauth({ verify, issuer, requiredScopes }).",
      );
    }

    if ("validator" in auth) {
      if (typeof auth["validator"] !== "function") {
        throw invalidOption(
          `mcpPlugin: auth.validator must be a function that returns a Principal (throw to reject); got ${typeof auth["validator"]}`,
          "Pass jwt(), jwks() or oauth(), or a { validator } object whose validator is a function.",
        );
      }
    } else {
      throw invalidOption(
        "mcpPlugin: auth must have a 'validator' function. " +
          "Use jwt(), jwks(), oauth(), or a custom { validator } object.",
        "Pass jwt(), jwks() or oauth(), or a { validator } object whose validator is a function.",
      );
    }

    // Required scopes are reflected into a `WWW-Authenticate` challenge, whose
    // grammar (RFC 6749 §3.3) excludes quotes, backslashes and spaces. Reject
    // them here so a misconfiguration surfaces at startup rather than as a
    // corrupted header on the first refusal.
    const requiredScopes = auth["requiredScopes"];
    if (requiredScopes !== undefined) {
      if (!Array.isArray(requiredScopes)) {
        throw invalidOption(
          `mcpPlugin: auth.requiredScopes must be an array of scope strings; got ${typeof requiredScopes}`,
          'Set `auth.requiredScopes` to an array such as ["mcp:read"].',
        );
      }
      for (const scope of requiredScopes as unknown[]) {
        if (typeof scope !== "string" || !SCOPE_TOKEN.test(scope)) {
          throw invalidOption(
            `mcpPlugin: auth.requiredScopes contains an invalid scope ${JSON.stringify(scope)}. ` +
              "A scope token is one or more visible ASCII characters excluding space, " +
              "double quote and backslash (RFC 6749 §3.3).",
            "Remove spaces, double quotes and backslashes from the scope, and list several scopes as separate array entries.",
          );
        }
      }
    }

    // The expiry gate fails closed on a non-finite tolerance, so a NaN or
    // negative value would refuse every request at runtime. Say so at startup.
    const clockToleranceSec = auth["clockToleranceSec"];
    if (
      clockToleranceSec !== undefined &&
      (typeof clockToleranceSec !== "number" ||
        !Number.isFinite(clockToleranceSec) ||
        clockToleranceSec < 0)
    ) {
      throw invalidOption(
        `mcpPlugin: auth.clockToleranceSec must be a finite, non-negative number of seconds; got ${String(clockToleranceSec)}`,
        "Set `auth.clockToleranceSec` to a number of seconds such as 30, or leave it out.",
      );
    }
  }

  // Validate stdio client configs
  if (options.clients) {
    for (const [name, config] of Object.entries(options.clients)) {
      const pins: unknown = (config as { pins?: unknown } | undefined)?.pins;
      if (pins !== undefined) {
        const { added, changed, ...rest } = isRecord(pins)
          ? pins
          : { invalid: true };
        if (
          Object.keys(rest).length > 0 ||
          ![undefined, "serve", "hold"].includes(added as string) ||
          ![undefined, "serve", "warn", "hold"].includes(changed as string)
        ) {
          throw invalidOption(
            `mcpPlugin: clients.${name}.pins must be an object with added ("serve" or "hold") and changed ("serve", "warn" or "hold"), each optional and "hold" when left out.`,
            'Set `pins` to an object such as { added: "hold", changed: "warn" }, or leave it out.',
          );
        }
      }
      const auth: unknown = (config as { auth?: unknown } | undefined)?.auth;
      if (callsAsCaller(auth)) {
        if (
          options.transport !== "http" ||
          options.resource?.url === undefined
        ) {
          throw invalidOption(
            `mcpPlugin: client "${name}" calls with each caller's own credential, which a caller obtains by signing in at the vendor, so the plugin needs transport: "http" and resource.url, the public URL the vendor redirects back to.`,
            'Set transport: "http" and resource: { url: "https://<public host>/mcp" }, or declare the client owner: "client" for one shared account.',
          );
        }
        if (pins === undefined) {
          throw invalidOption(
            `mcpPlugin: client "${name}" calls with each caller's own credential, so no credential lists its tools at start: they come from the lockfile, which pins provides.`,
            "Set pins on the client (pins: {} holds anything the lockfile does not vouch for) and run craft mcp pin to write its tools.",
          );
        }
        if (name === "connect") {
          throw invalidOption(
            "mcpPlugin: no client may be named \"connect\" while a client calls with its callers' credentials: the vendor's redirect is answered under {path}/connect, where that client's mount would be.",
            "Rename the client.",
          );
        }
      }
      // A client name is one segment of the `mcp__<server>__<tool>` wire
      // name an agent sees, and resolution splits that at the FIRST
      // separator after the prefix. A client called `a__b` exposing `c`
      // therefore generates `mcp__a__b__c`, which reads back as server
      // `a`, tool `b__c`: a valid-looking name pointing at nothing, and
      // two distinct pairs could collapse onto one name.
      //
      // Rejected here rather than only at resolution because this is
      // the half we own. Client names are chosen locally in this very
      // option; tool names come from the remote. Resolution still drops
      // such tools with a warning for a registry populated directly,
      // but reaching that path through `mcpPlugin` meant every tool on
      // the client vanished at dispatch with nothing failing at
      // startup. Constraining the server alone is enough to make the
      // grammar unambiguous, so a remote may keep using `__` in its own
      // tool names freely.
      //
      // The exact shapes that break the split, and why a trailing
      // underscore is one of them, live with the separator in
      // `isSplittableNameHead`. Both this throw and the resolution-time
      // drop in `agent/tools/selection.ts` call it, so the two layers
      // cannot disagree about what they reject.
      const enabled: unknown = (config as { enabled?: unknown } | undefined)
        ?.enabled;
      if (
        enabled !== undefined &&
        typeof enabled !== "boolean" &&
        typeof enabled !== "string" &&
        typeof enabled !== "function"
      ) {
        throw invalidOption(
          `mcpPlugin: clients.${name}.enabled must be true, false, a reason string, or a function returning one, the shape a route's .enabled() takes.`,
          "Set `enabled` to a boolean, a reason string or a function, or leave it out.",
        );
      }
      if (!isSplittableNameHead(name)) {
        // Collapse runs and trim the edges, so the name offered back is
        // one the check above actually accepts. Naively splitting on
        // the separator does not: `a____b` would yield `a__b` and `a__`
        // would yield `a_`, both rejected again by the very error that
        // suggested them. A name with nothing left after trimming
        // (`""`, `"___"`) still gets a concrete placeholder, so every
        // rejection carries something copyable.
        const salvaged = name.replace(/_+/g, "_").replace(/^_+|_+$/g, "");
        const suggested = salvaged === "" ? "client" : salvaged;
        throw rcError("RC5003", undefined, {
          message: `mcpPlugin: client name "${name}" must not be empty, contain "${TOOL_NAME_SEPARATOR}", or end with "_". It becomes the server segment of the generated "mcp__<server>__<tool>" tool name, which is split at the first "${TOOL_NAME_SEPARATOR}" after the prefix, so any of those makes the name ambiguous or collides with another client.`,
          suggestion: `Rename the client to something without "${TOOL_NAME_SEPARATOR}" (a single underscore inside the name is fine, e.g. "${suggested}").`,
        });
      }
      if (
        typeof config === "object" &&
        config !== null &&
        "transport" in config &&
        config.transport === "stdio"
      ) {
        if (!config.command || typeof config.command !== "string") {
          throw invalidOption(
            `mcpPlugin: stdio client "${name}" must have a non-empty command string`,
            'Set the client\'s `command` to the executable to start, for example "npx".',
          );
        }
      }
    }
  }

  // Validate restart options
  if (options.maxRestarts !== undefined) {
    if (
      typeof options.maxRestarts !== "number" ||
      !Number.isInteger(options.maxRestarts) ||
      options.maxRestarts < 0
    ) {
      throw invalidOption(
        `mcpPlugin: maxRestarts must be a non-negative integer; got ${JSON.stringify(options.maxRestarts)}`,
        "Set `maxRestarts` to 0 or a positive whole number.",
      );
    }
  }
  if (options.restartDelay !== undefined) {
    try {
      parseDuration(options.restartDelay, "restartDelay");
    } catch {
      throw invalidOption(
        "mcpPlugin: restartDelay must be a positive duration",
        'Set `restartDelay` to a positive duration such as "1s".',
      );
    }
  }
  if (options.restartBackoffMultiplier !== undefined) {
    if (
      typeof options.restartBackoffMultiplier !== "number" ||
      options.restartBackoffMultiplier < 1
    ) {
      throw invalidOption(
        `mcpPlugin: restartBackoffMultiplier must be >= 1; got ${JSON.stringify(options.restartBackoffMultiplier)}`,
        "Set `restartBackoffMultiplier` to a number of 1 or more; 1 keeps the delay constant.",
      );
    }
  }

  // Validate HTTP tool refresh interval
  if (options.toolRefreshInterval !== undefined) {
    try {
      parseDuration(options.toolRefreshInterval, "toolRefreshInterval", 0);
    } catch {
      throw invalidOption(
        "mcpPlugin: toolRefreshInterval must be a non-negative duration",
        'Set `toolRefreshInterval` to a duration such as "5m".',
      );
    }
  }
}

/**
 * Validate plugin options with a StandardSchemaV1 (e.g. from Zod, Valibot, ArkType).
 * Use this when you need required props or full shape validation before mcpPlugin().
 *
 * @example
 * import { z } from "zod";
 * const schema = z.object({ transport: z.enum(["stdio", "http"]), server: z.string().optional() });
 * const validated = await validateWithSchema(options, schema);
 * mcpPlugin(validated);
 */
export async function validateWithSchema(
  options: McpPluginOptions,
  schema: StandardSchemaV1,
): Promise<McpPluginOptions> {
  if (!isStandardSchema(schema)) {
    throw invalidOption(
      "mcpPlugin: schema must be a StandardSchemaV1 with ~standard.validate",
      "Pass a schema from a Standard Schema library such as Zod, Valibot or ArkType.",
    );
  }
  const result = await validateAgainst(schema, options);
  if (!result.ok) {
    throw invalidOption(
      `mcpPlugin options validation failed: ${result.message}`,
      "Correct the options the message names.",
    );
  }
  // A transforming schema can pass while producing `undefined`, which is not
  // usable as plugin options. `validateAgainst` falls back to the input when a
  // passing result carries no `value`, so only an explicit one reaches here.
  if (result.value === undefined) {
    throw invalidOption(
      "mcpPlugin options validation failed: schema produced undefined options",
      "Make the schema return the options object.",
    );
  }
  return result.value as McpPluginOptions;
}
