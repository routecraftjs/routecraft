import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, spyOn, test } from "bun:test";
import {
  createOpsHttpClient,
  OpsClientError,
  runtimeReplaysDroppedRequests,
} from "../src/plugins/ops/client.ts";

/**
 * Which runtimes need a dispatch taken out of the connection pool.
 *
 * `POST /ops/routes/{id}/exchanges` is not idempotent, and below Bun
 * 1.3.14 the runtime's own `fetch` re-sent a request on a fresh connection
 * when a reused keep-alive socket closed before any response byte arrived.
 * That happens beneath the layer this client classifies on, so the caller
 * saw one attempt and one `interrupted` failure while the route had run
 * twice. The client answers it by giving a dispatch its own connection,
 * leaving nothing for the runtime to re-send on.
 *
 * The policy itself is not observable on the wire and a connection count
 * is shared state in a single-process suite, so what is asserted here is
 * the decision. That the policy works end to end is the dropped-socket
 * suite below, which counts executions on a stand-in that serves its
 * inventory over keep-alive.
 */
describe("runtimeReplaysDroppedRequests", () => {
  /**
   * @case Node is never affected
   * @preconditions `null`, the contract for "not running on Bun". Not `undefined`, which the default parameter would replace with this suite's own Bun version
   * @expectedResult False. Node's `fetch` never re-sent a dropped non-idempotent request, so the embedding path pays nothing
   */
  test("says no when the runtime is not Bun", () => {
    expect(runtimeReplaysDroppedRequests(null)).toBe(false);
  });

  /**
   * @case Every Bun below the fix replays
   * @preconditions Versions on both sides of the 1.3.14 boundary, including the patch immediately below it and an older major line
   * @expectedResult True below, false at and above. The boundary is the release that refused the retry for non-idempotent methods
   */
  test("says yes below 1.3.14 and no from it on", () => {
    for (const version of ["1.0.0", "1.1.0", "1.2.20", "1.3.11", "1.3.13"]) {
      expect(runtimeReplaysDroppedRequests(version)).toBe(true);
    }
    for (const version of ["1.3.14", "1.3.20", "1.4.2", "2.0.0"]) {
      expect(runtimeReplaysDroppedRequests(version)).toBe(false);
    }
  });

  /**
   * @case A prerelease or build suffix is stripped before comparing
   * @preconditions Canary and build-metadata renderings on both sides of the boundary
   * @expectedResult The numeric version decides. A canary of a fixed line must not be charged a handshake, and a canary of an affected one must not escape the guard
   */
  test("compares the numeric version, not the suffix", () => {
    expect(runtimeReplaysDroppedRequests("1.3.14-canary.1")).toBe(false);
    expect(runtimeReplaysDroppedRequests("1.4.2+build.9")).toBe(false);
    expect(runtimeReplaysDroppedRequests("1.3.13-canary.1")).toBe(true);
  });

  /**
   * @case A version that cannot be read fails towards correctness
   * @preconditions Strings the parse cannot make three numbers of
   * @expectedResult True. Being wrong here costs a handshake per dispatch; being wrong the other way runs somebody's payout route twice
   */
  test("treats an unreadable version as affected", () => {
    for (const version of ["", "not-a-version", "1.x.0", "1.2.3.4"]) {
      expect(runtimeReplaysDroppedRequests(version)).toBe(true);
    }
  });

  /**
   * @case A version with segments missing, which the parse can still read
   * @preconditions "1", which reads as 1.0.0 rather than failing
   * @expectedResult True, but for the ordinary reason: 1.0.0 is below the boundary. Kept apart from the unreadable case above so neither test claims the other's reason
   */
  test("fills a missing minor and patch with zero", () => {
    expect(runtimeReplaysDroppedRequests("1")).toBe(true);
  });
});

describe("dispatch over a dropped connection", () => {
  /**
   * @case A connection lost after the request was sent is not retryable; one that never opened is
   * @preconditions A stand-in instance that serves its route inventory over keep-alive and, on dispatch, reads the body and drops the reused socket without answering; then the same instance gone entirely
   * @expectedResult The dropped dispatch fails `interrupted`; the dispatch against the closed port fails `unreachable`. The execution counter stays at one throughout, which is the half the runtime owns: a runtime that re-sends a non-idempotent POST on a fresh connection runs the route twice and tells the caller once. Run with the replay workaround on, and also off where the runtime does not replay a dropped POST
   */
  // On a runtime that replays a dropped POST, turning the workaround off is
  // the bug itself, so only the guarded case runs there.
  const modes = runtimeReplaysDroppedRequests() ? [true] : [false, true];

  test.each(modes)(
    "runs a dispatch once when its connection drops (workaround %p)",
    async (replaysDroppedRequests) => {
      let executions = 0;
      const summary = {
        id: "hello",
        sources: ["direct"],
        dispatchable: true,
        enabled: true,
        requiresPrincipal: false,
      };
      const fake = createServer((req, res) => {
        if (req.method === "POST") {
          req.on("data", () => undefined);
          req.on("end", () => {
            executions += 1;
            res.destroy();
          });
          return;
        }
        // Keep-alive on purpose, so a pooled socket is there for the dispatch
        // to reuse; closing every response would let the test pass without the fix.
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ items: [summary] }));
      });
      await new Promise<void>((resolve) =>
        fake.listen(0, "127.0.0.1", resolve),
      );
      let closed = false;
      const closeFake = () =>
        new Promise<void>((resolve) => {
          if (closed) return resolve();
          closed = true;
          fake.closeAllConnections();
          fake.close(() => resolve());
        });
      const port = (fake.address() as AddressInfo).port;
      const client = createOpsHttpClient({
        url: `http://127.0.0.1:${String(port)}`,
        replaysDroppedRequests,
      });

      try {
        expect(await client.listRoutes()).toHaveLength(1);
        const dropped = await client.dispatch("hello", { name: "x" }).then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(dropped).toBeInstanceOf(OpsClientError);
        expect((dropped as OpsClientError).kind).toBe("interrupted");
        expect(executions).toBe(1);

        await closeFake();
        const refused = await client.dispatch("hello", { name: "x" }).then(
          () => undefined,
          (error: unknown) => error,
        );
        expect((refused as OpsClientError).kind).toBe("unreachable");
        expect(executions).toBe(1);
      } finally {
        await closeFake();
      }
    },
  );

  /**
   * @case Only a request that must not be sent twice leaves the connection pool
   * @preconditions The global fetch replaced by a recorder; one client on a runtime that replays dropped requests and one on a runtime that does not, each listing routes (GET) and dispatching (POST)
   * @expectedResult The POST of the first client passes keepalive: false; its GET and both requests of the second client pass no keepalive
   */
  test("a dispatch opts out of keep-alive only where the runtime replays", async () => {
    const sent: { method: string; keepalive: unknown }[] = [];
    const recorder = spyOn(globalThis, "fetch").mockImplementation((async (
      _url: unknown,
      init?: RequestInit,
    ) => {
      sent.push({ method: init!.method!, keepalive: init!.keepalive });
      return Response.json({
        items: [
          {
            id: "hello",
            sources: ["direct"],
            dispatchable: true,
            enabled: true,
            requiresPrincipal: false,
          },
        ],
      });
    }) as unknown as typeof fetch);
    const requestsOf = async (replaysDroppedRequests: boolean) => {
      sent.length = 0;
      const client = createOpsHttpClient({
        url: "http://127.0.0.1:1",
        replaysDroppedRequests,
      });
      await client.listRoutes();
      await client.dispatch("hello", {}).catch(() => undefined);
      return Object.fromEntries(sent.map((r) => [r.method, r.keepalive]));
    };
    try {
      expect(await requestsOf(true)).toEqual({ GET: undefined, POST: false });
      expect(await requestsOf(false)).toEqual({
        GET: undefined,
        POST: undefined,
      });
    } finally {
      recorder.mockRestore();
    }
  });
});

describe("listRoutes", () => {
  /**
   * @case An instance that hands out the same cursor again does not hang the listing
   * @preconditions A stand-in whose every page carries the cursor "again"
   * @expectedResult The walk stops with an error naming the repeated cursor after the second page
   */
  test("refuses a repeated cursor", async () => {
    let pages = 0;
    const fake = createServer((_req, res) => {
      pages += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ items: [], nextCursor: "again" }));
    });
    await new Promise<void>((done) => fake.listen(0, "127.0.0.1", done));
    const { port } = fake.address() as AddressInfo;
    try {
      const walk = createOpsHttpClient({
        url: `http://127.0.0.1:${String(port)}`,
      }).listRoutes();
      expect(
        await walk.catch((error: unknown) => (error as Error).message),
      ).toMatch(/repeated a pagination cursor/);
      expect(pages).toBe(2);
    } finally {
      fake.closeAllConnections();
      fake.close();
    }
  });
});
