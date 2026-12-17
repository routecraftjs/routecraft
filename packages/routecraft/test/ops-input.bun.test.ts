import { afterEach, describe, expect, test } from "bun:test";
import { testContext, type TestContext } from "@routecraft/testing";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { opsPlugin, opsRoute, type CraftConfig } from "../src/index.ts";
import { opsInput } from "../src/internal.ts";

async function check(
  schema: StandardSchemaV1,
  value: unknown,
): Promise<StandardSchemaV1.Result<unknown>> {
  return schema["~standard"].validate(value);
}

const READ = opsInput(
  {
    id: { type: "string", description: "The id", maxLength: 8 },
    limit: {
      type: "integer",
      description: "Page size",
      minimum: 1,
      maximum: 5,
    },
    all: { type: "boolean", description: "Every row" },
    state: { type: "enum", description: "Which", values: ["open", "done"] },
    tag: { type: "strings", description: "Tags", maxItems: 2 },
  },
  ["id"],
);

/**
 * The input schema of an ops read: one schema reads the text of a query
 * string and the JSON of a tool call into the same shape.
 */
describe("opsInput", () => {
  /**
   * @case Query-string text for every field kind
   * @preconditions Integer, boolean, enum and a single-value list given as strings
   * @expectedResult Each is read into its own type, and a single value becomes a one-item list
   */
  test("reads query-string text into typed values", async () => {
    const result = await check(READ, {
      id: "a",
      limit: "3",
      all: "true",
      state: "done",
      tag: "x",
    });
    expect(result).toEqual({
      value: { id: "a", limit: 3, all: true, state: "done", tag: ["x"] },
    });
  });

  /**
   * @case A time field takes an ISO 8601 date and time with a zone only
   * @preconditions A time field given a zoned time, a time without a zone, a date alone and an impossible date
   * @expectedResult The zoned time is read as given; the other three are refused, so a store never compares a time it cannot order as text
   */
  test("reads a time only with its zone", async () => {
    const AT = opsInput({ at: { type: "time", description: "When" } });
    expect(await check(AT, { at: "2026-12-16T20:00:00Z" })).toEqual({
      value: { at: "2026-12-16T20:00:00Z" },
    });
    for (const at of [
      "2026-12-16T20:00:00",
      "2026-12-16",
      "2026-13-45T00:00:00Z",
    ]) {
      expect("issues" in (await check(AT, { at }))).toBe(true);
    }
  });

  /**
   * @case Tool-call JSON for the same fields
   * @preconditions Number, boolean and array values
   * @expectedResult The same shape as the query-string read
   */
  test("accepts JSON values as a tool call sends them", async () => {
    const result = await check(READ, {
      id: "a",
      limit: 3,
      all: false,
      tag: ["x", "y"],
    });
    expect(result).toEqual({
      value: { id: "a", limit: 3, all: false, tag: ["x", "y"] },
    });
  });

  /**
   * @case Bad values, an unknown key and a missing required key
   * @preconditions limit out of range, a repeated scalar, a misspelt key, no id
   * @expectedResult One issue per field, each with its path, and nothing is ignored
   */
  test("refuses bad values, unknown keys and missing required keys", async () => {
    const result = await check(READ, {
      limit: "0",
      state: ["open", "done"],
      tagz: "x",
      all: "yes",
    });
    expect("issues" in result ? result.issues : []).toEqual([
      { message: "must be at least 1", path: ["limit"] },
      { message: "must be given once", path: ["state"] },
      { message: "is not an argument", path: ["tagz"] },
      { message: "must be true or false", path: ["all"] },
      { message: "is required", path: ["id"] },
    ]);
  });

  /**
   * @case The JSON Schema a tool advertises
   * @preconditions The schema's `~standard.jsonSchema.input()`
   * @expectedResult Every field with its bounds, the required list and no additional properties
   */
  test("renders the JSON Schema of the tool", () => {
    const standard = READ["~standard"] as StandardSchemaV1["~standard"] & {
      jsonSchema: { input: () => Record<string, unknown> };
    };
    expect(standard.jsonSchema.input()).toEqual({
      type: "object",
      properties: {
        id: { type: "string", description: "The id", maxLength: 8 },
        limit: {
          type: "integer",
          description: "Page size",
          minimum: 1,
          maximum: 5,
        },
        all: { type: "boolean", description: "Every row" },
        state: {
          type: "string",
          enum: ["open", "done"],
          description: "Which",
        },
        tag: {
          type: "array",
          items: { type: "string" },
          description: "Tags",
          maxItems: 2,
        },
      },
      required: ["id"],
      additionalProperties: false,
    });
  });
});

/** The `ops.mcp` option before any MCP plugin is involved. */
describe("ops.mcp", () => {
  let t: TestContext | undefined;

  afterEach(async () => {
    await t?.stop();
    t = undefined;
  });

  /**
   * @case ops.mcp holds something other than a boolean or a list of names
   * @preconditions opsPlugin({ mcp: "ops-health" })
   * @expectedResult opsPlugin() throws RC5053
   */
  test("refuses a value that is not a boolean or a list of names", () => {
    expect(() =>
      opsPlugin({ mcp: "ops-health" as unknown as string[] }),
    ).toThrow(expect.objectContaining({ rc: "RC5053" }));
  });

  /**
   * @case ops.mcp is on and no plugin serves tools
   * @preconditions ops.mcp true, the introspection tier a scope, no mcpPlugin()
   * @expectedResult The start fails with RC5003 naming the tool and how to serve it
   */
  test("fails the start when no plugin serves tools", async () => {
    t = await testContext()
      .with({
        servers: {
          default: {
            port: 0,
            host: "127.0.0.1",
            auth: {
              validator: () => ({
                kind: "custom",
                scheme: "bearer",
                subject: "operator",
              }),
            },
          },
        },
        ops: { tiers: { introspection: "ops:read" }, mcp: true },
      } as CraftConfig)
      .build();
    const failed = await t.startAndWaitReady().then(
      () => undefined,
      (error: unknown) => error as { rc?: string; message: string },
    );
    expect(failed?.rc).toBe("RC5003");
    expect(failed?.message).toContain("mcpPlugin()");
  });

  /**
   * @case An ops route declares a tool it cannot serve
   * @preconditions opsRoute with a dotted tool name; with a tool and no input; with a tool on POST
   * @expectedResult Each throws RC5053 before any ops service is looked up
   */
  test("refuses a tool with a bad name, no input or a body method", () => {
    const c = {
      lookup: () => undefined,
      routes: { register: () => undefined },
    } as unknown as Parameters<typeof opsRoute>[0];
    const base = {
      id: "acme.queues.list",
      tier: "introspection" as const,
      scope: "ops:queues:read" as const,
      path: "/queues",
      input: READ,
    };
    const noInput = {
      id: base.id,
      tier: base.tier,
      scope: base.scope,
      path: base.path,
    };
    const cases: Parameters<typeof opsRoute>[1][] = [
      { ...base, tool: { name: "acme.queues", description: "Queues." } },
      { ...noInput, tool: { name: "acme-queues", description: "Queues." } },
      {
        ...base,
        method: "POST",
        tool: { name: "acme-queues", description: "Queues." },
      },
    ];
    for (const options of cases) {
      expect(() =>
        opsRoute(c, options, (route) => route.to(() => undefined)),
      ).toThrow(expect.objectContaining({ rc: "RC5053" }));
    }
  });
});
