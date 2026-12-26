import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
  MemoryDeferralStore,
  craft,
  definePlugin,
  http,
  httpResponse,
  jwt,
  noop,
  outcome,
  type AnyRouteBuilder,
  type CraftConfig,
  type ErrorHandler,
} from "@routecraft/routecraft";
import { signHs256, testContext, type TestContext } from "@routecraft/testing";
import { mcp } from "../src/index.ts";
import type { McpServer } from "../src/mcp/server.ts";
import { acpHarness, type AcpHarness } from "./helpers/acp-harness.ts";
import { MODEL } from "./helpers/defer-fixtures.ts";
import { mcpPort, mcpServerFor } from "./helpers/mcp-port.ts";

const AUTH = {
  secret: "outcomes-secret-outcomes-secret-32ch",
  issuer: "https://idp.test",
  audience: "https://api.test",
};
/** A signed-in caller who lacks the "admin" scope. */
const BEARER = `Bearer ${signHs256({
  secret: AUTH.secret,
  claims: {
    sub: "ann",
    iss: AUTH.issuer,
    aud: AUTH.audience,
    scope: "read",
    exp: Math.floor(Date.now() / 1000) + 600,
  },
})}`;

const SECRET = "secret-host-42 is down";
const INPUT = "the caller's own input";

function boom(): never {
  throw new Error(SECRET);
}

type Ending = "completed" | "dropped" | "deferred" | "refused" | "failed";

interface Row {
  readonly name: string;
  readonly handler: ErrorHandler;
  readonly ending: Ending;
  readonly status: number;
  /** What the HTTP body holds, or "" for an empty one. */
  readonly body: string;
  readonly headers?: Record<string, string>;
  /** What the MCP result holds. */
  readonly tool: string;
}

/** One handler per way to end a run, used unchanged on every route of every door. */
const ROWS: readonly Row[] = [
  {
    name: "a plain value",
    handler: () => ({ ok: "fallback" }),
    ending: "completed",
    status: 200,
    body: '{"ok":"fallback"}',
    tool: '{"ok":"fallback"}',
  },
  {
    name: "outcome.value with a status",
    handler: () =>
      outcome.value(
        { id: 7 },
        {
          headers: httpResponse({ status: 201, headers: { location: "/x/7" } }),
        },
      ),
    ending: "completed",
    status: 201,
    body: '{"id":7}',
    headers: { location: "/x/7" },
    tool: '{"id":7}',
  },
  {
    name: "outcome.drop",
    handler: () => outcome.drop("duplicate"),
    ending: "dropped",
    status: 204,
    body: "",
    tool: "declined",
  },
  {
    name: "outcome.drop with a body",
    handler: () => outcome.drop("duplicate", { body: { seen: true } }),
    ending: "dropped",
    status: 200,
    body: '{"seen":true}',
    tool: '{"seen":true}',
  },
  {
    name: "outcome.defer",
    handler: () =>
      outcome.defer({
        ttl: "1h",
        message: "Waits for approval.",
        url: "https://example.com/a/1",
        details: { step: "legal" },
      }),
    ending: "deferred",
    status: 202,
    body: '"message":"Waits for approval.","url":"https://example.com/a/1","details":{"step":"legal"}',
    tool: '"message":"Waits for approval."',
  },
  {
    name: "outcome.defer with a status",
    handler: () =>
      outcome.defer({
        ttl: "1h",
        headers: httpResponse({
          status: 200,
          headers: { "retry-after": "60" },
        }),
      }),
    ending: "deferred",
    status: 200,
    body: '"status":"deferred"',
    headers: { "retry-after": "60" },
    tool: '"status":"deferred"',
  },
  {
    name: "outcome.refuse",
    handler: () => outcome.refuse("The file is gone", { kind: "gone" }),
    ending: "refused",
    status: 410,
    body: '{"error":"gone","code":"RC5068","reason":"The file is gone"}',
    tool: "The file is gone",
  },
  {
    name: "outcome.refuse with its own answer",
    handler: () =>
      outcome.refuse("bad grant", {
        kind: "invalid",
        body: { error: "invalid_grant" },
        headers: httpResponse({
          status: 422,
          headers: { "cache-control": "no-store" },
        }),
      }),
    ending: "refused",
    status: 422,
    body: '{"error":"invalid_grant"}',
    headers: { "cache-control": "no-store" },
    tool: '{"error":"invalid_grant"}',
  },
  {
    name: "outcome.fail",
    handler: () => outcome.fail(),
    ending: "failed",
    status: 500,
    body: '{"error":"internal server error"}',
    tool: "failed (RC5001)",
  },
  {
    name: "outcome.fail with its own answer",
    handler: () =>
      outcome.fail({
        body: { error: "upstream_down" },
        headers: httpResponse({ status: 502 }),
      }),
    ending: "failed",
    status: 502,
    body: '{"error":"upstream_down"}',
    tool: '{"error":"upstream_down"}',
  },
  {
    name: "nothing",
    handler: () => undefined,
    ending: "failed",
    status: 500,
    body: '{"error":"internal server error"}',
    tool: "failed (RC5001)",
  },
  {
    name: "a throw",
    handler: (error) => {
      throw error;
    },
    ending: "failed",
    status: 500,
    body: '{"error":"internal server error"}',
    tool: "failed (RC5001)",
  },
];

const SCOPES = ["route", "step"] as const;
const idOf = (scope: string, row: number) => `${scope}-${row}`;

/** The same chain on both doors, with the handler at the top or on the failing step. */
function routesFor(row: Row, index: number): AnyRouteBuilder[] {
  return SCOPES.flatMap((scope) =>
    (["http", "mcp"] as const).map((door) => {
      const id = `${door}-${idOf(scope, index)}`;
      const start = craft().id(id).description(row.name);
      const source =
        door === "http"
          ? http({ path: `/${idOf(scope, index)}`, method: "POST" })
          : mcp();
      return scope === "route"
        ? start.error(row.handler).from(source).process(boom).to(noop())
        : start.from(source).error(row.handler).process(boom).to(noop());
    }),
  );
}

describe("every outcome of .error(), over http and mcp", () => {
  let t: TestContext;
  let server: McpServer;
  let client: Client;
  let port = 0;
  const endings = new Map<string, string[]>();

  beforeAll(async () => {
    const config = {
      servers: { default: { host: "127.0.0.1", port: 0 } },
      http: { auth: jwt(AUTH) },
      deferral: { store: new MemoryDeferralStore(), secret: AUTH.secret },
      plugins: [mcpPort()],
    } as CraftConfig;
    t = await testContext()
      .on("server:listening", ({ details }) => {
        port = details.port;
      })
      .with(config)
      .routes(ROWS.flatMap(routesFor))
      .build();
    for (const ending of [
      "completed",
      "dropped",
      "deferred",
      "refused",
      "failed",
    ] as const) {
      t.ctx.on(`route:exchange:${ending}`, ({ details }) => {
        const { routeId } = details as { routeId: string };
        endings.set(routeId, [...(endings.get(routeId) ?? []), ending]);
      });
    }
    server = mcpServerFor(t.ctx, { transport: "http", auth: jwt(AUTH) });
    await server.prepare();
    await t.startAndWaitReady();
    await server.start();
    client = new Client({ name: "outcomes", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${server.getHttpPort()}/mcp`),
        { requestInit: { headers: { Authorization: BEARER } } },
      ),
    );
  });

  afterAll(async () => {
    await client.close();
    await server.stop();
    await t.stop();
  });

  const cases = ROWS.flatMap((row, index) =>
    SCOPES.map((scope) => ({ ...row, scope, id: idOf(scope, index) })),
  );

  /**
   * @case A handler gives an http caller each of the outcomes, from the route and from the failing step
   * @preconditions A step that throws an error naming a host; the handler sits before .from() or on that step, with the same function in both places
   * @expectedResult Both places give the same status, body and headers, the run has exactly one terminal event, the error's text never crosses, and the input is never echoed
   */
  test.each(cases)("http: $name ($scope)", async (row) => {
    const res = await fetch(`http://127.0.0.1:${port}/${row.id}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: BEARER },
      body: JSON.stringify({ input: INPUT }),
    });
    const text = await res.text();

    expect(res.status).toBe(row.status);
    if (row.body === "") expect(text).toBe("");
    else expect(text).toContain(row.body);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(INPUT);
    for (const [name, value] of Object.entries(row.headers ?? {})) {
      expect(res.headers.get(name)).toBe(value);
    }
    expect(endings.get(`http-${row.id}`)).toEqual([row.ending]);
  });

  /**
   * @case The same handlers, reached as MCP tools
   * @preconditions The same routes behind .from(mcp()), called by a real MCP client
   * @expectedResult A value and a waiting run are results; a drop, a refusal and a failure are tool errors, whatever body they carry; the error's text and the input never cross
   */
  test.each(cases)("mcp: $name ($scope)", async (row) => {
    const result = await client.callTool({
      name: `mcp-${row.id}`,
      arguments: { input: INPUT },
    });
    const text = JSON.stringify(result.content).replaceAll('\\"', '"');

    expect(result.isError === true).toBe(
      row.ending !== "completed" && row.ending !== "deferred",
    );
    expect(text).toContain(row.tool);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(INPUT);
    expect(endings.get(`mcp-${row.id}`)).toEqual([row.ending]);
  });
});

describe("every outcome of an error hook, over acp", () => {
  let h: AcpHarness | undefined;

  afterEach(async () => {
    if (h) await h.t.stop();
    h = undefined;
  });

  /** Prompts an agent whose turn fails, with one hook deciding the failure. */
  async function promptWith(handler: ErrorHandler): Promise<unknown> {
    h = await acpHarness({
      agents: {
        max: {
          description: "Max, whose prompt builder fails",
          model: MODEL,
          system: "be useful",
          user: boom,
        },
      },
      plugins: [
        definePlugin({
          id: "test.decide",
          hooks: {
            error: {
              id: "decide",
              phase: "mutate",
              routes: ["routecraft.acp.agent.max"],
              mayDefer: true,
              run: (error, exchange, info) =>
                handler(error, exchange, info.forward),
            },
          },
        }),
      ],
    });
    return h.connect(async (agent) => {
      const session = await agent.buildSession("/work").start();
      const answer = await agent
        .request("session/prompt", {
          sessionId: session.sessionId,
          prompt: [{ type: "text", text: INPUT }],
        })
        .then(
          (result) => ({ result }),
          (error: unknown) => {
            const { code, message, data } = error as {
              code: number;
              message: string;
              data?: unknown;
            };
            return { code, message, data };
          },
        );
      session.dispose();
      return answer;
    });
  }

  /**
   * @case A hook drops, refuses or fails a turn the editor asked for
   * @preconditions An agent whose prompt builder throws an error naming a host, and one error hook per ending
   * @expectedResult A drop is -32001 "declined", a refusal is -32602 or -32001 by its kind with the reason, a failure is -32603 with the code; the error's text never crosses
   */
  test.each([
    {
      name: "drop",
      handler: () => outcome.drop("duplicate"),
      code: -32001,
      message: "declined",
    },
    {
      name: "refuse as invalid",
      handler: () => outcome.refuse("Name a file.", { kind: "invalid" }),
      code: -32602,
      message: "Name a file.",
    },
    {
      name: "refuse as conflict",
      handler: () => outcome.refuse("Busy.", { kind: "conflict" }),
      code: -32001,
      message: "Busy.",
    },
    {
      name: "fail",
      handler: () => outcome.fail(),
      code: -32603,
      message: "Internal error",
    },
    {
      name: "fail with a body",
      handler: () => outcome.fail({ body: "The model is down." }),
      code: -32603,
      message: "The model is down.",
    },
    {
      name: "nothing",
      handler: () => undefined,
      code: -32603,
      message: "Internal error",
    },
  ])("acp: $name", async ({ handler, code, message }) => {
    const answer = (await promptWith(handler)) as {
      code: number;
      message: string;
    };

    expect(answer.code).toBe(code);
    expect(answer.message).toContain(message);
    expect(JSON.stringify(answer)).not.toContain(SECRET);
  });
});
