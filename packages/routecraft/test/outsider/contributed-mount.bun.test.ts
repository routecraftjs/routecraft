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
    if (plugins.length === 0) plugins.push(acmePortal());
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
          http: { mounts: {} },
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
});
