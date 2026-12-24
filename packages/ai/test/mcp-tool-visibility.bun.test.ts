/**
 * Who an MCP tool is for: the `visibility` option of a route's own tool, a
 * remote tool's value through a proxy route, and what an agent is offered.
 *
 * The witness for the server is the installed `@modelcontextprotocol/client`
 * over a real socket; the vendor is a stdio client double.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { craft, type AnyRouteBuilder } from "@routecraft/routecraft";
import { testContext, type TestContext } from "@routecraft/testing";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { z } from "zod";
import {
  agentPlugin,
  mcp,
  tools,
  type McpServerOptions,
} from "../src/index.ts";
import {
  definitionHash,
  pinnedDefinition,
  toolOfPinned,
} from "../src/mcp/pins.ts";
import type { McpClientConfig } from "../src/mcp/port.ts";
import type { McpServer } from "../src/mcp/server.ts";
import { McpToolRegistry } from "../src/mcp/tool-registry.ts";
import type { McpTool } from "../src/mcp/types.ts";
import { agentHostOf } from "./helpers/hosts.ts";
import { listedView } from "./helpers/view-uri.ts";
import { mcpPort, mcpServerFor } from "./helpers/mcp-port.ts";

const VIEW = "<!doctype html><p>board</p>";
const VENDOR_URI = "ui://vendor/board.html";

const vendorTool = (name: string, ui?: Record<string, unknown>): McpTool => ({
  name,
  description: name,
  inputSchema: { type: "object" },
  ...(ui === undefined
    ? {}
    : { _meta: { ui } as NonNullable<McpTool["_meta"]> }),
});

const VENDOR_TOOLS: McpTool[] = [
  vendorTool("query"),
  vendorTool("refresh", { resourceUri: VENDOR_URI, visibility: ["app"] }),
  vendorTool("save_layout", { visibility: ["app"] }),
  vendorTool("web_view", {
    resourceUri: "https://vendor.example/board",
    visibility: ["app"],
  }),
  vendorTool("malformed", { visibility: "app" }),
];

let t: TestContext | undefined;
let server: McpServer | undefined;
let client: Client | undefined;

afterEach(async () => {
  await client?.close();
  await server?.stop();
  await t?.stop();
  client = undefined;
  server = undefined;
  t = undefined;
});

/** The routes on a running server beside a `vendor` client, and an MCP client connected to it. */
async function connect(...routes: AnyRouteBuilder[]): Promise<Client> {
  const registry = new McpToolRegistry();
  registry.setToolsForSource("vendor", "stdio", VENDOR_TOOLS);
  const stdio = new Map([
    [
      "vendor",
      {
        callTool: async () => "unused",
        callToolRaw: async () => ({ content: [{ type: "text", text: "ok" }] }),
      },
    ],
  ]);
  const clients = new Map<string, McpClientConfig>([
    ["vendor", { transport: "stdio", command: "vendor-server" }],
  ]);
  t = await testContext()
    .with({
      plugins: [agentPlugin({}), mcpPort({ tools: registry, clients, stdio })],
    })
    .with({ servers: { default: { host: "127.0.0.1", port: 0 } } })
    .routes(routes)
    .build();
  server = mcpServerFor(t.ctx, { transport: "http", name: "office" });
  await server.prepare();
  await t.startAndWaitReady();
  await server.start();
  client = new Client({ name: "visibility-test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${server.getHttpPort()}/mcp`),
    ),
  );
  return client;
}

/** What `tools/list` carries under `_meta`, per tool. */
async function listed(from: Client): Promise<Record<string, unknown>> {
  const { tools: all } = await from.listTools();
  return Object.fromEntries(all.map((tool) => [tool.name, tool._meta]));
}

const own = (id: string, options?: McpServerOptions): AnyRouteBuilder =>
  craft()
    .id(id)
    .description(id)
    .output({ body: z.object({ done: z.boolean() }) })
    .from(mcp(options))
    .transform(() => ({ done: true }));

const star = (): AnyRouteBuilder =>
  craft()
    .id("vendor")
    .from(mcp({ proxy: "vendor:*" }))
    .to(mcp("vendor:*"));

const exact = (
  tool: string,
  options: Pick<McpServerOptions, "ui" | "visibility">,
): AnyRouteBuilder =>
  craft()
    .id(`vendor-${tool}`)
    .from(mcp({ proxy: `vendor:${tool}`, ...options } as McpServerOptions))
    .to(mcp(`vendor:${tool}`));

describe("a route's own tool", () => {
  /**
   * @case Own tools say who they are for, with and without a view
   * @preconditions Four routes: no option, a view only, app only without a view, model only with a view
   * @expectedResult Only what each route declared is listed under _meta.ui; a tool without a view offers no resource
   */
  test("lists its visibility as declared, and nothing when left out", async () => {
    const connected = await connect(
      own("plain"),
      own("board", { ui: { html: VIEW } }),
      own("decide", { visibility: ["app"] }),
      own("report", { ui: { html: VIEW }, visibility: ["model"] }),
    );
    expect(await listed(connected)).toEqual({
      plain: undefined,
      board: { ui: { resourceUri: listedView("ui://office/board") } },
      decide: { ui: { visibility: ["app"] } },
      report: {
        ui: {
          resourceUri: listedView("ui://office/report"),
          visibility: ["model"],
        },
      },
    });
    const { resources } = await connected.listResources();
    expect(resources.map((each) => each.uri).sort()).toEqual([
      listedView("ui://office/board"),
      listedView("ui://office/report"),
    ]);
  });

  /**
   * @case The option is a hint, not access control
   * @preconditions An app-only tool, called by an ordinary client
   * @expectedResult The call runs
   */
  test("an app-only tool still answers any caller", async () => {
    const connected = await connect(own("decide", { visibility: ["app"] }));
    const result = await connected.callTool({ name: "decide", arguments: {} });
    expect(result.structuredContent).toEqual({ done: true });
  });

  /**
   * @case A value that says nothing a host could use
   * @preconditions mcp() called with an empty, unknown, repeated or non-array visibility
   * @expectedResult RC5003 at once, naming the route's own .visibility() as the other concept
   */
  test.each([[[]], [["internal"]], [["app", "app"]], ["internal"], [null]])(
    "refuses %j",
    (visibility) => {
      expect(() => mcp({ visibility } as unknown as McpServerOptions)).toThrow(
        expect.objectContaining({
          rc: "RC5003",
          message: expect.stringContaining('"model", "app" or both'),
          meta: expect.objectContaining({
            suggestion: expect.stringContaining(".visibility()"),
          }),
        }),
      );
    },
  );

  /**
   * @case The option written inside ui, where the wire format has it
   * @preconditions ui carries visibility, past the type
   * @expectedResult RC5003 naming the right place, instead of a value silently ignored
   */
  test("refuses visibility inside ui", () => {
    expect(() =>
      // @ts-expect-error visibility is set beside ui, not in it
      mcp({ ui: { html: VIEW, visibility: ["app"] } }),
    ).toThrow(/visibility is not part of ui/);
  });
});

describe("a proxied tool", () => {
  /**
   * @case A star route passes on who each remote tool is for
   * @preconditions Vendor tools with a view, without one, with a URI that is no view, and with a malformed visibility
   * @expectedResult Each visibility is listed as given; only the ui:// view is a resource; the malformed value is dropped
   */
  test("keeps the remote's visibility without a view", async () => {
    const connected = await connect(star());
    expect(await listed(connected)).toEqual({
      vendor_query: undefined,
      vendor_refresh: {
        ui: {
          resourceUri: listedView("ui://office/vendor_refresh"),
          visibility: ["app"],
        },
      },
      vendor_save_layout: { ui: { visibility: ["app"] } },
      vendor_web_view: { ui: { visibility: ["app"] } },
      vendor_malformed: undefined,
    });
    const { resources } = await connected.listResources();
    expect(resources.map((each) => each.uri)).toEqual([
      listedView("ui://office/vendor_refresh"),
    ]);
    await expect(
      connected.readResource({ uri: "ui://office/vendor_save_layout" }),
    ).rejects.toThrow();
  });

  /**
   * @case An exact route changes one of the two and keeps the other
   * @preconditions One exact route sets only ui, one sets only visibility, one sets visibility on a tool without any
   * @expectedResult The view is ours and the visibility the remote's; the view is the remote's and the visibility ours; the third gets one
   */
  test("an exact route replaces only what it sets", async () => {
    const connected = await connect(
      exact("refresh", { ui: { html: VIEW } }),
      exact("save_layout", { visibility: ["model", "app"] }),
      exact("query", { visibility: ["app"] }),
    );
    expect(await listed(connected)).toEqual({
      vendor_refresh: {
        ui: {
          resourceUri: listedView("ui://office/vendor_refresh"),
          visibility: ["app"],
        },
      },
      vendor_save_layout: { ui: { visibility: ["model", "app"] } },
      vendor_query: { ui: { visibility: ["app"] } },
    });
  });

  /**
   * @case One statement for every tool of a client
   * @preconditions A star proxy with visibility
   * @expectedResult RC5003 pointing at an exact route, and a compile error
   */
  test("a star route refuses visibility", () => {
    expect(() =>
      // @ts-expect-error a star proxy takes no visibility at the type level either
      mcp({ proxy: "vendor:*", visibility: ["app"] }),
    ).toThrow(/star proxy .* cannot set visibility/);
  });

  /**
   * @case A pin covers who a tool without a view is for
   * @preconditions The same tool listed plain and as app only
   * @expectedResult The hashes differ, and the locked definition replays to the same listing and hash
   */
  test("is pinned with its visibility", () => {
    const appOnly = pinnedDefinition(
      vendorTool("save_layout", { visibility: ["app"] }),
    );
    expect(definitionHash(appOnly)).not.toBe(
      definitionHash(pinnedDefinition(vendorTool("save_layout"))),
    );
    const replayed = toolOfPinned(appOnly);
    expect(replayed._meta).toEqual({ ui: { visibility: ["app"] } });
    expect(definitionHash(pinnedDefinition(replayed))).toBe(
      definitionHash(appOnly),
    );
  });
});

describe("an agent, which is the host of its own model", () => {
  const offered = (selection: ReturnType<typeof tools>): string[] =>
    selection
      .resolve(agentHostOf(t!.ctx))
      .map((tool) => tool.name)
      .sort();

  const collectWarnings = (): string[] => {
    const warnings: string[] = [];
    t!.ctx.logger.warn = ((_: unknown, message?: unknown) => {
      warnings.push(String(message));
    }) as TestContext["ctx"]["logger"]["warn"];
    return warnings;
  };

  /**
   * @case Remote tools for views only are not for the agent's model
   * @preconditions No proxy route; an agent selects the whole client, by reference and through the catalog
   * @expectedResult Both offer the tools for the model only
   */
  test("is not offered a tool for views only", async () => {
    await connect();
    const forModel = ["mcp__vendor__malformed", "mcp__vendor__query"];
    expect(offered(tools(["MCP(vendor:*)"]))).toEqual(forModel);
    expect(
      offered(
        tools((catalog) =>
          catalog.mcp.map((each) => `mcp__${each.server}__${each.tool}`),
        ),
      ),
    ).toEqual(forModel);
  });

  /**
   * @case An agent names a tool for views only
   * @preconditions MCP(vendor:refresh) resolved twice
   * @expectedResult No tool, and one warning that names the way to offer it
   */
  test("naming one warns once and leaves it out", async () => {
    await connect();
    const warnings = collectWarnings();
    expect(offered(tools(["MCP(vendor:refresh)"]))).toEqual([]);
    expect(offered(tools(["MCP(vendor:refresh)"]))).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(
      'mcp({ proxy: "<client>:<tool>", visibility: ["model", "app"] })',
    );
  });

  /**
   * @case The exact route that opens a tool to the model is switched off
   * @preconditions The route is declared with .enabled(() => false) over an app-only tool
   * @expectedResult No tool, and the warning says to enable the route, not to write it
   */
  test("names the route that is off", async () => {
    await connect(
      craft()
        .id("vendor-save")
        .enabled(() => false)
        .from(
          mcp({ proxy: "vendor:save_layout", visibility: ["model", "app"] }),
        )
        .to(mcp("vendor:save_layout")),
    );
    const warnings = collectWarnings();
    expect(offered(tools(["MCP(vendor:save_layout)"]))).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("Enable the route");
  });

  /**
   * @case An exact route decides who its tool is for, both ways
   * @preconditions A star route; an exact route opens an app-only tool to the model, another closes an ordinary one
   * @expectedResult The agent is offered the opened tool and not the closed one, as the server lists them
   */
  test("follows the exact route over the remote", async () => {
    await connect(
      star(),
      exact("save_layout", { visibility: ["model", "app"] }),
      exact("query", { visibility: ["app"] }),
    );
    expect(offered(tools(["MCP(vendor:*)"]))).toEqual([
      "mcp__vendor__malformed",
      "mcp__vendor__save_layout",
    ]);
  });
});
