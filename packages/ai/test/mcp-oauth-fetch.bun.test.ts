import { afterAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { guardedOAuthFetch } from "../src/mcp/oauth-fetch.ts";

describe("the fetch OAuth requests go through", () => {
  const servers: Server[] = [];
  afterAll(() => {
    for (const server of servers) server.close();
  });

  async function listen(
    answer: (res: import("node:http").ServerResponse) => void,
  ): Promise<string> {
    const server = createServer((_req, res) => answer(res));
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  /**
   * @case A public MCP server's authorization metadata names an internal address
   * @preconditions Client on a public https host; targets on loopback, private and link-local addresses
   * @expectedResult Every request is refused before it is sent
   */
  test("refuses internal destinations for a client on a public host", async () => {
    const guarded = guardedOAuthFetch(new URL("https://8.8.8.8/mcp"), {
      allowHttp: false,
    });
    for (const target of [
      "http://127.0.0.1:9/token",
      "https://10.0.0.5/token",
      "https://169.254.169.254/latest",
      "https://[::1]/token",
      "https://[fd00::1]/token",
      "https://[::ffff:192.168.1.1]/token",
      "https://localhost/token",
      "https://localhost./token",
      "https://foo.localhost./token",
      "https://[64:ff9b::a9fe:a9fe]/token",
      "https://[2002:a9fe:a9fe::]/token",
    ]) {
      await expect(guarded(target)).rejects.toThrow(/refused/);
    }
  });

  /**
   * @case An operator allows a client on a private network
   * @preconditions Client on a public host with allowHttp set; target on loopback
   * @expectedResult The request is sent
   */
  test("lets an operator who set allowHttp reach a private authorization server", async () => {
    const base = await listen((res) => res.end("ok"));
    const guarded = guardedOAuthFetch(new URL("https://8.8.8.8/mcp"), {
      allowHttp: true,
    });
    const response = await guarded(`${base}/token`);
    expect(await response.text()).toBe("ok");
  });

  /**
   * @case An authorization server answers with a redirect
   * @preconditions Client on loopback; the target answers 302 to another address
   * @expectedResult The request fails rather than following the redirect
   */
  test("refuses to follow a redirect", async () => {
    const elsewhere = await listen((res) => res.end("followed"));
    const base = await listen((res) => {
      res.writeHead(302, { location: `${elsewhere}/x` });
      res.end();
    });
    const guarded = guardedOAuthFetch(new URL(`${base}/mcp`), {
      allowHttp: false,
    });
    await expect(guarded(`${base}/token`)).rejects.toThrow();
  });
});
