import { describe, expect, test } from "bun:test";
import { testContext } from "@routecraft/testing";
import { HttpMountRegistry } from "../src/plugins/server/registry.ts";
import type { AuthResult } from "../src/plugins/http/auth.ts";
import { ingressHostOf } from "./helpers/authority.ts";
import { SAME_ORIGIN, cookie, memorySessions } from "./session/fixture";

describe("session admission is resolved once per request", () => {
  /**
   * @case A second authenticate() on one request reuses the first answer
   * @preconditions a raw mount with session() auth whose handler calls authenticate({ document: true }) and then authenticate()
   * @expectedResult both calls return the same result object, and resolve ran once with document: true
   */
  test("memoises the first call, hint included", async () => {
    const context = (await testContext().build()).ctx;
    const sessions = memorySessions();
    const ingress = new HttpMountRegistry("public", ingressHostOf(context));
    const seen: (AuthResult | undefined)[] = [];
    ingress.mountHttp({
      id: "app",
      auth: sessions.auth,
      claims: () => [{ kind: "prefix", path: "/" }],
      handler: async (_request, mount) => {
        seen.push(await mount.authenticate({ document: true }));
        seen.push(await mount.authenticate());
        return new Response(null, { status: 204 });
      },
    });
    ingress.validate();

    const value = sessions.mint("u1");
    const res = await ingress.dispatch(
      new Request("http://app.test/page", {
        headers: { ...SAME_ORIGIN, ...cookie(value) },
      }),
    );

    expect(res.status).toBe(204);
    expect(seen).toHaveLength(2);
    expect(seen[0]?.kind).toBe("admit");
    expect(seen[1]).toBe(seen[0]);
    expect(sessions.contexts).toEqual([{ document: true }]);
  });
});
