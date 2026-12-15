import type { CredentialLogin, PluginTooling } from "@routecraft/routecraft";
import { connectLogin, gatewayClientName, isConnectAuth } from "./connect.ts";
import { mcpPinCommand } from "./pin-command.ts";
import type { McpPluginOptions } from "./types.ts";

/**
 * What the MCP plugin gives the command line: `craft mcp pin`, and the
 * login of every client declared with `connect()` for `craft connect`.
 *
 * @internal
 */
export function mcpTooling(options: McpPluginOptions): PluginTooling {
  return {
    commands: { pin: mcpPinCommand(options) },
    logins: () => {
      const logins: CredentialLogin[] = [];
      for (const [serverId, client] of Object.entries(options.clients ?? {})) {
        // A url read from an unset environment variable is no client to log in to.
        if (
          "url" in client &&
          typeof client.url === "string" &&
          isConnectAuth(client.auth)
        ) {
          logins.push(
            connectLogin(serverId, client.url, client.auth, {
              allowHttp: client.allowHttp,
              clientName: gatewayClientName(options),
            }),
          );
        }
      }
      return logins;
    },
  };
}
