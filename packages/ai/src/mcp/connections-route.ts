import {
  craft,
  principalOf,
  type Authority,
  type RouteDefinition,
} from "@routecraft/routecraft";
import { mcp } from "./adapters/mcp/index.ts";
import type { McpService } from "./port.ts";

type Grants = NonNullable<McpService["grants"]>;

/** The tool's name, which is also its route id. */
export const CONNECTIONS_TOOL = "connections";

/**
 * The tool a server with per-caller clients serves: where the caller stands
 * with each client that calls with the caller's own account, and the
 * address of the sign-in plugin's connections screen.
 *
 * A plugin route, so it carries the route chain like any tool and yields
 * to an application route or a proxied tool of the same name. Signed-in
 * callers only: a connection belongs to a person, so an anonymous caller
 * neither lists nor calls it.
 */
export function connectionsRoute(
  grants: Grants,
  authority: Authority,
): RouteDefinition {
  return craft()
    .id(CONNECTIONS_TOOL)
    .title("Connections")
    .description(
      "List the services this gateway calls with the caller's own account, whether the caller is signed in to each, and the address of the page where they sign in or out. Use it when a tool asks the caller to sign in, or to connect every service ahead of use.",
    )
    .tag("read-only")
    .authorize()
    .from(mcp())
    .transform(async (_body, exchange) => {
      const found = await grants.connections({
        principal: principalOf(exchange),
        authority,
      });
      // Unreachable behind .authorize() unless the principal is not authentic.
      if (found === undefined) {
        throw new Error(
          "Connections belong to a signed-in caller, and this call has none.",
        );
      }
      const lines = found.clients.map(
        ({ serverId, connected }) =>
          `- ${serverId}: ${connected === undefined ? "not available" : connected ? "signed in" : "not signed in"}`,
      );
      return `${lines.join("\n")}\n\nTo sign in or out, the person opens their connections screen: ${found.url}`;
    })
    .build()[0]!;
}
