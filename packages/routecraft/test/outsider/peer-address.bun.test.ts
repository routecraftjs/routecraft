import { afterEach, describe, expect, test } from "bun:test";
import {
  byPeerAddress,
  craft,
  direct,
  http,
  peerAddressOf,
} from "@routecraft/routecraft";
import { bootServer, type TestContext } from "@routecraft/testing";

/** Echoes the caller's address, limited to one call a minute per address. */
const whoami = craft()
  .id("whoami")
  .throttle({ rate: 1, per: "minute", mode: "reject", key: byPeerAddress })
  .from(http({ path: "/whoami", method: "GET" }))
  .transform((_body, ex) => ({ peer: peerAddressOf(ex) ?? null }));

describe("outsider: the caller's address on an http() exchange", () => {
  let t: TestContext | undefined;

  afterEach(async () => {
    await t?.stop();
    t = undefined;
  });

  async function boot(trustedProxies?: number): Promise<string> {
    const booted = await bootServer((builder) =>
      builder
        .with({
          servers: {
            default: {
              port: 0,
              host: "127.0.0.1",
              ...(trustedProxies === undefined ? {} : { trustedProxies }),
            },
          },
          http: {},
        })
        .routes(whoami),
    );
    t = booted.ctx;
    return `http://127.0.0.1:${String(booted.port)}`;
  }

  /**
   * @case A direct caller with a forged X-Forwarded-For
   * @preconditions A server with no trusted proxies; a route echoing its peer address and throttled per address
   * @expectedResult The peer is the socket's loopback address, not the header's; the second call is refused with 429 whatever the header claims
   */
  test("ignores X-Forwarded-For without trusted proxies", async () => {
    const base = await boot();
    const first = await fetch(`${base}/whoami`, {
      headers: { "x-forwarded-for": "198.51.100.1" },
    });
    expect(first.status).toBe(200);
    const { peer } = (await first.json()) as { peer: string | null };
    expect(peer).not.toBeNull();
    expect(peer).not.toBe("198.51.100.1");
    expect(peer).toContain("127.0.0.1");

    const second = await fetch(`${base}/whoami`, {
      headers: { "x-forwarded-for": "198.51.100.2" },
    });
    expect(second.status).toBe(429);
  });

  /**
   * @case Callers behind one trusted proxy
   * @preconditions A server with `trustedProxies: 1`; a route echoing its peer address and throttled per address
   * @expectedResult The peer is the rightmost X-Forwarded-For entry; two addresses each get their own budget; a repeat from the first is refused with 429
   */
  test("keys the limit on the client a trusted proxy names", async () => {
    const base = await boot(1);
    const call = (forwarded: string) =>
      fetch(`${base}/whoami`, { headers: { "x-forwarded-for": forwarded } });

    const first = await call("6.6.6.6, 203.0.113.7");
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ peer: "203.0.113.7" });
    expect((await call("203.0.113.8")).status).toBe(200);
    expect((await call("7.7.7.7, 203.0.113.7")).status).toBe(429);
  });

  /**
   * @case A request that passed fewer proxies than declared
   * @preconditions A server with `trustedProxies: 2`; X-Forwarded-For holding one entry, as when the outer proxy is bypassed and the inner one appends the caller it saw
   * @expectedResult The peer is that one entry, which a proxy wrote, not the socket peer
   */
  test("reads the leftmost entry of a header shorter than the hop count", async () => {
    const base = await boot(2);
    const answer = await fetch(`${base}/whoami`, {
      headers: { "x-forwarded-for": "203.0.113.9" },
    });
    expect(await answer.json()).toEqual({ peer: "203.0.113.9" });
  });

  /**
   * @case A proxy count that is not a whole number of hops
   * @preconditions `trustedProxies: -1`, then `trustedProxies: 1.5`
   * @expectedResult The boot fails with RC5003 naming the option, both times
   */
  test("refuses a trustedProxies that is not a hop count", async () => {
    for (const hops of [-1, 1.5]) {
      await expect(boot(hops)).rejects.toMatchObject({
        rc: "RC5003",
        message: expect.stringMatching(/trustedProxies/),
      });
    }
  });
  /**
   * @case A route dispatched through the ops management API
   * @preconditions Open dispatch tier; a direct route echoing its peer address and throttled per address in reject mode
   * @expectedResult The first dispatch sees the caller's loopback address; the second answers 429 with Retry-After, as on the http() source
   */
  test("carries the address and the 429 through ops dispatch", async () => {
    const booted = await bootServer((builder) =>
      builder
        .with({
          servers: { default: { port: 0, host: "127.0.0.1" } },
          ops: { tiers: { dispatch: true } },
        })
        .routes(
          craft()
            .id("echo")
            .throttle({
              rate: 1,
              per: "minute",
              mode: "reject",
              key: byPeerAddress,
            })
            .from(direct())
            .transform((_body, ex) => ({ peer: peerAddressOf(ex) ?? null })),
        ),
    );
    t = booted.ctx;
    const url = `http://127.0.0.1:${String(booted.port)}/ops/routes/echo/exchanges`;
    const first = await fetch(url, { method: "POST", body: "{}" });
    expect(first.status).toBe(200);
    expect(JSON.stringify(await first.json())).toContain("127.0.0.1");
    const second = await fetch(url, { method: "POST", body: "{}" });
    expect(second.status).toBe(429);
    expect(second.headers.get("retry-after")).not.toBeNull();
  });
});
