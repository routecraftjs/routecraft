/**
 * Wire coverage for MCP Apps views on proxied tools (#1065): a vendor's own
 * view passes through a proxy route, and an exact route's `ui` overrides it.
 *
 * The witness is the installed `@modelcontextprotocol/client` over a real
 * socket; the vendor is a stdio client double whose tools list views and
 * whose `readResource` serves them.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  authorityOf,
  craft,
  type AnyRouteBuilder,
  type Principal,
} from "@routecraft/routecraft";
import { testContext, type TestContext } from "@routecraft/testing";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import type { McpServer } from "../src/mcp/server.ts";
import { mcpPort, mcpServerFor } from "./helpers/mcp-port.ts";
import { McpToolRegistry } from "../src/mcp/tool-registry.ts";
import type { McpClientConfig } from "../src/mcp/port.ts";
import type { McpRemoteResource, McpTool } from "../src/mcp/types.ts";
import {
  definitionHash,
  pinnedDefinition,
  toolOfPinned,
} from "../src/mcp/pins.ts";
import { MCP_CLIENT_CAPABILITIES } from "../src/mcp/sdk.ts";
import { bindConsent } from "../src/mcp/consent.ts";
import { listedView } from "./helpers/view-uri.ts";
import { mcp } from "../src/index.ts";

const VENDOR_VIEW = "<!doctype html><p>vendor chart</p>";
const OUR_VIEW = "<!doctype html><p>our chart</p>";
const VENDOR_META = {
  ui: {
    csp: { connectDomains: ["https://eu.posthog.com"] },
    domain: "posthog.example",
    prefersBorder: false,
  },
};

const TOOLS: McpTool[] = [
  {
    name: "run_query",
    description: "Run a query",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" } },
    },
    _meta: { ui: { resourceUri: "ui://posthog/query-results.html" } },
  },
  {
    name: "refresh",
    description: "Refresh a result, for the view only",
    inputSchema: { type: "object" },
    _meta: {
      ui: {
        resourceUri: "ui://posthog/query-results.html",
        visibility: ["app"],
      },
    },
  },
  {
    name: "execute_sql",
    description: "Run HogQL",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
  },
];

describe("views on proxied tools (#1065)", () => {
  let t: TestContext | undefined;
  let server: McpServer | undefined;
  let client: Client | undefined;
  let reads: string[] = [];

  afterEach(async () => {
    if (client) await client.close();
    if (server) await server.stop();
    if (t) await t.stop();
    client = undefined;
    server = undefined;
    t = undefined;
    reads = [];
  });

  const vendorRead = async (uri: string): Promise<McpRemoteResource> => {
    reads.push(uri);
    return {
      contents: [
        {
          uri,
          mimeType: "text/html;profile=mcp-app",
          text: VENDOR_VIEW,
          _meta: VENDOR_META,
        },
      ],
    };
  };

  async function connect(
    routes: AnyRouteBuilder[],
    readResource:
      ((uri: string) => Promise<McpRemoteResource>) | null = vendorRead,
  ): Promise<Client> {
    const registry = new McpToolRegistry();
    registry.setToolsForSource("posthog", "stdio", TOOLS);
    const stdio = new Map([
      [
        "posthog",
        {
          callTool: async () => "unused",
          callToolRaw: async () => ({
            content: [{ type: "text", text: "ok" }],
            _meta: { "posthog/app": { rows: 1 } },
          }),
          ...(readResource === null ? {} : { readResource }),
        },
      ],
    ]);
    const clients = new Map<string, McpClientConfig>([
      ["posthog", { transport: "stdio", command: "posthog-server" }],
    ]);
    t = await testContext()
      .with({ plugins: [mcpPort({ tools: registry, clients, stdio })] })
      .with({ servers: { default: { host: "127.0.0.1", port: 0 } } })
      .routes(routes)
      .build();
    server = mcpServerFor(t.ctx, { transport: "http", name: "office" });
    await server.prepare();
    await t.startAndWaitReady();
    await server.start();
    const connected = new Client({ name: "views-test", version: "1.0.0" });
    await connected.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${server.getHttpPort()}/mcp`),
      ),
    );
    client = connected;
    return connected;
  }

  const star = (): AnyRouteBuilder =>
    craft()
      .id("posthog")
      .from(mcp({ proxy: "posthog:*" }))
      .to(mcp("posthog:*"));

  const override = (): AnyRouteBuilder =>
    craft()
      .id("posthog-execute-sql")
      .from(
        mcp({
          proxy: "posthog:execute_sql",
          ui: { html: OUR_VIEW, prefersBorder: true },
        }),
      )
      .to(mcp("posthog:execute_sql"));

  /**
   * @case A star route passes a vendor's views through as they are
   * @preconditions A star route over a client whose run_query and refresh list one ui:// view, refresh for the app only; a server named "office"
   * @expectedResult tools/list points each at a ui:// URI of this server with the vendor's visibility; resources/list names both; resources/read returns the vendor's HTML and _meta under the requested URI, read from the client at the vendor's URI; a tool without a view is listed without _meta
   */
  test("a star route passes the vendor's views through", async () => {
    const connected = await connect([star()]);

    const { tools } = await connected.listTools();
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    expect(byName.get("posthog_run_query")?._meta).toEqual({
      ui: { resourceUri: listedView("ui://office/posthog_run_query") },
    });
    expect(byName.get("posthog_refresh")?._meta).toEqual({
      ui: {
        resourceUri: listedView("ui://office/posthog_refresh"),
        visibility: ["app"],
      },
    });
    expect(byName.get("posthog_execute_sql")?._meta).toBeUndefined();

    const { resources } = await connected.listResources();
    expect(resources.map((resource) => resource.uri).sort()).toEqual([
      listedView("ui://office/posthog_refresh"),
      listedView("ui://office/posthog_run_query"),
    ]);

    const read = await connected.readResource({
      uri: "ui://office/posthog_run_query",
    });
    expect(read.contents).toEqual([
      {
        uri: "ui://office/posthog_run_query",
        mimeType: "text/html;profile=mcp-app",
        text: VENDOR_VIEW,
        _meta: VENDOR_META,
      },
    ]);
    expect(reads).toEqual(["ui://posthog/query-results.html"]);
  });

  /**
   * @case An exact route's ui overrides the vendor's view, or gives a tool one
   * @preconditions The star route and an exact route over execute_sql with ui and no .output()
   * @expectedResult execute_sql keeps the remote's description and input schema and points at our view; reading it serves our HTML without reading the client; the call still returns the remote's content and _meta
   */
  test("an exact route's ui is served for its tool", async () => {
    const connected = await connect([star(), override()]);

    const { tools } = await connected.listTools();
    const sql = tools.find((tool) => tool.name === "posthog_execute_sql");
    expect(sql?.description).toBe("Run HogQL");
    expect(sql?.inputSchema).toMatchObject({ required: ["query"] });
    expect(sql?._meta).toEqual({
      ui: { resourceUri: listedView("ui://office/posthog_execute_sql") },
    });

    const read = await connected.readResource({
      uri: "ui://office/posthog_execute_sql",
    });
    expect(read.contents).toEqual([
      {
        uri: "ui://office/posthog_execute_sql",
        mimeType: "text/html;profile=mcp-app",
        text: OUR_VIEW,
        _meta: { ui: { prefersBorder: true } },
      },
    ]);
    expect(reads).toEqual([]);

    const result = await connected.callTool({
      name: "posthog_execute_sql",
      arguments: { query: "select 1" },
    });
    expect(result.content).toEqual([{ type: "text", text: "ok" }]);
    expect(result._meta).toEqual({ "posthog/app": { rows: 1 } });
  });

  /**
   * @case An exact route's ui replaces a view the vendor lists, and only for its own tool
   * @preconditions The star route, and an exact route with ui over run_query, whose vendor view refresh shares
   * @expectedResult run_query serves our HTML without reading the client; refresh still serves the vendor's view from the client
   */
  test("an exact route's ui replaces the vendor's view", async () => {
    const connected = await connect([
      star(),
      craft()
        .id("posthog-run-query")
        .from(mcp({ proxy: "posthog:run_query", ui: { html: OUR_VIEW } }))
        .to(mcp("posthog:run_query")),
    ]);

    const ours = await connected.readResource({
      uri: "ui://office/posthog_run_query",
    });
    expect((ours.contents[0] as { text: string }).text).toBe(OUR_VIEW);
    expect(reads).toEqual([]);

    const theirs = await connected.readResource({
      uri: "ui://office/posthog_refresh",
    });
    expect((theirs.contents[0] as { text: string }).text).toBe(VENDOR_VIEW);
    expect(reads).toEqual(["ui://posthog/query-results.html"]);
  });

  /**
   * @case A vendor view that cannot be read answers generically
   * @preconditions The star route; the client's read fails naming its address, or the client reads no resources at all
   * @expectedResult resources/read rejects naming the tool and not the address; plugin:mcp:ui:failed carries the cause for the operator
   */
  test.each([
    [
      "fails",
      async (): Promise<McpRemoteResource> => {
        throw new Error("connect ECONNREFUSED 10.0.0.5:8080");
      },
    ],
    ["is missing", null],
  ] as const)("a vendor read that %s answers generically", async (_, read) => {
    const connected = await connect([star()], read);
    const failures: Array<Record<string, unknown>> = [];
    t!.ctx.on("plugin:mcp:ui:failed", (event) => {
      failures.push(event.details as Record<string, unknown>);
    });

    const error = await connected
      .readResource({ uri: "ui://office/posthog_run_query" })
      .then(
        () => undefined,
        (caught: unknown) => caught as Error,
      );
    expect(error?.message).toContain('View for tool "posthog_run_query"');
    expect(error?.message).not.toContain("10.0.0.5");
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      tool: "posthog_run_query",
      uri: "ui://office/posthog_run_query",
    });
  });

  /**
   * @case A sign-in refusal on a vendor view reaches the caller it was made for, with its link
   * @preconditions The star route; the client's read throws an error bound to a sign-in link for Alice; Alice and then Bob read the view
   * @expectedResult Alice is told to sign in at the link (AI2005); Bob gets the generic failure and never sees Alice's link
   */
  test("a sign-in refusal on a view carries the caller's own link", async () => {
    const link = "https://gw.test/sign-in/connect?ticket=t1";
    const bound: { to?: Principal } = {};
    await connect([star()], async () => {
      const refusal = new Error("needs a credential");
      bindConsent(refusal, link, "sign-in", bound.to!);
      throw refusal;
    });
    const who = (subject: string): Principal =>
      authorityOf(t!.ctx).brand({
        kind: "custom",
        scheme: "bearer",
        subject,
      } as Principal);
    const alice = who("alice");
    bound.to = alice;
    const readAs = (principal: Principal) =>
      (
        server as unknown as {
          viewsFor(mount: unknown, principal: Principal): unknown[];
          readUiResource(
            uri: string,
            views: unknown[],
            principal: Principal,
            notFound: typeof Error,
          ): Promise<unknown>;
        }
      )
        .readUiResource(
          "ui://office/posthog_run_query",
          (
            server as unknown as {
              viewsFor(mount: unknown, principal: Principal): unknown[];
            }
          ).viewsFor({ kind: "root", segment: "" }, principal),
          principal,
          Error,
        )
        .then(
          () => undefined,
          (caught: unknown) => (caught as Error).message,
        );

    const told = await readAs(alice);
    expect(told).toContain("(AI2005)");
    expect(told).toContain(link);
    const other = await readAs(who("bob"));
    expect(other).toBe('View for tool "posthog_run_query" could not be loaded');
  });

  /**
   * @case A vendor view is behind the proxy route's authorize, as its tool is
   * @preconditions A star route with .authorize({ roles: ["admin"] }); an anonymous client
   * @expectedResult No view is listed, and reading one fails without reading the client
   */
  test("a vendor view of a tool the caller is not shown is not served", async () => {
    const connected = await connect([
      craft()
        .id("posthog")
        .authorize({ roles: ["admin"] })
        .from(mcp({ proxy: "posthog:*" }))
        .to(mcp("posthog:*")),
    ]);

    expect((await connected.listResources()).resources).toEqual([]);
    await expect(
      connected.readResource({ uri: "ui://office/posthog_run_query" }),
    ).rejects.toThrow();
    expect(reads).toEqual([]);
  });
});

describe("views on a per-caller client's tools", () => {
  let t: TestContext | undefined;
  let server: McpServer | undefined;
  let client: Client | undefined;

  afterEach(async () => {
    if (client) await client.close();
    if (server) await server.stop();
    if (t) await t.stop();
    client = undefined;
    server = undefined;
    t = undefined;
  });

  /**
   * @case A view of a tool listed per caller is found by the caller's resource requests
   * @preconditions A star route over an HTTP client listed per owner, holding Alice's run_query with a ui:// view; discover names Alice's listing; a bearer caller signs in as Alice
   * @expectedResult resources/list names the view and resources/read resolves it to Alice's tool, so the read reaches the client instead of failing as unknown
   */
  test("resource requests resolve the caller's own tools", async () => {
    const registry = new McpToolRegistry();
    registry.listsPerOwner("posthog");
    registry.setToolsForOwner("posthog", "alice", [TOOLS[0]!]);
    const clients = new Map<string, McpClientConfig>([
      ["posthog", { url: "https://mcp.posthog.test/mcp" }],
    ]);
    const owner = new Map([["posthog", "alice"]]);
    t = await testContext()
      .with({
        plugins: [
          mcpPort({ tools: registry, clients, discover: async () => owner }),
        ],
      })
      .with({ servers: { default: { host: "127.0.0.1", port: 0 } } })
      .routes([
        craft()
          .id("posthog")
          .from(mcp({ proxy: "posthog:*" }))
          .to(mcp("posthog:*")),
      ])
      .build();
    server = mcpServerFor(t.ctx, {
      transport: "http",
      name: "office",
      auth: {
        validator: () => ({
          kind: "custom",
          scheme: "bearer",
          subject: "alice",
        }),
      },
    });
    await server.prepare();
    await t.startAndWaitReady();
    await server.start();
    const connected = new Client({ name: "views-test", version: "1.0.0" });
    await connected.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${server.getHttpPort()}/mcp`),
        { requestInit: { headers: { Authorization: "Bearer alice" } } },
      ),
    );
    client = connected;

    expect(
      (await connected.listResources()).resources.map((each) => each.uri),
    ).toEqual([listedView("ui://office/posthog_run_query")]);
    await expect(
      connected.readResource({ uri: "ui://office/posthog_run_query" }),
    ).rejects.toThrow(/could not be loaded/);
  });
});

describe("what a proxy view changes outside the server", () => {
  /**
   * @case A star proxy cannot carry a view
   * @preconditions mcp({ proxy: "posthog:*", ui })
   * @expectedResult mcp() throws RC5003 naming the star proxy
   */
  test("a star proxy refuses ui", () => {
    expect(() =>
      // @ts-expect-error a star proxy takes no view at the type level either
      mcp({ proxy: "posthog:*", ui: { html: OUR_VIEW } }),
    ).toThrow(/star proxy/);
  });

  /**
   * @case A remote tool's view is part of the definition a pin approves
   * @preconditions One tool listed without a view, with one, with another, and with the first for the app only
   * @expectedResult The definition carries the view, and each hash differs, so an added or changed view or visibility holds a pinned tool for review
   */
  test("a vendor view is pinned with its tool", () => {
    const plain: McpTool = { name: "q", inputSchema: { type: "object" } };
    const viewed: McpTool = {
      ...plain,
      _meta: { ui: { resourceUri: "ui://v/a.html" } },
    };
    const moved: McpTool = {
      ...plain,
      _meta: { ui: { resourceUri: "ui://v/b.html" } },
    };
    const appOnly: McpTool = {
      ...plain,
      _meta: { ui: { resourceUri: "ui://v/a.html", visibility: ["app"] } },
    };
    expect(pinnedDefinition(viewed).ui).toEqual({
      resourceUri: "ui://v/a.html",
    });
    const hashes = [plain, viewed, moved, appOnly].map((tool) =>
      definitionHash(pinnedDefinition(tool)),
    );
    expect(new Set(hashes).size).toBe(4);
  });

  /**
   * @case A pinned view survives the lockfile round trip
   * @preconditions A tool listed with a ui:// view for the app only, pinned, then replayed from its locked definition
   * @expectedResult The replayed tool lists the view under _meta.ui and pins to the same hash, so a restart on the lockfile keeps the approved tool and its view
   */
  test("a locked definition replays its view", () => {
    const viewed: McpTool = {
      name: "q",
      inputSchema: { type: "object" },
      _meta: { ui: { resourceUri: "ui://v/a.html", visibility: ["app"] } },
    };
    const locked = pinnedDefinition(viewed);
    const replayed = toolOfPinned(locked);
    expect(replayed._meta).toEqual(viewed._meta);
    expect(definitionHash(pinnedDefinition(replayed))).toBe(
      definitionHash(locked),
    );
  });

  /**
   * @case The gateway tells a vendor it can pass views on
   * @preconditions The capabilities every outbound MCP connection declares
   * @expectedResult The MCP Apps extension with the MCP App MIME type, which vendors read to decide whether to send views and their data
   */
  test("outbound connections declare MCP Apps support", () => {
    expect(MCP_CLIENT_CAPABILITIES).toEqual({
      extensions: {
        "io.modelcontextprotocol/ui": {
          mimeTypes: ["text/html;profile=mcp-app"],
        },
      },
    });
  });
});
