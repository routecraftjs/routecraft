import { afterEach, describe, expect, test } from "bun:test";
import {
  bootServer,
  signHs256,
  testContext,
  type TestContext,
} from "@routecraft/testing";
import {
  craft,
  createOpsHttpClient,
  direct,
  http,
  jwt,
  noop,
  opsPlugin,
  type ProtectedResourceMetadata,
} from "../src/index.ts";
import { HttpMountRegistry } from "../src/plugins/server/registry.ts";
import { serversPlugin } from "../src/plugins/server/plugin.ts";
import { ingressHostOf } from "./helpers/authority.ts";

const SECRET = "public-origin-test-secret-please-change-me";
const ISSUER = "https://idp.test";
const ORIGIN = "https://app.example";
const WELL_KNOWN = "/.well-known/oauth-protected-resource";
/** What a proxy that terminates TLS and rewrites Host may send, and what a caller may forge. */
const FOREIGN = {
  host: "evil.example",
  "x-forwarded-proto": "https",
  "x-forwarded-host": "evil.example",
};

/** The metadata URL a refusal points its caller at. */
function hintOf(response: Response): string | undefined {
  return /resource_metadata="([^"]+)"/.exec(
    response.headers.get("www-authenticate") ?? "",
  )?.[1];
}

/**
 * `servers.<name>.publicOrigin`: the address a listener behind a proxy tells
 * OAuth clients to use, on every surface that names one.
 */
describe("publicOrigin", () => {
  let t: TestContext | undefined;
  afterEach(async () => {
    await t?.stop();
    t = undefined;
  });

  async function boot(publicOrigin?: string): Promise<string> {
    const booted = await bootServer((builder) =>
      builder
        .routes([
          craft()
            .id("orders")
            .from(http({ path: "/orders", method: "GET" }))
            .to(noop()),
          craft()
            .id("scoped")
            .authorize({ scopes: ["orders:write"] })
            .from(http({ path: "/scoped", method: "GET" }))
            .to(noop()),
          craft().id("dispatchable").from(direct()).to(noop()),
        ])
        .with({
          servers: {
            default: {
              port: 0,
              host: "127.0.0.1",
              auth: jwt({
                secret: SECRET,
                issuer: ISSUER,
                audience: "https://api.test",
              }),
              ...(publicOrigin !== undefined ? { publicOrigin } : {}),
            },
          },
          http: { builtins: { openapi: { requireAuth: true } } },
          plugins: [opsPlugin({ tiers: { dispatch: "ops:dispatch" } })],
        }),
    );
    t = booted.ctx;
    return `http://127.0.0.1:${String(booted.port)}`;
  }

  const token = () =>
    signHs256({ secret: SECRET, claims: { scope: "something-else" } });
  const refusals = () =>
    [
      ["missing credential", "GET", "/orders", undefined, 401],
      ["query left out", "GET", "/orders?api_key=secret", undefined, 401],
      ["rejected credential", "GET", "/orders", "nonsense", 401],
      ["route scope refusal", "GET", "/scoped", token(), 403],
      ["gated built-in", "GET", "/openapi.json", undefined, 401],
      ["ops missing credential", "POST", DISPATCH, undefined, 401],
      ["ops scope refusal", "POST", DISPATCH, token(), 403],
    ] as const;
  const DISPATCH = "/ops/routes/dispatchable/exchanges";

  /**
   * @case Every refusal names the declared origin, whatever the request claims
   * @preconditions publicOrigin set; one request per refusal path of the http and ops mounts, each over plain http with a foreign Host and forged forwarding headers
   * @expectedResult Each challenge hints at the metadata path on the declared origin, without the query
   */
  test("challenges on every surface name the declared origin", async () => {
    const base = await boot(ORIGIN);
    for (const [name, method, path, bearer, status] of refusals()) {
      const response = await fetch(`${base}${path}`, {
        method,
        headers: {
          ...FOREIGN,
          ...(bearer !== undefined
            ? { authorization: `Bearer ${bearer}` }
            : {}),
        },
      });
      expect([name, response.status]).toEqual([name, status]);
      expect([name, hintOf(response)]).toEqual([
        name,
        `${ORIGIN}${WELL_KNOWN}${path.split("?")[0]}`,
      ]);
    }
  });

  /**
   * @case Metadata documents identify the resource by the declared origin
   * @preconditions publicOrigin set; the root document and two suffixed ones requested with a foreign Host
   * @expectedResult Each resource is the declared origin plus the mirrored path
   */
  test("documents name the declared origin", async () => {
    const base = await boot(ORIGIN);
    for (const path of ["", "/orders", DISPATCH]) {
      const response = await fetch(`${base}${WELL_KNOWN}${path}`, {
        headers: FOREIGN,
      });
      const document = (await response.json()) as ProtectedResourceMetadata;
      expect(document.resource).toBe(`${ORIGIN}${path}`);
    }
  });

  /**
   * @case Without a declared origin, only the request's own address is named
   * @preconditions publicOrigin unset; the same refusal paths, with forged forwarding headers and the listener's own Host
   * @expectedResult Every challenge and document names the http loopback address the caller used
   */
  test("an undeclared origin mirrors the request and ignores forwarding headers", async () => {
    const base = await boot();
    const forged = {
      "x-forwarded-proto": "https",
      "x-forwarded-host": "evil.example",
    };
    for (const [name, method, path, bearer] of refusals()) {
      const response = await fetch(`${base}${path}`, {
        method,
        headers: {
          ...forged,
          ...(bearer !== undefined
            ? { authorization: `Bearer ${bearer}` }
            : {}),
        },
      });
      expect([name, hintOf(response)]).toEqual([
        name,
        `${base}${WELL_KNOWN}${path.split("?")[0]}`,
      ]);
    }
    const document = await fetch(`${base}${WELL_KNOWN}/orders`, {
      headers: forged,
    });
    expect(
      ((await document.json()) as ProtectedResourceMetadata).resource,
    ).toBe(`${base}/orders`);
  });

  /**
   * @case A caller cannot replace the origin through the request path
   * @preconditions A mount reporting its resourceUrl; a request whose path starts with two slashes and a host
   * @expectedResult resourceUrl keeps the declared origin and carries the path as sent
   */
  test("a path shaped like an authority stays a path", async () => {
    const context = (await testContext().build()).ctx;
    const ingress = new HttpMountRegistry(
      "public",
      ingressHostOf(context),
      undefined,
      undefined,
      undefined,
      0,
      ORIGIN,
    );
    ingress.mountHttp({
      id: "echo",
      claims: () => [{ kind: "prefix", path: "/" }],
      handler: (_request, mount) => new Response(mount.resourceUrl),
    });
    ingress.validate();
    const response = await ingress.dispatch(
      new Request("http://local//evil.example/x?key=secret"),
    );
    expect(await response.text()).toBe(`${ORIGIN}//evil.example/x`);
  });

  /**
   * @case A listener that names http addresses behind an https proxy says so once
   * @preconditions A registry without publicOrigin and one with it; metadata requests without the forwarded scheme, then twice with it
   * @expectedResult One warning naming the option on the first, none on the second
   */
  test("warns once when a proxy serves https and no origin is declared", async () => {
    const context = (await testContext().build()).ctx;
    const host = ingressHostOf(context);
    const warningsFor = async (publicOrigin?: string): Promise<unknown[]> => {
      const warnings: unknown[] = [];
      const logger = Object.create(host.logger) as typeof host.logger;
      logger.warn = ((bindings: unknown, message: string) => {
        warnings.push([bindings, message]);
      }) as typeof host.logger.warn;
      const ingress = new HttpMountRegistry(
        "public",
        { ...host, logger },
        undefined,
        undefined,
        undefined,
        0,
        publicOrigin,
      );
      ingress.validate();
      const ask = (headers: Record<string, string>) =>
        ingress.dispatch(
          new Request(`http://app.example${WELL_KNOWN}`, { headers }),
        );
      await ask({});
      expect(warnings).toEqual([]);
      await ask({ "x-forwarded-proto": "https" });
      await ask({ "x-forwarded-proto": "https" });
      return warnings;
    };

    expect(await warningsFor()).toEqual([
      [{ server: "public" }, expect.stringContaining("Set publicOrigin")],
    ]);
    expect(await warningsFor(ORIGIN)).toEqual([]);
  });

  /**
   * @case Only an exact origin that clients can use safely is accepted
   * @preconditions Malformed values, an http origin, and valid ones, with NODE_ENV production and development
   * @expectedResult Malformed values are refused with RC5003; http is refused in production unless the host is loopback
   */
  test("validates the value at construction", () => {
    const build = (publicOrigin: string) =>
      serversPlugin({ default: { port: 0, publicOrigin } });
    const before = process.env["NODE_ENV"];
    try {
      process.env["NODE_ENV"] = "production";
      for (const value of [
        "",
        "app.example",
        "https://app.example/",
        "https://app.example/base",
        "https://app.example?x=1",
        "https://user:pw@app.example",
        "ftp://app.example",
        "https://*.example.com",
      ]) {
        expect(() => build(value)).toThrow(
          expect.objectContaining({
            rc: "RC5003",
            message: expect.stringContaining(
              "servers.default.publicOrigin must be an http or https origin",
            ),
          }),
        );
      }
      expect(() => build("http://app.example")).toThrow(
        expect.objectContaining({
          rc: "RC5003",
          message: expect.stringContaining("is http"),
        }),
      );
      expect(() => build("https://app.example:8443")).not.toThrow();
      expect(() => build("http://127.0.0.1:8080")).not.toThrow();
      process.env["NODE_ENV"] = "development";
      expect(() => build("http://app.example")).not.toThrow();
    } finally {
      if (before === undefined) delete process.env["NODE_ENV"];
      else process.env["NODE_ENV"] = before;
    }
  });

  /**
   * @case The public hostname passes the protocol Host gate, and admits no browser origin
   * @preconditions A mount with request validation on a registry whose only public name is its publicOrigin
   * @expectedResult The public Host is served, a foreign one is refused, and a browser Origin equal to publicOrigin is refused
   */
  test("trusts its own hostname but no browser origin", async () => {
    const context = (await testContext().build()).ctx;
    const ingress = new HttpMountRegistry(
      "public",
      ingressHostOf(context),
      undefined,
      undefined,
      undefined,
      0,
      ORIGIN,
    );
    ingress.mountHttp({
      id: "protocol",
      requestValidation: {},
      claims: () => [{ kind: "exact", path: "/mcp" }],
      handler: () => new Response("ok"),
    });
    ingress.validate();
    const status = async (headers: Record<string, string>) =>
      (
        await ingress.dispatch(
          new Request("http://app.example/mcp", { headers }),
        )
      ).status;
    expect(await status({ host: "app.example" })).toBe(200);
    expect(await status({ host: "evil.example" })).toBe(403);
    expect(await status({ host: "app.example", origin: ORIGIN })).toBe(403);
  });

  /**
   * @case A caller on a port forward still learns who issues tokens
   * @preconditions publicOrigin names a host that does not resolve; the ops client calls the listener's loopback address
   * @expectedResult The refusal names the issuer, read from the address the caller typed
   */
  test("the ops client reads the document from the address it called", async () => {
    const base = await boot("https://unreachable.invalid");
    const outcome = await createOpsHttpClient({ url: base })
      .dispatch("dispatchable", {})
      .then(
        () => undefined,
        (error: unknown) => error as Error,
      );
    expect(outcome?.message).toContain(ISSUER);
  });
});
