import { afterEach, describe, expect, test } from "bun:test";
import { signHs256, testContext, type TestContext } from "@routecraft/testing";
import { craft, http, jwt, noop, rcCodeOf } from "../src/index.ts";

const ISSUER = "https://issuer.test";
const SECRET = "server-resource-secret";
const ORIGIN = "https://api.example.com";

const auth = jwt({ secret: SECRET, issuer: ISSUER, audience: "api" });

/** Build a context with one server and expect it to refuse its definition. */
async function refusal(resource: string): Promise<unknown> {
  try {
    await testContext()
      .with({ servers: { default: { port: 0, resource } }, http: {} })
      .build();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe("servers.<name>.resource", () => {
  let t: TestContext | undefined;
  const previousNodeEnv = process.env["NODE_ENV"];

  afterEach(async () => {
    await t?.stop().catch(() => undefined);
    t = undefined;
    if (previousNodeEnv === undefined) delete process.env["NODE_ENV"];
    else process.env["NODE_ENV"] = previousNodeEnv;
  });

  /** Boot one walled mount at /a; resolves the base URL. */
  async function boot(resource?: string): Promise<string> {
    let port = 0;
    t = await testContext()
      .on("server:listening", ({ details }) => {
        port = details.port;
      })
      .with({
        servers: {
          default: {
            host: "127.0.0.1",
            port: 0,
            auth,
            ...(resource !== undefined ? { resource } : {}),
          },
        },
        http: { mounts: { a: { path: "/a" } } },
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
    return `http://127.0.0.1:${String(port)}`;
  }

  /**
   * @case A request reaches the server under its internal address while a public origin is configured
   * @preconditions servers.default.resource is https://api.example.com; the request has no token, then a token from another issuer
   * @expectedResult Both 401 hints name the configured origin, not the internal one, so a client behind a TLS proxy follows an HTTPS link
   */
  test("hints at the configured origin behind a proxy", async () => {
    const base = await boot(ORIGIN);
    const hint = `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/a/ping"`;

    const missing = await fetch(`${base}/a/ping`);
    expect(missing.status).toBe(401);
    expect(missing.headers.get("www-authenticate")).toContain(hint);

    const foreign = signHs256({
      secret: SECRET,
      claims: { iss: "https://other.test", aud: "api" },
    });
    const refused = await fetch(`${base}/a/ping`, {
      headers: { authorization: `Bearer ${foreign}` },
    });
    expect(refused.status).toBe(401);
    expect(refused.headers.get("www-authenticate")).toContain(hint);
  });

  /**
   * @case The protected-resource document is fetched with a configured origin
   * @preconditions servers.default.resource is https://api.example.com
   * @expectedResult The document's resource is the configured origin joined with the path, and names the validator's issuer
   */
  test("names the configured origin in the metadata document", async () => {
    const base = await boot(ORIGIN);

    const res = await fetch(`${base}/.well-known/oauth-protected-resource/a`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      resource: `${ORIGIN}/a`,
      authorization_servers: [ISSUER],
      bearer_methods_supported: ["header"],
    });
  });

  /**
   * @case No public origin is configured
   * @preconditions servers.default has no resource
   * @expectedResult The hint and the document fall back to the request's own origin
   */
  test("falls back to the request origin when unset", async () => {
    const base = await boot();

    const res = await fetch(`${base}/a/ping`);
    expect(res.headers.get("www-authenticate")).toContain(
      `resource_metadata="${base}/.well-known/oauth-protected-resource/a/ping"`,
    );
    const doc = await fetch(`${base}/.well-known/oauth-protected-resource/a`);
    expect(((await doc.json()) as { resource: string }).resource).toBe(
      `${base}/a`,
    );
  });

  /**
   * @case A resource that is not an absolute URL is configured
   * @preconditions servers.default.resource is api.example.com
   * @expectedResult Build fails with RC5003
   */
  test("refuses a resource that is not a URL", async () => {
    expect(rcCodeOf(await refusal("api.example.com"))).toBe("RC5003");
  });

  /**
   * @case A resource carrying credentials is configured
   * @preconditions servers.default.resource is https://user:pass@api.example.com
   * @expectedResult Build fails with RC5003: credentials would be dropped from the advertised origin
   */
  test("refuses a resource with credentials", async () => {
    expect(rcCodeOf(await refusal("https://user:pass@api.example.com"))).toBe(
      "RC5003",
    );
  });

  /**
   * @case A resource carrying a path is configured
   * @preconditions servers.default.resource is https://api.example.com/base
   * @expectedResult Build fails with RC5003: the resource is an origin and request paths are joined onto it
   */
  test("refuses a resource with a path", async () => {
    expect(rcCodeOf(await refusal("https://api.example.com/base"))).toBe(
      "RC5003",
    );
  });

  /**
   * @case A plain-HTTP resource is configured outside development
   * @preconditions NODE_ENV production; servers.default.resource is http://api.example.com
   * @expectedResult Build fails with RC5003 asking for HTTPS
   */
  test("requires HTTPS outside development", async () => {
    process.env["NODE_ENV"] = "production";
    const thrown = await refusal("http://api.example.com");
    expect(rcCodeOf(thrown)).toBe("RC5003");
    expect(String((thrown as Error).message)).toContain("HTTPS");
  });
});
