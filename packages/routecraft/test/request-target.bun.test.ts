import { describe, expect, test } from "bun:test";
import { RequestTarget } from "../src/plugins/http/request-target.ts";

describe("RequestTarget", () => {
  /**
   * @case Reads the same path, segments and query as `URL`
   * @preconditions Ordinary URLs, and ones `URL` rewrites: dot segments, escapes, a backslash, a user, an empty query, a slash inside the query
   * @expectedResult Path and query match `new URL(url)` for every one
   */
  test.each([
    "http://localhost:3000/",
    "http://127.0.0.1/orders/42",
    "http://[::1]:3000/orders/42/",
    "https://api.example.com//double//slash",
    "http://localhost/a.b/c.d.json?x=1",
    "http://localhost/a/../b",
    "http://localhost/a/./b",
    "http://localhost/.well-known/x",
    "http://localhost/a/%2e%2e/b",
    "http://localhost/caf%C3%A9/a%20b",
    "http://localhost/caf\u00e9",
    "http://localhost/a\\b",
    "http://user:pw@localhost/a",
    "http://localhost/a?",
    "http://localhost/a?next=/b/../c",
    "http://localhost?next=/b",
    "http://localhost/a?x=1#frag",
    "http://localhost/orders/:id",
  ])("%s", (url) => {
    const target = new RequestTarget(url);
    const parsed = new URL(url);
    expect(target.pathname).toBe(parsed.pathname);
    expect(target.hasQuery).toBe(parsed.search !== "");
    expect(target.segments).toEqual(
      parsed.pathname.split("/").filter((segment) => segment !== ""),
    );
    expect(target.parsed.href).toBe(parsed.href);
  });

  /**
   * @case A host `URL` refuses is refused, also right after a valid one
   * @preconditions Hosts with two ports, a port out of range, an open bracket and an address out of range
   * @expectedResult Each throws, as `new URL(url)` does
   */
  test.each(["a:b:c", "a:99999", "[x", "256.1.1.1"])("refuses %s", (host) => {
    new RequestTarget("http://localhost/a");
    expect(() => new URL(`http://${host}/a`)).toThrow();
    expect(() => new RequestTarget(`http://${host}/a`)).toThrow();
  });
});
