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
  type CraftConfig,
} from "../src/index.ts";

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

/** Replace what differs per run (ids, times, ports, cursors) with placeholders. */
function normalise(text: string, base: string): string {
  return text
    .replaceAll(base, "<base>")
    .replaceAll(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g,
      "<uuid>",
    )
    .replaceAll(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, "<time>")
    .replaceAll(/"(next|nextCursor|cursor)":"[^"]+"/g, '"$1":"<cursor>"');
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

    observed["list"] = await observe(base, "/ops/deferrals");
    const first = await observe(base, "/ops/deferrals?limit=1");
    observed["first page"] = first;
    const raw = (await (
      await fetch(`${base}/ops/deferrals?limit=1`)
    ).json()) as { nextCursor?: string; items: Array<{ id: string }> };
    observed["second page"] = await observe(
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
    observed["cursor under another filter"] = await observe(
      base,
      `/ops/deferrals?limit=1&state=all&after=${encodeURIComponent(raw.nextCursor ?? "")}`,
    );
    observed["bad state"] = await observe(base, "/ops/deferrals?state=bogus");
    observed["bad cursor"] = await observe(
      base,
      "/ops/deferrals?after=garbage",
    );
    observed["bad limit"] = await observe(base, "/ops/deferrals?limit=0");
    observed["by route"] = await observe(base, "/ops/deferrals?route=nope");
    observed["one"] = await observe(
      base,
      `/ops/deferrals/${encodeURIComponent(raw.items[0]!.id)}`,
    );
    observed["unknown id needing encoding"] = await observe(
      base,
      `/ops/deferrals/${encodeURIComponent("a/b#c%d")}`,
    );
    observed["post"] = await observe(base, "/ops/deferrals", {
      method: "POST",
    });
    observed["head"] = await observe(base, "/ops/deferrals", {
      method: "HEAD",
    });
    observed["unknown resource"] = await observe(base, "/ops/nope");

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
    observed["gated, anonymous"] = await observe(base, "/ops/deferrals");
    const narrow = signHs256({ secret: SIGNING, claims: { scope: "other" } });
    observed["gated, wrong scope"] = await observe(base, "/ops/deferrals", {
      headers: { authorization: `Bearer ${narrow}` },
    });
    const operator = signHs256({
      secret: SIGNING,
      claims: { scope: "ops:introspection" },
    });
    observed["gated, operator"] = await observe(base, "/ops/deferrals", {
      headers: { authorization: `Bearer ${operator}` },
    });
    const capability = signHs256({
      secret: SIGNING,
      claims: { scope: "ops:deferrals:read" },
    });
    observed["gated, capability scope"] = await observe(
      base,
      "/ops/deferrals",
      { headers: { authorization: `Bearer ${capability}` } },
    );
    observed["gated, capability scope elsewhere"] = await observe(
      base,
      "/ops/routes",
      { headers: { authorization: `Bearer ${capability}` } },
    );
    observed["gated, disabled tier"] = await observe(
      base,
      "/ops/routes/payout/exchanges",
      {
        method: "POST",
        headers: { authorization: `Bearer ${operator}` },
      },
    );
    observed["discovery"] = await observe(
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

    if (process.env["UPDATE_OPS_PARITY"] === "1") {
      writeFileSync(SNAPSHOT, `${JSON.stringify(observed, null, 2)}\n`);
    }
    expect(existsSync(SNAPSHOT)).toBe(true);
    expect(observed).toEqual(
      JSON.parse(readFileSync(SNAPSHOT, "utf8")) as Record<string, unknown>,
    );
  }, 30_000);
});
