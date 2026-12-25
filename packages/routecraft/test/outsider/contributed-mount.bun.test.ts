import { afterEach, describe, expect, test } from "bun:test";
import {
  craft,
  definePlugin,
  HTTP,
  http,
  type HttpMountContribution,
  type Plugin,
  type ValidatorAuthOptions,
} from "@routecraft/routecraft";
import { bootServer, type TestContext } from "@routecraft/testing";

/** Accepts the bearer token `letmein` as subject `ada`, refuses the rest. */
const serverAuth: ValidatorAuthOptions = {
  validator: (token: string) => {
    if (token !== "letmein") throw new Error("unknown token");
    return { kind: "custom", scheme: "bearer", subject: "ada" };
  },
};

/** A plugin that brings its own mount and serves routes on it. */
function acmePortal(mount: Partial<HttpMountContribution> = {}) {
  return definePlugin({
    id: "acme.portal",
    requires: [HTTP],
    bind(c) {
      c.require(HTTP).contribute({
        name: "portal",
        path: "/portal",
        identify: "optional",
        scopesSupported: ["portal:read"],
        ...mount,
      });
      c.routes.register(
        craft()
          .id("portal-ping")
          .visibility("public")
          .throttle({ rate: 1, per: "minute", mode: "reject" })
          .from(http({ mount: "portal", path: "/ping", method: "GET" }))
          .transform(() => ({ pong: true }))
          .build()[0]!,
        craft()
          .id("portal-me")
          .visibility("public")
          .authorize()
          .from(http({ mount: "portal", path: "/me", method: "GET" }))
          .transform((_body, ex) => ({
            subject: ex.auth.principal?.subject ?? null,
          }))
          .build()[0]!,
        craft()
          .id("portal-rest")
          .visibility("public")
          .from(http({ mount: "portal", path: "/files/*rest", method: "GET" }))
          .transform(() => ({ from: "rest" }))
          .build()[0]!,
        craft()
          .id("portal-who")
          .visibility("public")
          .from(http({ mount: "portal", path: "/who", method: "GET" }))
          .transform((_body, ex) => ({
            subject: ex.auth.principal?.subject ?? null,
          }))
          .build()[0]!,
      );
    },
  });
}

describe("outsider: a plugin contributes its own http mount", () => {
  let t: TestContext | undefined;
  let base = "";
  let started = new Set<string>();

  afterEach(async () => {
    await t?.stop();
    t = undefined;
  });

  async function boot(...plugins: Plugin[]): Promise<void> {
    await bootWith({}, plugins.length === 0 ? [acmePortal()] : plugins);
  }

  async function bootWith(
    http: { maxBodySize?: number },
    plugins: Plugin[],
  ): Promise<void> {
    started = new Set<string>();
    const booted = await bootServer((builder) =>
      builder
        .on("route:exchange:started", ({ details }) => {
          started.add((details as { routeId: string }).routeId);
        })
        .with({
          servers: {
            default: {
              port: 0,
              host: "127.0.0.1",
              auth: serverAuth,
            },
          },
          http: { mounts: {}, ...http },
          plugins,
        })
        .routes([]),
    );
    t = booted.ctx;
    base = `http://127.0.0.1:${String(booted.port)}`;
  }

  /**
   * @case Routes on a contributed mount get the same chain as an application's
   * @preconditions `http: { mounts: {} }`, a server with a bearer validator, and a plugin contributing `/portal` with optional identity; a throttled route, an authorized route, a plain one and a `/files/*rest` route on it; a listener on exchange events
   * @expectedResult The throttle refuses the second call with 429 and a Retry-After; the authorized route answers 401 without a key and names the caller with one; the plain route answers anonymously without a key and names the caller with one; a rest route answers every path under its prefix and an unmatched path on the mount answers 404; every exchange is on the event stream telemetry records
   */
  test("throttle, authorize and exchange events apply on the mount", async () => {
    await boot();

    expect((await fetch(`${base}/portal/ping`)).status).toBe(200);
    const limited = await fetch(`${base}/portal/ping`);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await limited.json()).toEqual({
      error: "too many requests",
      code: "RC5013",
    });

    expect((await fetch(`${base}/portal/me`)).status).toBe(401);
    const me = await fetch(`${base}/portal/me`, {
      headers: { authorization: "Bearer letmein" },
    });
    expect(me.status).toBe(200);
    expect(await me.json()).toEqual({ subject: "ada" });

    const anonymous = await fetch(`${base}/portal/who`);
    expect(await anonymous.json()).toEqual({ subject: null });
    const badKey = await fetch(`${base}/portal/who`, {
      headers: { authorization: "Bearer wrong" },
    });
    expect(badKey.status).toBe(200);
    expect(await badKey.json()).toEqual({ subject: null });
    const named = await fetch(`${base}/portal/who`, {
      headers: { authorization: "Bearer letmein" },
    });
    expect(await named.json()).toEqual({ subject: "ada" });

    const deep = await fetch(`${base}/portal/files/a/b`);
    expect(deep.status).toBe(200);
    expect(await deep.json()).toEqual({ from: "rest" });
    expect((await fetch(`${base}/portal/elsewhere`)).status).toBe(404);

    expect((await fetch(`${base}/ping`)).status).toBe(404);

    expect(started).toEqual(
      new Set(["portal-ping", "portal-me", "portal-who", "portal-rest"]),
    );
  });

  /**
   * @case The mount advertises its scopes in its protected-resource metadata
   * @preconditions The instance above
   * @expectedResult The RFC 9728 document for `/portal` lists `portal:read`
   */
  test("the mount's metadata lists its scopes", async () => {
    await boot();
    const res = await fetch(
      `${base}/.well-known/oauth-protected-resource/portal`,
    );
    expect(res.status).toBe(200);
    const doc = (await res.json()) as { scopes_supported?: string[] };
    expect(doc.scopes_supported).toContain("portal:read");
  });

  /**
   * @case A contribution that clashes with an existing mount
   * @preconditions The plugin contributes a mount named like one already held, then one on a path already claimed
   * @expectedResult Both fail the boot with RC5003 naming the clash
   */
  test("a clashing contribution fails the boot", async () => {
    const twice = definePlugin({
      id: "acme.twice",
      requires: [HTTP],
      bind(c) {
        c.require(HTTP).contribute({ name: "portal", path: "/portal" });
        c.require(HTTP).contribute({ name: "portal", path: "/other" });
      },
    });
    await expect(boot(twice)).rejects.toThrow(/already exists/);
    t = undefined;

    const samePath = definePlugin({
      id: "acme.same-path",
      requires: [HTTP],
      bind(c) {
        c.require(HTTP).contribute({ name: "one", path: "/portal" });
        c.require(HTTP).contribute({ name: "two", path: "/portal/" });
      },
    });
    await expect(boot(samePath)).rejects.toThrow(/already claims path/);
    t = undefined;
  });

  /**
   * @case A contribution after the server validated its mounts
   * @preconditions Beside the portal, a plugin that contributes from its start hook
   * @expectedResult The start fails with RC5003 saying mounts register during bind
   */
  test("a late contribution is refused", async () => {
    const late = definePlugin({
      id: "acme.late",
      requires: [HTTP],
      start(c) {
        c.require(HTTP).contribute({ name: "late", path: "/late" });
      },
    });
    await expect(boot(acmePortal(), late)).rejects.toThrow(
      /registered after the server validated/,
    );
    t = undefined;
  });

  /**
   * @case A plugin contributes one mount for uploads beside its ordinary one
   * @preconditions `http` caps bodies at 1,000 bytes; `/portal` sets no cap, `/uploads` sets 5,000, and each has a POST route that answers the body's length; a third plugin contributes a cap of 0
   * @expectedResult 4,000 bytes are refused with 413 on `/portal` and read whole on `/uploads`, 6,000 are refused there too, and the cap of 0 fails the start with RC5003
   */
  test("a contributed mount sets its own body cap", async () => {
    const receiver = (name: string, maxBodySize?: number) =>
      definePlugin({
        id: `acme.${name}`,
        requires: [HTTP],
        bind(c) {
          c.require(HTTP).contribute({
            name,
            path: `/${name}`,
            auth: false,
            ...(maxBodySize === undefined ? {} : { maxBodySize }),
          });
          c.routes.register(
            craft()
              .id(`${name}-receive`)
              .visibility("public")
              .from(http({ mount: name, path: "/", method: "POST" }))
              .transform((body) => ({ bytes: (body as Uint8Array).length }))
              .build()[0]!,
          );
        },
      });
    const send = async (path: string, bytes: number) => {
      const response = await fetch(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: new Uint8Array(bytes),
      });
      return { status: response.status, body: await response.json() };
    };

    await bootWith({ maxBodySize: 1000 }, [
      receiver("portal"),
      receiver("uploads", 5000),
    ]);
    expect((await send("/portal", 4000)).status).toBe(413);
    const taken = await send("/uploads", 4000);
    expect(taken.body).toEqual({ bytes: 4000 });
    expect((await send("/uploads", 6000)).status).toBe(413);

    await t?.stop();
    t = undefined;
    await expect(boot(receiver("uploads", 0))).rejects.toMatchObject({
      rc: "RC5003",
    });
  });
});
