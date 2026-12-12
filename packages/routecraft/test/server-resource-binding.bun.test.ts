import { afterEach, describe, expect, test } from "bun:test";
import { signHs256, testContext, type TestContext } from "@routecraft/testing";
import {
  craft,
  definePlugin,
  http,
  jwt,
  noop,
  rcCodeOf,
  requireWebIngress,
  WEB_INGRESS,
  type EventDetailsMap,
  type Plugin,
} from "../src/index.ts";

const ISSUER = "https://issuer.test";
const SECRET = "server-resource-binding-secret";

const bound = jwt({
  secret: SECRET,
  issuer: ISSUER,
  audience: "resource",
});

/** A token for the resource `aud` names. */
function tokenFor(aud: string): string {
  return signHs256({ secret: SECRET, claims: { iss: ISSUER, aud } });
}

describe("server resource binding", () => {
  let t: TestContext | undefined;
  const previousNodeEnv = process.env["NODE_ENV"];

  afterEach(async () => {
    await t?.stop().catch(() => undefined);
    t = undefined;
    if (previousNodeEnv === undefined) delete process.env["NODE_ENV"];
    else process.env["NODE_ENV"] = previousNodeEnv;
  });

  /** Boot one walled mount at /a; resolves the base URL and the rejections. */
  async function boot(plugins: readonly Plugin[] = []): Promise<{
    base: string;
    rejections: EventDetailsMap["auth:rejected"][];
  }> {
    let port = 0;
    const rejections: EventDetailsMap["auth:rejected"][] = [];
    t = await testContext()
      .on("server:listening", ({ details }) => {
        port = details.port;
      })
      .on("auth:rejected", ({ details }) => {
        rejections.push(details);
      })
      .with({
        servers: { default: { host: "127.0.0.1", port: 0, auth: bound } },
        http: { mounts: { a: { path: "/a" } } },
        plugins,
      })
      .routes([
        craft()
          .id("a")
          .from(http({ mount: "a", path: "/ping" }))
          .transform(() => "a")
          .to(noop()),
      ])
      .build();
    await t.startAndWaitReady();
    return { base: `http://127.0.0.1:${String(port)}`, rejections };
  }

  /**
   * @case A resource-bound token outside development on a server with no configured resource
   * @preconditions NODE_ENV=production; servers.default.resource unset; the token's aud names the origin the caller's Host header gives
   * @expectedResult 401 with claim aud: an origin the caller chose is never handed to the verifier
   */
  test("never binds to a Host-derived origin outside development", async () => {
    process.env["NODE_ENV"] = "production";
    const { base, rejections } = await boot();
    const res = await fetch(`${base}/a/ping`, {
      headers: { authorization: `Bearer ${tokenFor(`${base}/a`)}` },
    });
    expect(res.status).toBe(401);
    expect(rejections).toEqual([
      expect.objectContaining({ claim: "aud", source: "http:a" }),
    ]);
  });

  /**
   * @case The same token in development
   * @preconditions NODE_ENV=test; servers.default.resource unset; the token's aud names the request origin
   * @expectedResult 200: development keeps the request origin so a local setup needs no resource
   */
  test("binds to the request origin in development", async () => {
    process.env["NODE_ENV"] = "test";
    const { base } = await boot();
    const res = await fetch(`${base}/a/ping`, {
      headers: { authorization: `Bearer ${tokenFor(`${base}/a`)}` },
    });
    expect(res.status).toBe(200);
  });

  /**
   * @case Discovery for the mount resource and for a path below it
   * @preconditions Http mount /a, which is one resource; NODE_ENV=test
   * @expectedResult The document for /a names the mount resource; a nested document for /a/ping is not served, since no token is ever bound to that resource
   */
  test("serves one metadata document per mount resource", async () => {
    process.env["NODE_ENV"] = "test";
    const { base } = await boot();
    const own = await fetch(`${base}/.well-known/oauth-protected-resource/a`);
    expect(own.status).toBe(200);
    expect(((await own.json()) as { resource: string }).resource).toBe(
      `${base}/a`,
    );
    const nested = await fetch(
      `${base}/.well-known/oauth-protected-resource/a/ping`,
    );
    expect(nested.status).toBe(404);
  });

  /**
   * @case A mount resolves one request for two different resources
   * @preconditions A custom WEB_INGRESS mount calls authenticate() for /x and then for /y on the same request
   * @expectedResult The second call throws, so a verdict bound to /x is never reused for /y
   */
  test("refuses to reuse a verdict for another resource", async () => {
    let second: unknown;
    const twice = definePlugin({
      id: "test.twice",
      requires: [WEB_INGRESS],
      bind(c) {
        const ingress = requireWebIngress(c.require(WEB_INGRESS), "default");
        c.onDispose(
          ingress.mountHttp({
            id: "twice",
            claims: () => [{ kind: "exact", path: "/twice", methods: ["GET"] }],
            handler: async (_request, context) => {
              await context.authenticate({ resource: "http://rs.test/x" });
              try {
                await context.authenticate({ resource: "http://rs.test/y" });
              } catch (error) {
                second = error;
              }
              return new Response(null, { status: 204 });
            },
          }),
        );
      },
    });
    const { base } = await boot([twice]);
    const res = await fetch(`${base}/twice`);
    expect(res.status).toBe(204);
    expect(String((second as Error).message)).toContain("http://rs.test/y");
  });

  /**
   * @case A custom mount declares a resourcePath its claims do not cover
   * @preconditions A WEB_INGRESS mount claims /mine but declares resourcePath /elsewhere
   * @expectedResult Start fails with RC5003: its hint would name metadata no mount of its own answers
   */
  test("refuses a resourcePath outside the mount's claims", async () => {
    const stray = definePlugin({
      id: "test.stray",
      requires: [WEB_INGRESS],
      bind(c) {
        const ingress = requireWebIngress(c.require(WEB_INGRESS), "default");
        c.onDispose(
          ingress.mountHttp({
            id: "stray",
            resourcePath: "/elsewhere",
            claims: () => [{ kind: "prefix", path: "/mine" }],
            handler: () => new Response(null, { status: 204 }),
          }),
        );
      },
    });
    let thrown: unknown;
    try {
      await boot([stray]);
    } catch (error) {
      thrown = error;
    }
    expect(rcCodeOf(thrown)).toBe("RC5003");
    expect(String((thrown as Error).message)).toContain("/elsewhere");
  });
});
