import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testContext, signHs256, type TestContext } from "@routecraft/testing";
import {
  craft,
  cron,
  defineIndicator,
  direct,
  jwt,
  noop,
  opsPlugin,
} from "@routecraft/routecraft";

/** A dependency the test can push into `down`, forcing the aggregate to 503. */
const downIndicator = defineIndicator({ name: "probe" });

const { execCommand, EXEC_EXIT } = await import("../src/exec");
const { routesCommand, routeCommand, healthCommand } =
  await import("../src/ops");

/**
 * `craft exec` and the `craft ops` family, driven against a real instance
 * rather than a stubbed client.
 *
 * The point of these commands is what an operator sees when something is
 * refused, so the cases that matter are the ones where the instance says no:
 * a stubbed transport would happily return whatever shape the test author
 * imagined the server sends.
 */

const SECRET = "cli-exec-test-secret-please-change-me";
const ISSUER = "https://idp.test";
const AUDIENCE = "https://api.test";

/**
 * A bearer carrying exactly the scopes named. The helper's default issuer
 * and audience are the ones the validator below is configured with, so the
 * token verifies without restating them.
 */
function token(scopes: string): string {
  return signHs256({ secret: SECRET, claims: { scope: scopes } });
}

/**
 * An empty working directory and a bare environment, pinned into every
 * command below. Without it a developer's own `.routecraft/settings.yaml`
 * or `CRAFT_TOKEN` would supply a credential to the cases whose entire
 * point is that none was presented, and those cases would pass for the
 * wrong reason on one machine and fail on another.
 */
let cwd: string;
const isolated = (): { cwd: string; env: NodeJS.ProcessEnv } => ({
  cwd,
  env: {},
});

/** Dispatch `greet` once against an instance that answers every request with `status` and `body`. */
async function execAgainst(status: number, body: Record<string, unknown>) {
  const instance = createServer((_req, res) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) =>
    instance.listen(0, "127.0.0.1", resolve),
  );
  const port = (instance.address() as { port: number }).port;
  try {
    return await execCommand("greet", ["--name=world"], {
      url: `http://127.0.0.1:${String(port)}`,
      ...isolated(),
    });
  } finally {
    await new Promise<void>((resolve) => instance.close(() => resolve()));
  }
}

/** Accepts a body whose `name` is a string; the CLI package has no schema library. */
const namedBody = {
  "~standard": {
    version: 1 as const,
    vendor: "test",
    validate: (value: unknown) => {
      const name = (value as { name?: unknown } | null)?.name;
      return typeof name === "string"
        ? { value: { name } }
        : { issues: [{ path: ["name"], message: "Expected string" }] };
    },
  },
};

let context: TestContext | undefined;
let url: string;

beforeAll(() => {
  cwd = mkdtempSync(join(tmpdir(), "craft-exec-"));
});

afterAll(() => {
  rmSync(cwd, { recursive: true, force: true });
});

afterEach(async () => {
  if (context) await context.stop();
  context = undefined;
});

/** Start an instance carrying the ops surface and resolve its base URL. */
async function start(tiers: Record<string, boolean | string>): Promise<void> {
  const builder = testContext()
    .with({
      servers: { default: { port: 0, host: "127.0.0.1" } },
      plugins: [
        opsPlugin({
          auth: jwt({ secret: SECRET, issuer: ISSUER, audience: AUDIENCE }),
          tiers,
        }),
      ],
    })
    .routes([
      craft()
        .id("greet")
        .title("Greeter")
        .from(direct())
        .transform((body) => `hello ${String((body as { name: string }).name)}`)
        .to(noop()),
      craft().id("nightly").from(cron("0 0 * * *")).to(noop()),
      craft()
        .id("explodes")
        .from(direct())
        .transform(() => {
          throw new Error("upstream said no");
        })
        .to(noop()),
      craft().id("strict").input({ body: namedBody }).from(direct()).to(noop()),
    ]);

  context = await builder.build();
  let port: number | undefined;
  context.ctx.on("server:listening", ({ details }) => {
    port = details.port;
  });
  await context.startAndWaitReady();
  if (port === undefined) throw new Error("no server reported a port");
  url = `http://127.0.0.1:${String(port)}`;
}

describe("craft exec", () => {
  /**
   * @case A dispatch on an open tier returns the route's output
   * @preconditions Dispatch tier open, no credential presented
   * @expectedResult Exit 0 and the route's own output
   */
  test("dispatches and prints the result", async () => {
    await start({ dispatch: true });
    const result = await execCommand("greet", ["--name=world"], {
      url,
      ...isolated(),
    });
    expect(result.code).toBe(EXEC_EXIT.ok);
    expect(result.output).toBe("hello world");
  });

  /**
   * @case A credential-free dispatch against a scope-gated tier is refused with the remedy, the issuer, and the scopes
   * @preconditions Dispatch gated on a scope, no token given, the instance serving RFC 9728 metadata
   * @expectedResult Exit 4 and a message naming where a token can be put, who issues one (followed from the challenge's resource_metadata hint), and the scope the surface understands
   */
  test("refuses a credential-free dispatch and names the remedy", async () => {
    await start({ dispatch: "ops:dispatch" });
    const result = await execCommand("greet", ["--name=world"], {
      url,
      ...isolated(),
    });
    expect(result.code).toBe(EXEC_EXIT.refused);
    expect(result.error).toMatch(/--token/);
    expect(result.error).toMatch(/Tokens are issued by https:\/\/idp\.test/);
    expect(result.error).toMatch(/ops:dispatch/);
  });

  /**
   * @case A token holding only introspection is refused a dispatch, faithfully
   * @preconditions Both tiers scope-gated, a token carrying introspection only
   * @expectedResult Exit 4, and the rendered refusal names the missing scope and says the identity is fine. Swallowing the server's distinction would send the operator to re-authenticate when they need a different credential
   */
  test("renders a tier refusal faithfully", async () => {
    await start({
      introspection: "ops:introspection",
      dispatch: "ops:dispatch",
    });
    const result = await execCommand("greet", ["--name=world"], {
      url,
      token: token("ops:introspection"),
      ...isolated(),
    });
    expect(result.code).toBe(EXEC_EXIT.refused);
    expect(result.error).toMatch(/ops:dispatch/);
    expect(result.error).toMatch(/identity is valid/);
    expect(result.error).toMatch(/Tokens are issued by https:\/\/idp\.test/);
  });

  /**
   * @case A discovery hint pointing off the instance's origin is not followed
   * @preconditions A refusing server whose WWW-Authenticate resource_metadata names a different origin, which serves a document naming a foreign issuer and counts its hits
   * @expectedResult Exit 4 with the plain refusal: the foreign document is never fetched and its issuer never reaches the terminal. The hint is unvalidated input from the refusing server, and following it anywhere would hand that server an SSRF primitive aimed from the operator's network
   */
  test("does not follow a discovery hint off the instance's origin", async () => {
    let metadataHits = 0;
    const foreign = createServer((_req, res) => {
      metadataHits++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ authorization_servers: ["https://evil.example"] }),
      );
    });
    await new Promise<void>((resolve) =>
      foreign.listen(0, "127.0.0.1", resolve),
    );
    const foreignPort = (foreign.address() as { port: number }).port;
    const refusing = createServer((_req, res) => {
      res.writeHead(401, {
        "content-type": "application/json",
        "www-authenticate": `Bearer realm="routecraft", resource_metadata="http://127.0.0.1:${String(foreignPort)}/.well-known/oauth-protected-resource/x"`,
      });
      res.end(
        JSON.stringify({ error: "unauthorized", reason: "missing_header" }),
      );
    });
    await new Promise<void>((resolve) =>
      refusing.listen(0, "127.0.0.1", resolve),
    );
    const refusingPort = (refusing.address() as { port: number }).port;
    try {
      const result = await execCommand("greet", [], {
        url: `http://127.0.0.1:${String(refusingPort)}`,
        ...isolated(),
      });
      expect(result.code).toBe(EXEC_EXIT.refused);
      expect(result.error).not.toMatch(/evil\.example/);
      expect(metadataHits).toBe(0);
    } finally {
      foreign.close();
      refusing.close();
    }
  });

  /**
   * @case A dispatch against a route with no door is a usage error, not a route failure
   * @preconditions Dispatch open, target route sourced from cron()
   * @expectedResult Exit 2 with the reason. Nothing ran, so reporting it as a route failure would send a script's error path after an exchange that never existed
   */
  test("reports a non-dispatchable route as a usage error", async () => {
    await start({ dispatch: true });
    const result = await execCommand("nightly", [], { url, ...isolated() });
    expect(result.code).toBe(EXEC_EXIT.usage);
    expect(result.error).toMatch(/no dispatch door/);
  });

  /**
   * @case An instance that cannot be reached names the address and its source
   * @preconditions A url flag pointing at a port nothing is listening on
   * @expectedResult Exit 3, with both the address and where it came from, so a wrong pinned address is diagnosable from the message alone
   */
  test("names the effective address and its source when unreachable", async () => {
    const result = await execCommand("greet", [], {
      url: "http://127.0.0.1:9",
      ...isolated(),
    });
    expect(result.code).toBe(EXEC_EXIT.unreachable);
    expect(result.error).toMatch(/127\.0\.0\.1:9/);
    expect(result.error).toMatch(/from the flag/);
  });

  /**
   * @case Input given twice is refused rather than silently resolved
   * @preconditions Both piped stdin and trailing --field arguments
   * @expectedResult Exit 2. Picking a winner silently would make the losing input invisible
   */
  test("refuses input given on both stdin and flags", async () => {
    await start({ dispatch: true });
    const result = await execCommand("greet", ["--name=flag"], {
      url,
      stdin: '{"name":"piped"}',
      ...isolated(),
    });
    expect(result.code).toBe(EXEC_EXIT.usage);
    expect(result.error).toMatch(/one or the other/);
  });

  /**
   * @case Introspection with no route named lists what can be dispatched to
   * @preconditions Introspection open, exec called with no route
   * @expectedResult Exit 0, static help plus only the dispatchable route. The cron route cannot be exec'd, so listing it would be an invitation to an error
   */
  test("lists dispatchable endpoints when no route is named", async () => {
    await start({ introspection: true });
    const result = await execCommand(undefined, [], { url, ...isolated() });
    expect(result.code).toBe(EXEC_EXIT.ok);
    expect(result.output).toMatch(/greet/);
    expect(result.output).not.toMatch(/nightly/);
  });

  /**
   * @case Introspection refused shows static help plus the real refusal
   * @preconditions Introspection gated on a scope, no credential presented
   * @expectedResult Exit 4, the usage text still printed, and the refusal on the error stream. Never an empty endpoint list, which would read as "this instance exposes nothing"
   */
  test("shows static help and the real refusal when introspection is refused", async () => {
    await start({ introspection: "ops:introspection" });
    const result = await execCommand(undefined, [], { url, ...isolated() });
    expect(result.code).toBe(EXEC_EXIT.refused);
    expect(result.output).toMatch(/Usage: craft exec/);
    expect(result.error).toMatch(/introspection was refused/);
  });

  /**
   * @case A route that threw names where the message is
   * @preconditions Dispatch open, a route whose transform throws
   * @expectedResult Exit 1 and, beyond the code, the instance's url and the
   *   errors page anchored at that code. The wire withholds the message on
   *   purpose; what was missing is any sign that the sentence exists at all
   */
  test("names the instance log and the anchored docs on a route failure", async () => {
    await start({ dispatch: true });
    const result = await execCommand("explodes", [], { url, ...isolated() });
    expect(result.code).toBe(EXEC_EXIT.failed);
    expect(result.error).toContain(url);
    expect(result.error).toMatch(/#rc-5001/);
    expect(result.error).toMatch(/its own log/);
  });

  /**
   * @case A payload the route's own schema refused
   * @preconditions A real route whose `.input()` schema rejects the body it
   *   is dispatched with
   * @expectedResult The command exits 2 as a usage error, the schema's issues are in the message, and the next
   *   step is the local command that prints the schema, not "read the
   *   instance's log": the answer is one command away and nothing on the
   *   instance says so
   */
  test("names the schema command when the payload was refused", async () => {
    await start({ dispatch: true });
    const result = await execCommand("strict", ["--other=world"], {
      url,
      ...isolated(),
    });
    expect(result.code).toBe(EXEC_EXIT.usage);
    expect(result.error).toContain("name: Expected string");
    expect(result.error).toContain("craft ops routes strict");
    expect(result.error).not.toMatch(/its own log/);
  });

  /**
   * @case A refusal exits the way `craft run` exits for the same refusal
   * @preconditions Instances answering with each refusal the dispatch door
   *   can relay: the caller's payload refused as invalid (400 with
   *   RC5068), a validate hook refusing the caller with another kind (409,
   *   429 and 503 with RC5068), the door's own 409 for a route with no
   *   dispatch door, and a refusal raised by a route further in (500)
   * @expectedResult An invalid payload exits 2, a refused caller 4, the
   *   door's 409 stays 2, and the 500s stay 1: retyping the command would
   *   not fix them
   */
  test("maps each relayed refusal to its exit code", async () => {
    expect((await execAgainst(400, { code: "RC5068" })).code).toBe(
      EXEC_EXIT.usage,
    );
    for (const status of [409, 429, 503]) {
      expect((await execAgainst(status, { code: "RC5068" })).code).toBe(
        EXEC_EXIT.refused,
      );
    }
    expect((await execAgainst(409, { error: "conflict" })).code).toBe(
      EXEC_EXIT.usage,
    );
    expect((await execAgainst(500, { code: "RC5065" })).code).toBe(
      EXEC_EXIT.failed,
    );
    expect((await execAgainst(500, { code: "RC5068" })).code).toBe(
      EXEC_EXIT.failed,
    );
  });

  /**
   * @case A code this process never registered
   * @preconditions An instance answering with an ecosystem code whose package
   *   the CLI has not imported, which is the normal case: the client runs
   *   where the reader is and the instance is what loaded the package
   * @expectedResult The errors index, not an anchor derived from the string.
   *   A derived anchor would be a confident link into the core page for a
   *   code documented somewhere else entirely
   */
  test("falls back to the errors index for an unregistered code", async () => {
    const refusing = createServer((_req, res) => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "dispatch failed", code: "XX9999" }));
    });
    await new Promise<void>((resolve) =>
      refusing.listen(0, "127.0.0.1", resolve),
    );
    const port = (refusing.address() as { port: number }).port;
    try {
      const result = await execCommand("greet", [], {
        url: `http://127.0.0.1:${String(port)}`,
        ...isolated(),
      });
      expect(result.error).toContain(
        "https://routecraft.dev/docs/reference/errors for",
      );
      expect(result.error).not.toMatch(/#xx-9999/);
    } finally {
      await new Promise<void>((resolve) => refusing.close(() => resolve()));
    }
  });
});

describe("craft ops", () => {
  /**
   * @case The route listing follows the cursor rather than stopping at page one
   * @preconditions More routes than a single default page, introspection open
   * @expectedResult Every route appears. A client that reads page one and stops reports a partial inventory as a complete one
   */
  test("follows the cursor across every page", async () => {
    const routes = Array.from({ length: 120 }, (_unused, index) =>
      craft()
        .id(`route-${String(index).padStart(3, "0")}`)
        .from(direct())
        .to(noop()),
    );
    context = await testContext()
      .with({
        servers: { default: { port: 0, host: "127.0.0.1" } },
        plugins: [opsPlugin({ tiers: { introspection: true } })],
      })
      .routes(routes)
      .build();
    let port: number | undefined;
    context.ctx.on("server:listening", ({ details }) => {
      port = details.port;
    });
    await context.startAndWaitReady();
    if (port === undefined) throw new Error("no server reported a port");

    const result = await routesCommand({
      url: `http://127.0.0.1:${String(port)}`,
      format: "raw",
      ...isolated(),
    });
    expect(result.code).toBe(EXEC_EXIT.ok);
    expect(result.output?.split("\n")).toHaveLength(120);
  });

  /**
   * @case One route reads thinner without a credential and fuller with one
   * @preconditions The same instance queried twice, once anonymously and once with a token
   * @expectedResult The authenticated view carries the route definition and the component details; the anonymous one visibly does not, and says which view it is rather than rendering a status with no reason
   */
  test("degrades visibly without a credential and fills in with one", async () => {
    await start({ introspection: "ops:introspection" });

    const anonymous = await routeCommand("greet", { url, ...isolated() });
    expect(anonymous.code).toBe(EXEC_EXIT.ok);
    expect(anonymous.output).toMatch(/Anonymous view/);
    expect(anonymous.output).not.toMatch(/Greeter/);

    const authenticated = await routeCommand("greet", {
      url,
      token: token("ops:introspection"),
      ...isolated(),
    });
    expect(authenticated.code).toBe(EXEC_EXIT.ok);
    expect(authenticated.output).toMatch(/Authenticated view/);
    expect(authenticated.output).toMatch(/Greeter/);
  });

  /**
   * @case A health report is rendered even when the instance is down
   * @preconditions An instance whose aggregate reports down, so /health answers 503 with a full report body
   * @expectedResult Exit 0 and the report rendered. 503 is the answer these commands exist to fetch, and treating it as a transport failure would blank the output at the one moment an operator needs it
   */
  test("renders the health report when the instance answers 503", async () => {
    context = await testContext()
      .with({
        servers: { default: { port: 0, host: "127.0.0.1" } },
        plugins: [
          opsPlugin({
            health: { details: "always" },
            indicators: [downIndicator],
          }),
        ],
      })
      .routes([craft().id("worker").from(direct()).to(noop())])
      .build();
    let port: number | undefined;
    context.ctx.on("server:listening", ({ details }) => {
      port = details.port;
    });
    await context.startAndWaitReady();
    if (port === undefined) throw new Error("no server reported a port");
    downIndicator.down();

    const result = await healthCommand({
      url: `http://127.0.0.1:${String(port)}`,
      format: "raw",
      ...isolated(),
    });
    expect(result.code).toBe(EXEC_EXIT.ok);
    expect(result.output).toBe("down");
  });

  /**
   * @case A 200 that is not this API names the address instead of crashing
   * @preconditions A plain HTTP server on the configured address answering 200 with an HTML page, the shape a proxy or a wrong port produces
   * @expectedResult A failure naming the address, not a TypeError from spreading a missing `items`. The address is the thing the reader has to change, and it is only known here
   */
  test("refuses a 200 whose body is not this API", async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html" });
      response.end("<html><body>Bad Gateway</body></html>");
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("the stub server reported no port");
    }
    try {
      const result = await routesCommand({
        url: `http://127.0.0.1:${String(address.port)}`,
        format: "raw",
        ...isolated(),
      });
      expect(result.code).not.toBe(EXEC_EXIT.ok);
      expect(result.error).toContain("127.0.0.1");
      expect(result.error).toContain("does not recognise");
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  });

  /**
   * @case Health answers without a credential, because it never walls
   * @preconditions Every management tier scope-gated, no credential presented
   * @expectedResult Exit 0 with the report. Health and the management tiers have opposite postures on one mount, and gating the tiers must not take the orchestrator's probe with them
   */
  test("reads health with no credential even while ops is walled", async () => {
    await start({
      introspection: "ops:introspection",
      dispatch: "ops:dispatch",
    });
    const result = await healthCommand({ url, format: "raw", ...isolated() });
    expect(result.code).toBe(EXEC_EXIT.ok);
    expect(result.output).toBe("up");
  });

  /**
   * @case The route view of health
   * @preconditions An instance with one running route, read with --routes
   * @expectedResult The per-route view, one line per route with its status, while the aggregate without the flag lists no routes
   */
  test("reads each route's health with --routes", async () => {
    await start({});
    const routes = await healthCommand({
      url,
      format: "raw",
      routes: true,
      ...isolated(),
    });
    expect(routes.code).toBe(EXEC_EXIT.ok);
    expect((routes.output ?? "").split("\n")).toContain("greet up");
    const pretty = await healthCommand({ url, ...isolated() });
    expect(pretty.output).not.toContain("greet");
  });
});
