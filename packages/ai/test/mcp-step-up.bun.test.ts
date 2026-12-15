/**
 * Step-up authorization: with an `MCP_STEP_UP` provider, a tool the caller
 * lacks only grantable scopes for is listed, and calling it answers 403
 * insufficient_scope naming the scopes to re-authorize with. Without a
 * provider, or for scopes the caller could not be granted, nothing changes.
 */
import { describe, test, expect, afterEach } from "bun:test";
import { createHmac } from "node:crypto";
import { craft, jwt, noop, type AnyRouteBuilder } from "@routecraft/routecraft";
import { testContext, type TestContext } from "@routecraft/testing";
import type { McpServer } from "../src/mcp/server.ts";
import type { McpStepUp } from "../src/mcp/step-up.ts";
import { mcp } from "../src/index.ts";
import { mcpPort, mcpServerFor } from "./helpers/mcp-port.ts";
import { rpcBody } from "./fixtures/rpc-body.ts";
import type { McpPluginOptions } from "../src/mcp/types.ts";

const ISSUER = "https://idp.test.example";
const AUDIENCE = "https://mcp.test.example";
const SECRET = "step-up-test-secret";

const MODERN_META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "step-up", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

/** Mint an HMAC JWT the `jwt()` validator accepts, carrying `scope`. */
function mintToken(scope: string): string {
  const b64 = (o: unknown) =>
    Buffer.from(JSON.stringify(o)).toString("base64url");
  const input = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({
    sub: "user-42",
    iss: ISSUER,
    aud: AUDIENCE,
    exp: Math.floor(Date.now() / 1000) + 300,
    scope,
  })}`;
  const signature = createHmac("sha256", SECRET)
    .update(input)
    .digest("base64url");
  return `${input}.${signature}`;
}

/** A provider granting a fixed set, recording who it was asked about. */
function grants(scopes: readonly string[]): McpStepUp & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    grantable(principal) {
      asked.push(principal.subject);
      return scopes;
    },
  };
}

describe("MCP step-up authorization", () => {
  let t: TestContext | undefined;
  let server: McpServer | undefined;
  let ran: string[] = [];

  afterEach(async () => {
    await server?.stop().catch(() => undefined);
    server = undefined;
    if (t) await t.stop();
    t = undefined;
    ran = [];
  });

  const tool = (
    id: string,
    authorize: Parameters<ReturnType<typeof craft>["authorize"]>[0],
  ): AnyRouteBuilder =>
    craft()
      .id(id)
      .description(`The ${id} tool`)
      .authorize(authorize)
      .from(mcp())
      .tap(() => {
        ran.push(id);
      })
      .transform(() => ({ ok: id }))
      .to(noop()) as AnyRouteBuilder;

  const routes = (): AnyRouteBuilder[] => [
    tool("notes-read", { scopes: ["notes:read"] }),
    tool("notes-write", { scopes: ["notes:read", "notes:write"] }),
    tool("leave", { anyScope: ["leave:read", "leave:read:self"] }),
    tool("admin", { roles: ["admin"], scopes: ["notes:admin"] }),
    tool("pinned", {
      scopes: ["notes:read"],
      predicate: (principal) =>
        principal.scopes?.includes("notes:pin") ?? false,
    }),
  ];

  /** Boot the server over HTTP with jwt() auth (or `auth`) and an optional provider. */
  async function start(
    stepUp?: McpStepUp,
    auth: McpPluginOptions["auth"] = jwt({
      secret: SECRET,
      issuer: ISSUER,
      audience: AUDIENCE,
    }),
  ): Promise<string> {
    t = await testContext()
      .routes(routes())
      .with({ plugins: [mcpPort()] })
      .with({ servers: { default: { host: "127.0.0.1", port: 0 } } })
      .build();
    server = mcpServerFor(
      t.ctx,
      {
        transport: "http",
        auth,
        resource: { url: "https://mcp.test.example/mcp" },
      },
      stepUp,
    );
    await server.prepare();
    await t.startAndWaitReady();
    await server.start();
    return `http://127.0.0.1:${server.getHttpPort()!}/mcp`;
  }

  async function rpc(
    url: string,
    scope: string,
    method: string,
    params: Record<string, unknown>,
  ): Promise<{
    status: number;
    challenge: string | null;
    json: Record<string, unknown>;
  }> {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "MCP-Protocol-Version": "2026-07-28",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${mintToken(scope)}`,
        "Mcp-Method": method,
        ...(typeof params["name"] === "string"
          ? { "Mcp-Name": params["name"] }
          : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: { ...params, _meta: MODERN_META },
      }),
    });
    const raw = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(rpcBody(raw)) as Record<string, unknown>;
    } catch {
      // the status assertion reports the real problem
    }
    return {
      status: res.status,
      challenge: res.headers.get("www-authenticate"),
      json,
    };
  }

  const call = (url: string, scope: string, name: string) =>
    rpc(url, scope, "tools/call", { name, arguments: {} });

  async function listed(url: string, scope: string): Promise<string[]> {
    const res = await rpc(url, scope, "tools/list", {});
    const result = res.json["result"] as { tools: Array<{ name: string }> };
    return result.tools.map((entry) => entry.name).sort();
  }

  /**
   * @case A call to a tool the caller lacks a grantable scope for answers 403 insufficient_scope
   * @preconditions Provider grants notes:read and notes:write; the token carries notes:read; notes-write requires both
   * @expectedResult 403 with WWW-Authenticate naming error="insufficient_scope", scope="notes:read notes:write" and the metadata URL; the route never runs
   */
  test("challenges a call for a grantable scope", async () => {
    const url = await start(grants(["notes:read", "notes:write"]));
    const res = await call(url, "notes:read", "notes-write");
    expect(res.status).toBe(403);
    expect(res.challenge).toContain('error="insufficient_scope"');
    expect(res.challenge).toContain('scope="notes:read notes:write"');
    expect(res.challenge).toContain(
      'resource_metadata="https://mcp.test.example/.well-known/oauth-protected-resource/mcp"',
    );
    expect(ran).toEqual([]);
  });

  /**
   * @case The challenge keeps every scope the caller holds, not only the tool's
   * @preconditions The token carries notes:read and an unrelated calendar:read; the provider grants notes:write
   * @expectedResult The challenge's scope lists calendar:read, notes:read and notes:write, so re-authorizing does not lose access to other tools
   */
  test("keeps the scopes the caller holds", async () => {
    const url = await start(grants(["notes:write"]));
    const res = await call(url, "notes:read calendar:read", "notes-write");
    expect(res.status).toBe(403);
    expect(res.challenge).toContain(
      'scope="notes:read calendar:read notes:write"',
    );
  });

  /**
   * @case An anyScope route asks for every grantable entry of its set
   * @preconditions The leave route accepts leave:read or leave:read:self; the provider grants only leave:read:self; the token carries notes:read
   * @expectedResult 403 asking for notes:read and leave:read:self, never the ungrantable leave:read
   */
  test("asks for the grantable entries of an anyScope set", async () => {
    const url = await start(grants(["leave:read:self"]));
    const res = await call(url, "notes:read", "leave");
    expect(res.status).toBe(403);
    expect(res.challenge).toContain('scope="notes:read leave:read:self"');
  });

  /**
   * @case A scope the caller could not be granted is refused as before, so a client never loops
   * @preconditions The provider grants notes:read only; the token carries notes:read; the call is to notes-write
   * @expectedResult 200 with an isError tool result; no challenge; the route never runs
   */
  test("refuses as before when the scope is not grantable", async () => {
    const url = await start(grants(["notes:read"]));
    const res = await call(url, "notes:read", "notes-write");
    expect(res.status).toBe(200);
    expect(res.challenge).toBeNull();
    expect((res.json["result"] as { isError?: boolean }).isError).toBe(true);
    expect(ran).toEqual([]);
  });

  /**
   * @case A route the caller fails for a role is never turned into a scope challenge
   * @preconditions The admin route needs role admin and scope notes:admin; the provider grants notes:admin; the token carries no role
   * @expectedResult 200 with an isError result, not 403: re-consent cannot grant a role
   */
  test("never challenges for what a scope cannot fix", async () => {
    const url = await start(grants(["notes:admin"]));
    const res = await call(url, "notes:read", "admin");
    expect(res.status).toBe(200);
    expect(res.challenge).toBeNull();
  });

  /**
   * @case A call the route admits passes straight through
   * @preconditions The provider grants notes:write; the token carries notes:read; the call is to notes-read
   * @expectedResult 200 with the tool's result, and the route runs once
   */
  test("lets an admitted call through", async () => {
    const url = await start(grants(["notes:write"]));
    const res = await call(url, "notes:read", "notes-read");
    expect(res.status).toBe(200);
    expect((res.json["result"] as { isError?: boolean }).isError).toBeFalsy();
    expect(ran).toEqual(["notes-read"]);
  });

  /**
   * @case Without a provider the server behaves as it did
   * @preconditions No MCP_STEP_UP provider; the token carries notes:read
   * @expectedResult notes-write is not listed, and calling it answers 200 with an isError result
   */
  test("changes nothing without a provider", async () => {
    const url = await start();
    expect(await listed(url, "notes:read")).toEqual(["notes-read"]);
    const res = await call(url, "notes:read", "notes-write");
    expect(res.status).toBe(200);
    expect(res.challenge).toBeNull();
  });

  /**
   * @case The listing shows the tools a step-up would open, and only those
   * @preconditions The provider grants notes:write and leave:read:self; the token carries notes:read
   * @expectedResult tools/list returns leave, notes-read and notes-write, never admin; the provider is asked about the caller
   */
  test("lists the tools a step-up would open", async () => {
    const provider = grants(["notes:write", "leave:read:self"]);
    const url = await start(provider);
    expect(await listed(url, "notes:read")).toEqual([
      "leave",
      "notes-read",
      "notes-write",
    ]);
    expect(provider.asked).toContain("user-42");
  });

  /**
   * @case A provider that fails is read as granting nothing
   * @preconditions The provider throws; the token carries notes:read
   * @expectedResult notes-write is not listed, and calling it answers 200 with an isError result
   */
  test("falls back when the provider throws", async () => {
    const url = await start({
      grantable() {
        throw new Error("role file unreadable");
      },
    });
    expect(await listed(url, "notes:read")).toEqual(["notes-read"]);
    const res = await call(url, "notes:read", "notes-write");
    expect(res.status).toBe(200);
    expect(res.challenge).toBeNull();
  });

  /**
   * @case A predicate that reads scopes is judged on the scopes the challenge asks for
   * @preconditions The pinned route needs scope notes:read and a predicate requiring notes:pin; the provider grants notes:pin; the token carries notes:read
   * @expectedResult The tool is neither listed nor challenged, since consent to the asked scopes would not open it
   */
  test("never asks for scopes that would not open the tool", async () => {
    const url = await start(grants(["notes:pin"]));
    expect(await listed(url, "notes:read")).not.toContain("pinned");
    const res = await call(url, "notes:read", "pinned");
    expect(res.status).toBe(200);
    expect(res.challenge).toBeNull();
  });

  /**
   * @case Scope values that are not RFC 6749 scope tokens never reach the header
   * @preconditions The provider returns notes:write plus a value with a double quote and a comma; the token carries notes:read
   * @expectedResult The challenge asks for notes:read notes:write only
   */
  test("keeps hostile scope values out of the challenge", async () => {
    const url = await start(grants(["notes:write", 'x", error="evil']));
    const res = await call(url, "notes:read", "notes-write");
    expect(res.status).toBe(403);
    expect(res.challenge).toContain('scope="notes:read notes:write"');
    expect(res.challenge).not.toContain("evil");
  });

  /**
   * @case The challenge is observable as auth:rejected
   * @preconditions The provider grants notes:write; the token carries notes:read; a listener on auth:rejected
   * @expectedResult One auth:rejected with reason insufficient_scope, scheme bearer and source mcp
   */
  test("emits auth:rejected for the challenge", async () => {
    const url = await start(grants(["notes:write"]));
    const seen: Array<Record<string, unknown>> = [];
    t!.ctx.on("auth:rejected", ({ details }) => {
      seen.push(details as Record<string, unknown>);
    });
    await call(url, "notes:read", "notes-write");
    expect(seen).toEqual([
      { reason: "insufficient_scope", scheme: "bearer", source: "mcp" },
    ]);
  });

  /**
   * @case A principal that is not a bearer token is never challenged
   * @preconditions A custom validator returns an api-key principal holding notes:read; the provider grants notes:write
   * @expectedResult notes-write is not listed, and calling it answers 200 with an isError result and no challenge
   */
  test("never challenges an api-key principal", async () => {
    const url = await start(grants(["notes:write"]), {
      validator: () => ({
        kind: "custom",
        scheme: "api-key",
        subject: "user-42",
        scopes: ["notes:read"],
      }),
    });
    expect(await listed(url, "ignored")).toEqual(["notes-read"]);
    const res = await call(url, "ignored", "notes-write");
    expect(res.status).toBe(200);
    expect(res.challenge).toBeNull();
  });
});
