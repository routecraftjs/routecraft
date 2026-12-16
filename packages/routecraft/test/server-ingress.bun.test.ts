import { describe, expect, test } from "bun:test";
import { testContext } from "@routecraft/testing";
import {
  craft,
  http,
  noop,
  requireWebIngress,
  WEB_INGRESS,
  type Plugin,
  type EventName,
} from "../src/index.ts";
import {
  compilePathMatcher,
  staticPathPrefix,
} from "../src/plugins/http/path-matcher.ts";
import { HttpMountRegistry } from "../src/plugins/server/registry.ts";
import { ingressHostOf } from "./helpers/authority.ts";

/**
 * Named server ingress owns cross-surface routing and validation.
 */
describe("named server ingress", () => {
  /**
   * @case Exact mounts share a listener with the HTTP fallback
   * @preconditions A catch-all HTTP mount and an exact MCP mount
   * @expectedResult Exact dispatch wins while unrelated paths reach HTTP
   */
  test("dispatches exact mounts ahead of the HTTP fallback", async () => {
    const context = (await testContext().build()).ctx;
    const ingress = new HttpMountRegistry("public", ingressHostOf(context));
    ingress.mountHttp({
      id: "http",
      claims: () => [{ kind: "prefix", path: "/" }],
      handler: () => new Response("http"),
    });
    ingress.mountHttp({
      id: "mcp",
      claims: () => [{ kind: "exact", path: "/mcp", methods: ["POST"] }],
      handler: () => new Response("mcp"),
    });

    ingress.validate();
    expect(
      await (
        await ingress.dispatch(
          new Request("http://local/mcp", { method: "POST" }),
        )
      ).text(),
    ).toBe("mcp");
    expect(
      await (await ingress.dispatch(new Request("http://local/health"))).text(),
    ).toBe("http");
  });

  /**
   * @case A pattern claim whose matcher has only match() still routes
   * @preconditions A mount claiming "/items/:id" through a hand-written matcher without matchSegments, beside a catch-all mount
   * @expectedResult "/items/7" reaches the pattern mount and "/other" the catch-all
   */
  test("routes a pattern claim through a matcher without matchSegments", async () => {
    const context = (await testContext().build()).ctx;
    const ingress = new HttpMountRegistry("public", ingressHostOf(context));
    const compiled = compilePathMatcher("/items/:id");
    const matcher = {
      match: compiled.match,
      pattern: compiled.pattern,
      paramNames: compiled.paramNames,
      rest: compiled.rest,
      shape: compiled.shape,
      kinds: compiled.kinds,
    };
    ingress.mountHttp({
      id: "fallback",
      claims: () => [{ kind: "prefix", path: "/" }],
      handler: () => new Response("fallback"),
    });
    ingress.mountHttp({
      id: "items",
      claims: () => [
        {
          kind: "pattern",
          matcher,
          staticPrefix: staticPathPrefix(matcher.pattern),
          methods: ["GET"],
        },
      ],
      handler: () => new Response("items"),
    });

    ingress.validate();
    expect(
      await (
        await ingress.dispatch(new Request("http://local/items/7"))
      ).text(),
    ).toBe("items");
    expect(
      await (await ingress.dispatch(new Request("http://local/other"))).text(),
    ).toBe("fallback");
  });

  /**
   * @case Claims are evaluated during start validation
   * @preconditions A dynamic HTTP route registered after mounting overlaps the health exact mount
   * @expectedResult Validation fails before the listener binds
   */
  test("detects late dynamic route conflicts", async () => {
    const context = (await testContext().build()).ctx;
    const ingress = new HttpMountRegistry("public", ingressHostOf(context));
    const routes = [compilePathMatcher("/status/:id")];
    ingress.mountHttp({
      id: "http",
      claims: () => [
        { kind: "prefix", path: "/" },
        ...routes.map((matcher) => ({
          kind: "pattern" as const,
          matcher,
          staticPrefix: staticPathPrefix(matcher.pattern),
          methods: ["GET" as const],
        })),
      ],
      handler: () => new Response("http"),
    });
    ingress.mountHttp({
      id: "health",
      claims: () => [{ kind: "exact", path: "/health", methods: ["GET"] }],
      handler: () => new Response("health"),
    });
    routes.push(compilePathMatcher("/health"));

    expect(() => ingress.validate()).toThrow(/conflicts/);
  });

  /**
   * @case A literal root route does not conflict with a named mount
   * @preconditions A catch-all mount carrying a literal route pattern at "/" and an exact mount at "/api/mcp"
   * @expectedResult Validation passes: a root route serves only "/" and never a path under another mount's prefix
   */
  test("allows a literal root route beside another mount", async () => {
    const context = (await testContext().build()).ctx;
    const ingress = new HttpMountRegistry("public", ingressHostOf(context));
    const matcher = compilePathMatcher("/");
    ingress.mountHttp({
      id: "http",
      claims: () => [
        { kind: "prefix", path: "/" },
        {
          kind: "pattern",
          matcher,
          staticPrefix: staticPathPrefix(matcher.pattern),
          methods: ["GET"],
        },
      ],
      handler: () => new Response("http"),
    });
    ingress.mountHttp({
      id: "mcp",
      claims: () => [{ kind: "exact", path: "/api/mcp", methods: ["POST"] }],
      handler: () => new Response("mcp"),
    });

    expect(() => ingress.validate()).not.toThrow();
  });

  /**
   * @case A fixed-depth pattern is disjoint from a deeper prefix
   * @preconditions A two-segment pattern "/status/:id" and a prefix mount at "/status/archive/deep"
   * @expectedResult Validation passes: the pattern can never match a pathname at the prefix's depth
   */
  test("allows a shallow pattern beside a deeper prefix mount", async () => {
    const context = (await testContext().build()).ctx;
    const ingress = new HttpMountRegistry("public", ingressHostOf(context));
    const matcher = compilePathMatcher("/status/:id");
    ingress.mountHttp({
      id: "http",
      claims: () => [
        { kind: "prefix", path: "/" },
        {
          kind: "pattern",
          matcher,
          staticPrefix: staticPathPrefix(matcher.pattern),
          methods: ["GET"],
        },
      ],
      handler: () => new Response("http"),
    });
    ingress.mountHttp({
      id: "archive",
      claims: () => [{ kind: "prefix", path: "/status/archive/deep" }],
      handler: () => new Response("archive"),
    });

    expect(() => ingress.validate()).not.toThrow();
  });

  /**
   * @case A declared server nothing mounted on names the mounts that did land
   * @preconditions Two servers declared, http mounts on one, the other is left empty
   * @expectedResult Startup refuses with RC5003 whose message names the empty
   *   server AND the surface that mounted elsewhere, so a reader can see the
   *   intended surface is missing rather than guessing at their own config
   */
  test("rejects a mountless server and names what did mount", async () => {
    const t = await testContext()
      .with({
        servers: { public: { port: 0 }, mcp: { port: 0 } },
        http: { server: "public" },
      })
      .routes([
        craft()
          .id("http-holder")
          .from(http({ path: "/api" }))
          .to(noop()),
      ])
      .build();

    let caught: unknown;
    try {
      await t.ctx.start();
    } catch (error) {
      caught = error;
    } finally {
      await t.stop();
    }

    expect((caught as { rc?: string }).rc).toBe("RC5003");
    const message = (caught as Error).message;
    expect(message).toContain("servers.mcp: server has no mounts");
    expect(message).toContain("http -> servers.public");
    expect(message).toContain("predates named servers");
  });

  /**
   * @case Several empty servers are reported together
   * @preconditions Three servers declared, only one carries a mount
   * @expectedResult One RC5003 names both empty servers, so an app does not
   *   learn about them one boot at a time
   */
  test("reports every mountless server at once", async () => {
    const t = await testContext()
      .with({
        servers: { public: { port: 0 }, mcp: { port: 0 }, ops: { port: 0 } },
        http: { server: "public" },
      })
      .routes([
        craft()
          .id("http-holder")
          .from(http({ path: "/api" }))
          .to(noop()),
      ])
      .build();

    let caught: unknown;
    try {
      await t.ctx.start();
    } catch (error) {
      caught = error;
    } finally {
      await t.stop();
    }

    expect((caught as { rc?: string }).rc).toBe("RC5003");
    const message = (caught as Error).message;
    expect(message).toContain('"mcp"');
    expect(message).toContain('"ops"');
    expect(message).toContain("http -> servers.public");
  });

  /**
   * @case Server authentication is inherited and evaluated once
   * @preconditions A named server validator and a mount with no auth override
   * @expectedResult The handler receives the admitted principal and the verifier runs once
   */
  test("inherits server auth and verifies each request once", async () => {
    const context = (await testContext().build()).ctx;
    let calls = 0;
    const ingress = new HttpMountRegistry("secure", ingressHostOf(context), {
      validator: (token) => {
        calls++;
        return { kind: "custom", scheme: "bearer", subject: token };
      },
    });
    ingress.mountHttp({
      id: "surface",
      claims: () => [{ kind: "exact", path: "/private" }],
      handler: async (_request, mount) => {
        // Two pulls on the thunk must still verify once: memoized per request.
        const auth = await mount.authenticate();
        await mount.authenticate();
        return Response.json({
          subject: auth?.kind === "admit" ? auth.principal.subject : undefined,
        });
      },
    });
    ingress.validate();

    const response = await ingress.dispatch(
      new Request("http://local/private", {
        headers: { authorization: "Bearer alice" },
      }),
    );
    expect(await response.json()).toEqual({ subject: "alice" });
    expect(calls).toBe(1);
  });

  /**
   * @case auth false removes the wall but keeps the inherited validator reachable
   * @preconditions A secured server and a mount configured with auth false; the handler pulls authenticate() itself
   * @expectedResult The resolved facts say configured, opted out, not walled; the pull verifies through the server validator and admits. Nothing verifies unless the mount pulls, so the surface is public while a route's .authorize() can still resolve identity
   */
  test("keeps the inherited validator reachable on an opted-out mount", async () => {
    const context = (await testContext().build()).ctx;
    let calls = 0;
    const ingress = new HttpMountRegistry("secure", ingressHostOf(context), {
      validator: () => {
        calls++;
        return { kind: "custom", scheme: "bearer", subject: "pulled" };
      },
    });
    ingress.mountHttp({
      id: "public",
      auth: false,
      claims: () => [{ kind: "exact", path: "/public" }],
      handler: async (request, mount) => {
        const url = new URL(request.url);
        if (url.searchParams.get("pull") !== "yes") {
          return Response.json({ facts: mount.auth });
        }
        const result = await mount.authenticate();
        return Response.json({
          facts: mount.auth,
          subject: result?.kind === "admit" ? result.principal.subject : null,
        });
      },
    });
    ingress.validate();

    const unpulled = await (
      await ingress.dispatch(new Request("http://local/public"))
    ).json();
    expect(unpulled).toEqual({
      facts: { configured: true, own: false, optedOut: true, walled: false },
    });
    expect(calls).toBe(0);

    const pulled = await (
      await ingress.dispatch(
        new Request("http://local/public?pull=yes", {
          headers: { authorization: "Bearer anything" },
        }),
      )
    ).json();
    expect(pulled).toMatchObject({ subject: "pulled" });
    expect(calls).toBe(1);
  });

  /**
   * @case The inherited-authentication log stays silent for opted-out mounts
   * @preconditions A secured server carrying one inheriting mount and one auth false mount
   * @expectedResult The info line names only the inheriting mount. An opted-out mount also resolves the server validator, but announcing inheritance for a surface that opted out of walling reads as the opposite of what was configured
   */
  test("logs inherited authentication only for walled mounts", async () => {
    const context = (await testContext().build()).ctx;
    const inherited: string[] = [];
    const original = context.logger.info.bind(context.logger);
    context.logger.info = ((first: unknown, second?: unknown) => {
      if (
        typeof second === "string" &&
        second.includes("inherited authentication")
      ) {
        inherited.push((first as { mount: string }).mount);
      }
      return original(first as never, second as never);
    }) as typeof context.logger.info;
    const ingress = new HttpMountRegistry("secure", ingressHostOf(context), {
      validator: () => ({
        kind: "custom",
        scheme: "bearer",
        subject: "anyone",
      }),
    });
    ingress.mountHttp({
      id: "walled",
      claims: () => [{ kind: "exact", path: "/walled" }],
      handler: async () => Response.json({}),
    });
    ingress.mountHttp({
      id: "public",
      auth: false,
      claims: () => [{ kind: "exact", path: "/public" }],
      handler: async () => Response.json({}),
    });
    ingress.validate();

    expect(inherited).toEqual(["walled"]);
  });

  /**
   * @case Shared auth classifies nested verifier network failures as infrastructure
   * @preconditions Server validator throws a fetch-style error whose cause is ECONNREFUSED
   * @expectedResult The bounded auth:rejected reason is infrastructure rather than invalid_token
   */
  test("classifies nested verifier network failures consistently", async () => {
    const built = await testContext().build();
    const rejections: Array<Record<string, unknown>> = [];
    built.ctx.on("auth:rejected", ({ details }) => {
      rejections.push(details as Record<string, unknown>);
    });
    const ingress = new HttpMountRegistry("secure", ingressHostOf(built.ctx), {
      validator: () => {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }),
        });
      },
    });
    ingress.mountHttp({
      id: "surface",
      claims: () => [{ kind: "exact", path: "/private" }],
      handler: async (_request, mount) => {
        const auth = await mount.authenticate();
        return auth?.kind === "reject"
          ? auth.response
          : new Response("unreachable");
      },
    });
    ingress.validate();

    const response = await ingress.dispatch(
      new Request("http://local/private", {
        headers: { authorization: "Bearer token" },
      }),
    );
    expect(response.status).toBe(500);
    expect(rejections).toContainEqual({
      reason: "infrastructure",
      scheme: "bearer",
      source: "surface",
    });
  });

  /**
   * @case Claim thunks become immutable routing input after validation
   * @preconditions A mount whose claim-producing state changes after validate
   * @expectedResult Dispatch uses the claims evaluated during validation only
   */
  test("evaluates claim thunks once at bind validation", async () => {
    const context = (await testContext().build()).ctx;
    let path = "/before";
    let evaluations = 0;
    const ingress = new HttpMountRegistry("stable", ingressHostOf(context));
    ingress.mountHttp({
      id: "stable",
      claims: () => {
        evaluations++;
        return [{ kind: "exact", path }];
      },
      handler: () => new Response("mounted"),
    });
    ingress.validate();
    path = "/after";

    expect(
      (await ingress.dispatch(new Request("http://local/before"))).status,
    ).toBe(200);
    expect(
      (await ingress.dispatch(new Request("http://local/after"))).status,
    ).toBe(404);
    expect(evaluations).toBe(1);
  });

  /**
   * @case HTTP and a custom plugin use one named listener
   * @preconditions One ephemeral named server with both surfaces mounted
   * @expectedResult Both paths respond on the emitted listener port
   */
  test("serves HTTP and custom plugin paths on one port", async () => {
    let port = 0;
    const custom: Plugin = {
      id: "test.custom-health",
      requires: [WEB_INGRESS],
      bind(c) {
        const unmount = requireWebIngress(
          c.require(WEB_INGRESS),
          "public",
        ).mountHttp({
          id: "custom-health",
          claims: () => [
            { kind: "exact", path: "/internal/health", methods: ["GET"] },
          ],
          handler: () => Response.json({ custom: true }),
        });
        c.onDispose(unmount);
      },
    };
    const t = await testContext()
      .on(
        "server:listening" as EventName,
        ((event: { details: { port: number } }) => {
          port = event.details.port;
        }) as Parameters<ReturnType<typeof testContext>["on"]>[1],
      )
      .with({
        servers: { public: { port: 0 } },
        http: { server: "public" },
        plugins: [custom],
      })
      .routes([
        craft()
          .id("http-holder")
          .from(http({ path: "/api" }))
          .to(noop()),
      ])
      .build();

    try {
      await t.startAndWaitReady();
      expect(port).toBeGreaterThan(0);
      expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);
      expect(
        await (await fetch(`http://127.0.0.1:${port}/internal/health`)).json(),
      ).toEqual({ custom: true });
    } finally {
      await t.stop();
    }
  });

  /**
   * @case A route on a public mount never triggers the shared validator
   * @preconditions Server-level validator; http mount opts out with auth false; a garbage bearer presented
   * @expectedResult The route serves normally, the validator is never invoked, and no auth event fires
   */
  test("public mount routes never trigger the shared validator", async () => {
    let validatorCalls = 0;
    const authEvents: string[] = [];
    let port = 0;
    const t = await testContext()
      .on(
        "server:listening" as EventName,
        ((event: { details: { port: number } }) => {
          port = event.details.port;
        }) as Parameters<ReturnType<typeof testContext>["on"]>[1],
      )
      .with({
        servers: {
          default: {
            host: "127.0.0.1",
            port: 0,
            auth: {
              validator: () => {
                validatorCalls++;
                throw new Error("must never run for a public-mount route");
              },
            },
          },
        },
        http: { auth: false },
      })
      .routes([
        craft()
          .id("public-feed")
          .from(http({ path: "/feed" }))
          .to(noop()),
      ])
      .build();
    t.ctx.on("auth:success", () => {
      authEvents.push("success");
    });
    t.ctx.on("auth:rejected", () => {
      authEvents.push("rejected");
    });

    try {
      await t.startAndWaitReady();
      const res = await fetch(`http://127.0.0.1:${port}/feed`, {
        headers: {
          Authorization: "Bearer totally-fabricated",
          Connection: "close",
        },
      });
      expect(res.status).toBe(204);
      expect(validatorCalls).toBe(0);
      expect(authEvents).toEqual([]);
    } finally {
      await t.stop();
    }
  });

  /**
   * @case Unmounting removes the surface from dispatch immediately
   * @preconditions A validated ingress with one mount whose disposer has run
   * @expectedResult Requests to the unmounted path get the ingress 404, not the stale handler
   */
  test("unmount prunes the evaluated dispatch state", async () => {
    const context = (await testContext().build()).ctx;
    const ingress = new HttpMountRegistry("draining", ingressHostOf(context));
    const unmount = ingress.mountHttp({
      id: "surface",
      claims: () => [{ kind: "exact", path: "/gone" }],
      handler: () => new Response("alive"),
    });
    ingress.validate();
    expect(
      (await ingress.dispatch(new Request("http://local/gone"))).status,
    ).toBe(200);

    unmount();
    expect(
      (await ingress.dispatch(new Request("http://local/gone"))).status,
    ).toBe(404);
  });

  /**
   * @case Long-lived mounts exempt their requests from the idle timeout
   * @preconditions One longLived mount and one ordinary mount on a validated registry
   * @expectedResult Dispatch invokes the runtime exemption only for the longLived mount
   */
  test("longLived mounts pull the per-request idle exemption", async () => {
    const context = (await testContext().build()).ctx;
    const exempted: string[] = [];
    const runtime = {
      exemptFromIdleTimeout: (req: Request) => {
        exempted.push(new URL(req.url).pathname);
      },
      peerAddress: () => undefined,
    };
    const ingress = new HttpMountRegistry("streams", ingressHostOf(context));
    ingress.mountHttp({
      id: "mcp",
      longLived: true,
      claims: () => [{ kind: "exact", path: "/mcp" }],
      handler: () => new Response("stream"),
    });
    ingress.mountHttp({
      id: "plain",
      claims: () => [{ kind: "exact", path: "/plain" }],
      handler: () => new Response("plain"),
    });
    ingress.validate();

    await ingress.dispatch(new Request("http://local/mcp"), runtime);
    await ingress.dispatch(new Request("http://local/plain"), runtime);
    expect(exempted).toEqual(["/mcp"]);
  });

  /**
   * @case The mount context names the caller's address
   * @preconditions Registries with 0, 1 and 2 trusted proxies; a runtime whose socket peer is 10.0.0.9; requests with and without X-Forwarded-For
   * @expectedResult 0 hops: the socket peer even with a forged header; 1 hop: the rightmost entry; 2 hops: the second from the right; no header: the socket peer
   */
  test("resolves the peer address by trusted proxy hops", async () => {
    const context = (await testContext().build()).ctx;
    const runtime = {
      exemptFromIdleTimeout: () => {},
      peerAddress: () => "10.0.0.9",
    };
    async function peerOf(
      hops: number,
      forwarded?: string,
    ): Promise<string | undefined> {
      let seen: string | undefined;
      const ingress = new HttpMountRegistry(
        "peers",
        ingressHostOf(context),
        undefined,
        undefined,
        undefined,
        hops,
      );
      ingress.mountHttp({
        id: "peer",
        claims: () => [{ kind: "exact", path: "/peer" }],
        handler: (_request, mount) => {
          seen = mount.peerAddress;
          return new Response("ok");
        },
      });
      ingress.validate();
      await ingress.dispatch(
        new Request("http://local/peer", {
          headers:
            forwarded === undefined ? {} : { "x-forwarded-for": forwarded },
        }),
        runtime,
      );
      return seen;
    }

    expect(await peerOf(0, "6.6.6.6")).toBe("10.0.0.9");
    expect(await peerOf(1, "6.6.6.6, 203.0.113.7")).toBe("203.0.113.7");
    expect(await peerOf(2, "6.6.6.6, 203.0.113.7, 10.0.0.2")).toBe(
      "203.0.113.7",
    );
    expect(await peerOf(1)).toBe("10.0.0.9");
  });

  /**
   * @case Two mounts both claiming the "/" catch-all are refused
   * @preconditions Two mounts whose claims each include the prefix "/" fallback
   * @expectedResult Validation fails naming both mounts instead of shadowing by registration order
   */
  test("rejects a second catch-all fallback mount", async () => {
    const context = (await testContext().build()).ctx;
    const ingress = new HttpMountRegistry("shadowed", ingressHostOf(context));
    ingress.mountHttp({
      id: "first",
      claims: () => [{ kind: "prefix", path: "/" }],
      handler: () => new Response("first"),
    });
    ingress.mountHttp({
      id: "second",
      claims: () => [{ kind: "prefix", path: "/" }],
      handler: () => new Response("second"),
    });
    expect(() => ingress.validate()).toThrow(/catch-all/);
  });

  /**
   * @case A mount registered after validation is refused
   * @preconditions A registry whose claims were already evaluated at start
   * @expectedResult mountHttp throws instead of accepting a mount that would never dispatch
   */
  test("rejects mounts registered after validation", async () => {
    const context = (await testContext().build()).ctx;
    const ingress = new HttpMountRegistry("late", ingressHostOf(context));
    ingress.mountHttp({
      id: "early",
      claims: () => [{ kind: "exact", path: "/early" }],
      handler: () => new Response("early"),
    });
    ingress.validate();
    expect(() =>
      ingress.mountHttp({
        id: "late",
        claims: () => [{ kind: "exact", path: "/late" }],
        handler: () => new Response("late"),
      }),
    ).toThrow(/after the server validated/);
  });
});
