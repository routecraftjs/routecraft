import { afterEach, describe, expect, expectTypeOf, test } from "bun:test";
import { testContext, type TestContext } from "@routecraft/testing";
import {
  callerRefusalOf,
  defineProject,
  definePlugin,
  direct,
  http,
  isHookRefusal,
  noop,
  refuse,
  step,
  type Body,
  type CraftConfig,
  type RefusalKind,
  type TypedStep,
} from "../src/index.ts";
import { DefaultExchange, OperationType } from "../src/exchange.ts";
import { anonymousOrigin as origin } from "./helpers/authority.ts";
import { listen } from "./helpers/listen.ts";

/** What a failed send rejected with, for reading its code and cause. */

const failure = (run: Promise<unknown>): Promise<any> =>
  run.then(
    () => undefined,
    (error: unknown) => error,
  );

/** An outage, as a plugin's own client would report it. */
class Unreachable extends Error {}

/**
 * A plugin whose `.guard()` step checks the caller and refuses with a kind,
 * the way an access plugin's provider-token step answers "not allowed" or
 * "sign in again", and throws a plain error for an outage so `.retry()`
 * still applies. `attempts` counts every run of the step.
 */
function guardPlugin(
  answer: (body: unknown) => "ok" | RefusalKind | "throw-plain" | "return",
) {
  const attempts: string[] = [];
  const plugin = definePlugin({
    id: "test.guard",
    steps: {
      guard: () =>
        step<Body, Body>(
          (exchange) => {
            const verdict = answer(exchange.body);
            attempts.push(verdict);
            if (verdict === "ok") return exchange.body;
            if (verdict === "throw-plain") throw new Unreachable("down");
            if (verdict === "return") {
              return refuse("Returned refusal.", { kind: "forbidden" });
            }
            throw refuse(`Refused as ${verdict}.`, { kind: verdict });
          },
          { refuses: true },
        ),
    },
  });
  return { plugin, attempts };
}

/**
 * A plugin step declared `refuses: true` answers the caller as a
 * `.validate()` step does: a refusal it throws or returns fails the run with
 * `RC5068` bound to the route, and any other error stays the instance's.
 */
describe("a plugin step that refuses the caller", () => {
  let t: TestContext | undefined;

  afterEach(async () => {
    await t?.stop();
    t = undefined;
  });

  /**
   * @case A refuses step throws refuse() with a kind
   * @preconditions A project installing the guard plugin; route "send" calls .guard(), which throws refuse(reason, { kind: "unauthenticated" })
   * @expectedResult RC5068 whose bound detail has origin "step", the method name as the hook, slot "pipeline", the route id, the kind and the reason; callerRefusalOf classifies it for "send" only
   */
  test("raises RC5068 named after the step for a thrown refusal", async () => {
    const { plugin } = guardPlugin(() => "unauthenticated");
    const project = defineProject({ plugins: [plugin] });
    t = await testContext()
      .with(project.config)
      .routes(project.craft().id("send").from(direct()).guard().to(noop()))
      .build();
    await t.startAndWaitReady();

    const error = await failure(t.client.sendDirect("send", {}));

    expect(error.rc).toBe("RC5068");
    expect(isHookRefusal(error.cause)).toBe(true);
    expect(error.cause.refused).toEqual({
      origin: "step",
      hook: "guard",
      slot: "pipeline",
      routeId: "send",
      kind: "unauthenticated",
      reason: "Refused as unauthenticated.",
    });
    expect(
      callerRefusalOf(error, { ...origin("send"), credentialCouldHelp: true }),
    ).toEqual({
      kind: "refused",
      as: "unauthenticated",
      reason: "Refused as unauthenticated.",
    });
    expect(callerRefusalOf(error, origin("other"))).toBeUndefined();
  });

  /**
   * @case A refuses step returns refuse()
   * @preconditions The guard step returns refuse(reason, { kind: "forbidden" }); a later step records the body it receives
   * @expectedResult RC5068 classified as forbidden with the reason, and the refusal never reaches the next step as the body
   */
  test("raises RC5068 for a returned refusal and never passes it on", async () => {
    const { plugin } = guardPlugin(() => "return");
    const project = defineProject({ plugins: [plugin] });
    const seen: unknown[] = [];
    t = await testContext()
      .with(project.config)
      .routes(
        project
          .craft()
          .id("send")
          .from(direct())
          .guard()
          .tap((ex) => {
            seen.push(ex.body);
          })
          .to(noop()),
      )
      .build();
    await t.startAndWaitReady();

    const error = await failure(t.client.sendDirect("send", {}));

    expect(error.rc).toBe("RC5068");
    expect(callerRefusalOf(error, origin("send"))).toEqual({
      kind: "refused",
      as: "forbidden",
      reason: "Returned refusal.",
    });
    expect(seen).toEqual([]);
  });

  /**
   * @case A step without refuses: true throws or returns refuse()
   * @preconditions Two plugin steps built with step() and no refuses option: one throws refuse(), one returns it
   * @expectedResult Both behave as before the option existed: the thrown one fails as the instance's (callerRefusalOf undefined), the returned one becomes the body
   */
  test("leaves a refusal from an undeclared step as any other value", async () => {
    const plain = definePlugin({
      id: "test.plain",
      steps: {
        throwing: () =>
          step<Body, Body>(() => {
            throw refuse("Not declared.");
          }),
        returning: () =>
          step<Body, unknown>(() => refuse("Not declared either.")),
      },
    });
    const project = defineProject({ plugins: [plain] });
    t = await testContext()
      .with(project.config)
      .routes([
        project.craft().id("thrown").from(direct()).throwing().to(noop()),
        project.craft().id("returned").from(direct()).returning().to(noop()),
      ])
      .build();
    await t.startAndWaitReady();

    const error = await failure(t.client.sendDirect("thrown", {}));
    expect(error.rc).not.toBe("RC5068");
    expect(callerRefusalOf(error, origin("thrown"))).toBeUndefined();

    const body = (await t.client.sendDirect("returned", {})) as {
      reason?: string;
    };
    expect(body.reason).toBe("Not declared either.");
  });

  /**
   * @case A refuses step throws a plain error under .retry()
   * @preconditions .retry({ maxAttempts: 3, backoff: 1 }) wraps a guard step that throws a plain error on every run
   * @expectedResult The step runs three times, as any step does, and the run fails as the instance's with the plain error as the cause, not as a refusal
   */
  test("keeps a plain error retryable and the instance's", async () => {
    const { plugin, attempts } = guardPlugin(() => "throw-plain");
    const project = defineProject({ plugins: [plugin] });
    t = await testContext()
      .with(project.config)
      .routes(
        project
          .craft()
          .id("send")
          .from(direct())
          .retry({ maxAttempts: 3, backoff: 1 })
          .guard()
          .to(noop()),
      )
      .build();
    await t.startAndWaitReady();

    const error = await failure(t.client.sendDirect("send", {}));

    expect(attempts).toEqual(["throw-plain", "throw-plain", "throw-plain"]);
    expect(error.rc).not.toBe("RC5068");
    expect(error.cause).toBeInstanceOf(Unreachable);
    expect(callerRefusalOf(error, origin("send"))).toBeUndefined();
  });

  /**
   * @case A refuses step refuses under .retry()
   * @preconditions .retry({ maxAttempts: 3, backoff: 1 }) wraps a guard step that refuses as forbidden
   * @expectedResult The step runs once: RC5068 is not retryable, so a refusal reaches the caller without being retried
   */
  test("never retries a refusal", async () => {
    const { plugin, attempts } = guardPlugin(() => "forbidden");
    const project = defineProject({ plugins: [plugin] });
    t = await testContext()
      .with(project.config)
      .routes(
        project
          .craft()
          .id("send")
          .from(direct())
          .retry({ maxAttempts: 3, backoff: 1 })
          .guard()
          .to(noop()),
      )
      .build();
    await t.startAndWaitReady();

    const error = await failure(t.client.sendDirect("send", {}));

    expect(attempts).toEqual(["forbidden"]);
    expect(error.rc).toBe("RC5068");
  });

  /**
   * @case A refusal from a refuses step on a nested direct() route
   * @preconditions Route "outer" forwards to "inner" with .to(direct("inner")); inner's guard step refuses
   * @expectedResult The refusal is bound to "inner": callerRefusalOf is undefined for "outer" and classifies for "inner"
   */
  test("keeps a nested route's refusal the instance's at the outer door", async () => {
    const { plugin } = guardPlugin(() => "forbidden");
    const project = defineProject({ plugins: [plugin] });
    t = await testContext()
      .with(project.config)
      .routes([
        project.craft().id("outer").from(direct()).to(direct("inner")),
        project.craft().id("inner").from(direct()).guard().to(noop()),
      ])
      .build();
    await t.startAndWaitReady();

    const error = await failure(t.client.sendDirect("outer", {}));

    expect(error.rc).toBe("RC5068");
    expect(callerRefusalOf(error, origin("outer"))).toBeUndefined();
    expect(callerRefusalOf(error, origin("inner"))?.kind).toBe("refused");
  });

  /**
   * @case A refuses step's refusal and the route's own error handler
   * @preconditions Route "send" with .error() recording the error's code, then a guard step that refuses
   * @expectedResult The handler hears RC5068, as it hears any failure
   */
  test("reaches the route's error handler", async () => {
    const { plugin } = guardPlugin(() => "forbidden");
    const project = defineProject({ plugins: [plugin] });
    const heard: unknown[] = [];
    t = await testContext()
      .with(project.config)
      .routes(
        project
          .craft()
          .id("send")
          .error((error) => {
            heard.push((error as { rc?: string }).rc);
            return "handled";
          })
          .from(direct())
          .guard()
          .to(noop()),
      )
      .build();
    await t.startAndWaitReady();

    await t.client.sendDirect("send", {});

    expect(heard).toEqual(["RC5068"]);
  });

  /**
   * @case A bare step(fn, { refuses: true }) with no label
   * @preconditions A refusing step built outside a plugin catalogue, run directly against an exchange
   * @expectedResult The refusal names the step "step"
   */
  test("names an unlabelled step 'step'", async () => {
    const bare = step<unknown, unknown>(
      () => {
        throw refuse("No.");
      },
      { refuses: true },
    );
    const error = await bare
      .execute(new DefaultExchange(undefined as never, { body: {} }), {
        signal: new AbortController().signal,
      } as never)
      .catch((e: unknown) => e);

    expect((error as { rc?: string }).rc).toBe("RC5068");
    expect((error as Error).message).toContain("The step step refused");
  });

  /**
   * @case The types of a refusing step
   * @preconditions step() with refuses: true returning Out or a refusal, combined with defers; a raw step with refuses, literal or held in a variable; a plain step returning a refusal under an explicit Out
   * @expectedResult The refusing forms compile and keep Out; the raw form and an explicit Out without refuses are compile errors
   */
  test("types a refusing step", () => {
    const refusing = step<{ id: string }, { id: string }>(
      (exchange) =>
        exchange.body.id === "" ? refuse("No id.") : exchange.body,
      { refuses: true },
    );
    expectTypeOf(refusing).toEqualTypeOf<
      TypedStep<{ id: string }, { id: string }>
    >();

    const deferring = step<{ id: string }, { id: string }>(
      (exchange) => (exchange.body.id === "" ? refuse("No.") : exchange.body),
      { refuses: true, defers: { revival: "this-step" } },
    );
    expectTypeOf(deferring).toEqualTypeOf<
      TypedStep<{ id: string }, { id: string }>
    >();

    const typeOnly = () => {
      // @ts-expect-error without refuses: true a refusal is not an Out
      step<{ id: string }, { id: string }>(() => refuse("No."));
      step<unknown, unknown>(
        {
          operation: OperationType.PROCESS,
          adapter: { adapterId: "test.raw" },
          execute: async (exchange) => ({ kind: "continue", exchange }),
        },
        // @ts-expect-error a raw step refuses through a validate hook, not this option
        { refuses: true },
      );
      const options = { refuses: true } as const;
      step<unknown, unknown>(
        {
          operation: OperationType.PROCESS,
          adapter: { adapterId: "test.raw" },
          execute: async (exchange) => ({ kind: "continue", exchange }),
        },
        // @ts-expect-error nor through options held in a variable
        options,
      );
    };
    void typeOnly;
  });
});

/**
 * The `http()` source maps a refusing step's `RC5068` exactly as a
 * `.validate()` refusal: the status its kind maps to, the code and the
 * reason, and `unauthenticated` as `forbidden` because the door reads no
 * credential, so no step can make it challenge the caller.
 */
describe("a refusing plugin step behind the http() source", () => {
  let t: TestContext | undefined;

  afterEach(async () => {
    await t?.stop();
    t = undefined;
  });

  async function boot(kind: RefusalKind): Promise<number> {
    const { plugin } = guardPlugin(() => kind);
    const project = defineProject({ plugins: [plugin] });
    t = await testContext()
      .with({
        ...project.config,
        servers: { default: { port: 0 } },
        http: {},
      } as CraftConfig)
      .routes(
        project
          .craft()
          .id("send")
          .from(http({ path: "/send", method: "POST" }))
          .guard()
          .to(noop()),
      )
      .build();
    return listen(t);
  }

  /**
   * @case The step refuses as forbidden, unavailable and unauthenticated
   * @preconditions An http() route whose guard step refuses with the given kind
   * @expectedResult 403 forbidden, 503 unavailable, and 403 for unauthenticated with no WWW-Authenticate challenge, each with the RC5068 code and the reason
   */
  test.each([
    ["forbidden", 403, "forbidden"],
    ["unavailable", 503, "service unavailable"],
    ["unauthenticated", 403, "forbidden"],
  ] as const)(
    "answers a %s refusal with its status",
    async (kind, status, word) => {
      const port = await boot(kind);
      const res = await fetch(`http://127.0.0.1:${port}/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });

      expect(res.status).toBe(status);
      expect(res.headers.get("www-authenticate")).toBeNull();
      expect(await res.json()).toEqual({
        error: word,
        code: "RC5068",
        reason: `Refused as ${kind}.`,
      });
    },
  );
});
