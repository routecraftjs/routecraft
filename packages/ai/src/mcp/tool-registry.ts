import { AsyncLocalStorage } from "node:async_hooks";
import type { McpTool, McpToolClass, McpToolRegistryEntry } from "./types.ts";
import { deriveTagsFromAnnotations } from "./annotation-tags.ts";
import {
  judgeListing,
  pinnedDefinition,
  tagsOfClass,
  type McpHeldTool,
  type McpPinRefusal,
  type McpPinRules,
  type McpPinTransition,
} from "./pins.ts";

/**
 * Central registry of MCP tools discovered from remote MCP servers.
 * Held by the MCP service (the `MCP` port) for agent tool discovery.
 *
 * Populated automatically by mcpPlugin for these sources:
 * - stdio clients: long-lived subprocess MCP servers
 * - HTTP clients: remote HTTP MCP servers (tools refreshed periodically)
 *
 * Local `mcp()` routes defined in the same context are NOT auto-populated here;
 * they live in the service's parallel `local` registry and are read from
 * there by the MCP server when responding to `tools/list`. The "local" transport
 * label remains a valid value for callers that want to manually register tools
 * with that provenance.
 *
 * A pinned client's listing is judged against the lockfile here, before it
 * is stored, so everything that reads the registry (the server's listing,
 * the agent tool resolver, the proxy resolution) sees only the tools the
 * client's pins serve.
 */
export class McpToolRegistry {
  /** Per pinned source, the tools its last listing held back, by name. */
  private held = new Map<string, Map<string, McpHeldTool>>();

  /** Per pinned source, each tool out of its approved state and the hash it was reported at. */
  private departed = new Map<string, Map<string, string>>();

  /**
   * @param pinning - The pin rules of the configured clients. Without it no
   *   client is pinned and every listed tool is stored.
   */
  constructor(private readonly pinning?: McpPinRules) {}

  /** Nested Map: source -> toolName -> McpToolRegistryEntry */
  private tools = new Map<string, Map<string, McpToolRegistryEntry>>();

  /**
   * Per per-caller source, each owner's own listing, least recently
   * listed first. One account's tools are never another's: a vendor can
   * let an account shape its tool list and descriptions.
   */
  private ownerTools = new Map<
    string,
    Map<string, Map<string, McpToolRegistryEntry>>
  >();

  /** The owner whose listing a per-caller source reads, for the work in flight. */
  private readonly scope = new AsyncLocalStorage<ReadonlyMap<string, string>>();

  /** Monotonic change counter; bumped on every observable mutation. */
  private changeVersion = 0;

  /** Per-source fingerprint of the last stored tool list. */
  private fingerprints = new Map<string, string>();

  /** Keys already reported by a consumer for {@link reportedVersion}. */
  private reported = new Set<string>();

  /** Registry version {@link reported} was accumulated against. */
  private reportedVersion = -1;

  /** Run after every change that bumps {@link version}. */
  private readonly listeners = new Set<() => void>();

  /**
   * Run `listener` after every change to the tools: a source listing a
   * different set, or a source removed. A re-listing that returns the same
   * tools changes nothing and runs nothing. Returns the function that stops
   * it.
   */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private changed(): void {
    this.changeVersion++;
    // A listener that throws must not fail the listing that changed the
    // tools, nor keep the listeners after it from running; each one logs
    // its own failures.
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // Owned by the listener.
      }
    }
  }

  /**
   * Monotonically increasing version, bumped whenever a source's tools
   * actually change (a periodic re-listing that returns the same tools does
   * not bump it). Lets consumers (e.g. the MCP server's proxy resolution)
   * memoize derived state and recompute only when the registry changed,
   * instead of on every read or refresh tick.
   */
  get version(): number {
    return this.changeVersion;
  }

  /**
   * Set all tools for a given source (replaces previous tools from that source).
   * Called on initial tool listing and on re-listing after restart/refresh.
   *
   * @param source - Identifier for the tool source (e.g. server ID or "local")
   * @param transport - How the tools are reached ("stdio", "http", or "local")
   * @param tools - Tool definitions to register for this source
   */
  setToolsForSource(
    source: string,
    transport: "stdio" | "http" | "local",
    tools: McpTool[],
  ): void {
    const sourceMap = new Map<string, McpToolRegistryEntry>();
    const rule = this.pinning?.of(source);
    const verdict =
      rule === undefined
        ? undefined
        : judgeListing(rule.pins, rule.locked, tools);
    const served: ReadonlyArray<{
      tool: McpTool;
      definition: ReturnType<typeof pinnedDefinition>;
      class: McpToolClass;
    }> =
      verdict?.served ??
      tools.map((tool) => ({
        tool,
        definition: pinnedDefinition(tool),
        class: "destructive" as const,
      }));

    for (const { tool, definition, class: toolClass } of served) {
      // The entry is the hashed definition and nothing else of the tool, so
      // a field a caller receives is always a field the hash covers.
      const entry: McpToolRegistryEntry = {
        ...definition,
        source,
        transport,
        class: toolClass,
      };
      const derivedTags =
        verdict === undefined
          ? deriveTagsFromAnnotations(tool.annotations)
          : tagsOfClass(toolClass);
      if (derivedTags.length > 0) {
        entry.tags = derivedTags;
      }
      sourceMap.set(tool.name, entry);
    }

    this.tools.set(source, sourceMap);
    if (verdict !== undefined) {
      this.held.set(
        source,
        new Map(verdict.held.map((tool) => [tool.name, tool])),
      );
      this.reportDepartures(source, [
        ...verdict.held.map((tool): McpPinTransition => ({
          kind: "held",
          serverId: source,
          ...tool,
        })),
        ...verdict.changed.map((tool): McpPinTransition => ({
          kind: "changed",
          serverId: source,
          ...tool,
        })),
        ...verdict.removed.map((tool): McpPinTransition => ({
          kind: "removed",
          serverId: source,
          ...tool,
        })),
      ]);
    }

    // Only bump the change version when the source's tools actually
    // differ from what was stored, so periodic HTTP re-listings with an
    // unchanged tool set do not invalidate memoized consumers.
    const fingerprint = JSON.stringify([transport, served]);
    if (this.fingerprints.get(source) !== fingerprint) {
      this.fingerprints.set(source, fingerprint);
      this.changed();
    }
  }

  /**
   * Set one owner's tools for a per-caller source: what that owner's own
   * listing returned, read back only inside {@link withOwners} naming
   * that owner. Never pinned: a pinned client's listing is shared, since
   * the lockfile, not an account, decides what it serves.
   *
   * @internal
   */
  setToolsForOwner(source: string, owner: string, tools: McpTool[]): void {
    const listed = new Map<string, McpToolRegistryEntry>();
    for (const tool of tools) {
      const entry: McpToolRegistryEntry = {
        ...pinnedDefinition(tool),
        source,
        transport: "http",
        class: "destructive",
      };
      const tags = deriveTagsFromAnnotations(tool.annotations);
      if (tags.length > 0) entry.tags = tags;
      listed.set(tool.name, entry);
    }
    let owners = this.ownerTools.get(source);
    if (owners === undefined) {
      owners = new Map();
      this.ownerTools.set(source, owners);
    }
    const key = JSON.stringify([source, owner]);
    owners.delete(owner);
    owners.set(owner, listed);
    while (owners.size > MAX_OWNER_LISTS) {
      const [oldest] = owners.keys();
      owners.delete(oldest!);
      this.fingerprints.delete(JSON.stringify([source, oldest]));
    }
    const fingerprint = JSON.stringify([...listed.values()]);
    if (this.fingerprints.get(key) !== fingerprint) {
      this.fingerprints.set(key, fingerprint);
      this.changed();
    }
  }

  /** Declare a source whose tools are listed per owner, so it never reads a shared list. @internal */
  listsPerOwner(source: string): void {
    if (!this.ownerTools.has(source)) this.ownerTools.set(source, new Map());
  }

  /** Whether an owner's listing of a per-caller source is still held. @internal */
  hasOwnerListing(source: string, owner: string): boolean {
    return this.ownerTools.get(source)?.has(owner) === true;
  }

  /** Whether a source's tools are listed per owner. @internal */
  isPerOwner(source: string): boolean {
    return this.ownerTools.has(source);
  }

  /**
   * Run `work` reading each per-caller source in `owners` as that owner
   * listed it. A per-caller source outside `owners` reads as listing
   * nothing.
   *
   * @internal
   */
  withOwners<T>(owners: ReadonlyMap<string, string>, work: () => T): T {
    return this.scope.run(owners, work);
  }

  /** The owners in scope, for a cache keyed on what the reads return. @internal */
  get ownersInScope(): ReadonlyMap<string, string> | undefined {
    return this.scope.getStore();
  }

  private listingOf(
    source: string,
  ): Map<string, McpToolRegistryEntry> | undefined {
    const owners = this.ownerTools.get(source);
    if (owners === undefined) return this.tools.get(source);
    const owner = this.scope.getStore()?.get(source);
    return owner === undefined ? undefined : owners.get(owner);
  }

  private sources(): string[] {
    return [...new Set([...this.tools.keys(), ...this.ownerTools.keys()])];
  }

  /**
   * Claim the right to report `key` once for the registry's current
   * {@link version}. Returns true the first time a key is claimed and
   * false for every later claim, until the registry actually changes.
   *
   * For consumers that diagnose a persistent property of a registered
   * tool rather than an event of the call they are serving. The agent
   * tool resolver is the motivating case: it runs per dispatch, so a
   * remote tool whose name cannot be used as a provider tool name would
   * otherwise log the same warning on every dispatch of every agent
   * bound to that server, forever.
   *
   * Scoped to the version rather than to the registry's lifetime so a
   * condition that survives a refresh is re-reported rather than
   * silenced by its first occurrence. A periodic re-listing that
   * returns an unchanged tool set does not bump the version, so it does
   * not re-open the reports either.
   *
   * @param key - Stable identity of the condition being reported
   * @returns Whether the caller should report it
   * @internal
   */
  shouldReport(key: string): boolean {
    if (this.reportedVersion !== this.changeVersion) {
      this.reportedVersion = this.changeVersion;
      this.reported.clear();
    }
    if (this.reported.has(key)) return false;
    this.reported.add(key);
    return true;
  }

  /**
   * Remove all tools for a source (when a client is permanently stopped).
   *
   * @param source - Source identifier whose tools should be removed
   */
  removeSource(source: string): void {
    // A client switched off is not a tool removed: its departures are
    // forgotten without a word, and reported afresh if it lists again.
    this.held.delete(source);
    this.departed.delete(source);
    const owners = this.ownerTools.get(source);
    if (owners !== undefined) {
      this.ownerTools.delete(source);
      for (const owner of owners.keys()) {
        this.fingerprints.delete(JSON.stringify([source, owner]));
      }
      if (owners.size > 0) this.changed();
    }
    if (this.tools.delete(source)) {
      this.fingerprints.delete(source);
      this.changed();
    }
  }

  /**
   * Report each tool of a pinned source that has left its approved state
   * since the last listing, or left it for a different definition. A tool
   * that stays as it was reported says nothing on the next listing.
   */
  private reportDepartures(
    source: string,
    transitions: readonly McpPinTransition[],
  ): void {
    const before = this.departed.get(source);
    const now = new Map<string, string>();
    for (const transition of transitions) {
      const key = JSON.stringify([transition.kind, transition.name]);
      const at = transition.kind === "removed" ? "" : transition.live;
      now.set(key, at);
      if (before?.get(key) === at) continue;
      try {
        this.pinning?.report?.(transition);
      } catch {
        // A reporter that throws must not fail the listing it reports on.
      }
    }
    this.departed.set(source, now);
  }

  /**
   * Why a call to `source:tool` must not reach the server, or `undefined`
   * when it may. Only a pinned source refuses: a call is allowed when the
   * tool is among those its pins serve, so a held tool, a tool the server
   * does not list and any tool before the first successful listing are all
   * refused, whichever path the call took.
   *
   * @internal
   */
  refusalOf(source: string, tool: string): McpPinRefusal | undefined {
    if (this.pinning?.of(source) === undefined) return undefined;
    const listed = this.tools.get(source);
    if (listed === undefined) return "unlisted";
    if (listed.has(tool)) return undefined;
    return this.held.get(source)?.get(tool)?.reason ?? "absent";
  }

  /**
   * Get all tools across all sources.
   *
   * @returns Array of every registered tool entry
   */
  getTools(): McpToolRegistryEntry[] {
    const result: McpToolRegistryEntry[] = [];
    for (const source of this.sources()) {
      for (const entry of this.listingOf(source)?.values() ?? []) {
        result.push(entry);
      }
    }
    return result;
  }

  /**
   * Get tools from a specific source/server.
   *
   * @param serverId - Source identifier to filter by
   * @returns Array of tool entries belonging to that source
   */
  getToolsByServer(serverId: string): McpToolRegistryEntry[] {
    const sourceMap = this.listingOf(serverId);
    if (!sourceMap) return [];
    return Array.from(sourceMap.values());
  }

  /**
   * Get a specific tool by name. Returns first match if name exists in multiple sources.
   *
   * @param name - Tool name to search for
   * @returns The first matching entry, or undefined
   */
  getTool(name: string): McpToolRegistryEntry | undefined {
    for (const source of this.sources()) {
      const entry = this.listingOf(source)?.get(name);
      if (entry) return entry;
    }
    return undefined;
  }

  /**
   * Get a specific tool by source and name.
   *
   * @param source - Source identifier
   * @param name - Tool name
   * @returns The matching entry, or undefined
   */
  getToolBySource(
    source: string,
    name: string,
  ): McpToolRegistryEntry | undefined {
    return this.listingOf(source)?.get(name);
  }
}

/** The most owners' listings one per-caller source keeps. */
const MAX_OWNER_LISTS = 256;
