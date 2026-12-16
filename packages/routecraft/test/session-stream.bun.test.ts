import { describe, test, expect, afterEach } from "bun:test";
import type { TestContext } from "@routecraft/testing";
import { craft, http, noop, opsPlugin } from "@routecraft/routecraft";
import { bootSite } from "./site/fixture";
import { SAME_ORIGIN, cookie, memorySessions } from "./session/fixture";

/** An endless stream, so only the server can end it. */
const endless = () =>
  craft()
    .id("endless")
    .from(http({ path: "/endless", method: "GET" }))
    .transform(async function* () {
      for (;;) {
        yield { data: "tick" };
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    })
    .to(noop());

/** Read until the body ends, or give up after `ms`; true when it ended. */
async function endsWithin(res: Response, ms: number): Promise<boolean> {
  const reader = res.body!.getReader();
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const step = await Promise.race([
      reader.read(),
      new Promise<{ done: false }>((resolve) =>
        setTimeout(() => resolve({ done: false }), 100),
      ),
    ]);
    if (step.done) return true;
  }
  await reader.cancel();
  return false;
}

describe("streams admitted on a session", () => {
  let t: TestContext | undefined;
  afterEach(async () => {
    await t?.stop();
    t = undefined;
  });

  /**
   * @case A revoke closes an open stream
   * @preconditions an endless http() stream admitted on a live cookie; the provider revokes the session
   * @expectedResult the body ends without the client asking
   */
  test("closes on revoked", async () => {
    const sessions = memorySessions();
    const bound = await bootSite({
      routes: endless(),
      http: { auth: sessions.auth },
    });
    t = bound.ctx;
    const value = sessions.mint("u1");
    const res = await fetch(bound.url("/endless"), {
      headers: { ...SAME_ORIGIN, ...cookie(value) },
    });
    expect(res.status).toBe(200);
    setTimeout(() => sessions.revoke(value), 100);
    expect(await endsWithin(res, 3000)).toBe(true);
  });

  /**
   * @case A stream closes at the session's expiresAt
   * @preconditions a session whose principal expires one second out
   * @expectedResult the body ends on its own
   */
  test("closes at expiresAt", async () => {
    const sessions = memorySessions();
    const bound = await bootSite({
      routes: endless(),
      http: { auth: sessions.auth },
    });
    t = bound.ctx;
    const res = await fetch(bound.url("/endless"), {
      headers: {
        ...SAME_ORIGIN,
        ...cookie(sessions.mint("u1", { ttlSec: 1 })),
      },
    });
    expect(res.status).toBe(200);
    expect(await endsWithin(res, 4000)).toBe(true);
  });

  /**
   * @case The ops tail closes on a revoke
   * @preconditions ops.auth is the session; the events tier requires a scope the session holds; the session is revoked mid-tail
   * @expectedResult the tail ends without the client asking
   */
  test("closes the ops tail on revoked", async () => {
    const sessions = memorySessions();
    const bound = await bootSite({
      routes: endless(),
      extra: {
        plugins: [
          opsPlugin({
            auth: sessions.auth,
            tiers: { events: "ops:events" },
          }),
        ],
      },
    });
    t = bound.ctx;
    const value = sessions.mint("op", { scopes: ["ops:events"] });
    const res = await fetch(bound.url("/ops/events"), {
      headers: { ...SAME_ORIGIN, ...cookie(value) },
    });
    expect(res.status).toBe(200);
    setTimeout(() => sessions.revoke(value), 100);
    expect(await endsWithin(res, 3000)).toBe(true);
  });
});
