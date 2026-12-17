import { statefulRemote } from "./stateful-remote.ts";

/**
 * A remote MCP server that takes a pasted key, reached through a stubbed
 * `fetch`. A request to the MCP URL answers 401 unless `header` carries a
 * key it holds, and `GET {origin}/me` answers the name of the key's account
 * the same way, as a vendor's "who am I" endpoint does; `GET {origin}/down`
 * answers 503, as a vendor in an outage does, and `GET {origin}/garbled`
 * answers a malformed body that echoes the key.
 *
 * @param header - The header the key travels in; `authorization` reads a bearer
 */
export function keyRemote(mcpUrl: string, header = "authorization") {
  const remote = statefulRemote(mcpUrl);
  const inner = globalThis.fetch;
  const origin = new URL(mcpUrl).origin;
  /** The account name of every key the vendor accepts. */
  const keys = new Map<string, string>();
  /** The key of every MCP request that carried one it accepts, in order. */
  const used: string[] = [];
  /** The redirect mode of every MCP request, in order. */
  const redirects: RequestRedirect[] = [];

  function keyOf(request: Request): string | undefined {
    const value = request.headers.get(header);
    if (value === null) return undefined;
    return header === "authorization" ? value.replace(/^Bearer /, "") : value;
  }

  function handle(request: Request): Response | undefined {
    const url = new URL(request.url);
    if (url.origin === origin && url.pathname === "/garbled") {
      return new Response(`{not json ${keyOf(request) ?? ""}`, { status: 200 });
    }
    if (url.origin === origin && url.pathname === "/down") {
      return new Response("Service Unavailable", { status: 503 });
    }
    if (url.origin === origin && url.pathname === "/me") {
      const key = keyOf(request);
      const name = key === undefined ? undefined : keys.get(key);
      return name === undefined
        ? Response.json({ message: "Bad credentials" }, { status: 401 })
        : Response.json({ name });
    }
    if (request.url.startsWith(mcpUrl)) {
      redirects.push(request.redirect);
      const key = keyOf(request);
      if (key === undefined || !keys.has(key)) {
        return new Response("Unauthorized", { status: 401 });
      }
      used.push(key);
    }
    return undefined;
  }

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const answered = handle(new Request(input, init));
    return answered ?? inner(input, init);
  }) as typeof fetch;

  return {
    remote,
    used,
    redirects,
    /** Accept `key` from now on, as the account `name`. */
    issue(key: string, name: string): void {
      keys.set(key, name);
    },
    /** Refuse `key` from now on, as a vendor does once it is revoked. */
    revoke(key: string): void {
      keys.delete(key);
    },
    restore(): void {
      globalThis.fetch = inner;
      remote.restore();
    },
  };
}
