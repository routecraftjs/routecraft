import { describe, expect, test } from "bun:test";
import { anyOf, jwt, session } from "@routecraft/routecraft";
import { acpPlugin, mcpPlugin, type McpPluginOptions } from "@routecraft/ai";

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
      expect(() => acpPlugin({ auth })).toThrow(/acp\.auth/);
    }
  });
});
