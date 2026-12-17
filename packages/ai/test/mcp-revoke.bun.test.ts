import { afterEach, describe, expect, test } from "bun:test";
import { revokeAtVendor } from "../src/mcp/revoke.ts";

const REVOKE = "https://as.test/revoke";

/** A stored sign-in whose authorization server names `endpoint` for revocation. */
function signIn(
  tokens: Record<string, string>,
  endpoint: string | null = REVOKE,
): Record<string, unknown> {
  return {
    tokens: { token_type: "Bearer", ...tokens },
    discovery: {
      authorizationServerUrl: "https://as.test",
      authorizationServerMetadata: {
        issuer: "https://as.test",
        authorization_endpoint: "https://as.test/authorize",
        token_endpoint: "https://as.test/token",
        response_types_supported: ["code"],
        ...(endpoint !== null ? { revocation_endpoint: endpoint } : {}),
      },
    },
    client: { client_id: "registered-1" },
  };
}

describe("revokeAtVendor", () => {
  const inner = globalThis.fetch;
  let requests: Request[] = [];

  afterEach(() => {
    globalThis.fetch = inner;
    requests = [];
  });

  function vendor(answer: () => Response | Promise<Response>): void {
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      requests.push(new Request(input, init));
      return answer();
    }) as typeof fetch;
  }

  /**
   * @case A configured client with a secret, and a grant with only an access token
   * @preconditions The metadata lists no revocation auth methods; the vendor answers 200
   * @expectedResult The access token is sent with its hint, the client authenticates with HTTP Basic (the RFC 8414 default), and the result is revoked
   */
  test("presents a configured secret as at the token endpoint", async () => {
    vendor(() => new Response(null, { status: 200 }));
    const result = await revokeAtVendor(signIn({ access_token: "a-1" }), {
      clientId: "app",
      clientSecret: "s3cret",
    });
    expect(result).toEqual({ status: "revoked" });
    const form = new URLSearchParams(await requests[0]!.text());
    expect(form.get("token")).toBe("a-1");
    expect(form.get("token_type_hint")).toBe("access_token");
    expect(form.get("client_secret")).toBeNull();
    expect(requests[0]!.headers.get("authorization")).toBe(
      `Basic ${Buffer.from("app:s3cret").toString("base64")}`,
    );
  });

  /**
   * @case What needs no call: a pasted key, a vendor without the endpoint, an endpoint over plain http
   * @preconditions Each stored value in turn
   * @expectedResult unsupported, unsupported, then failed with reason endpoint; the vendor is never called
   */
  test("calls nobody it should not", async () => {
    vendor(() => new Response(null, { status: 200 }));
    expect(await revokeAtVendor({ key: "k-1" }, {})).toEqual({
      status: "unsupported",
    });
    expect(
      await revokeAtVendor(signIn({ access_token: "a-1" }, null), {}),
    ).toEqual({ status: "unsupported" });
    expect(
      await revokeAtVendor(
        signIn({ access_token: "a-1" }, "http://as.test/revoke"),
        {},
      ),
    ).toEqual({ status: "failed", reason: "endpoint" });
    expect(requests).toHaveLength(0);
  });

  /**
   * @case A vendor that does not answer within the limit
   * @preconditions fetch rejects with the TimeoutError the request's signal raises
   * @expectedResult failed with reason timeout
   */
  test("a slow vendor times out", async () => {
    vendor(() => {
      throw new DOMException("timed out", "TimeoutError");
    });
    expect(await revokeAtVendor(signIn({ access_token: "a-1" }), {})).toEqual({
      status: "failed",
      reason: "timeout",
    });
  });

  /**
   * @case A loopback revocation endpoint
   * @preconditions Named once by a remote authorization server, once by a loopback one
   * @expectedResult The remote one is refused as endpoint without a call; the loopback one is called
   */
  test("plain http only from a loopback authorization server", async () => {
    vendor(() => new Response(null, { status: 200 }));
    const remote = signIn({ access_token: "a-1" }, "http://127.0.0.1:9/revoke");
    expect(await revokeAtVendor(remote, {})).toEqual({
      status: "failed",
      reason: "endpoint",
    });
    expect(requests).toHaveLength(0);
    const local = {
      ...remote,
      discovery: {
        ...(remote["discovery"] as Record<string, unknown>),
        authorizationServerUrl: "http://localhost:9",
      },
    };
    expect(await revokeAtVendor(local, {})).toEqual({ status: "revoked" });
    expect(requests).toHaveLength(1);
  });

  /**
   * @case The vendor cannot be reached
   * @preconditions fetch rejects
   * @expectedResult failed with reason unreachable, and nothing is thrown
   */
  test("an unreachable vendor is a failure, not a throw", async () => {
    vendor(() => {
      throw new TypeError("connection refused");
    });
    expect(
      await revokeAtVendor(
        signIn({ access_token: "a-1", refresh_token: "r-1" }),
        {},
      ),
    ).toEqual({ status: "failed", reason: "unreachable" });
    const form = new URLSearchParams(await requests[0]!.text());
    expect(form.get("token")).toBe("r-1");
    expect(form.get("client_id")).toBe("registered-1");
  });
});
