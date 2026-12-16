import { describe, test, expect, afterEach } from "bun:test";
import { signHs256, type TestContext } from "@routecraft/testing";
import {
  anyOf,
  apiKey,
  craft,
  DefaultExchange,
  http,
  jwt,
  noop,
} from "@routecraft/routecraft";
import { bootSite } from "./site/fixture";
import { SAME_ORIGIN, cookie, memorySessions } from "./session/fixture";

const SECRET = "any-of-test-secret-please-change";
const BEARER = jwt({
  secret: SECRET,
  issuer: "https://idp.test",
  audience: "https://api.test",
});
function token(sub: string): string {
  return signHs256({
    secret: SECRET,
    claims: { sub, iss: "https://idp.test", aud: "https://api.test" },
  });
}

const me = craft()
  .id("me")
  .from(http({ path: "/me", method: "GET" }))
  .process(async (ex) =>
    DefaultExchange.rewrap(ex, {
      body: {
        subject: ex.auth.principal?.subject ?? null,
        scheme: ex.auth.principal?.scheme ?? null,
      },
    }),
  )
  .to(noop());

describe("anyOf()", () => {
  let t: TestContext | undefined;
  afterEach(async () => {
    await t?.stop();
    t = undefined;
  });

  /**
   * @case The first credential present decides
   * @preconditions anyOf(jwt, session); a request with a valid bearer and a live cookie
   * @expectedResult admitted as the bearer subject with scheme bearer
   */
  test("a present bearer decides", async () => {
    const sessions = memorySessions();
    const bound = await bootSite({
      routes: me,
      http: { auth: anyOf(BEARER, sessions.auth) },
    });
    t = bound.ctx;
    const res = await fetch(bound.url("/me"), {
      headers: {
        authorization: `Bearer ${token("agent")}`,
        ...SAME_ORIGIN,
        ...cookie(sessions.mint("person")),
      },
    });
    expect(await res.json()).toEqual({ subject: "agent", scheme: "bearer" });
  });

  /**
   * @case A rejected credential never falls through
   * @preconditions anyOf(jwt, session); an invalid bearer beside a live cookie
   * @expectedResult 401 invalid_token, not an admission on the cookie
   */
  test("a rejected bearer does not fall through to the cookie", async () => {
    const sessions = memorySessions();
    const bound = await bootSite({
      routes: me,
      http: { auth: anyOf(BEARER, sessions.auth) },
    });
    t = bound.ctx;
    const res = await fetch(bound.url("/me"), {
      headers: {
        authorization: "Bearer not-a-token",
        ...SAME_ORIGIN,
        ...cookie(sessions.mint("person")),
      },
    });
    expect(res.status).toBe(401);
    expect((await res.json()).reason).toBe("invalid_token");
  });

  /**
   * @case A cookie alone admits through the session member
   * @preconditions anyOf(jwt, session); a live cookie and no Authorization header
   * @expectedResult admitted with scheme session
   */
  test("a cookie alone admits", async () => {
    const sessions = memorySessions();
    const bound = await bootSite({
      routes: me,
      http: { auth: anyOf(BEARER, sessions.auth) },
    });
    t = bound.ctx;
    const res = await fetch(bound.url("/me"), {
      headers: { ...SAME_ORIGIN, ...cookie(sessions.mint("person")) },
    });
    expect(await res.json()).toEqual({ subject: "person", scheme: "session" });
  });

  /**
   * @case Nothing presented answers the bearer challenge
   * @preconditions anyOf(apiKey, jwt, session); no credential on a fetch
   * @expectedResult 401 missing_header with a Bearer WWW-Authenticate, so agents still discover the issuer
   */
  test("nothing present answers the bearer challenge", async () => {
    const sessions = memorySessions();
    const bound = await bootSite({
      routes: me,
      http: {
        auth: anyOf(apiKey({ keys: ["k1"] }), BEARER, sessions.auth),
      },
    });
    t = bound.ctx;
    const res = await fetch(bound.url("/me"), { headers: SAME_ORIGIN });
    expect(res.status).toBe(401);
    expect((await res.json()).reason).toBe("missing_header");
    expect(res.headers.get("www-authenticate")).toContain("Bearer");
    const keyed = await fetch(bound.url("/me"), {
      headers: { "x-api-key": "k1" },
    });
    expect(keyed.status).toBe(200);
  });

  /**
   * @case Construction refusals
   * @preconditions one member; a nested anyOf; two sessions; a session not last; two validators; an apiKey reading Authorization beside a validator
   * @expectedResult each throws RC5003
   */
  test("refuses malformed combinations", () => {
    const a = memorySessions().auth;
    const b = memorySessions().auth;
    const cases: Array<() => unknown> = [
      () => anyOf(BEARER),
      () => anyOf(anyOf(BEARER, a) as never, apiKey({ keys: ["k"] })),
      () => anyOf(BEARER, a, b),
      () => anyOf(a, BEARER),
      () => anyOf(BEARER, BEARER),
      () => anyOf(BEARER, apiKey({ keys: ["k"], name: "Authorization" })),
    ];
    for (const build of cases) {
      expect(build).toThrow(expect.objectContaining({ rc: "RC5003" }));
    }
  });

  /**
   * @case A hand-built anyOf object gets the same checks
   * @preconditions http.auth is { kind: "anyOf", members: [session, jwt] } written without anyOf()
   * @expectedResult starting the context fails with RC5003, so the session cannot sit ahead of the bearer
   */
  test("refuses a hand-built anyOf with the session first", async () => {
    const sessions = memorySessions();
    const raw = { kind: "anyOf", members: [sessions.auth, BEARER] } as never;
    const boot = bootSite({ routes: me, http: { auth: raw } });
    await expect(boot).rejects.toThrow(/session\(\) member must come last/);
  });
});
