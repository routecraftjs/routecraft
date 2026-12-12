import { afterEach, describe, expect, test } from "bun:test";
import {
  craft,
  definePlugin,
  http,
  HTTP,
  jwt,
  noop,
  type EventDetailsMap,
  type TokenVerifyContext,
  type ValidatorAuthOptions,
} from "@routecraft/routecraft";
import { testContext, type TestContext } from "@routecraft/testing";

const ISSUER = "https://gateway.example/oauth";
const ORIGIN = "https://gateway.example";
const SECRET = "outsider-authorization-server-secret";

/** Sign an HS256 JWT with Web Crypto, the way a plugin minting its own tokens would. */
async function sign(
  claims: Record<string, unknown>,
  typ = "at+jwt",
): Promise<string> {
  const encode = (value: unknown): string =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const input = `${encode({ alg: "HS256", typ })}.${encode({
    iss: ISSUER,
    sub: "person-1",
    exp: Math.floor(Date.now() / 1000) + 300,
    ...claims,
  })}`;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(input),
  );
  return `${input}.${Buffer.from(signature).toString("base64url")}`;
}

/**
 * The verifier an authorization-server plugin hands the server: its own
 * tokens, checked in process, bound to the resource each request addressed.
 */
const signedHere = jwt({
  secret: SECRET,
  issuer: ISSUER,
  audience: "resource",
  typ: "at+jwt",
});
const gatewayAuth: ValidatorAuthOptions = {
  validator: (token: string, context?: TokenVerifyContext) =>
    signedHere.validator(token, context),
  issuer: ISSUER,
};

/** A third-party authorization server: public routes on mounts it offers itself. */
const authorizationServer = definePlugin({
  id: "acme.authorization-server",
  requires: [HTTP],
  bind(c) {
    const mounts = c.require(HTTP);
    mounts.addMount("oauth", { path: "/oauth", auth: false }, c.id);
    mounts.addMount(
      "oauth-metadata",
      { path: "/.well-known/oauth-authorization-server", auth: false },
      c.id,
    );
    c.routes.register(
      craft()
        .id("token")
        .from(http({ mount: "oauth", path: "/token", method: "POST" }))
        .transform(() => ({ access_token: "issued" }))
        .build()[0]!,
      craft()
        .id("authorization-server-metadata")
        .from(http({ mount: "oauth-metadata", path: "/", method: "GET" }))
        .transform(() => ({ issuer: ISSUER }))
        .build()[0]!,
    );
  },
});

describe("outsider: an authorization-server plugin on the public contracts", () => {
  let t: TestContext | undefined;
  let base = "";
  const rejections: EventDetailsMap["auth:rejected"][] = [];

  afterEach(async () => {
    await t?.stop();
    t = undefined;
    rejections.length = 0;
  });

  async function boot(): Promise<void> {
    let port = 0;
    t = await testContext()
      .on("server:listening", ({ details }) => {
        port = details.port;
      })
      .on("auth:rejected", ({ details }) => {
        rejections.push(details);
      })
      .with({
        servers: {
          default: {
            host: "127.0.0.1",
            port: 0,
            resource: ORIGIN,
            auth: gatewayAuth,
          },
        },
        http: {
          mounts: {
            a: { path: "/a" },
            b: { path: "/b" },
          },
        },
        plugins: [authorizationServer],
      })
      .routes([
        craft()
          .id("a")
          .from(http({ mount: "a", path: "/ping" }))
          .transform(() => "a")
          .to(noop()),
        craft()
          .id("b")
          .from(http({ mount: "b", path: "/ping" }))
          .transform(() => "b")
          .to(noop()),
      ])
      .build();
    await t.startAndWaitReady();
    base = `http://127.0.0.1:${String(port)}`;
  }

  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

  /**
   * @case A token issued for one mount is refused on a sibling mount of the same server
   * @preconditions Server validator binds aud to the addressed resource; mounts /a and /b inherit it; servers.default.resource is the public origin
   * @expectedResult A token with aud https://gateway.example/a answers 200 at /a and 401 at /b, the refusal naming the aud claim
   */
  test("binds each token to the mount it was issued for", async () => {
    await boot();
    const token = await sign({ aud: `${ORIGIN}/a` });

    const atA = await fetch(`${base}/a/ping`, { headers: bearer(token) });
    expect(atA.status).toBe(200);

    const atB = await fetch(`${base}/b/ping`, { headers: bearer(token) });
    expect(atB.status).toBe(401);
    expect(rejections).toEqual([
      expect.objectContaining({
        reason: "invalid_token",
        source: "http:b",
        claim: "aud",
      }),
    ]);
  });

  /**
   * @case An ID token is replayed where an access token is due
   * @preconditions Validator expects typ at+jwt; the token is otherwise valid for /a but carries typ JWT
   * @expectedResult 401, with auth:rejected naming the typ claim
   */
  test("refuses a token of the wrong type", async () => {
    await boot();
    const idToken = await sign({ aud: `${ORIGIN}/a` }, "JWT");

    const res = await fetch(`${base}/a/ping`, { headers: bearer(idToken) });
    expect(res.status).toBe(401);
    expect(rejections).toEqual([
      expect.objectContaining({ claim: "typ", source: "http:a" }),
    ]);
  });

  /**
   * @case The plugin's own mounts are public while the walled mounts beside them still demand a token
   * @preconditions The plugin offered /oauth and /.well-known/oauth-authorization-server with auth false; no credential presented
   * @expectedResult The plugin's routes answer 200; /a answers 401 with a resource_metadata hint naming the configured origin and the mount's path
   */
  test("serves the plugin's public routes beside the walled mounts", async () => {
    await boot();

    const tokenRoute = await fetch(`${base}/oauth/token`, { method: "POST" });
    expect(tokenRoute.status).toBe(200);
    const metadata = await fetch(
      `${base}/.well-known/oauth-authorization-server`,
    );
    expect(metadata.status).toBe(200);
    expect(await metadata.json()).toEqual({ issuer: ISSUER });

    const walled = await fetch(`${base}/a/ping`);
    expect(walled.status).toBe(401);
    expect(walled.headers.get("www-authenticate")).toContain(
      `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/a"`,
    );
  });

  /**
   * @case The protected-resource document is asked for under a forged Host
   * @preconditions servers.default.resource is https://gateway.example; the request carries Host evil.example
   * @expectedResult The document names the configured resource and the plugin's issuer, never the forged host
   */
  test("advertises the plugin's issuer for the configured resource", async () => {
    await boot();

    const res = await fetch(`${base}/.well-known/oauth-protected-resource/a`, {
      headers: { host: "evil.example" },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      resource: `${ORIGIN}/a`,
      authorization_servers: [ISSUER],
      bearer_methods_supported: ["header"],
    });
  });
});
