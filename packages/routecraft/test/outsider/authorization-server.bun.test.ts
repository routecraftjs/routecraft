import { afterEach, describe, expect, test } from "bun:test";
import {
  bearerChallenge,
  craft,
  definePlugin,
  http,
  jwt,
  noop,
  requireWebIngress,
  WEB_INGRESS,
  type ValidatorAuthOptions,
} from "@routecraft/routecraft";
import { bootServer, signHs256, type TestContext } from "@routecraft/testing";

const ISSUER = "https://gateway.example/oauth";
const AUDIENCE = "https://gateway.example";
const SECRET = "outsider-authorization-server-secret";

/** A token from this authorization server. */
function sign(): string {
  return signHs256({
    secret: SECRET,
    claims: { iss: ISSUER, sub: "person-1", aud: AUDIENCE },
  });
}

/**
 * The verifier an authorization-server plugin hands the server: its own
 * tokens, checked in process by a custom validator that declares the issuer
 * it stands for.
 */
const signedHere = jwt({ secret: SECRET, issuer: ISSUER, audience: AUDIENCE });
const gatewayAuth: ValidatorAuthOptions = {
  validator: (token: string) => signedHere.validator(token),
  issuer: ISSUER,
};

/** A third-party authorization server: its public routes on raw ingress mounts. */
const authorizationServer = definePlugin({
  id: "acme.authorization-server",
  requires: [WEB_INGRESS],
  bind(c) {
    const ingress = requireWebIngress(c.require(WEB_INGRESS), "default");
    c.onDispose(
      ingress.mountHttp({
        id: "oauth",
        auth: false,
        claims: () => [
          { kind: "prefix", path: "/oauth" },
          {
            kind: "exact",
            path: "/.well-known/oauth-authorization-server",
            methods: ["GET"],
          },
        ],
        handler: (request, { resourceUrl }) => {
          const { pathname } = new URL(request.url);
          if (pathname === "/oauth/userinfo") {
            return new Response(null, {
              status: 401,
              headers: { "www-authenticate": bearerChallenge({ resourceUrl }) },
            });
          }
          if (pathname === "/.well-known/oauth-authorization-server") {
            return Response.json({ issuer: ISSUER });
          }
          return Response.json({ access_token: "issued" });
        },
      }),
    );
  },
});

describe("outsider: an authorization-server plugin on the public contracts", () => {
  let t: TestContext | undefined;
  let base = "";

  afterEach(async () => {
    await t?.stop();
    t = undefined;
  });

  async function boot(publicOrigin?: string): Promise<void> {
    const booted = await bootServer((builder) =>
      builder
        .with({
          servers: {
            default: {
              host: "127.0.0.1",
              port: 0,
              auth: gatewayAuth,
              ...(publicOrigin === undefined ? {} : { publicOrigin }),
            },
          },
          http: { mounts: { a: { path: "/a" } } },
          plugins: [authorizationServer],
        })
        .routes([
          craft()
            .id("a")
            .from(http({ mount: "a", path: "/ping" }))
            .transform(() => "a")
            .to(noop()),
        ]),
    );
    t = booted.ctx;
    base = `http://127.0.0.1:${String(booted.port)}`;
  }

  /**
   * @case The plugin's own mount is public while the walled mount beside it still demands a token
   * @preconditions The plugin mounted /oauth and /.well-known/oauth-authorization-server with auth false; no credential presented
   * @expectedResult The plugin's routes answer 200; /a answers 401 with a resource_metadata hint
   */
  test("serves the plugin's public routes beside the walled mount", async () => {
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
      `resource_metadata="${base}/.well-known/oauth-protected-resource/a/ping"`,
    );
  });

  /**
   * @case The plugin's own mount refuses a caller behind a proxy
   * @preconditions The server declares a publicOrigin; the mount builds its 401 from its context's resourceUrl
   * @expectedResult The hint names the declared origin
   */
  test("a refusal of the plugin's own names the public origin", async () => {
    await boot("https://gateway.example");

    const refused = await fetch(`${base}/oauth/userinfo`);
    expect(refused.status).toBe(401);
    expect(refused.headers.get("www-authenticate")).toContain(
      'resource_metadata="https://gateway.example/.well-known/oauth-protected-resource/oauth/userinfo"',
    );
  });

  /**
   * @case A token the plugin issued is presented on the walled mount
   * @preconditions The custom validator accepts the plugin's own tokens
   * @expectedResult 200
   */
  test("admits the plugin's own tokens", async () => {
    await boot();

    const res = await fetch(`${base}/a/ping`, {
      headers: { authorization: `Bearer ${sign()}` },
    });
    expect(res.status).toBe(200);
  });

  /**
   * @case The protected-resource document for the walled mount is fetched
   * @preconditions The server-level auth is a custom validator declaring the plugin's issuer
   * @expectedResult The document advertises that issuer as its authorization server, so a refused client can find where to sign in
   */
  test("advertises the custom validator's declared issuer", async () => {
    await boot();

    const res = await fetch(`${base}/.well-known/oauth-protected-resource/a`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      resource: `${base}/a`,
      authorization_servers: [ISSUER],
      bearer_methods_supported: ["header"],
    });
  });
});
