import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { testContext, waitFor, type TestContext } from "@routecraft/testing";
import { z } from "zod";
import {
  RUNNER_INVOCATION,
  TERMINAL_EXCHANGE_EVENTS,
  argv,
  craft,
  direct,
  file,
  http,
  httpResponse,
  isDeferred,
  noop,
  opsPlugin,
  outcome,
  refusedBy,
  timer,
  type AnyRouteBuilder,
  type ErrorHandler,
  type RunnerOutcome,
} from "../src/index.ts";
import { deferring } from "./helpers/deferral.ts";

const SECRET = "connect ECONNREFUSED db.internal:5432";

function boom(): never {
  throw new Error(SECRET);
}

const SCOPES = ["route", "step"] as const;
const HANDLERS = {
  value: () => ({ ok: "fallback" }),
  drop: () => outcome.drop("duplicate"),
  defer: () => outcome.defer({ ttl: "1h", message: "Waits for approval." }),
  refuse: () => outcome.refuse("The month is closed.", { kind: "conflict" }),
  fail: () => outcome.fail(),
  "fail with a body": () => outcome.fail({ body: { error: "upstream_down" } }),
  nothing: () => undefined,
} satisfies Record<string, ErrorHandler>;
type Name = keyof typeof HANDLERS;
const NAMES = Object.keys(HANDLERS) as Name[];

/** One route whose only step throws, with `handler` at the top or on that step. */
function failing(
  id: string,
  scope: (typeof SCOPES)[number],
  handler: ErrorHandler,
): AnyRouteBuilder {
  const start = craft().id(id);
  return scope === "route"
    ? start.error(handler).from(direct()).process(boom).to(noop())
    : start.from(direct()).error(handler).process(boom).to(noop());
}

describe("every outcome of .error(), per door", () => {
  let t: TestContext | undefined;

  afterEach(async () => {
    if (t) await t.stop();
    t = undefined;
  });

  /**
   * @case A route called by name ends in each way
   * @preconditions A step that throws an error naming a host, with the handler on the route and on the step
   * @expectedResult A value and a waiting run resolve; a drop rejects with RC5031, a refusal with one refusedBy() reads, a failure with neither, and each run has one terminal event
   */
  test.each(SCOPES)("direct() (%s)", async (scope) => {
    const events: string[] = [];
    t = await testContext()
      .with(deferring())
      .routes(NAMES.map((name) => failing(name, scope, HANDLERS[name])))
      .build();
    for (const event of TERMINAL_EXCHANGE_EVENTS) {
      t.ctx.on(event, () => {
        events.push(event.replace("route:exchange:", ""));
      });
    }
    await t.startAndWaitReady();
    const { client } = t;
    const call = async (name: Name) => {
      events.length = 0;
      const answer = await client.sendDirect(name, {}).then(
        (value) => ({ value }),
        (error: unknown) => ({ error: error as Error & { rc?: string } }),
      );
      return { answer, events: [...events] };
    };

    expect(await call("value")).toEqual({
      answer: { value: { ok: "fallback" } },
      events: ["completed"],
    });
    const waiting = await call("defer");
    expect("value" in waiting.answer && isDeferred(waiting.answer.value)).toBe(
      true,
    );
    expect(waiting.events).toEqual(["deferred"]);

    const dropped = await call("drop");
    expect("error" in dropped.answer && dropped.answer.error.rc).toBe("RC5031");
    expect(dropped.events).toEqual(["dropped"]);

    const refused = await call("refuse");
    expect(
      "error" in refused.answer && refusedBy(refused.answer.error),
    ).toEqual({
      routeId: "refuse",
      kind: "conflict",
      reason: "The month is closed.",
    });
    expect(refused.events).toEqual(["refused"]);

    for (const name of ["fail", "fail with a body", "nothing"] as const) {
      const failed = await call(name);
      if (!("error" in failed.answer)) throw new Error("expected a throw");
      expect(refusedBy(failed.answer.error)).toBeUndefined();
      expect(failed.answer.error.message).toContain(SECRET);
      expect(failed.events).toEqual(["failed"]);
    }
  });

  /**
   * @case An operator dispatches a route that ends in each way
   * @preconditions The ops surface with an open dispatch tier over the same routes
   * @expectedResult 200 for a value, 200 "dropped" for a drop, 202 for a waiting run, 409 with the reason for a conflict, 500 for a failure, and never the error's text
   */
  test.each(SCOPES)("ops dispatch (%s)", async (scope) => {
    let port = 0;
    t = await testContext()
      .on("server:listening", ({ details }) => {
        port = details.port;
      })
      .with({
        ...deferring(),
        servers: { default: { port: 0, host: "127.0.0.1" } },
        plugins: [opsPlugin({ tiers: { dispatch: true } })],
      })
      .routes(
        NAMES.map((name) =>
          failing(name.replaceAll(" ", "-"), scope, HANDLERS[name]),
        ),
      )
      .build();
    await t.startAndWaitReady();
    const dispatch = async (name: Name) => {
      const res = await fetch(
        `http://127.0.0.1:${port}/ops/routes/${name.replaceAll(" ", "-")}/exchanges`,
        { method: "POST", body: "{}" },
      );
      const text = await res.text();
      expect(text).not.toContain(SECRET);
      return { status: res.status, body: JSON.parse(text) as unknown };
    };

    expect(await dispatch("value")).toMatchObject({
      status: 200,
      body: { outcome: "completed", body: { ok: "fallback" } },
    });
    expect(await dispatch("drop")).toMatchObject({
      status: 200,
      body: { outcome: "dropped" },
    });
    expect(await dispatch("defer")).toMatchObject({
      status: 202,
      body: { outcome: "deferred" },
    });
    expect(await dispatch("refuse")).toMatchObject({
      status: 409,
      body: { code: "RC5068", reason: "The month is closed." },
    });
    for (const name of ["fail", "nothing"] as const) {
      expect(await dispatch(name)).toMatchObject({
        status: 500,
        body: { code: "RC5001" },
      });
    }
    expect((await dispatch("fail with a body")).status).toBe(500);
  });

  /**
   * @case A route run once from the command line ends in each way
   * @preconditions The same handlers behind .from(argv()), settled through the runner hand-off
   * @expectedResult One settled outcome per run: completed, dropped, deferred, refused with its kind and reason, or failed; a prescribed body rides along
   */
  test.each(SCOPES.flatMap((scope) => NAMES.map((name) => ({ scope, name }))))(
    "argv(): $name ($scope)",
    async ({ scope, name }) => {
      const outcomes: RunnerOutcome[] = [];
      const routes = craft().id("job");
      const handler = HANDLERS[name];
      t = await testContext()
        .with(deferring())
        .store(RUNNER_INVOCATION, {
          routeId: "job",
          argv: ["--id=1"],
          readStdin: () => Promise.resolve(undefined),
          settle: (settled) => void outcomes.push(settled),
        })
        .routes(
          scope === "route"
            ? routes.error(handler).from(argv()).process(boom).to(noop())
            : routes.from(argv()).error(handler).process(boom).to(noop()),
        )
        .build();
      await t.test();

      expect(outcomes).toHaveLength(1);
      const expected: Record<Name, object> = {
        value: { outcome: "completed", body: { ok: "fallback" } },
        drop: { outcome: "dropped" },
        defer: { outcome: "deferred" },
        refuse: {
          outcome: "refused",
          refusal: {
            kind: "refused",
            as: "conflict",
            reason: "The month is closed.",
          },
        },
        fail: { outcome: "failed" },
        "fail with a body": {
          outcome: "failed",
          body: { error: "upstream_down" },
        },
        nothing: { outcome: "failed" },
      };
      expect(outcomes[0]).toMatchObject(expected[name]);
    },
  );

  /**
   * @case A timer keeps ticking whatever one run ended as
   * @preconditions A timer that fires three times; every run throws, and the handler answers with one of the five outcomes
   * @expectedResult Three runs, each with its one terminal event
   */
  test.each([
    ["value", "completed"],
    ["drop", "dropped"],
    ["defer", "deferred"],
    ["refuse", "refused"],
    ["fail", "failed"],
  ] as const)("timer(): %s", async (name, ending) => {
    const events: string[] = [];
    t = await testContext()
      .with(deferring())
      .routes(
        craft()
          .id("tick")
          .error(HANDLERS[name])
          .from(timer({ interval: 1, repeatCount: 3 }))
          .process(boom)
          .to(noop()),
      )
      .build();
    for (const event of TERMINAL_EXCHANGE_EVENTS) {
      t.ctx.on(event, () => {
        events.push(event.replace("route:exchange:", ""));
      });
    }
    await t.startAndWaitReady();
    await waitFor(() => events.length === 3);

    expect(events).toEqual([ending, ending, ending]);
  });

  /**
   * @case A source that fails with its run, on a run the route refused
   * @preconditions file() in whole-file mode over a readable file; the step throws and .error() refuses or fails
   * @expectedResult A refusal is recorded as refused and the source ends normally, so nothing reaches context:error; a failure is reported for the run and again for the source it ends
   */
  test.each([
    ["refuse", "refused", 0],
    ["fail", "failed", 2],
  ] as const)("file(): %s", async (name, ending, contextErrors) => {
    const dir = await mkdtemp(join(tmpdir(), "outcome-file-"));
    try {
      const path = join(dir, "in.txt");
      await writeFile(path, "hello");
      const events: string[] = [];
      let errors = 0;
      t = await testContext()
        .with(deferring())
        .routes(
          craft()
            .id("reader")
            .error(HANDLERS[name])
            .from(file({ path }))
            .process(boom)
            .to(noop()),
        )
        .build();
      for (const event of TERMINAL_EXCHANGE_EVENTS) {
        t.ctx.on(event, () => {
          events.push(event.replace("route:exchange:", ""));
        });
      }
      t.ctx.on("context:error", () => {
        errors++;
      });
      await t.ctx.start().catch(() => undefined);

      expect(events).toEqual([ending]);
      expect(errors).toBe(contextErrors);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  /**
   * @case An ending whose answer is a stream
   * @preconditions http() routes whose handler drops, refuses or fails with a ReadableStream body, one listener slot for streams
   * @expectedResult The bytes reach the caller under the ending's status, and each stream gives its slot back
   */
  test("http() streams the answer of every ending", async () => {
    const bytes = () => new Response("a,b").body!;
    const headers = httpResponse({ contentType: "text/csv" });
    const endings = {
      drop: () => outcome.drop("empty", { body: bytes(), headers }),
      refuse: () =>
        outcome.refuse("closed", { kind: "conflict", body: bytes(), headers }),
      fail: () => outcome.fail({ body: bytes(), headers }),
    };
    let port = 0;
    t = await testContext()
      .on("server:listening", ({ details }) => {
        port = details.port;
      })
      .with({
        servers: {
          default: { port: 0, host: "127.0.0.1", maxStreamingRequests: 1 },
        },
        http: {},
      })
      .routes(
        Object.entries(endings).map(([id, handler]) =>
          craft()
            .id(id)
            .error(handler)
            .from(http({ path: `/${id}`, method: "GET" }))
            .process(boom)
            .to(noop()),
        ),
      )
      .build();
    await t.startAndWaitReady();

    for (const [id, status] of [
      ["drop", 200],
      ["refuse", 409],
      ["fail", 500],
    ] as const) {
      const response = await fetch(`http://127.0.0.1:${port}/${id}`);
      expect(response.status).toBe(status);
      expect(response.headers.get("content-type")).toBe("text/csv");
      expect(await response.text()).toBe("a,b");
    }
  });

  /**
   * @case A handler drops with an answer when .output() fails, with and without a split that nothing joined
   * @preconditions An http() route whose output schema refuses the body and whose handler answers outcome.drop() with a body and status 422
   * @expectedResult The caller gets the 422 and the body either way
   */
  test.each(["split", "single"])(
    "http() sends the answer of a drop after the output failed (%s)",
    async (which) => {
      let port = 0;
      const base = craft()
        .id("rejects")
        .error(() =>
          outcome.drop("no", {
            body: { why: "sorry" },
            headers: httpResponse({ status: 422 }),
          }),
        )
        .output({ body: z.number() })
        .from(http({ path: "/rejects", method: "POST" }));
      t = await testContext()
        .on("server:listening", ({ details }) => {
          port = details.port;
        })
        .with({
          servers: { default: { port: 0, host: "127.0.0.1" } },
          http: {},
        })
        .routes([
          which === "split"
            ? base.split(() => ["a", "b"]).to(noop())
            : base.to(noop()),
        ])
        .build();
      await t.startAndWaitReady();
      const response = await fetch(`http://127.0.0.1:${port}/rejects`, {
        method: "POST",
      });

      expect(response.status).toBe(422);
      expect(await response.json()).toEqual({ why: "sorry" });
    },
  );

  /**
   * @case An ending answered with a status that carries no body
   * @preconditions http() routes that answer 204 from a refusal, a failure and a drop, each with a stream as its body
   * @expectedResult 204, empty, without a content type, and the unread stream is cancelled
   */
  test("http() sends no content type with a 204", async () => {
    let cancelled = 0;
    const body = () =>
      new ReadableStream({
        cancel() {
          cancelled++;
        },
      });
    const headers = httpResponse({ status: 204 });
    const endings = {
      drop: () => outcome.drop("empty", { body: body(), headers }),
      refuse: () => outcome.refuse("closed", { body: body(), headers }),
      fail: () => outcome.fail({ body: body(), headers }),
      "refuse-plain": () => outcome.refuse("closed", { headers }),
    };
    let port = 0;
    t = await testContext()
      .on("server:listening", ({ details }) => {
        port = details.port;
      })
      .with({
        servers: { default: { port: 0, host: "127.0.0.1" } },
        http: {},
      })
      .routes(
        Object.entries(endings).map(([id, handler]) =>
          craft()
            .id(id)
            .error(handler)
            .from(http({ path: `/${id}`, method: "GET" }))
            .process(boom)
            .to(noop()),
        ),
      )
      .build();
    await t.startAndWaitReady();

    for (const id of Object.keys(endings)) {
      const response = await fetch(`http://127.0.0.1:${port}/${id}`);
      expect(response.status).toBe(204);
      expect(response.headers.get("content-type")).toBeNull();
      expect(await response.text()).toBe("");
    }
    expect(cancelled).toBe(3);
  });
});
