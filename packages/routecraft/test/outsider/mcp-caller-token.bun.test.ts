import { afterEach, describe, expect, test } from "bun:test";
import {
  authorityOf,
  craft,
  definePlugin,
  direct,
  HeadersKeys,
  port,
  type Principal,
} from "@routecraft/routecraft";
import { testContext, type TestContext } from "@routecraft/testing";
import { callerToken, consentUrlOf, mcp, mcpPlugin } from "@routecraft/ai";

const VENDOR = "https://vendor.test/mcp";
const SIGN_IN = "https://idp.test/sign-in";

/** The access token each person's sign-in obtained, by issuer and subject. */
interface AcmeSessions {
  accessTokenOf(
    issuer: string | undefined,
    subject: string,
  ): string | undefined;
}

const SESSIONS = port<AcmeSessions>("acme.sessions@1");

/**
 * A sign-in plugin written outside the repository, standing in for one
 * whose identity provider is also the vendor's API provider: it keeps the
 * access token each person's sign-in obtained.
 */
function acmeSignIn(tokens: Record<string, string>) {
  return definePlugin({
    id: "acme.sign-in",
    provides: [SESSIONS],
    bind(c) {
      c.provide(SESSIONS, {
        accessTokenOf: (issuer, subject) => tokens[`${issuer} ${subject}`],
      });
    },
  });
}

describe("outsider: a vendor called with the token of the caller's own sign-in", () => {
  let t: TestContext | undefined;
  const inner = globalThis.fetch;
  let bearers: string[] = [];

  afterEach(async () => {
    await t?.stop();
    t = undefined;
    globalThis.fetch = inner;
    bearers = [];
  });

  /**
   * @case Two people call a route that calls a vendor tool, one with a sign-in and one without
   * @preconditions A client declared with callerToken() reading the token a third-party sign-in plugin keeps; the vendor's fetch is stubbed and answers 503
   * @expectedResult Alice's call reaches the vendor with her own token; Bob's call never reaches it and fails with AI2005 carrying the sign-in link the source gave
   */
  test("each person's call carries their own token, or hands them the sign-in", async () => {
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const request = new Request(input, init);
      if (!request.url.startsWith(VENDOR)) return inner(input, init);
      bearers.push(request.headers.get("authorization") ?? "");
      return new Response("Service Unavailable", { status: 503 });
    }) as typeof fetch;

    let sessions: AcmeSessions | undefined;
    t = await testContext()
      .with({
        plugins: [
          acmeSignIn({ "https://idp.test alice": "alice-access" }),
          definePlugin({
            id: "acme.sessions-reader",
            requires: [SESSIONS],
            bind(c) {
              sessions = c.require(SESSIONS);
            },
          }),
          mcpPlugin({
            clients: {
              vendor: {
                url: VENDOR,
                auth: callerToken(
                  (caller) =>
                    sessions!.accessTokenOf(caller.issuer, caller.subject) ?? {
                      signIn: SIGN_IN,
                    },
                ),
              },
            },
          }),
        ],
      })
      .routes([
        craft()
          .id("search")
          .error((error) => ({ failed: true, link: consentUrlOf(error) }))
          .from(direct())
          .to(mcp("vendor:search")),
      ])
      .build();
    await t.startAndWaitReady();
    const as = (subject: string): Principal =>
      authorityOf(t!.ctx).mint({
        scheme: "acme",
        subject,
        issuer: "https://idp.test",
      });

    expect(
      await t.client.sendDirect(
        "search",
        {},
        { [HeadersKeys.AUTH_PRINCIPAL]: as("alice") },
      ),
    ).toMatchObject({ failed: true, link: undefined });
    expect(bearers.length).toBeGreaterThan(0);
    expect(new Set(bearers)).toEqual(new Set(["Bearer alice-access"]));

    bearers = [];
    expect(
      await t.client.sendDirect(
        "search",
        {},
        { [HeadersKeys.AUTH_PRINCIPAL]: as("bob") },
      ),
    ).toEqual({ failed: true, link: SIGN_IN });
    expect(bearers).toEqual([]);
  });
});
