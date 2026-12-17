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
    const result = await revokeAtVendor(
      { ...signIn({ access_token: "a-1" }), client: { client_id: "app" } },
      { clientId: "app", clientSecret: "s3cret" },
    );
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
        authorizationServerUrl: "http://127.0.0.1:9",
      },
    };
    expect(await revokeAtVendor(local, {})).toEqual({ status: "revoked" });
    expect(requests).toHaveLength(1);
  });

  /**
   * @case A client moved to another authorization server since the grant was issued
   * @preconditions The grant came from as.test to registered-1; the configuration now names app with a secret at new-as.test
   * @expectedResult The grant's own client is presented and the configured secret is sent nowhere
   */
  test("never sends the configured secret to the server the grant came from", async () => {
    vendor(() => new Response(null, { status: 200 }));
    expect(
      await revokeAtVendor(signIn({ access_token: "a-1" }), {
        clientId: "app",
        clientSecret: "s3cret",
        authorizationServer: "https://new-as.test",
      }),
    ).toEqual({ status: "revoked" });
    const form = new URLSearchParams(await requests[0]!.text());
    expect(form.get("client_id")).toBe("registered-1");
    expect(requests[0]!.headers.get("authorization")).toBeNull();
    expect(form.get("client_secret")).toBeNull();
  });

  /**
   * @case Metadata naming a revocation endpoint on another host
   * @preconditions The authorization server, issuer and token endpoint are on as.test; the endpoint is on internal.test
   * @expectedResult failed with reason endpoint, and nothing is sent
   */
  test("refuses an endpoint off the authorization server's origin", async () => {
    vendor(() => new Response(null, { status: 200 }));
    expect(
      await revokeAtVendor(
        signIn(
          { access_token: "a-1", refresh_token: "r-1" },
          "https://internal.test/revoke",
        ),
        {},
      ),
    ).toEqual({ status: "failed", reason: "endpoint" });
    expect(requests).toHaveLength(0);
  });

  /**
   * @case Another stored grant holds the same vendor account for the same client
   * @preconditions Both grants name account ops@acme.test and client registered-1; a third names another account
   * @expectedResult shared, with no call; against the other account alone it is revoked
   */
  test("leaves a grant another credential holds the same account through", async () => {
    vendor(() => new Response(null, { status: 200 }));
    const mine = {
      ...signIn({ access_token: "a-1", refresh_token: "r-1" }),
      account: "ops@acme.test",
    };
    const theirs = {
      ...signIn({ access_token: "a-2", refresh_token: "r-2" }),
      account: "ops@acme.test",
    };
    const other = {
      ...signIn({ access_token: "a-3", refresh_token: "r-3" }),
      account: "bob@acme.test",
    };
    expect(await revokeAtVendor(mine, {}, async () => [other, theirs])).toEqual(
      { status: "shared" },
    );
    expect(requests).toHaveLength(0);
    expect(await revokeAtVendor(mine, {}, async () => [other])).toEqual({
      status: "revoked",
    });
  });

  /**
   * @case Sharing that cannot be ruled out
   * @preconditions Once the grant has no account name beside another grant of the client; once the other grants cannot be read
   * @expectedResult failed with reason unconfirmed both times, with no call; with no other grant at all it is revoked
   */
  test("does not revoke when sharing cannot be ruled out", async () => {
    vendor(() => new Response(null, { status: 200 }));
    const unnamed = signIn({ access_token: "a-1" });
    const another = { ...signIn({ access_token: "a-2" }), account: "x" };
    expect(await revokeAtVendor(unnamed, {}, async () => [another])).toEqual({
      status: "failed",
      reason: "unconfirmed",
    });
    const named = { ...unnamed, account: "ops@acme.test" };
    expect(
      await revokeAtVendor(named, {}, () =>
        Promise.reject(new Error("store unreadable")),
      ),
    ).toEqual({ status: "failed", reason: "unconfirmed" });
    expect(requests).toHaveLength(0);
    expect(await revokeAtVendor(unnamed, {}, async () => [])).toEqual({
      status: "revoked",
    });
  });

  /**
   * @case A revocation endpoint on the token endpoint's host, not the authorization server's
   * @preconditions The authorization server and issuer are on as.test; token and revocation endpoints are on tokens.test
   * @expectedResult failed with reason endpoint, with no call
   */
  test("only the authorization server's own origin may revoke", async () => {
    vendor(() => new Response(null, { status: 200 }));
    const grant = signIn({ access_token: "a-1" }, "https://tokens.test/revoke");
    const discovery = grant["discovery"] as {
      authorizationServerMetadata: Record<string, unknown>;
    };
    discovery.authorizationServerMetadata["token_endpoint"] =
      "https://tokens.test/token";
    expect(await revokeAtVendor(grant, {})).toEqual({
      status: "failed",
      reason: "endpoint",
    });
    expect(requests).toHaveLength(0);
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
