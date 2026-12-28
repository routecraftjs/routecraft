import {
  describe,
  test,
  expect,
  afterAll,
  afterEach,
  beforeAll,
} from "bun:test";
import type { TestContext } from "@routecraft/testing";
import {
  craft,
  http,
  site,
  type AnyRouteBuilder,
} from "@routecraft/routecraft";
import { bootSite, removeTempDirs, writeSite } from "./site/fixture";

afterAll(removeTempDirs);

let dir: string;
beforeAll(() => {
  dir = writeSite();
});

describe("http route specificity", () => {
  let t: TestContext | undefined;
  afterEach(async () => {
    await t?.stop();
    t = undefined;
  });

  async function serve(routes: AnyRouteBuilder[]) {
    const bound = await bootSite({ routes });
    t = bound.ctx;
    return bound;
  }

  const answering = (id: string, path: string, method = "GET") =>
    craft()
      .id(id)
      .from(http({ path, method: method as "GET" }))
      .transform(() => id);

  /**
   * @case The most specific pattern answers whatever the registration order
   * @preconditions /orders/:id, /orders/new and /orders/*rest registered in both orders
   * @expectedResult /orders/new reaches the literal, /orders/7 the param, /orders/7/items the rest route
   */
  test("prefers literal over param over rest in either order", async () => {
    for (const order of [
      ["param", "literal", "rest"],
      ["rest", "literal", "param"],
    ]) {
      const routes = {
        param: answering("param", "/orders/:id"),
        literal: answering("literal", "/orders/new"),
        rest: answering("rest", "/orders/*rest"),
      } as Record<string, AnyRouteBuilder>;
      const bound = await serve(order.map((name) => routes[name]!));
      expect(await (await fetch(bound.url("/orders/new"))).text()).toBe(
        "literal",
      );
      expect(await (await fetch(bound.url("/orders/7"))).text()).toBe("param");
      expect(await (await fetch(bound.url("/orders/7/items"))).text()).toBe(
        "rest",
      );
      await t!.stop();
      t = undefined;
    }
  });

  /**
   * @case 405 lists every matching method
   * @preconditions GET /things/:id and DELETE /things/*rest
   * @expectedResult PUT /things/1 answers 405 with Allow GET, DELETE
   */
  test("lists every matching method on a 405", async () => {
    const bound = await serve([
      answering("get-thing", "/things/:id"),
      answering("delete-things", "/things/*rest", "DELETE"),
    ]);
    const res = await fetch(bound.url("/things/1"), { method: "PUT" });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET, DELETE");
  });

  /**
   * @case Two routes of the same shape are refused
   * @preconditions GET /orders/:id beside GET /orders/:orderId, and /files/*rest beside /files/*path
   * @expectedResult the context fails to start with RC5003 naming both routes
   */
  test("refuses two patterns of the same shape", async () => {
    await expect(
      serve([
        answering("a", "/orders/:id"),
        answering("b", "/orders/:orderId"),
      ]),
    ).rejects.toThrow(
      /duplicate route GET \/orders\/: \(already claimed by "a"\)/,
    );
    await expect(
      serve([answering("a", "/files/*rest"), answering("b", "/files/*path")]),
    ).rejects.toThrow(/already claimed by "a"/);
  });

  /**
   * @case HEAD on a site route and on an application route
   * @preconditions a site at "/" and an application GET /api/todos, in both registration orders
   * @expectedResult HEAD /app.js answers 200 from the site; HEAD /api/todos answers 405 and the application handler never runs
   */
  test("answers HEAD only from the GET that would answer", async () => {
    for (const reversed of [false, true]) {
      let ran = 0;
      const routes: AnyRouteBuilder[] = [
        craft().id("web").from(site({ dir })),
        craft()
          .id("todos")
          .from(http({ path: "/api/todos" }))
          .transform(() => {
            ran++;
            return [];
          }),
      ];
      const bound = await serve(reversed ? routes.reverse() : routes);
      expect(
        (await fetch(bound.url("/app.js"), { method: "HEAD" })).status,
      ).toBe(200);
      const head = await fetch(bound.url("/api/todos"), { method: "HEAD" });
      expect(head.status).toBe(405);
      expect(ran).toBe(0);
      await t!.stop();
      t = undefined;
    }
  });

  /**
   * @case An application route other than a site keeps refusing HEAD
   * @preconditions only GET /plain
   * @expectedResult HEAD /plain answers 405
   */
  test("keeps HEAD 405 on an ordinary application route", async () => {
    const bound = await serve([answering("plain", "/plain")]);
    expect((await fetch(bound.url("/plain"), { method: "HEAD" })).status).toBe(
      405,
    );
  });

  /**
   * @case A literal route that left no longer answers, though it answered before
   * @preconditions /orders/new and /orders/:id, /orders/new asked twice, then its route stopped
   * @expectedResult The param route answers /orders/new, and still answers it the next time
   */
  test("forgets a literal route that stopped", async () => {
    const bound = await serve([
      answering("param", "/orders/:id"),
      answering("literal", "/orders/new"),
    ]);
    const ask = async () => (await fetch(bound.url("/orders/new"))).text();
    expect([await ask(), await ask()]).toEqual(["literal", "literal"]);
    await t!.ctx.getRouteById("literal")!.stop();
    expect([await ask(), await ask()]).toEqual(["param", "param"]);
  });

  /**
   * @case A method nobody serves on a literal path still answers 405 after a hit
   * @preconditions GET /orders/new, asked with GET first
   * @expectedResult POST answers 405 and names GET; HEAD answers 405
   */
  test("keeps methods apart on a literal path", async () => {
    const bound = await serve([answering("literal", "/orders/new")]);
    const url = bound.url("/orders/new");
    expect((await fetch(url)).status).toBe(200);
    const post = await fetch(url, { method: "POST" });
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET");
    expect((await fetch(url, { method: "HEAD" })).status).toBe(405);
  });
});
