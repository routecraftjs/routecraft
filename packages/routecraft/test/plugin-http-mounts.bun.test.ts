import { afterEach, describe, expect, test } from "bun:test";
import { testContext, type TestContext } from "@routecraft/testing";
import {
  craft,
  definePlugin,
  http,
  HTTP,
  rcCodeOf,
  type HttpMountOffer,
  type HttpPluginOptions,
  type Plugin,
} from "../src/index.ts";

/** Where the last offer landed, as the offering plugin saw it. */
let lastOffer: HttpMountOffer | undefined;

/**
 * A plugin that offers a public `/oauth` mount and serves one route on it,
 * registering nothing when the user declines the mount.
 */
const offering = definePlugin({
  id: "test.offering",
  requires: [HTTP],
  bind(c) {
    lastOffer = c
      .require(HTTP)
      .addMount("oauth", { path: "/oauth", auth: false }, c.id);
    if (lastOffer.outcome === "declined") return;
    c.routes.register(
      craft()
        .id("token")
        .from(http({ mount: "oauth", path: "/token", method: "POST" }))
        .transform(() => ({ ok: true }))
        .build()[0]!,
    );
  },
});

describe("plugin-offered http mounts", () => {
  let t: TestContext | undefined;

  afterEach(async () => {
    // A context whose start failed rethrows that failure from stop().
    await t?.stop().catch(() => undefined);
    t = undefined;
    lastOffer = undefined;
  });

  /** Boot with the offering plugin; resolves the listener's base URL. */
  async function boot(
    httpOptions: HttpPluginOptions,
    plugins: readonly Plugin[] = [offering],
  ): Promise<string> {
    let port = 0;
    t = await testContext()
      .on("server:listening", ({ details }) => {
        port = details.port;
      })
      .with({
        servers: { default: { host: "127.0.0.1", port: 0 } },
        http: httpOptions,
        plugins,
      })
      .build();
    await t.startAndWaitReady();
    return `http://127.0.0.1:${String(port)}`;
  }

  /**
   * @case A plugin offers a mount and the user's config says nothing about it
   * @preconditions http with only the default mount; the plugin offers /oauth
   * @expectedResult The offer is added at /oauth and the plugin's route answers on /oauth/token
   */
  test("serves routes on an offered mount", async () => {
    const base = await boot({});
    expect(lastOffer).toEqual({
      outcome: "added",
      server: "default",
      path: "/oauth",
    });
    const res = await fetch(`${base}/oauth/token`, { method: "POST" });
    expect(res.status).toBe(200);
  });

  /**
   * @case The user configures a mount under the name a plugin offers
   * @preconditions http.mounts.oauth at /signin; the plugin offers /oauth
   * @expectedResult The configured mount wins and the plugin learns its path: the route answers on /signin/token and /oauth/token is not served
   */
  test("lets a configured mount replace the offer", async () => {
    const base = await boot({
      mounts: {
        default: { path: "/" },
        oauth: { path: "/signin", auth: false },
      },
    });
    expect(lastOffer).toEqual({
      outcome: "replaced",
      server: "default",
      path: "/signin",
    });
    expect(
      (await fetch(`${base}/signin/token`, { method: "POST" })).status,
    ).toBe(200);
    expect(
      (await fetch(`${base}/oauth/token`, { method: "POST" })).status,
    ).toBe(404);
  });

  /**
   * @case The user declines an offered mount
   * @preconditions http.mounts.oauth is false; the plugin offers /oauth and registers a route on it
   * @expectedResult The plugin is told the offer was declined, registers nothing, the app starts and /oauth/token is not served
   */
  test("lets the user decline the offer", async () => {
    const base = await boot({
      mounts: { default: { path: "/" }, oauth: false },
    });
    expect(lastOffer).toEqual({ outcome: "declined" });
    expect(
      (await fetch(`${base}/oauth/token`, { method: "POST" })).status,
    ).toBe(404);
  });

  /**
   * @case The user declines a mount no plugin offers
   * @preconditions http.mounts.oauht is false (a typo); no plugin offers that name
   * @expectedResult Start fails with RC5003 naming the mount, rather than leaving the intended mount public
   */
  test("refuses a decline nothing matches", async () => {
    let thrown: unknown;
    try {
      await boot({ mounts: { default: { path: "/" }, oauht: false } }, []);
    } catch (error) {
      thrown = error;
    }
    expect(rcCodeOf(thrown)).toBe("RC5003");
    expect(String((thrown as Error).message)).toContain("oauht");
  });

  /**
   * @case A plugin offers the "/" catch-all
   * @preconditions A plugin calls addMount with path "/"
   * @expectedResult Build fails with RC5003: a plugin may not take every unclaimed path
   */
  test("refuses a catch-all offer", async () => {
    const greedy = definePlugin({
      id: "test.greedy",
      requires: [HTTP],
      bind(c) {
        c.require(HTTP).addMount("all", { path: "/", auth: false }, c.id);
      },
    });
    let thrown: unknown;
    try {
      await boot({ mounts: { api: { path: "/api" } } }, [greedy]);
    } catch (error) {
      thrown = error;
    }
    expect(rcCodeOf(thrown)).toBe("RC5003");
  });

  /**
   * @case Two plugins offer the same name and the user configured that name
   * @preconditions http.mounts.oauth is configured; the offering plugin and a second plugin both offer "oauth"
   * @expectedResult Start fails with RC5003 naming both plugins, rather than both landing routes on the configured mount
   */
  test("refuses a second offer of one name even when config replaces it", async () => {
    const rival = definePlugin({
      id: "test.rival",
      requires: [HTTP],
      bind(c) {
        c.require(HTTP).addMount("oauth", { path: "/rival" }, c.id);
      },
    });
    let thrown: unknown;
    try {
      await boot(
        { mounts: { default: { path: "/" }, oauth: { path: "/signin" } } },
        [offering, rival],
      );
    } catch (error) {
      thrown = error;
    }
    expect(rcCodeOf(thrown)).toBe("RC5003");
    expect(String((thrown as Error).message)).toContain("test.offering");
    expect(String((thrown as Error).message)).toContain("test.rival");
  });
});

describe("servers.<name>.resource", () => {
  /**
   * @case A resource carrying credentials is configured
   * @preconditions servers.default.resource is https://user:pass@api.example.com
   * @expectedResult Build fails with RC5003: credentials would be dropped from the advertised origin
   */
  test("refuses a resource with credentials", async () => {
    let thrown: unknown;
    try {
      await testContext()
        .with({
          servers: {
            default: {
              port: 0,
              resource: "https://user:pass@api.example.com",
            },
          },
          http: {},
        })
        .build();
    } catch (error) {
      thrown = error;
    }
    expect(rcCodeOf(thrown)).toBe("RC5003");
  });

  /**
   * @case A resource carrying a path is configured
   * @preconditions servers.default.resource is https://api.example.com/base
   * @expectedResult Build fails with RC5003: the resource is an origin and mount paths are joined onto it
   */
  test("refuses a resource with a path", async () => {
    let thrown: unknown;
    try {
      await testContext()
        .with({
          servers: {
            default: {
              port: 0,
              resource: "https://api.example.com/base",
            },
          },
          http: {},
        })
        .build();
    } catch (error) {
      thrown = error;
    }
    expect(rcCodeOf(thrown)).toBe("RC5003");
  });

  /**
   * @case A plain-HTTP resource is configured outside development
   * @preconditions NODE_ENV production; servers.default.resource is http://api.example.com
   * @expectedResult Build fails with RC5003 asking for HTTPS
   */
  test("requires HTTPS outside development", async () => {
    const previous = process.env["NODE_ENV"];
    process.env["NODE_ENV"] = "production";
    let thrown: unknown;
    try {
      await testContext()
        .with({
          servers: {
            default: { port: 0, resource: "http://api.example.com" },
          },
          http: {},
        })
        .build();
    } catch (error) {
      thrown = error;
    } finally {
      if (previous === undefined) delete process.env["NODE_ENV"];
      else process.env["NODE_ENV"] = previous;
    }
    expect(rcCodeOf(thrown)).toBe("RC5003");
    expect(String((thrown as Error).message)).toContain("HTTPS");
  });
});
