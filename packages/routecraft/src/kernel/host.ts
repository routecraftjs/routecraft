import type { ApplicationKey } from "./application.ts";
import type { Continuations } from "./continuation/facade.ts";
import type { Logger } from "../logger.ts";
import type { RouteDefinition } from "../route.ts";
import { isReservedFacet } from "./facets.ts";
import { rcError } from "../error.ts";
import {
  namespaceOf,
  type Plugin,
  type PluginContext,
  type PluginRoutes,
  type Execution,
} from "./plugin.ts";
import type { AnyPort, Port } from "./port.ts";
import type { Exchange } from "../exchange.ts";
import type {
  EventDetailsMap,
  EventHandler,
  EventName,
  SubscribeOptions,
} from "../types.ts";

/**
 * What the host needs from the application to build a plugin's context.
 * Supplied by `CraftContext`, which stays the runtime the routes run in.
 *
 * @internal
 */
export interface HostEnvironment {
  readonly logger: Logger;
  /** The route views; registration goes through {@link registerPluginRoutes}. */
  readonly routes: Omit<PluginRoutes, "register">;
  /** Register a plugin's routes, stamped as that plugin's. */
  registerPluginRoutes(
    plugin: string,
    definitions: readonly RouteDefinition[],
  ): void;
  readonly execution: Execution;
  readonly application: ApplicationKey;
  readonly continuations: Continuations;
  observe<K extends EventName>(
    event: K | "*",
    handler: EventHandler<K>,
    options?: SubscribeOptions,
    reader?: string,
  ): () => void;
  emit<K extends EventName>(
    event: K,
    details: EventDetailsMap[K],
    exchange?: Exchange,
  ): void;
}

/**
 * One plugin as the kernel holds it: its descriptor, where it sits in the
 * order, what it declared, and what it has done so far.
 *
 * @internal
 */
export interface InstalledPlugin {
  readonly plugin: Plugin;
  /**
   * The id this install answers to: the plugin's own, or `id#n` for the
   * n-th install of a repeatable plugin.
   */
  readonly id: string;
  /** Position in dependency order. */
  readonly index: number;
  readonly namespace: string;
  readonly requires: ReadonlySet<symbol>;
  readonly optional: ReadonlySet<symbol>;
  readonly provides: ReadonlySet<symbol>;
  bound: boolean;
  started: boolean;
  readonly disposers: Array<() => void | Promise<void>>;
  context?: PluginContext;
}

interface Provision {
  readonly port: AnyPort;
  readonly provider: InstalledPlugin | undefined;
  value: unknown;
  provided: boolean;
}

function isPort(value: unknown): value is AnyPort {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as AnyPort).name === "string" &&
    typeof (value as AnyPort).key === "symbol"
  );
}

function invalidPlugin(where: string, why: string): never {
  throw rcError("RC1117", undefined, {
    message: `Invalid plugin ${where}: ${why}. A plugin is a descriptor built with definePlugin({ id, bind?, start?, stop? }).`,
  });
}

/** Letters, digits, dots, dashes and underscores; "/" and "#" are the host's own separators. */
const PLUGIN_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/** A command key is one command-line word: no spaces, never a flag. */
const TOOLING_COMMAND = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

function validateTooling(p: Plugin, where: string): void {
  const tooling: unknown = p.tooling;
  if (tooling === undefined) return;
  if (
    typeof tooling !== "object" ||
    tooling === null ||
    Array.isArray(tooling)
  ) {
    invalidPlugin(where, "tooling must be an object");
  }
  const { commands, logins } = tooling as {
    commands?: unknown;
    logins?: unknown;
  };
  if (logins !== undefined && typeof logins !== "function") {
    invalidPlugin(where, "tooling.logins must be a function");
  }
  if (commands === undefined) return;
  if (
    typeof commands !== "object" ||
    commands === null ||
    Array.isArray(commands)
  ) {
    invalidPlugin(where, "tooling.commands must be an object of commands");
  }
  if (p.namespace !== undefined && typeof p.namespace !== "string") {
    invalidPlugin(where, "namespace must be a string");
  }
  const namespace = namespaceOf(p);
  if (Object.keys(commands).length > 0 && !TOOLING_COMMAND.test(namespace)) {
    invalidPlugin(
      where,
      `namespace "${namespace}" is the first word of its tooling commands, so it must be one word of letters, digits, "-" and "_"`,
    );
  }
  for (const [key, command] of Object.entries(commands)) {
    if (!TOOLING_COMMAND.test(key)) {
      invalidPlugin(
        where,
        `tooling.commands key "${key}" must be one word of letters, digits, "-" and "_"`,
      );
    }
    const shaped = command as {
      summary?: unknown;
      usage?: unknown;
      run?: unknown;
    } | null;
    if (
      typeof shaped !== "object" ||
      shaped === null ||
      typeof shaped.summary !== "string" ||
      (shaped.usage !== undefined && typeof shaped.usage !== "string") ||
      typeof shaped.run !== "function"
    ) {
      invalidPlugin(
        where,
        `tooling.commands.${key} must be { summary, usage?, run(args, context) }`,
      );
    }
  }
}

function validateShape(plugin: unknown, where: string): Plugin {
  if (typeof plugin !== "object" || plugin === null) {
    invalidPlugin(where, "expected an object");
  }
  const p = plugin as Plugin & { apply?: unknown };
  if (typeof p.id !== "string" || p.id.length === 0) {
    invalidPlugin(
      where,
      typeof p.apply === "function"
        ? "it has apply(ctx), the pre-0.8 shape; declare an id and move apply into bind(c)"
        : "missing a non-empty string id",
    );
  }
  if (!PLUGIN_ID.test(p.id)) {
    invalidPlugin(
      where,
      `id "${p.id}" holds a character outside letters, digits, ".", "-" and "_"; "/" and "#" are the host's own separators (plugin/hook, id#n)`,
    );
  }
  for (const hook of ["bind", "start", "stop"] as const) {
    if (p[hook] !== undefined && typeof p[hook] !== "function") {
      invalidPlugin(where, `${hook} must be a function`);
    }
  }
  if (p.facet !== undefined && typeof p.facet !== "function") {
    invalidPlugin(where, "facet must be a function");
  }
  for (const field of [
    "steps",
    "wrappers",
    "routeOptions",
    "stepOptions",
  ] as const) {
    const entries = p[field];
    if (
      entries !== undefined &&
      (typeof entries !== "object" ||
        entries === null ||
        !Object.values(entries).every((f) => typeof f === "function"))
    ) {
      invalidPlugin(where, `${field} must be an object of functions`);
    }
  }
  for (const field of [
    "requires",
    "optional",
    "provides",
    "replaces",
  ] as const) {
    const ports = p[field];
    if (ports === undefined) continue;
    if (!Array.isArray(ports) || !ports.every(isPort)) {
      invalidPlugin(where, `${field} must be an array of ports`);
    }
  }
  validateTooling(p, where);
  if (p.installs !== undefined && !Array.isArray(p.installs)) {
    invalidPlugin(where, "installs must be an array of plugins");
  }
  if (p.repeatable !== undefined && typeof p.repeatable !== "boolean") {
    invalidPlugin(where, "repeatable must be a boolean");
  }
  if (
    p.secretHeaders !== undefined &&
    !(
      Array.isArray(p.secretHeaders) &&
      p.secretHeaders.every((name) => typeof name === "string" && name !== "")
    )
  ) {
    invalidPlugin(where, "secretHeaders must be an array of header names");
  }
  if (p.repeatable === true) {
    const declared = (
      [
        ["provides", p.provides?.length ?? 0],
        ["replaces", p.replaces?.length ?? 0],
        ["hooks", p.hooks === undefined ? 0 : Object.keys(p.hooks).length],
        ["points", p.points?.length ?? 0],
        ["steps", Object.keys(p.steps ?? {}).length],
        ["wrappers", Object.keys(p.wrappers ?? {}).length],
        ["route options", Object.keys(p.routeOptions ?? {}).length],
        ["step options", Object.keys(p.stepOptions ?? {}).length],
        ["a facet", p.facet === undefined ? 0 : 1],
        ["tooling commands", Object.keys(p.tooling?.commands ?? {}).length],
      ] as const
    ).find(([, count]) => count > 0);
    if (declared) {
      invalidPlugin(
        where,
        `"${p.id}" is repeatable and declares ${declared[0]}, which every install would declare again; contribute through a port another plugin provides`,
      );
    }
  }
  return p;
}

/**
 * Every plugin a list installs, brought plugins included, in install order.
 * What a project's step catalogue is built from, so it holds exactly the
 * steps its application will install.
 *
 * @internal
 */
export function installedPlugins(plugins: readonly unknown[]): Plugin[] {
  return expand(
    plugins.map((plugin, index) => validateShape(plugin, `at index ${index}`)),
  );
}

/**
 * The listed plugins with everything they bring along, each brought plugin
 * placed ahead of the first plugin that brings it.
 *
 * A single plugin is a service: it is installed once per id, and an id the
 * application lists itself is never brought, so the application's own choice
 * wins. One descriptor brought by two bundles (a diamond) lands once; two
 * different descriptors brought under one id with neither listed is `RC1101`,
 * since the application has not chosen. A repeatable plugin is a contribution
 * instance: it is installed once per descriptor, wherever it appears, so two
 * bundles each bringing their own instance of one id both land, in the order
 * they are reached. An id the application installs as a single plugin and a
 * bundle brings as a repeatable one is not suppressed here; it is `RC1101`
 * when the installs are numbered.
 *
 * @throws RC1101 when two bundles bring different descriptors under one
 *   single id the application does not list
 */
function expand(listed: readonly Plugin[]): Plugin[] {
  const listedIds = new Set(
    listed.filter((plugin) => plugin.repeatable !== true).map((p) => p.id),
  );
  const brought = new Map<string, { plugin: Plugin; by: Plugin }>();
  const instances = new Set<Plugin>(
    listed.filter((plugin) => plugin.repeatable === true),
  );
  const result: Plugin[] = [];
  const bring = (by: Plugin): void => {
    for (const raw of by.installs ?? []) {
      const plugin = validateShape(raw, `installed by "${by.id}"`);
      if (plugin.repeatable === true) {
        if (instances.has(plugin)) continue;
        instances.add(plugin);
      } else {
        if (listedIds.has(plugin.id)) continue;
        const earlier = brought.get(plugin.id);
        if (earlier) {
          if (earlier.plugin === plugin) continue;
          // Two descriptors under one service id, neither chosen by the
          // application: which one serves it would be the list order, and
          // the project type would promise the steps of both.
          throw rcError("RC1101", undefined, {
            message: `Plugins "${earlier.by.id}" and "${by.id}" each bring their own "${plugin.id}" and the application lists neither, so which one serves it would be a guess. List "${plugin.id}" in plugins to choose, or have both bring one shared descriptor.`,
          });
        }
        brought.set(plugin.id, { plugin, by });
      }
      bring(plugin);
      result.push(plugin);
    }
  };
  const placed = new Set<Plugin>();
  for (const plugin of listed) {
    if (plugin.repeatable === true && placed.has(plugin)) continue;
    placed.add(plugin);
    bring(plugin);
    result.push(plugin);
  }
  return result;
}

interface Identified {
  readonly plugin: Plugin;
  readonly id: string;
  readonly namespace: string;
}

/**
 * Number the installs of each repeatable plugin in list order.
 *
 * @throws RC1101 when one id is installed both repeatable and not
 */
function identify(plugins: readonly Plugin[]): Identified[] {
  const single = new Set(
    plugins.filter((p) => p.repeatable !== true).map((p) => p.id),
  );
  const installs = new Map<string, number>();
  return plugins.map((plugin) => {
    if (plugin.repeatable !== true) {
      return { plugin, id: plugin.id, namespace: namespaceOf(plugin) };
    }
    if (single.has(plugin.id)) {
      throw rcError("RC1101", undefined, {
        message: `The id "${plugin.id}" is installed both as a repeatable plugin and as a single one. Give the single one an id of its own.`,
      });
    }
    const n = (installs.get(plugin.id) ?? 0) + 1;
    installs.set(plugin.id, n);
    return {
      plugin,
      id: `${plugin.id}#${n}`,
      namespace: `${namespaceOf(plugin)}#${n}`,
    };
  });
}

/**
 * Installs a set of plugins: checks identity, resolves every port to one
 * provider, orders the plugins by what they require, then builds each one's
 * context and holds the port values while the application runs.
 *
 * Everything that can go wrong on the way to running throws a fault naming
 * the plugin responsible, before any plugin binds.
 *
 * @internal Driven by `CraftContext`.
 */
export class PluginHost {
  /** Plugins in dependency order: the order they bind and start. */
  readonly ordered: readonly InstalledPlugin[];
  /**
   * Plugins in the order the application lists them, brought plugins
   * expanded in place: the order their hooks run in a phase. Dependency
   * order is for binding alone; a hook's precedence is what the
   * application reads off its own list.
   */
  readonly listed: readonly InstalledPlugin[];
  private readonly provisions = new Map<symbol, Provision>();
  private frozen = false;

  /**
   * Every port a plugin selected itself for with `replaces`, so the
   * application can say at boot who decides what its defaults used to.
   */
  readonly replacements: {
    readonly port: AnyPort;
    readonly by: string;
    readonly displaced: readonly string[];
  }[] = [];

  constructor(plugins: readonly unknown[]) {
    const identified = identify(installedPlugins(plugins));
    this.checkIdentity(identified);
    const ports = this.collectPorts(identified.map(({ plugin }) => plugin));
    const installed = identified.map(
      ({ plugin, id, namespace }): InstalledPlugin => ({
        plugin,
        id,
        index: -1,
        namespace,
        requires: new Set((plugin.requires ?? []).map((p) => p.key)),
        optional: new Set((plugin.optional ?? []).map((p) => p.key)),
        provides: new Set((plugin.provides ?? []).map((p) => p.key)),
        bound: false,
        started: false,
        disposers: [],
      }),
    );
    this.listed = installed;
    this.resolve(installed, ports);
    this.ordered = this.order(installed).map((entry, index) =>
      Object.assign(entry, { index }),
    );
  }

  private checkIdentity(plugins: readonly Identified[]): void {
    const ids = new Map<string, number>();
    const namespaces = new Map<string, string>();
    plugins.forEach(({ plugin, id, namespace }, index) => {
      const seen = ids.get(id);
      if (seen !== undefined) {
        throw rcError("RC1101", undefined, {
          message: `Two plugins share the id "${id}" (positions ${seen} and ${index}). An id is installed once; a config key and an explicit plugin for the same feature count as two.`,
        });
      }
      ids.set(id, index);
      const owner = namespaces.get(namespace);
      if (owner !== undefined) {
        throw rcError("RC1102", undefined, {
          message: `Plugins "${owner}" and "${id}" both claim the namespace "${namespace}". Give one an explicit namespace.`,
        });
      }
      namespaces.set(namespace, id);
      if (plugin.facet !== undefined && isReservedFacet(namespace)) {
        throw rcError("RC1114", undefined, {
          message: `Plugin "${id}" declares a facet named "${namespace}", which every exchange already has. Give the plugin an explicit namespace.`,
        });
      }
    });
  }

  private collectPorts(plugins: readonly Plugin[]): Map<symbol, AnyPort> {
    const byName = new Map<string, AnyPort>();
    const byKey = new Map<symbol, AnyPort>();
    for (const plugin of plugins) {
      for (const field of [
        plugin.requires,
        plugin.optional,
        plugin.provides,
        plugin.replaces,
      ]) {
        for (const port of field ?? []) {
          const known = byName.get(port.name);
          if (known && known.key !== port.key) {
            throw rcError("RC1103", undefined, {
              message: `Two different tokens are named "${port.name}" (one reached through "${plugin.id}"). A token port() minted carries the registered symbol for its name, so one of these was built by hand; declare the port with port() and share the exported token.`,
            });
          }
          byName.set(port.name, port);
          byKey.set(port.key, port);
        }
      }
    }
    return byKey;
  }

  private resolve(
    installed: readonly InstalledPlugin[],
    ports: ReadonlyMap<symbol, AnyPort>,
  ): void {
    for (const entry of installed) {
      for (const replaced of entry.plugin.replaces ?? []) {
        if (!entry.provides.has(replaced.key)) {
          throw rcError("RC1106", undefined, {
            message: `Plugin "${entry.id}" replaces "${replaced.name}" but does not list it in provides.`,
          });
        }
      }
    }
    for (const [key, port] of ports) {
      const providers = installed.filter((entry) => entry.provides.has(key));
      const replacers = providers.filter((entry) =>
        (entry.plugin.replaces ?? []).some((p) => p.key === key),
      );
      if (replacers.length > 1) {
        throw rcError("RC1106", undefined, {
          message: `Plugins ${replacers.map((r) => `"${r.id}"`).join(" and ")} both replace "${port.name}". Install one of them.`,
        });
      }
      if (replacers.length === 0 && providers.length > 1) {
        throw rcError("RC1105", undefined, {
          message: `Plugins ${providers.map((p) => `"${p.id}"`).join(" and ")} both provide "${port.name}" and neither declares replaces. Remove one, or declare replaces: [${port.name}] on the one that should be selected.`,
        });
      }
      const replacer = replacers[0];
      if (replacer) {
        const displaced = providers
          .filter((entry) => entry !== replacer)
          .map((entry) => entry.id);
        const sibling =
          displaced.length === 0
            ? siblingProvider(port, ports, installed, replacer)
            : undefined;
        if (sibling) {
          throw rcError("RC1119", undefined, {
            message: `Plugin "${replacer.id}" replaces "${port.name}", but no other plugin provides it: plugin "${sibling.id}" provides "${sibling.port.name}", another version of the same port. The replacement displaces nobody and both would be installed. Build the replacement against "${sibling.port.name}".`,
          });
        }
        this.replacements.push({ port, by: replacer.id, displaced });
      }
      this.provisions.set(key, {
        port,
        provider: replacer ?? providers[0],
        value: undefined,
        provided: false,
      });
    }
    for (const entry of installed) {
      for (const required of entry.plugin.requires ?? []) {
        if (!this.provisions.get(required.key)?.provider) {
          throw rcError("RC1104", undefined, {
            message: `Plugin "${entry.id}" requires "${required.name}", which no installed plugin provides.${otherVersion(siblingProvider(required, ports, installed))}`,
          });
        }
      }
    }
  }

  /**
   * Topological order over requires and optional edges. Ties keep the order
   * the plugins were installed in, so the order an application lists is the
   * order it gets wherever dependencies allow.
   *
   * A repeatable plugin only contributes through the ports it uses, so it
   * also binds ahead of every other consumer of those ports: a plugin that
   * reads what was contributed (ACP building a route per registered agent)
   * then sees every contribution, wherever the application listed it. A
   * consumer the contributor already reaches, through the declared edges or
   * through a contributor edge added before it, is exempt: it binds first and
   * does not see that contribution, because the edge would close a cycle
   * the declared graph does not have.
   */
  private order(installed: readonly InstalledPlugin[]): InstalledPlugin[] {
    const uses = (entry: InstalledPlugin): symbol[] => [
      ...entry.requires,
      ...entry.optional,
    ];
    const dependsOn = new Map<InstalledPlugin, Set<InstalledPlugin>>();
    for (const entry of installed) {
      const deps = new Set<InstalledPlugin>();
      for (const key of uses(entry)) {
        const provider = this.provisions.get(key)?.provider;
        if (provider && provider !== entry) deps.add(provider);
      }
      dependsOn.set(entry, deps);
    }
    const reaches = (from: InstalledPlugin, to: InstalledPlugin): boolean => {
      const seen = new Set<InstalledPlugin>();
      const pending = [...dependsOn.get(from)!];
      for (let dep = pending.pop(); dep; dep = pending.pop()) {
        if (dep === to) return true;
        if (seen.has(dep)) continue;
        seen.add(dep);
        pending.push(...dependsOn.get(dep)!);
      }
      return false;
    };
    const contributors = installed.filter((entry) => entry.plugin.repeatable);
    for (const entry of installed) {
      if (entry.plugin.repeatable) continue;
      const deps = dependsOn.get(entry)!;
      for (const key of uses(entry)) {
        if (this.provisions.get(key)?.provider === entry) continue;
        for (const contributor of contributors) {
          if (!uses(contributor).includes(key)) continue;
          if (reaches(contributor, entry)) continue;
          deps.add(contributor);
        }
      }
    }
    const done = new Set<InstalledPlugin>();
    const result: InstalledPlugin[] = [];
    while (result.length < installed.length) {
      const next = installed.find(
        (entry) =>
          !done.has(entry) &&
          [...dependsOn.get(entry)!].every((dep) => done.has(dep)),
      );
      if (!next) {
        const edges = installed
          .filter((entry) => !done.has(entry))
          .flatMap((entry) =>
            [...dependsOn.get(entry)!]
              .filter((dep) => !done.has(dep))
              .map((dep) => `${entry.id} -> ${dep.id}`),
          );
        throw rcError("RC1107", undefined, {
          message: `The plugins depend on each other in a cycle: ${edges.join(", ")}.`,
        });
      }
      done.add(next);
      result.push(next);
    }
    return result;
  }

  /** Stop accepting contributions: the last `bind` has returned. */
  freeze(): void {
    this.frozen = true;
  }

  /** Whether the application froze. */
  get isFrozen(): boolean {
    return this.frozen;
  }

  private refuseWhenFrozen(plugin: string, what: string): void {
    if (this.frozen) {
      throw rcError("RC1110", undefined, {
        message: `Plugin "${plugin}" tried to ${what} after the application froze. Do it in bind(c), which runs before any route compiles.`,
      });
    }
  }

  /**
   * The provider of a port, for the kernel and for adapters at runtime.
   *
   * @throws RC1104 when nobody provides it
   */
  require<T>(port: Port<T>, asker = "the application"): T {
    const provision = this.provisions.get(port.key);
    if (!provision?.provided) {
      this.refuseForeignToken(port);
      throw rcError("RC1104", undefined, {
        message: `${asker} needs "${port.name}", which no installed plugin provides.${otherVersion(this.siblingProvision(port))}`,
      });
    }
    return provision.value as T;
  }

  /** A provided port that is another version of the one asked for. */
  private siblingProvision(port: AnyPort): SiblingProvider | undefined {
    for (const provision of this.provisions.values()) {
      if (provision.provider && isOtherVersion(provision.port, port)) {
        return { id: provision.provider.id, port: provision.port };
      }
    }
    return undefined;
  }

  /** Like {@link require}, but `undefined` when nobody provides it. */
  /** The id of the plugin whose provision of a port is selected. */
  providerOf(port: AnyPort): string | undefined {
    return this.provisions.get(port.key)?.provider?.id;
  }

  lookup<T>(port: Port<T>): T | undefined {
    const provision = this.provisions.get(port.key);
    if (provision === undefined) this.refuseForeignToken(port);
    return provision?.provided ? (provision.value as T) : undefined;
  }

  /**
   * A token this application never saw, under a name it did. A token
   * `port()` minted carries the registered symbol for its name, so only a
   * hand-built token reaches here, and it would otherwise fail somewhere
   * unrelated (an `RC1104`, an `RC5052`, a `lookup` that quietly drops
   * configuration).
   *
   * @throws RC1103
   */
  private refuseForeignToken(port: AnyPort): void {
    for (const known of this.provisions.keys()) {
      if (known !== port.key && known.description === port.name) {
        throw rcError("RC1103", undefined, {
          message: `"${port.name}" was asked for through a token this application does not hold, while it holds the token of that name. The token was built by hand rather than minted by port(); declare the port with port() and share the exported token.`,
        });
      }
    }
  }

  /** Whether any installed plugin provides the port, bound or not. */
  isProvided(port: AnyPort): boolean {
    return this.provisions.get(port.key)?.provider !== undefined;
  }

  /**
   * Refuse a plugin whose `bind` returned without providing every port it
   * declared.
   *
   * @throws RC1109
   */
  assertProvided(entry: InstalledPlugin): void {
    for (const key of entry.provides) {
      const provision = this.provisions.get(key);
      if (provision?.provider === entry && !provision.provided) {
        throw rcError("RC1109", undefined, {
          message: `Plugin "${entry.id}" declares it provides "${provision.port.name}" but its bind did not call c.provide() for it.`,
        });
      }
    }
  }

  /** The context a plugin's hooks receive. Built once per plugin. */
  contextFor(entry: InstalledPlugin, env: HostEnvironment): PluginContext {
    if (entry.context) return entry.context;
    const id = entry.id;
    const declared = (key: symbol): boolean =>
      entry.requires.has(key) || entry.optional.has(key);
    const requirePort = <T>(port: Port<T>): T =>
      this.require(port, `Plugin "${id}"`);
    const lookupPort = <T>(port: Port<T>): T | undefined => this.lookup(port);
    const refuseWhenFrozen = (what: string): void =>
      this.refuseWhenFrozen(id, what);
    const provisions = this.provisions;
    const isFrozen = (): boolean => this.frozen;
    const given = new Set<symbol>();
    const context: PluginContext = {
      id,
      namespace: entry.namespace,
      logger: env.logger.child({ plugin: id }),
      require<T>(port: Port<T>): T {
        if (!declared(port.key)) {
          throw rcError("RC1108", undefined, {
            message: `Plugin "${id}" required "${port.name}" without declaring it in requires or optional.`,
          });
        }
        return requirePort(port);
      },
      lookup<T>(port: Port<T>): T | undefined {
        if (!declared(port.key)) {
          throw rcError("RC1108", undefined, {
            message: `Plugin "${id}" looked up "${port.name}" without declaring it in requires or optional.`,
          });
        }
        return lookupPort(port);
      },
      provide<T>(port: Port<T>, value: T): void {
        if (!entry.provides.has(port.key)) {
          throw rcError("RC1109", undefined, {
            message: `Plugin "${id}" provided "${port.name}" without declaring it in provides.`,
          });
        }
        refuseWhenFrozen(`provide "${port.name}"`);
        if (value === undefined) {
          throw rcError("RC1109", undefined, {
            message: `Plugin "${id}" provided "${port.name}" as undefined. A consumer's require() would hand out nothing; provide a value, or leave the port out of provides.`,
          });
        }
        if (given.has(port.key)) {
          throw rcError("RC1109", undefined, {
            message: `Plugin "${id}" provided "${port.name}" twice. A port is provided once, in bind; a later value would reach no consumer that already read it.`,
          });
        }
        given.add(port.key);
        const provision = provisions.get(port.key)!;
        // A displaced provider still binds and provides; its value is simply
        // not the one selected, so its own code keeps working unchanged.
        if (provision.provider !== entry) return;
        provision.value = value;
        provision.provided = true;
      },
      // Released at stop with the plugin's disposers, so a subscription
      // never outlives the plugin that made it.
      observe: (event, handler, options) => {
        const off = env.observe(event, handler, options, id);
        entry.disposers.push(off);
        return off;
      },
      emit: (event, details, exchange) => env.emit(event, details, exchange),
      onDispose(dispose) {
        entry.disposers.push(dispose);
      },
      routes: {
        register(...definitions) {
          refuseWhenFrozen("register routes");
          env.registerPluginRoutes(id, definitions);
        },
        list: () => env.routes.list(),
        get: (routeId) => env.routes.get(routeId),
        hooksOf: (routeId) => env.routes.hooksOf(routeId),
        canDefer: (routeId) => env.routes.canDefer(routeId),
      },
      execution: env.execution,
      application: env.application,
      continuations: env.continuations,
      get frozen() {
        return isFrozen();
      },
    };
    entry.context = context;
    return context;
  }
}

interface SiblingProvider {
  readonly id: string;
  readonly port: AnyPort;
}

/** `owner.capability`, the part of a port name its versions share. */
function baseName(port: AnyPort): string {
  return port.name.slice(0, port.name.lastIndexOf("@"));
}

function isOtherVersion(candidate: AnyPort, port: AnyPort): boolean {
  return candidate.key !== port.key && baseName(candidate) === baseName(port);
}

/**
 * An installed plugin providing another version of a port. Asked on behalf
 * of a replacer, the plugin itself is not a sibling: one plugin shipping two
 * versions of its contract is the migration the version rule exists for.
 */
function siblingProvider(
  port: AnyPort,
  ports: ReadonlyMap<symbol, AnyPort>,
  installed: readonly InstalledPlugin[],
  replacer?: InstalledPlugin,
): SiblingProvider | undefined {
  const replaced = new Set(replacer?.plugin.replaces?.map((p) => p.key));
  for (const [key, candidate] of ports) {
    if (!isOtherVersion(candidate, port) || replaced.has(key)) continue;
    const provider = installed.find(
      (entry) => entry !== replacer && entry.provides.has(key),
    );
    if (provider) return { id: provider.id, port: candidate };
  }
  return undefined;
}

/** The sentence an RC1104 ends with when another version is installed. */
function otherVersion(sibling: SiblingProvider | undefined): string {
  return sibling
    ? ` Plugin "${sibling.id}" provides "${sibling.port.name}", another version of the same port: the two are different contracts, so one side has to move to the other's version.`
    : "";
}
