import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { bootServer, signHs256, type TestContext } from "@routecraft/testing";
import {
  craft,
  createOpsHttpClient,
  direct,
  jwt,
  noop,
  rcCodeOf,
  simple,
  type CraftConfig,
} from "../src/index.ts";

/**
 * What `GET /ops/routes`, `GET /ops/routes/{id}` and `GET /ops/health` answer,
 * pinned on the wire.
 *
 * Written against the management handler before the route listing became
 * ops routes (#1023), so the move shows up here as a diff of what a client
 * sees. Regenerate with UPDATE_OPS_PARITY=1 only for a break the ticket names.
 */

const SNAPSHOT = join(import.meta.dir, "ops-routes-parity.snapshot.json");
const SIGNING = "ops-routes-parity-signing-secret-change-me";

const HEADERS = [
  "content-type",
  "cache-control",
  "allow",
  "www-authenticate",
  "retry-after",
];

interface Observed {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

function normalise(text: string, base: string): string {
  return text
    .replaceAll(base, "<base>")
    .replaceAll(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, "<time>")
    .replaceAll(/"uptime":[0-9.]+/g, '"uptime":"<n>"')
    .replaceAll(/"(next|nextCursor|after)":"[^"]+"/g, '"$1":"<cursor>"');
}

async function observe(
  base: string,
  path: string,
  init: RequestInit = {},
): Promise<Observed> {
  const res = await fetch(`${base}${path}`, init);
  const headers: Record<string, string> = {};
  for (const name of HEADERS) {
    const value = res.headers.get(name);
    if (value !== null) headers[name] = normalise(value, base);
  }
  const text = normalise(await res.text(), base);
  let body: unknown = text;
  try {
    body = text === "" ? null : JSON.parse(text);
  } catch {
    // A non-JSON body is pinned as text.
  }
  return { status: res.status, headers, body };
}

describe("ops route listing wire parity", () => {
  let t: TestContext | undefined;

  afterEach(async () => {
    await t?.stop();
    t = undefined;
  });

  async function boot(gated: boolean): Promise<string> {
    const booted = await bootServer((builder) =>
      builder
        .with({
          servers: {
            default: {
              port: 0,
              host: "127.0.0.1",
              ...(gated
                ? {
                    auth: jwt({
                      secret: SIGNING,
                      issuer: "https://idp.test",
                      audience: "https://api.test",
                    }),
                  }
                : {}),
            },
          },
          ops: {
            tiers: gated
              ? { introspection: "ops:introspection" }
              : { introspection: true },
          },
        } as CraftConfig)
        .routes([
          craft()
            .id("payout")
            .title("Payout")
            .description("Pay a supplier")
            .tag("finance")
            .input({ body: z.object({ amountCents: z.number() }) })
            .from(direct())
            .to(noop()),
          craft().id("ticker").from(simple("tick")).to(noop()),
          craft().id("secret").visibility("hidden").from(direct()).to(noop()),
        ]),
    );
    t = booted.ctx;
    return `http://127.0.0.1:${String(booted.port)}`;
  }

  /**
   * @case Every route-listing, describe and health-report path answers as it did before they became ops routes
   * @preconditions Two boots: one with the introspection tier open and three routes (dispatchable, not dispatchable, hidden); one with a jwt validator and the tier gated on `ops:introspection`
   * @expectedResult Status, body and client-relevant headers equal the committed snapshot, and the OpsHttpClient calls return the same values and refusal codes
   */
  test("the route listing answers as pinned", async () => {
    const observed: Record<string, unknown> = {};

    let base = await boot(false);
    observed["list"] = await observe(base, "/ops/routes");
    observed["dispatchable"] = await observe(
      base,
      "/ops/routes?dispatchable=true",
    );
    observed["not dispatchable"] = await observe(
      base,
      "/ops/routes?dispatchable=false",
    );
    observed["bad dispatchable"] = await observe(
      base,
      "/ops/routes?dispatchable=maybe",
    );
    observed["by id"] = await observe(base, "/ops/routes?id=payout");
    observed["by source"] = await observe(base, "/ops/routes?source=simple");
    observed["bad limit"] = await observe(base, "/ops/routes?limit=0");
    observed["nan limit"] = await observe(base, "/ops/routes?limit=abc");
    const first = (await (
      await fetch(`${base}/ops/routes?limit=1`)
    ).json()) as { nextCursor?: string };
    observed["first page"] = await observe(base, "/ops/routes?limit=1");
    observed["second page"] = await observe(
      base,
      `/ops/routes?limit=1&after=${encodeURIComponent(first.nextCursor ?? "")}`,
    );
    observed["bad cursor"] = await observe(base, "/ops/routes?after=garbage");
    observed["describe"] = await observe(base, "/ops/routes/payout");
    observed["describe hidden"] = await observe(base, "/ops/routes/secret");
    observed["describe unknown"] = await observe(
      base,
      `/ops/routes/${encodeURIComponent("a b#c")}`,
    );
    observed["describe malformed escape"] = await observe(
      base,
      "/ops/routes/%zz",
    );
    observed["post list"] = await observe(base, "/ops/routes", {
      method: "POST",
    });
    observed["head list"] = await observe(base, "/ops/routes", {
      method: "HEAD",
    });
    observed["delete describe"] = await observe(base, "/ops/routes/payout", {
      method: "DELETE",
    });

    const client = createOpsHttpClient({ url: base });
    observed["client list"] = await client.listRoutes();
    observed["client describe"] = await client.describeRoute("payout");
    observed["client describe missing"] = await client
      .describeRoute("nope")
      .then(
        () => "resolved",
        (error: unknown) => rcCodeOf(error) ?? String(error),
      );
    await t!.stop();
    t = undefined;

    base = await boot(true);
    observed["gated, anonymous"] = await observe(base, "/ops/routes");
    observed["gated, anonymous describe"] = await observe(
      base,
      "/ops/routes/payout",
    );
    const narrow = signHs256({ secret: SIGNING, claims: { scope: "other" } });
    observed["gated, wrong scope"] = await observe(base, "/ops/routes", {
      headers: { authorization: `Bearer ${narrow}` },
    });
    const operator = signHs256({
      secret: SIGNING,
      claims: { scope: "ops:introspection" },
    });
    observed["gated, operator"] = await observe(base, "/ops/routes", {
      headers: { authorization: `Bearer ${operator}` },
    });
    observed["gated, operator describe"] = await observe(
      base,
      "/ops/routes/payout",
      { headers: { authorization: `Bearer ${operator}` } },
    );
    observed["client gated, anonymous"] = await createOpsHttpClient({
      url: base,
    })
      .listRoutes()
      .then(
        () => "resolved",
        (error: unknown) => rcCodeOf(error) ?? String(error),
      );

    if (process.env["UPDATE_OPS_PARITY"] === "1") {
      writeFileSync(SNAPSHOT, `${JSON.stringify(observed, null, 2)}\n`);
    }
    expect(existsSync(SNAPSHOT)).toBe(true);
    expect(observed).toEqual(
      JSON.parse(readFileSync(SNAPSHOT, "utf8")) as Record<string, unknown>,
    );
  }, 30_000);
});
