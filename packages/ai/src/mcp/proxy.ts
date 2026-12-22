import {
  HeadersKeys,
  standardSchemaFromJsonSchema,
  type PluginContext,
} from "@routecraft/routecraft";
import { isMcpAdapter } from "../brand.ts";
import { mergeAnnotations } from "./annotation-tags.ts";
import type { McpService } from "./port.ts";
import {
  MCP_TOOL_NAME_PATTERN,
  McpHeadersKeys,
  type McpLocalToolEntry,
  type McpDerivedSchemas,
  type McpProxiedToolInfo,
  type McpProxyExclude,
  type McpProxyRegistration,
  type McpToolRegistryEntry,
} from "./types.ts";

/** A parsed `mcp({ proxy })` ref. `tool` is `"*"` for a whole client. */
export interface McpProxyRef {
  serverId: string;
  tool: string;
  /** Remote tools a star ref leaves out, by name or by a function of the tool. */
  exclude?: readonly string[] | McpProxyExclude;
}

/**
 * Parse a proxy ref: `"server:tool"`, `"server:*"`, or bare `"server"`
 * (the same as `"server:*"`). Colons beyond the first stay in the tool
 * segment, as in the agent's `MCP(server:ns:tool)` grammar.
 *
 * @throws TypeError on a malformed ref, so option validation and the
 *   source's subscribe fail with one message
 * @internal
 */
export function parseProxyRef(ref: string): McpProxyRef {
  if (typeof ref !== "string" || ref.trim() === "") {
    throw new TypeError(
      'mcp({ proxy }): proxy must be a non-empty string like "server:tool", "server:*", or "server"',
    );
  }
  const idx = ref.indexOf(":");
  if (idx === -1) return { serverId: ref, tool: "*" };
  const serverId = ref.slice(0, idx);
  const tool = ref.slice(idx + 1);
  if (serverId === "" || tool === "") {
    throw new TypeError(
      `mcp({ proxy }): proxy "${ref}" is malformed. Use "server:tool", "server:*", or "server".`,
    );
  }
  return { serverId, tool };
}

/**
 * The key a registration is held under: one exact or one star per client
 * and tool. Encoded as a JSON pair so a tool name carrying a colon cannot
 * read as a different client and tool.
 */
export function proxyRegistrationKey(serverId: string, tool: string): string {
  return JSON.stringify([serverId, tool]);
}

/**
 * Every `mcp({ proxy })` declaration among `routes`, live or not. The one
 * reading of the route definitions, so the server and the agent resolver
 * cannot disagree about what is declared.
 */
function* proxyDeclarations(
  routes: Iterable<{
    readonly definition: {
      readonly id: string;
      readonly sources: readonly unknown[];
    };
  }>,
): Generator<{ routeId: string; ref: McpProxyRef }> {
  for (const route of routes) {
    for (const source of route.definition.sources) {
      if (!isMcpAdapter(source)) continue;
      const ref = (source as { proxyRef?: McpProxyRef }).proxyRef;
      if (ref !== undefined) yield { routeId: route.definition.id, ref };
    }
  }
}

/**
 * The exact `mcp({ proxy: "server:tool" })` declarations among the
 * application's routes, enabled or not, as registration keys. Read from the
 * route definitions rather than the live registrations, so a route held
 * back by `.enabled()` still counts.
 *
 * The set is kept for the current tick only. A listing asks once per remote
 * tool, synchronously, so one scan serves the whole pass; routes are
 * registered after the plugins bind and may be added later, so nothing is
 * kept across ticks.
 *
 * @internal
 */
export function declaredExactProxies(
  c: Pick<PluginContext, "routes">,
): () => ReadonlySet<string> {
  let thisTick: ReadonlySet<string> | undefined;
  return () => {
    if (thisTick !== undefined) return thisTick;
    const declared = new Set<string>();
    for (const { ref } of proxyDeclarations(c.routes.list())) {
      if (ref.tool === "*") continue;
      declared.add(proxyRegistrationKey(ref.serverId, ref.tool));
    }
    thisTick = declared;
    queueMicrotask(() => {
      thisTick = undefined;
    });
    return declared;
  };
}

/** What the application's routes declare over one client's tools. */
export interface McpProxyCoverage {
  /** The route proxying every tool of the client, when one does. */
  star?: { routeId: string; exclude: readonly string[] | McpProxyExclude };
  /** The tools that have a route of their own, by remote name. */
  exact: Array<{ tool: string; routeId: string }>;
}

/**
 * The proxy routes declared over each client, enabled or not, read from the
 * route definitions. A client no route proxies is absent.
 *
 * @internal
 */
export function proxyCoverage(
  c: Pick<PluginContext, "routes">,
): Map<string, McpProxyCoverage> {
  const coverage = new Map<string, McpProxyCoverage>();
  for (const { routeId, ref } of proxyDeclarations(c.routes.list())) {
    const client = coverage.get(ref.serverId) ?? { exact: [] };
    coverage.set(ref.serverId, client);
    if (ref.tool === "*") {
      client.star ??= { routeId, exclude: ref.exclude ?? [] };
    } else {
      client.exact.push({ tool: ref.tool, routeId });
    }
  }
  return coverage;
}

/**
 * The registration that covers a remote tool: the exact one when there is
 * one, otherwise the client's star registration, otherwise undefined.
 *
 * A tool whose exact route is declared but not live (held back by
 * `.enabled()`, stopped, or not yet started) is covered by nothing. The
 * star route does not take it over: the exact route is the policy the
 * operator wrote for that tool, and a policy that is off is closed, not
 * replaced by a weaker one.
 *
 * @internal
 */
export function coveringProxy(
  service: McpService,
  serverId: string,
  tool: string,
): McpProxyRegistration | undefined {
  const exact = service.proxies.get(proxyRegistrationKey(serverId, tool));
  if (exact !== undefined) return exact;
  if (service.isProxyDeclared(serverId, tool)) return undefined;
  const star = service.proxies.get(proxyRegistrationKey(serverId, "*"));
  return star !== undefined &&
    !excludes(star, tool, service.tools.getToolBySource(serverId, tool))
    ? star
    : undefined;
}

/**
 * Who a remote tool is for: what the exact route over it says, else what
 * the remote lists. `undefined` means both.
 */
function visibilityOf(
  registration: McpProxyRegistration | undefined,
  remote: McpToolRegistryEntry,
): readonly string[] | undefined {
  return registration?.visibility ?? remote.ui?.visibility;
}

/**
 * Whether a model may be offered a remote tool. A Routecraft agent is the
 * host of its own model, so MCP Apps has it leave out a tool that is for
 * views only.
 *
 * @internal
 */
export function isForModel(
  service: McpService | undefined,
  remote: McpToolRegistryEntry,
): boolean {
  const exact = service?.proxies.get(
    proxyRegistrationKey(remote.source, remote.name),
  );
  return visibilityOf(exact, remote)?.includes("model") ?? true;
}

/** Each exclude function's answer per listed tool, or the error it threw. */
const EXCLUSIONS = new WeakMap<
  McpProxyExclude,
  WeakMap<McpToolRegistryEntry, boolean | Error>
>();

/**
 * What an exclude function says of a listed tool, asked once per listing
 * of the tool: the registry stores a fresh entry whenever a client lists,
 * so an answer lives exactly as long as the definition it was given for.
 */
function exclusionOf(
  exclude: McpProxyExclude,
  remote: McpToolRegistryEntry,
): boolean | Error {
  let answers = EXCLUSIONS.get(exclude);
  if (answers === undefined) {
    answers = new WeakMap();
    EXCLUSIONS.set(exclude, answers);
  }
  let answer = answers.get(remote);
  if (answer === undefined) {
    try {
      answer = exclude(proxiedToolInfo(remote)) === true;
    } catch (error) {
      answer = error instanceof Error ? error : new Error(String(error));
    }
    answers.set(remote, answer);
  }
  return answer;
}

/**
 * Whether a star registration or ref leaves `tool` out. A function is
 * asked about the tool as its client lists it: one that throws leaves the
 * tool out, and so does a tool the client does not list, since there is
 * nothing to ask it about.
 */
function excludes(
  star: { exclude?: readonly string[] | McpProxyExclude | undefined },
  tool: string,
  remote: McpToolRegistryEntry | undefined,
): boolean {
  if (star.exclude === undefined) return false;
  if (typeof star.exclude !== "function") return star.exclude.includes(tool);
  return remote === undefined || exclusionOf(star.exclude, remote) !== false;
}

/**
 * The route whose source declares a proxy over `serverId:tool`, live or
 * not: an exact declaration first, else a star over the client. A live
 * registration is what {@link coveringProxy} answers; this reads the route
 * definitions instead, so the agent tool resolver can tell a tool nobody
 * governs from one whose governing route is held back by `.enabled()`, or
 * one a star route leaves out through `exclude` (`excluded`). Both are
 * withheld rather than offered raw: a policy that is off, or a tool taken
 * out of the group, must not open the door it was written to close.
 *
 * @internal
 */
export function declaredProxy(
  c: Pick<PluginContext, "routes">,
  remote: McpToolRegistryEntry,
): { routeId: string; tool: string; excluded: boolean } | undefined {
  const { source: serverId, name: tool } = remote;
  let star: { routeId: string; tool: string; excluded: boolean } | undefined;
  for (const { routeId, ref } of proxyDeclarations(c.routes.list())) {
    if (ref.serverId !== serverId) continue;
    if (ref.tool === tool) return { routeId, tool, excluded: false };
    if (ref.tool === "*") {
      star ??= { routeId, tool, excluded: excludes(ref, tool, remote) };
    }
  }
  return star;
}

/** A description with text in it, or nothing: an empty one earns the fallback. */
function nonEmpty(text: string | undefined): string | undefined {
  return text !== undefined && text.length > 0 ? text : undefined;
}

/** A tool a proxy registration exposes: a local entry plus where it goes. */
export interface McpProxiedEntry {
  entry: McpLocalToolEntry;
  registration: McpProxyRegistration;
  remote: McpToolRegistryEntry;
}

/**
 * A client mount's tool: served under the remote name, judged by the
 * `tools` filter as the root would list it, so one filter means one thing
 * on every mount.
 *
 * @internal
 */
export interface McpClientEntry extends McpProxiedEntry {
  /** The entry as the root exposes it, under the prefixed or renamed name. */
  exposed: McpLocalToolEntry;
}

/**
 * The tools the proxy registrations expose right now, by exposed name,
 * resolved against the clients' live tool lists.
 *
 * Each is an ordinary {@link McpLocalToolEntry}: the remote's metadata
 * under the exposed name, the remote's JSON Schemas as pass-through
 * Standard Schemas (the remote validates at its door), and a handler that
 * runs the registered route with the remote tool's name, the client and
 * the annotations on the headers. The server lists and calls it exactly
 * as it lists and calls a `.from(mcp())` route's entry, so every rule that
 * applies to one applies to the other.
 *
 * A remote tool is not exposed, with a warning through `report`, when its
 * exposed name does not conform to the tool name pattern. When two
 * registrations expose the same name, none of them is exposed and the
 * conflict is reported at error level: a name that goes to whichever
 * registered first lets one client's server take a name another client's
 * tool was expected under. Which registration covers a tool follows
 * {@link coveringProxy}.
 *
 * @internal
 */
export function resolveProxiedEntries(
  service: McpService,
  report: (
    key: string,
    message: string,
    bindings: Record<string, unknown>,
    level?: "warn" | "error",
  ) => void,
): Map<string, McpProxiedEntry> {
  const resolved = new Map<string, McpProxiedEntry>();
  const contested = new Map<
    string,
    { registration: McpProxyRegistration; tool: string }
  >();
  for (const registration of service.proxies.values()) {
    if (
      registration.tool === "*" &&
      typeof registration.exclude === "function"
    ) {
      for (const remote of service.tools.getToolsByServer(
        registration.serverId,
      )) {
        const answer = exclusionOf(registration.exclude, remote);
        if (typeof answer === "boolean") continue;
        report(
          `proxy:exclude-threw:${registration.serverId}:${remote.name}`,
          "mcp({ proxy, exclude }): the exclude function threw for a remote tool; leaving the tool out.",
          {
            route: registration.routeId,
            server: registration.serverId,
            tool: remote.name,
            error: answer.message,
          },
        );
      }
    } else if (
      registration.tool === "*" &&
      Array.isArray(registration.exclude)
    ) {
      const listed = new Set(
        service.tools
          .getToolsByServer(registration.serverId)
          .map((remote) => remote.name),
      );
      for (const name of registration.exclude) {
        if (listed.has(name)) continue;
        report(
          `proxy:exclude-unmatched:${registration.serverId}:${name}`,
          "mcp({ proxy }): exclude names a tool the client does not list; a misspelt name leaves the tool it meant in the group.",
          {
            route: registration.routeId,
            server: registration.serverId,
            tool: name,
          },
        );
      }
    }
    const remotes =
      registration.tool === "*"
        ? service.tools
            .getToolsByServer(registration.serverId)
            .filter(
              (remote) =>
                coveringProxy(service, registration.serverId, remote.name) ===
                registration,
            )
        : [
            service.tools.getToolBySource(
              registration.serverId,
              registration.tool,
            ),
          ].filter(
            (remote): remote is McpToolRegistryEntry => remote !== undefined,
          );
    for (const remote of remotes) {
      const exposedName =
        registration.name ?? `${registration.prefix}${remote.name}`;
      if (!MCP_TOOL_NAME_PATTERN.test(exposedName)) {
        report(
          `proxy:name:${exposedName}`,
          "mcp({ proxy }): a proxied tool's exposed name is not a valid MCP tool name; skipping it. Set a prefix or a name that matches the pattern.",
          {
            route: registration.routeId,
            server: registration.serverId,
            tool: remote.name,
            exposed: exposedName,
            pattern: String(MCP_TOOL_NAME_PATTERN),
          },
        );
        continue;
      }
      const exposed = resolved.get(exposedName);
      const first =
        exposed !== undefined
          ? { registration: exposed.registration, tool: exposed.remote.name }
          : contested.get(exposedName);
      if (first !== undefined) {
        const holder = first.registration;
        resolved.delete(exposedName);
        contested.set(exposedName, first);
        report(
          `proxy:collision:${exposedName}:${registration.routeId}`,
          "mcp({ proxy }): two routes expose a proxied tool under one name; neither is exposed. Give one of them a prefix or a name.",
          {
            exposed: exposedName,
            route: holder.routeId,
            server: holder.serverId,
            tool: first.tool,
            otherRoute: registration.routeId,
            otherServer: registration.serverId,
            otherTool: remote.name,
          },
          "error",
        );
        continue;
      }
      resolved.set(exposedName, {
        entry: proxiedEntry(exposedName, registration, remote, report),
        registration,
        remote,
      });
    }
  }
  return resolved;
}

/**
 * The tools a client's proxy routes expose on that client's own mount,
 * keyed by the remote's names: every tool of the client that a registration
 * covers, exact over star. The root mount's prefixes and its collision
 * rules do not apply here, since the mount already names the client; a
 * remote name that is not a valid tool name is still skipped, with a
 * warning through `report`.
 *
 * @internal
 */
export function resolveClientEntries(
  service: McpService,
  serverId: string,
  report: (
    key: string,
    message: string,
    bindings: Record<string, unknown>,
  ) => void,
): Map<string, McpClientEntry> {
  const resolved = new Map<string, McpClientEntry>();
  for (const remote of service.tools.getToolsByServer(serverId)) {
    const registration = coveringProxy(service, serverId, remote.name);
    if (registration === undefined) continue;
    if (!MCP_TOOL_NAME_PATTERN.test(remote.name)) {
      report(
        `proxy:remote-name:${serverId}:${remote.name}`,
        "mcp({ proxy }): a remote tool's name is not a valid MCP tool name; skipping it on the client's mount.",
        {
          route: registration.routeId,
          server: serverId,
          tool: remote.name,
          pattern: String(MCP_TOOL_NAME_PATTERN),
        },
      );
      continue;
    }
    resolved.set(remote.name, {
      entry: proxiedEntry(remote.name, registration, remote, report),
      exposed: proxiedEntry(
        registration.name ?? `${registration.prefix}${remote.name}`,
        registration,
        remote,
        report,
      ),
      registration,
      remote,
    });
  }
  return resolved;
}

/**
 * What a star route's `schemas` derives for one remote tool. A derivation
 * that throws, or returns something that is not an object, leaves the
 * tool on the remote's schemas with a warning, rather than failing every
 * listing and call of the whole server: the function is the route's code,
 * and one tool's schema must not take the others down.
 */
function deriveSchemas(
  registration: McpProxyRegistration,
  remote: McpToolRegistryEntry,
  report:
    | ((
        key: string,
        message: string,
        bindings: Record<string, unknown>,
      ) => void)
    | undefined,
): McpDerivedSchemas | undefined {
  if (registration.schemas === undefined) return undefined;
  const failed = (error: unknown): undefined => {
    report?.(
      `proxy:schemas:${registration.routeId}:${remote.name}`,
      "mcp({ proxy, schemas }): the schemas function failed for a remote tool; advertising the remote's schemas for it.",
      {
        route: registration.routeId,
        server: registration.serverId,
        tool: remote.name,
        error: error instanceof Error ? error.message : String(error),
      },
    );
    return undefined;
  };
  try {
    const derived = registration.schemas(proxiedToolInfo(remote));
    if (derived === null || typeof derived !== "object") {
      return failed(new TypeError("schemas must return an object"));
    }
    return derived;
  } catch (error) {
    return failed(error);
  }
}

/** The remote tool as a star route's schema derivation sees it. */
function proxiedToolInfo(remote: McpToolRegistryEntry): McpProxiedToolInfo {
  return {
    name: remote.name,
    ...(remote.description !== undefined
      ? { description: remote.description }
      : {}),
    class: remote.class,
    inputSchema: remote.inputSchema,
    ...(remote.outputSchema !== undefined
      ? { outputSchema: remote.outputSchema }
      : {}),
    ...(remote.annotations !== undefined
      ? { annotations: remote.annotations }
      : {}),
  };
}

/**
 * The local entry a registration exposes a remote tool as, under
 * `exposedName`. Shared with the agent tool resolver, which sends an
 * `MCP(server:tool)` reference through the covering route under the
 * reference's own name.
 *
 * @internal
 */
export function proxiedEntry(
  exposedName: string,
  registration: McpProxyRegistration,
  remote: McpToolRegistryEntry,
  report?: (
    key: string,
    message: string,
    bindings: Record<string, unknown>,
  ) => void,
): McpLocalToolEntry {
  const entry: McpLocalToolEntry = {
    endpoint: exposedName,
    description:
      nonEmpty(registration.description) ??
      nonEmpty(remote.description) ??
      `Tool "${remote.name}" on client "${registration.serverId}".`,
    input: { body: standardSchemaFromJsonSchema(remote.inputSchema) },
    handler: (request) =>
      registration.handler({
        body: request.body,
        headers: {
          ...request.headers,
          [McpHeadersKeys.TOOL]: remote.name,
          [McpHeadersKeys.CLIENT]: registration.serverId,
          // Two tools under one star route share the route id and may share
          // arguments; the default cache key tells them apart by this.
          [HeadersKeys.CACHE_DISCRIMINATOR]: remote.name,
          ...(remote.annotations !== undefined
            ? { [McpHeadersKeys.ANNOTATIONS]: remote.annotations }
            : {}),
          [McpHeadersKeys.CLASS]: remote.class,
        },
      }),
  };
  const title = registration.title ?? remote.title;
  if (title !== undefined) entry.title = title;
  // The route's own schemas win: an exact route's `.input()` / `.output()`,
  // else what a star route derives from the remote's, else the remote's.
  const derived = deriveSchemas(registration, remote, report);
  // Only a body schema replaces the remote's: a route that declares headers
  // alone says nothing about the tool's arguments or result.
  if (registration.input?.body !== undefined) {
    entry.input = registration.input;
  } else if (derived?.input !== undefined) {
    entry.input = { body: standardSchemaFromJsonSchema(derived.input) };
  }
  if (registration.output?.body !== undefined) {
    entry.output = registration.output;
  } else if (derived?.output !== undefined) {
    if (derived.output !== null) {
      entry.output = { body: standardSchemaFromJsonSchema(derived.output) };
    }
  } else if (remote.outputSchema !== undefined) {
    entry.output = { body: standardSchemaFromJsonSchema(remote.outputSchema) };
  }
  const annotations = mergeAnnotations(
    remote.annotations,
    registration.annotations,
  );
  if (annotations !== undefined) entry.annotations = annotations;
  const icons = registration.icons ?? remote.icons;
  if (icons !== undefined) entry.icons = icons;
  if (registration.deferrable) entry.deferrable = true;
  if (registration.ui !== undefined) entry.ui = registration.ui;
  const visibility = visibilityOf(registration, remote);
  if (visibility !== undefined) entry.visibility = visibility;
  return entry;
}
