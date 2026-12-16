import { afterEach, describe, expect, test } from "bun:test";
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
  type CraftConfig,
} from "../src/index.ts";
import {
  expectWireSnapshot,
  normalise,
  observeWire,
} from "./helpers/ops-wire.ts";

/**
 * What the `/ops` deferral resource answers, pinned on the wire.
 *
 * Written against the door before `/ops` became an http mount, so moving the
 * management handler behind the mount (and later converting the resources to
 * routes) shows up here as a diff of exactly what a client sees: status,
 * body, the headers a client acts on, and the discovery document. A change
 * here is either a regression or a break the ticket names; regenerate with
 * UPDATE_OPS_PARITY=1 only for the latter.
 */

const SNAPSHOT = join(import.meta.dir, "ops-parity.snapshot.json");
const SECRET = "ops-parity-secret-0123456789-abcdef";
const SIGNING = "ops-parity-signing-secret-please-change-me";
const Approval = z.object({ approved: z.boolean() });

/** The response headers a client acts on. */
describe("ops wire parity", () => {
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
          deferral: { secret: SECRET },
          ops: {
            tiers: gated
              ? { introspection: "ops:introspection", dispatch: false }
              : { introspection: true, dispatch: true },
          },
        } as CraftConfig)
        .routes([
          craft()
            .id("payout")
            .from(direct())
            .defer({ input: Approval, ttl: "72h" })
            .transform(() => ({ paid: true }))
            .to(noop()),
        ]),
    );
    t = booted.ctx;
    return `http://127.0.0.1:${String(booted.port)}`;
  }

  /**
   * @case Every deferral path and refusal answers as it did before /ops became an http mount
   * @preconditions Two boots: one with the introspection tier open and two deferrals waiting; one with a jwt validator and the tier gated on `ops:introspection`
   * @expectedResult Status, body, client-relevant headers and the discovery document equal the committed snapshot, and the OpsHttpClient deferral calls return the same pages and refusal codes; the two one-item pages hold the first two deferrals of the full list, in order
   */
  test("the deferral resource answers as pinned", async () => {
    const observed: Record<string, unknown> = {};

    let base = await boot(false);
    await t!.client.sendDirect("payout", { amountCents: 1 });
    await t!.client.sendDirect("payout", { amountCents: 2 });

    observed["list"] = await observeWire(base, "/ops/deferrals");
    const first = await observeWire(base, "/ops/deferrals?limit=1");
    observed["first page"] = first;
    const raw = (await (
      await fetch(`${base}/ops/deferrals?limit=1`)
    ).json()) as { nextCursor?: string; items: Array<{ id: string }> };
    observed["second page"] = await observeWire(
      base,
      `/ops/deferrals?limit=1&after=${encodeURIComponent(raw.nextCursor ?? "")}`,
    );
    const second = (await (
      await fetch(
        `${base}/ops/deferrals?limit=1&after=${encodeURIComponent(raw.nextCursor ?? "")}`,
      )
    ).json()) as { items: Array<{ id: string }> };
    const all = (await (await fetch(`${base}/ops/deferrals`)).json()) as {
      items: Array<{ id: string }>;
    };
    expect([...raw.items, ...second.items].map((item) => item.id)).toEqual(
      all.items.slice(0, 2).map((item) => item.id),
    );
    observed["cursor under another filter"] = await observeWire(
      base,
      `/ops/deferrals?limit=1&state=all&after=${encodeURIComponent(raw.nextCursor ?? "")}`,
    );
    observed["bad state"] = await observeWire(
      base,
      "/ops/deferrals?state=bogus",
    );
    observed["bad cursor"] = await observeWire(
      base,
      "/ops/deferrals?after=garbage",
    );
    observed["bad limit"] = await observeWire(base, "/ops/deferrals?limit=0");
    observed["by route"] = await observeWire(base, "/ops/deferrals?route=nope");
    observed["one"] = await observeWire(
      base,
      `/ops/deferrals/${encodeURIComponent(raw.items[0]!.id)}`,
    );
    observed["unknown id needing encoding"] = await observeWire(
      base,
      `/ops/deferrals/${encodeURIComponent("a/b#c%d")}`,
    );
    observed["post"] = await observeWire(base, "/ops/deferrals", {
      method: "POST",
    });
    observed["head"] = await observeWire(base, "/ops/deferrals", {
      method: "HEAD",
    });
    observed["unknown resource"] = await observeWire(base, "/ops/nope");

    const client = createOpsHttpClient({ url: base });
    const page = await client.listDeferrals({ state: "all" });
    observed["client list"] = JSON.parse(
      normalise(JSON.stringify(page), base),
    ) as unknown;
    observed["client describe missing"] = await client
      .describeDeferral("a/b#c%d")
      .then(
        () => "resolved",
        (error: unknown) => rcCodeOf(error) ?? String(error),
      );
    await t!.stop();
    t = undefined;

    base = await boot(true);
    observed["gated, anonymous"] = await observeWire(base, "/ops/deferrals");
    const narrow = signHs256({ secret: SIGNING, claims: { scope: "other" } });
    observed["gated, wrong scope"] = await observeWire(base, "/ops/deferrals", {
      headers: { authorization: `Bearer ${narrow}` },
    });
    const operator = signHs256({
      secret: SIGNING,
      claims: { scope: "ops:introspection" },
    });
    observed["gated, operator"] = await observeWire(base, "/ops/deferrals", {
      headers: { authorization: `Bearer ${operator}` },
    });
    const capability = signHs256({
      secret: SIGNING,
      claims: { scope: "ops:deferrals:read" },
    });
    observed["gated, capability scope"] = await observeWire(
      base,
      "/ops/deferrals",
      { headers: { authorization: `Bearer ${capability}` } },
    );
    observed["gated, capability scope elsewhere"] = await observeWire(
      base,
      "/ops/routes",
      { headers: { authorization: `Bearer ${capability}` } },
    );
    observed["gated, disabled tier"] = await observeWire(
      base,
      "/ops/routes/payout/exchanges",
      {
        method: "POST",
        headers: { authorization: `Bearer ${operator}` },
      },
    );
    observed["discovery"] = await observeWire(
      base,
      "/.well-known/oauth-protected-resource/ops",
    );
    observed["client gated, anonymous"] = await createOpsHttpClient({
      url: base,
    })
      .listDeferrals()
      .then(
        () => "resolved",
        (error: unknown) => rcCodeOf(error) ?? String(error),
      );

    expectWireSnapshot(SNAPSHOT, observed);
  }, 30_000);
});
