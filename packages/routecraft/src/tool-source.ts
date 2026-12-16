import { rcError } from "./error.ts";
import { port } from "./kernel/port.ts";
import type { Source, Subscription } from "./operations/from.ts";

/**
 * The characters a tool name may hold, the strictest mainstream client's
 * function-calling charset. Written once here because core names tools
 * too; `@routecraft/ai` builds its tool-name rules on it.
 *
 * @internal
 */
export const TOOL_NAME_CHARACTER_CLASS = "[A-Za-z0-9_-]";

/**
 * The longest tool name a client accepts.
 *
 * @internal
 */
export const TOOL_NAME_MAX_LENGTH = 64;

/** What a route served as a tool declares about the tool. */
export interface ToolSourceOptions {
  /**
   * The tool's name, `[A-Za-z0-9_-]`, at most 64 characters. Given here
   * rather than taken from the route id, because a plugin's route ids are
   * dotted and tool clients refuse a dot.
   */
  readonly name: string;
}

/**
 * Serves a route as a tool, for code in core that cannot import the
 * protocol: an ops read is an MCP tool through the provider `@routecraft/ai`
 * puts here, without core depending on it.
 *
 * The tool's description and input schema are the route's own
 * (`.description()`, `.input()`), as for any tool source.
 */
export interface ToolSources {
  /** A source serving the route it opens as the named tool. */
  source(options: ToolSourceOptions): Source<unknown>;
}

/** Where a route's tool source comes from; `mcpPlugin()` provides it. */
export const TOOL_SOURCE = port<ToolSources>("routecraft.tool-source@1");

/**
 * A source that serves its route as a tool through {@link TOOL_SOURCE},
 * resolved when the route starts, so the plugin declaring the route need not
 * bind after the one providing the port.
 *
 * @throws RC5003 at start when no plugin provides {@link TOOL_SOURCE}
 * @internal
 */
export function toolSource(options: ToolSourceOptions): Source<unknown> {
  return {
    adapterId: "routecraft.adapter.tool",
    subscribe(sub: Subscription<unknown>) {
      const sources = sub.context.lookup(TOOL_SOURCE);
      if (sources === undefined) {
        throw rcError("RC5003", undefined, {
          message: `Route "${sub.meta?.routeId ?? options.name}" is served as the tool "${options.name}", and no plugin serves tools. Add mcpPlugin() (the \`mcp\` key of defineProject) or stop exposing the tool.`,
        });
      }
      return sources.source(options).subscribe(sub);
    },
  };
}
