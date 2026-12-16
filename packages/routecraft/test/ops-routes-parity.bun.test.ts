import { afterEach, describe, test } from "bun:test";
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
import { expectWireSnapshot, observeWire } from "./helpers/ops-wire.ts";

/**
 * What `GET /ops/routes`, `GET /ops/routes/{id}` and `GET /ops/health`
 * answer, pinned on the wire: status, body, the headers a client acts on,
 * and the typed client's view of them.
 */

const SNAPSHOT = join(import.meta.dir, "ops-routes-parity.snapshot.json");
const SIGNING = "ops-routes-parity-signing-secret-change-me";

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
    observed["list"] = await observeWire(base, "/ops/routes");
    observed["dispatchable"] = await observeWire(
      base,
      "/ops/routes?dispatchable=true",
    );
    observed["not dispatchable"] = await observeWire(
      base,
      "/ops/routes?dispatchable=false",
    );
    observed["bad dispatchable"] = await observeWire(
      base,
      "/ops/routes?dispatchable=maybe",
    );
    observed["by id"] = await observeWire(base, "/ops/routes?id=payout");
    observed["by source"] = await observeWire(
      base,
      "/ops/routes?source=simple",
    );
    observed["bad limit"] = await observeWire(base, "/ops/routes?limit=0");
    observed["nan limit"] = await observeWire(base, "/ops/routes?limit=abc");
    const first = (await (
      await fetch(`${base}/ops/routes?limit=1`)
    ).json()) as { nextCursor?: string };
    observed["first page"] = await observeWire(base, "/ops/routes?limit=1");
    observed["second page"] = await observeWire(
      base,
      `/ops/routes?limit=1&after=${encodeURIComponent(first.nextCursor ?? "")}`,
    );
    observed["bad cursor"] = await observeWire(
      base,
      "/ops/routes?after=garbage",
    );
    observed["describe"] = await observeWire(base, "/ops/routes/payout");
    observed["describe hidden"] = await observeWire(base, "/ops/routes/secret");
    observed["describe unknown"] = await observeWire(
      base,
      `/ops/routes/${encodeURIComponent("a b#c")}`,
    );
    observed["describe malformed escape"] = await observeWire(
      base,
      "/ops/routes/%zz",
    );
    observed["post list"] = await observeWire(base, "/ops/routes", {
      method: "POST",
    });
    observed["head list"] = await observeWire(base, "/ops/routes", {
      method: "HEAD",
    });
    observed["delete describe"] = await observeWire(
      base,
      "/ops/routes/payout",
      {
        method: "DELETE",
      },
    );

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
    observed["gated, anonymous"] = await observeWire(base, "/ops/routes");
    observed["gated, anonymous describe"] = await observeWire(
      base,
      "/ops/routes/payout",
    );
    const narrow = signHs256({ secret: SIGNING, claims: { scope: "other" } });
    observed["gated, wrong scope"] = await observeWire(base, "/ops/routes", {
      headers: { authorization: `Bearer ${narrow}` },
    });
    const operator = signHs256({
      secret: SIGNING,
      claims: { scope: "ops:introspection" },
    });
    observed["gated, operator"] = await observeWire(base, "/ops/routes", {
      headers: { authorization: `Bearer ${operator}` },
    });
    observed["gated, operator describe"] = await observeWire(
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

    expectWireSnapshot(SNAPSHOT, observed);
  }, 30_000);
});
