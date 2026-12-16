import { describe, expect, test } from "bun:test";
import { anyOf, jwt, session } from "@routecraft/routecraft";
import {
  acpPlugin,
  McpServer,
  mcpPlugin,
  type McpPluginOptions,
} from "@routecraft/ai";

const cookie = session({
  cookie: "sid",
  origin: "http://app.test",
  resolve: async () => null,
});
const bearer = jwt({
  secret: "browser-credential-refusal-secret-xx",
  issuer: "https://idp.test",
  audience: "https://api.test",
});

describe("a browser credential on a protocol mount", () => {
  /**
   * @case mcp.auth refuses session() and anyOf()
   * @preconditions mcpPlugin with auth set to a session, then to anyOf(jwt, session)
   * @expectedResult both throw RC5003 naming mcp.auth
   */
  test("is refused by mcpPlugin", () => {
    for (const auth of [cookie, anyOf(bearer, cookie)]) {
      expect(() => mcpPlugin({ auth } as unknown as McpPluginOptions)).toThrow(
        expect.objectContaining({ rc: "RC5003" }),
      );
      expect(() => mcpPlugin({ auth } as unknown as McpPluginOptions)).toThrow(
        /mcp\.auth/,
      );
    }
  });

  /**
   * @case acp.auth refuses session() and anyOf()
   * @preconditions acpPlugin with auth set to a session, then to anyOf(jwt, session)
   * @expectedResult both throw RC5003 naming acp.auth
   */
  test("is refused by acpPlugin", () => {
    for (const auth of [cookie, anyOf(bearer, cookie)]) {
      expect(() => acpPlugin({ auth })).toThrow(
        expect.objectContaining({ rc: "RC5003" }),
      );
      expect(() => acpPlugin({ auth })).toThrow(/acp\.auth/);
    }
  });

  /**
   * @case A directly constructed McpServer refuses session() and anyOf()
   * @preconditions new McpServer with auth set to a session, then to anyOf(jwt, session), without mcpPlugin
   * @expectedResult both throw RC5003 naming mcp.auth before the host is touched
   */
  test("is refused by the McpServer constructor", () => {
    for (const auth of [cookie, anyOf(bearer, cookie)]) {
      const options = { auth } as unknown as McpPluginOptions;
      expect(() => new McpServer({} as never, options)).toThrow(
        expect.objectContaining({ rc: "RC5003" }),
      );
      expect(() => new McpServer({} as never, options)).toThrow(/mcp\.auth/);
    }
  });
});
