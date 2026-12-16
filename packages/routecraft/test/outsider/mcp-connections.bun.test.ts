import { afterEach, describe, expect, test } from "bun:test";
import {
  craft,
  credentialsPlugin,
  definePlugin,
  direct,
  MemoryCredentialStore,
  noop,
} from "@routecraft/routecraft";
import { testContext, type TestContext } from "@routecraft/testing";
import {
  connect,
  MCP_BROWSER_IDENTITY,
  mcpPlugin,
  type McpBrowserIdentity,
  type McpBrowserPerson,
  type McpConnectionSource,
} from "@routecraft/ai";

const ORIGIN = "https://gateway.test";
const ALICE: McpBrowserPerson = {
  issuer: "https://idp.test",
  subject: "alice",
  email: "alice@acme.test",
};
const BOB: McpBrowserPerson = { issuer: "https://idp.test", subject: "bob" };

/**
 * A sign-in plugin written outside the repository: it says who a browser
 * is, names its own screens, and keeps the connections the gateway offers
 * for those screens to read and change.
 */
function acmeSignIn() {
  const sources: McpConnectionSource[] = [];
  const at = (path: string, query: Record<string, string> = {}): URL => {
    const url = new URL(path, ORIGIN);
    for (const [name, value] of Object.entries(query)) {
      url.searchParams.set(name, value);
    }
    return url;
  };
  const identity: McpBrowserIdentity = {
    identify: async () => ALICE,
    connectUrl: (ticket) => at("/acme/connect", { ticket }),
    resultUrl: ({ status }) => at("/acme/result", { status }),
    connectionsUrl: at("/acme/connections"),
    addSource(source) {
      sources.push(source);
      return () => {
        sources.splice(sources.indexOf(source), 1);
      };
    },
  };
  return {
    sources,
    plugin: definePlugin({
      id: "acme.sign-in",
      provides: [MCP_BROWSER_IDENTITY],
      bind(c) {
        c.provide(MCP_BROWSER_IDENTITY, identity);
      },
    }),
  };
}

describe("outsider: a sign-in plugin takes a pasted personal key", () => {
  let t: TestContext | undefined;

  afterEach(async () => {
    await t?.stop();
    t = undefined;
  });

  /**
   * @case A third-party sign-in plugin's screens connect, show and disconnect a client whose callers paste a key
   * @preconditions A client declared with connect({ key }); a memory credential store; a sign-in plugin built on the published contract
   * @expectedResult The person's row asks for a secret; a ticket of it is described as a secret; the pasted key is stored and the row reads connected without the key; another person cannot enter it; disconnect removes it
   */
  test("enter stores the key and disconnect removes it", async () => {
    const signIn = acmeSignIn();
    const store = new MemoryCredentialStore();
    t = await testContext()
      .with({
        servers: { default: { host: "127.0.0.1", port: 0 } },
        plugins: [
          signIn.plugin,
          credentialsPlugin({ store }),
          mcpPlugin({
            transport: "http",
            resource: { url: `${ORIGIN}/mcp` },
            clients: {
              vendor: {
                url: "https://vendor.test/mcp",
                auth: connect({ key: { header: "x-api-key" } }),
              },
            },
          }),
        ],
      })
      .routes([craft().id("idle").from(direct()).to(noop())])
      .build();
    await t.startAndWaitReady();
    const [source] = signIn.sources;

    const [row] = await source!.list(ALICE);
    expect(row).toMatchObject({
      serverId: "vendor",
      method: "secret",
      connected: false,
    });
    const ticket = (await source!.ticket(ALICE, row!.id))!;
    expect(await source!.describe(ALICE, ticket)).toMatchObject({
      serverId: "vendor",
      method: "secret",
    });
    expect(await source!.enter(BOB, ticket, "k-1")).toEqual({
      status: "not-you",
    });
    expect(await source!.enter(ALICE, ticket, "k-1")).toEqual({
      status: "connected",
    });

    const rows = await source!.list(ALICE);
    expect(rows).toEqual([
      expect.objectContaining({ id: row!.id, connected: true }),
    ]);
    expect(JSON.stringify(rows)).not.toContain("k-1");
    expect(await store.list({})).toHaveLength(1);

    expect(await source!.disconnect(ALICE, row!.id)).toBe(true);
    expect(await store.list({})).toHaveLength(0);
    expect((await source!.list(ALICE))[0]?.connected).toBe(false);
  });

  /**
   * @case A third-party confirm screen reads the rights a person may switch off
   * @preconditions A client declared with connect({ scopes }) holding a plain scope and a labelled optional one; a sign-in plugin built on the published contract
   * @expectedResult describe lists both, with the label and which one is required; a choice that leaves out the required scope is refused with failed
   */
  test("describe offers the optional scopes and begin refuses a choice outside them", async () => {
    const signIn = acmeSignIn();
    t = await testContext()
      .with({
        servers: { default: { host: "127.0.0.1", port: 0 } },
        plugins: [
          signIn.plugin,
          credentialsPlugin({ store: new MemoryCredentialStore() }),
          mcpPlugin({
            transport: "http",
            resource: { url: `${ORIGIN}/mcp` },
            clients: {
              vendor: {
                url: "https://vendor.test/mcp",
                auth: connect({
                  clientId: "app-1",
                  scopes: [
                    "read",
                    { scope: "write", label: "Change records", optional: true },
                  ],
                }),
              },
            },
          }),
        ],
      })
      .routes([craft().id("idle").from(direct()).to(noop())])
      .build();
    await t.startAndWaitReady();
    const [source] = signIn.sources;
    const [row] = await source!.list(ALICE);
    const ticket = (await source!.ticket(ALICE, row!.id))!;
    expect(await source!.describe(ALICE, ticket)).toMatchObject({
      method: "oauth",
      scopes: [
        {
          scope: "read",
          label: "read",
          required: true,
          held: false,
          needed: false,
        },
        {
          scope: "write",
          label: "Change records",
          required: false,
          held: false,
          needed: false,
        },
      ],
    });
    expect(await source!.begin(ALICE, ticket, { scopes: ["write"] })).toEqual({
      status: "failed",
    });
  });
});
