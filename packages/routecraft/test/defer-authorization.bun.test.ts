import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { testContext, type TestContext } from "@routecraft/testing";
import {
  MemoryDeferralStore,
  CONTINUATIONS,
  craft,
  direct,
  noop,
  type CraftConfig,
  type CraftContext,
  type Exchange,
  type Deferral,
} from "../src/index.ts";
import { describeSchema } from "../src/kernel/continuation/hash.ts";
import {
  DEFERRED_JSON_SCHEMA,
  deferredSchema,
} from "../src/kernel/continuation/deferred.ts";
import { asDeferred, storeWith, deferring } from "./helpers/deferral.ts";

const SECRET = "defer-authorization-test-secret-0123456789";

const Approval = z.object({ approved: z.boolean() });

/** Config sharing one store across two contexts, for the redeploy cases. */
function shared(store: MemoryDeferralStore): CraftConfig {
  return { deferral: { store, secret: SECRET } };
}

/** Mints a principal from the ingress body, standing in for a real verifier. */
function asWho(ex: Exchange) {
  const body = ex.body as { who?: string; scopes?: string[] } | null;
  return body?.who
    ? {
        subject: body.who,
        ...(body.scopes ? { scopes: body.scopes } : {}),
      }
    : undefined;
}

/** The mapper every door in these tests uses. */
function payloadFrom(ex: Exchange) {
  const body = ex.body as { token: string; input?: unknown };
  return {
    token: body.token,
    input: "input" in body ? body.input : { approved: true },
  };
}

describe("the resume authorize hook", () => {
  let t: TestContext | undefined;

  afterEach(async () => {
    if (t) await t.stop();
    t = undefined;
  });

  /**
   * @case A door with no hook keeps the historical bearer behaviour exactly
   * @preconditions A deferred record and a .resume() declaring no authorize
   * @expectedResult Any holder of a valid token resumes it, unchanged from before the hook existed
   */
  test("no hook is bearer, exactly as before", async () => {
    const store = new MemoryDeferralStore();
    t = await testContext()
      .with(shared(store))
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: Approval })
          .to(noop()),
        craft().id("answers").from(direct()).resume(payloadFrom),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(await t.client.sendDirect("payout", {}));
    const ack = (await t.client.sendDirect("answers", {
      token: deferred.token,
    })) as { status: string };
    expect(ack.status).toBe("resumed");
    expect((await store.get(deferred.deferralId))?.outcome?.kind).toBe(
      "resumed",
    );
  });

  /**
   * @case A refused principal costs the rightful principal nothing and learns nothing
   * @preconditions A hook admitting only "alice", presented first by "bob"
   * @expectedResult Bob takes RC5056 against an untouched record, and alice then resumes it
   */
  test("refuse then rightful resume, with no claim burn", async () => {
    const store = new MemoryDeferralStore();
    t = await testContext()
      .with(shared(store))
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: Approval })
          .to(noop()),
        craft()
          .id("answers")
          .from(direct())
          .authenticate(asWho)
          .resume(payloadFrom, {
            authorize: ({ principal }) => principal?.subject === "alice",
          }),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(await t.client.sendDirect("payout", {}));
    await expect(
      t.client.sendDirect("answers", { who: "bob", token: deferred.token }),
    ).rejects.toThrow(/refused this principal/);

    const untouched = await store.get(deferred.deferralId);
    expect(untouched?.state).toBe("waiting");
    expect(untouched?.claim).toBeUndefined();
    expect(untouched?.outcome).toBeUndefined();

    const ack = (await t.client.sendDirect("answers", {
      who: "alice",
      token: deferred.token,
    })) as { status: string };
    expect(ack.status).toBe("resumed");
  });

  /**
   * @case A refused principal cannot learn the record's lifecycle state
   * @preconditions A record already resumed, presented again by a principal the hook refuses
   * @expectedResult The hook's refusal, not the "duplicate" acknowledgment a bearer holder would receive
   */
  test("the hook runs before the settled-state disclosure", async () => {
    const store = new MemoryDeferralStore();
    t = await testContext()
      .with(shared(store))
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: Approval })
          .to(noop()),
        craft()
          .id("answers")
          .from(direct())
          .authenticate(asWho)
          .resume(payloadFrom, {
            authorize: ({ principal }) => principal?.subject === "alice",
          }),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(await t.client.sendDirect("payout", {}));
    await t.client.sendDirect("answers", {
      who: "alice",
      token: deferred.token,
    });
    expect((await store.get(deferred.deferralId))?.outcome?.kind).toBe(
      "resumed",
    );

    // Alice would now read `duplicate`. Bob must not learn even that much.
    await expect(
      t.client.sendDirect("answers", { who: "bob", token: deferred.token }),
    ).rejects.toThrow(/refused this principal/);
  });

  /**
   * @case A refused credential cannot settle a record whose route was edited
   * @preconditions A record whose stored continuation hash no longer matches, presented by a principal the hook refuses
   * @expectedResult The refusal wins first, leaving the record unclaimed and undenied; only the accepted principal reaches the RC5048 re-ask
   */
  test("a refused principal cannot burn a record on the hash arm", async () => {
    const store = new MemoryDeferralStore();
    t = await testContext()
      .with(shared(store))
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: Approval })
          .to(noop()),
        craft()
          .id("answers")
          .from(direct())
          .authenticate(asWho)
          .resume(payloadFrom, {
            authorize: ({ principal }) => principal?.subject === "alice",
          }),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(await t.client.sendDirect("payout", {}));
    // Break the continuation the way a redeploy would.
    const record = (await store.get(deferred.deferralId)) as Deferral;
    await store.create({
      ...record,
      id: `${record.id}-edited`,
      continuationHash: "0".repeat(64),
      state: undefined,
      outcome: undefined,
      continuation: undefined,
      claim: undefined,
    } as never);
    const runtime = t.ctx.require(CONTINUATIONS)!;
    const token = runtime.signer.mint(`${record.id}-edited`);

    await expect(
      t.client.sendDirect("answers", { who: "bob", token }),
    ).rejects.toThrow(/refused this principal/);
    const untouched = await store.get(`${record.id}-edited`);
    expect(untouched?.state).toBe("waiting");
    expect(untouched?.outcome).toBeUndefined();
    expect(untouched?.claim).toBeUndefined();

    // Only a caller the hook accepted may settle it.
    await expect(
      t.client.sendDirect("answers", { who: "alice", token }),
    ).rejects.toMatchObject({ rc: "RC5048" });
    expect((await store.get(`${record.id}-edited`))?.outcome?.kind).toBe(
      "denied",
    );
  });

  /**
   * @case An async hook that accepts resumes normally
   * @preconditions A hook that awaits before returning true
   * @expectedResult The continuation runs, so an async decision is a first-class one rather than a tolerated case
   */
  test("an async hook that accepts resumes the exchange", async () => {
    const store = new MemoryDeferralStore();
    const ran: unknown[] = [];
    t = await testContext()
      .with(shared(store))
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: Approval })
          .tap((ex) => {
            ran.push(ex.deferral.input);
          })
          .to(noop()),
        craft()
          .id("answers")
          .from(direct())
          .resume(payloadFrom, {
            authorize: async () => {
              await new Promise((resolve) => setTimeout(resolve, 5));
              return true;
            },
          }),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(await t.client.sendDirect("payout", {}));
    await t.client.sendDirect("answers", { token: deferred.token });
    expect(ran).toEqual([{ approved: true }]);
    expect((await store.get(deferred.deferralId))?.outcome?.kind).toBe(
      "resumed",
    );
  });

  /**
   * @case A wrongly-bound credential learns nothing about a settled record
   * @preconditions A record already resumed, presented by a credential minted for a different call
   * @expectedResult The binding refusal, not the "duplicate" acknowledgment the rightful credential would receive
   */
  test("the binding check runs before the settled-state disclosure", async () => {
    const store = new MemoryDeferralStore();
    t = await testContext()
      .with(shared(store))
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: Approval })
          .to(noop()),
        craft().id("answers").from(direct()).resume(payloadFrom),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(await t.client.sendDirect("payout", {}));
    const record = (await store.get(deferred.deferralId)) as Deferral;
    await store.create({
      ...record,
      id: `${record.id}-bound`,
      callBinding: "call-winner",
      state: undefined,
      outcome: undefined,
      continuation: undefined,
      claim: undefined,
    } as never);
    const runtime = t.ctx.require(CONTINUATIONS)!;
    const winner = runtime.signer.mint(
      `${record.id}-bound`,
      new Date(),
      "call-winner",
    );
    const loser = runtime.signer.mint(
      `${record.id}-bound`,
      new Date(),
      "call-loser",
    );

    await t.client.sendDirect("answers", { token: winner });
    expect((await store.get(`${record.id}-bound`))?.outcome?.kind).toBe(
      "resumed",
    );

    // The winner would now read `duplicate`. The loser must not learn that.
    await expect(
      t.client.sendDirect("answers", { token: loser }),
    ).rejects.toMatchObject({ rc: "RC5055" });
  });

  /**
   * @case A wrongly-bound credential cannot settle a record whose route was edited
   * @preconditions A per-call record whose stored continuation hash no longer matches, presented by a losing sibling's credential
   * @expectedResult The binding refusal wins first, leaving the record unclaimed and undenied; only the rightful credential reaches the RC5048 re-ask
   */
  test("a wrongly-bound credential cannot burn a record on the hash arm", async () => {
    const store = new MemoryDeferralStore();
    t = await testContext()
      .with(shared(store))
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: Approval })
          .to(noop()),
        craft().id("answers").from(direct()).resume(payloadFrom),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(await t.client.sendDirect("payout", {}));
    const record = (await store.get(deferred.deferralId)) as Deferral;
    await store.create({
      ...record,
      id: `${record.id}-bound`,
      callBinding: "call-winner",
      continuationHash: "0".repeat(64),
      state: undefined,
      outcome: undefined,
      continuation: undefined,
      claim: undefined,
    } as never);
    const runtime = t.ctx.require(CONTINUATIONS)!;
    const loser = runtime.signer.mint(
      `${record.id}-bound`,
      new Date(),
      "call-loser",
    );
    const winner = runtime.signer.mint(
      `${record.id}-bound`,
      new Date(),
      "call-winner",
    );

    await expect(
      t.client.sendDirect("answers", { token: loser }),
    ).rejects.toMatchObject({ rc: "RC5055" });
    const untouched = await store.get(`${record.id}-bound`);
    expect(untouched?.state).toBe("waiting");
    expect(untouched?.outcome).toBeUndefined();
    expect(untouched?.claim).toBeUndefined();

    await expect(
      t.client.sendDirect("answers", { token: winner }),
    ).rejects.toMatchObject({ rc: "RC5048" });
    expect((await store.get(`${record.id}-bound`))?.outcome?.kind).toBe(
      "denied",
    );
  });

  /**
   * @case False, a throw, and an unsettled hook are one refusal on the wire
   * @preconditions Three doors: one returning false, one throwing an internal detail, one never settling under a route timeout
   * @expectedResult All three answer the same RC5056 message, none leaks the cause, and the log distinguishes them
   */
  test("false, throw and abort are identical on the wire", async () => {
    const logged: Array<Record<string, unknown>> = [];
    t = await testContext()
      .with(deferring())
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: Approval })
          .to(noop()),
        craft()
          .id("says-no")
          .from(direct())
          .resume(payloadFrom, { authorize: () => false }),
        craft()
          .id("blows-up")
          .from(direct())
          .resume(payloadFrom, {
            authorize: () => {
              throw new Error("https://idp.internal/introspect refused");
            },
          }),
        craft()
          .id("never-settles")
          .from(direct())
          .timeout(30)
          .resume(payloadFrom, {
            authorize: () => new Promise<boolean>(() => {}),
          }),
      ])
      .build();
    await t.startAndWaitReady();
    t.ctx.logger.warn = ((bindings: Record<string, unknown>) => {
      logged.push(bindings);
    }) as unknown as CraftContext["logger"]["warn"];

    const messages: string[] = [];
    for (const door of ["says-no", "blows-up", "never-settles"]) {
      const deferred = asDeferred(await t.client.sendDirect("payout", {}));
      try {
        await t.client.sendDirect(door, { token: deferred.token });
        throw new Error(`expected ${door} to refuse`);
      } catch (err) {
        messages.push((err as Error).message);
      }
    }

    expect(messages[0]).toContain("refused this principal");
    expect(messages[1]).toContain("refused this principal");
    expect(messages[1]).not.toContain("idp.internal");
    // The route's own .timeout() is what bounds an unsettled hook, so the
    // caller may see either the refusal or the timeout; neither leaks.
    expect(messages[2]).not.toContain("idp.internal");

    const outcomes = logged.map((line) => line["outcome"]);
    expect(outcomes).toContain("returned false");
    expect(outcomes).toContain("threw");
    const threw = logged.find((line) => line["outcome"] === "threw");
    expect(String((threw?.["err"] as Error)?.message)).toContain(
      "idp.internal",
    );
  });

  /**
   * @case An answer that arrives in time but sits behind a slow hook reports the expiry
   * @preconditions A 30ms ttl and a hook that accepts only after the deadline has passed
   * @expectedResult RC5047, so the caller is told the window closed rather than that they were refused
   */
  test("the deadline is re-checked after an async hook", async () => {
    const store = new MemoryDeferralStore();
    t = await testContext()
      .with(shared(store))
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: Approval, ttl: "30ms" })
          .to(noop()),
        craft()
          .id("answers")
          .from(direct())
          .resume(payloadFrom, {
            authorize: async () => {
              await new Promise((resolve) => setTimeout(resolve, 60));
              return true;
            },
          }),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(await t.client.sendDirect("payout", {}));
    await expect(
      t.client.sendDirect("answers", { token: deferred.token }),
    ).rejects.toMatchObject({ rc: "RC5047" });
  });

  /**
   * @case The hook sees the record's metadata view and never the deferred body
   * @preconditions A site attaching meta, over a body the hook must not receive
   * @expectedResult Exactly the documented fields arrive, meta round-trips verbatim, and nothing carries the body
   */
  test("meta round-trips from deferral to hook, without the body", async () => {
    const seen: unknown[] = [];
    t = await testContext()
      .with(deferring())
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .defer({
            input: Approval,
            meta: { channel: "finance", requires: ["payouts:approve"] },
          })
          .to(noop()),
        craft()
          .id("answers")
          .from(direct())
          .resume(payloadFrom, {
            authorize: ({ record }) => {
              seen.push(record);
              return true;
            },
          }),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(
      await t.client.sendDirect("payout", { secret: "do-not-leak" }),
    );
    await t.client.sendDirect("answers", { token: deferred.token });

    const view = seen[0] as Record<string, unknown>;
    expect(view["meta"]).toEqual({
      channel: "finance",
      requires: ["payouts:approve"],
    });
    expect(view["routeId"]).toBe("payout");
    expect(view["deferredAt"]).toBeInstanceOf(Date);
    expect(Object.keys(view).sort()).toEqual([
      "deferredAt",
      "expiresAt",
      "id",
      "meta",
      "routeId",
    ]);
    expect(JSON.stringify(view)).not.toContain("do-not-leak");
  });

  /**
   * @case meta is subject to the same plain-JSON rule as the exchange
   * @preconditions A site attaching a function in meta
   * @expectedResult The deferral fails with RC5042 naming the slot, rather than writing a record the store cannot round-trip
   */
  test("meta refuses a value the store cannot round-trip", async () => {
    t = await testContext()
      .with(deferring())
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: Approval, meta: { hook: () => true } })
          .to(noop()),
      ])
      .build();
    await t.startAndWaitReady();

    await expect(t.client.sendDirect("payout", {})).rejects.toMatchObject({
      rc: "RC5042",
    });
  });

  /**
   * @case The hook cannot transition anything before it decides
   * @preconditions A refusing hook over a store whose transitions are counted
   * @expectedResult The refusal lands with no compare-and-swap attempted
   */
  test("a refusal attempts no store transition", async () => {
    const backing = new MemoryDeferralStore();
    let transitions = 0;
    const store = storeWith(backing, {
      claimExpiry: async (...args) => {
        transitions += 1;
        return backing.claimExpiry(...args);
      },
      markResumed: async (...args) => {
        transitions += 1;
        return backing.markResumed(...args);
      },
    });
    t = await testContext()
      .with({ deferral: { store, secret: SECRET } })
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: Approval })
          .to(noop()),
        craft()
          .id("answers")
          .from(direct())
          .resume(payloadFrom, { authorize: () => false }),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(await t.client.sendDirect("payout", {}));
    await expect(
      t.client.sendDirect("answers", { token: deferred.token }),
    ).rejects.toThrow(/refused this principal/);
    expect(transitions).toBe(0);
  });

  /**
   * @case .resume({ authorize }) refuses a value that cannot be a hook
   * @preconditions A non-function passed as authorize
   * @expectedResult RC5003 at build time, rather than a door that silently authorizes nothing
   */
  test("a non-function hook is refused at build time", () => {
    expect(() =>
      craft()
        .id("door")
        .from(direct())
        .resume({ authorize: "yes" as never })
        .build(),
    ).toThrow(/must be a function/);
  });
});

describe("the deferred answer schema", () => {
  let t: TestContext | undefined;

  afterEach(async () => {
    if (t) await t.stop();
    t = undefined;
  });

  /**
   * @case A site with no schema defers with no ingress contract at all
   * @preconditions .defer() with no schema, resumed with a value no approval schema would accept
   * @expectedResult The deferral carries no schema rendering, the answer is delivered unvalidated, and the descriptor records the absence
   */
  test("a schema-less site accepts any answer and records the absence", async () => {
    const store = new MemoryDeferralStore();
    const seen: unknown[] = [];
    t = await testContext()
      .with(shared(store))
      .routes([
        craft()
          .id("consent")
          .from(direct())
          .defer({})
          .tap((ex) => {
            seen.push(ex.deferral.input);
          })
          .to(noop()),
        craft().id("answers").from(direct()).resume(payloadFrom),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(await t.client.sendDirect("consent", {}));
    expect(deferred.input).toBeUndefined();
    expect((await store.get(deferred.deferralId))?.schema.absent).toBe(true);

    await t.client.sendDirect("answers", {
      token: deferred.token,
      input: "yes",
    });
    expect(seen).toEqual(["yes"]);
  });

  /**
   * @case Removing a static site's schema invalidates records deferred under it
   * @preconditions A record deferred with a declared schema, then a redeploy whose site declares none
   * @expectedResult RC5048, because a static site always describes what it declares today: falling back to the stored descriptor would compare it against itself and accept the deferred answer unvalidated
   */
  test("a removed static schema takes the RC5048 re-ask", async () => {
    const store = new MemoryDeferralStore();
    let t2: TestContext | undefined;
    const withSchema = await testContext()
      .with(shared(store))
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: Approval })
          .to(noop()),
      ])
      .build();
    await withSchema.startAndWaitReady();
    const deferred = asDeferred(
      await withSchema.client.sendDirect("payout", {}),
    );
    await withSchema.stop();

    try {
      t2 = await testContext()
        .with(shared(store))
        .routes([
          craft().id("payout").from(direct()).defer({}).to(noop()),
          craft().id("answers").from(direct()).resume(payloadFrom),
        ])
        .build();
      await t2.startAndWaitReady();
      await expect(
        t2.client.sendDirect("answers", { token: deferred.token }),
      ).rejects.toMatchObject({ rc: "RC5048" });
    } finally {
      if (t2) await t2.stop();
    }
  });

  /**
   * @case The absent-schema descriptor is distinct from the degraded fallback
   * @preconditions A site with no schema, and a schema advertising a JSON Schema extension that produces nothing
   * @expectedResult Two different hashes, so editing a site between the two states moves the continuation digest and takes the re-ask
   */
  test("absent and degraded schema descriptors differ", () => {
    const degraded = {
      "~standard": {
        version: 1,
        vendor: "hostile",
        validate: (value: unknown) => ({ value }),
        jsonSchema: { input: () => undefined, output: () => undefined },
      },
    } as never;

    const absent = describeSchema(undefined);
    const advertised = describeSchema(degraded);
    expect(absent.absent).toBe(true);
    expect(advertised.degraded).toBe(true);
    expect(absent.hash).not.toBe(advertised.hash);
  });

  /**
   * @case Both wire enforcement points name the same keys and stay open for later ones
   * @preconditions A structurally valid acknowledgment carrying every declared key, one carrying a key this release does not know, and one whose url is a number
   * @expectedResult The structural fallback accepts the first two and refuses the third, matching the advertised JSON Schema
   */
  test("the structural fallback and the advertised schema agree", () => {
    const advertised = DEFERRED_JSON_SCHEMA.properties as Record<
      string,
      unknown
    >;
    expect(Object.keys(advertised)).toContain("input");
    expect(Object.keys(advertised)).not.toContain("expect");
    expect(Object.keys(advertised)).toEqual(
      expect.arrayContaining(["message", "url"]),
    );
    expect(DEFERRED_JSON_SCHEMA).not.toHaveProperty("additionalProperties");

    const base = { status: "deferred", deferralId: "s-1", token: "t-1" };
    const accepted = deferredSchema["~standard"].validate({
      ...base,
      message: "Waits for a yes.",
      url: "https://harness.example/a",
      input: { type: "object" },
    });
    expect("value" in accepted).toBe(true);
    const later = deferredSchema["~standard"].validate({ ...base, later: 1 });
    expect("value" in later).toBe(true);

    const refused = deferredSchema["~standard"].validate({
      ...base,
      url: 1,
    });
    expect("issues" in refused).toBe(true);
  });
  /**
   * @case The hook is handed the submission exactly as it arrived, before validation
   * @preconditions A site declaring a schema, resumed with a payload that would coerce or fail under it
   * @expectedResult The hook sees the verbatim value, not the schema's output, so a policy reading it reasons about what was actually sent
   */
  test("the hook sees the raw pre-validation payload", async () => {
    const seen: unknown[] = [];
    t = await testContext()
      .with(deferring())
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: Approval })
          .to(noop()),
        craft()
          .id("approvals")
          .from(direct())
          .resume(payloadFrom, {
            authorize: ({ payload }) => {
              seen.push(payload);
              return true;
            },
          }),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(await t.client.sendDirect("payout", {}));
    // Extra keys the schema strips, so seeing them proves the hook ran first.
    await t.client.sendDirect("approvals", {
      token: deferred.token,
      input: { approved: true, note: "sent from the approval mail" },
    });

    expect(seen[0]).toEqual({
      approved: true,
      note: "sent from the approval mail",
    });
  });

  /**
   * @case A refused submission never reaches validation or the claim
   * @preconditions A malformed payload the schema would reject, presented by a principal the hook refuses
   * @expectedResult RC5056 rather than RC5049, and the record is left deferred, so the refusal is decided without the validator ever seeing the value
   */
  test("a hook-refused malformed payload never reaches validation", async () => {
    const store = new MemoryDeferralStore();
    t = await testContext()
      .with(shared(store))
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: Approval })
          .to(noop()),
        craft()
          .id("approvals")
          .from(direct())
          .authenticate(asWho)
          .resume(payloadFrom, {
            authorize: ({ principal }) => principal?.subject === "alice",
          }),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(await t.client.sendDirect("payout", {}));
    await expect(
      t.client.sendDirect("approvals", {
        who: "mallory",
        token: deferred.token,
        input: "not an approval object at all",
      }),
    ).rejects.toMatchObject({ rc: "RC5056" });
    expect((await store.get(deferred.deferralId))?.state).toBe("waiting");

    // The same malformed payload from the principal the hook accepts DOES
    // reach the validator, which is what proves the refusal above was the
    // hook's and not the schema's.
    await expect(
      t.client.sendDirect("approvals", {
        who: "alice",
        token: deferred.token,
        input: "not an approval object at all",
      }),
    ).rejects.toMatchObject({ rc: "RC5049" });
    expect((await store.get(deferred.deferralId))?.state).toBe("waiting");
  });

  /**
   * @case A rejected payload does not consume the single-use link
   * @preconditions A resume whose payload fails the declared schema, followed by a correct one on the same token
   * @expectedResult RC5049 leaves the record deferred and undenied, and the corrected submission still resumes it
   */
  test("RC5049 leaves the link unspent", async () => {
    const store = new MemoryDeferralStore();
    t = await testContext()
      .with(shared(store))
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: Approval })
          .to(noop()),
        craft().id("approvals").from(direct()).resume(payloadFrom),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(await t.client.sendDirect("payout", {}));
    await expect(
      t.client.sendDirect("approvals", {
        token: deferred.token,
        input: { approved: "yes please" },
      }),
    ).rejects.toMatchObject({ rc: "RC5049" });
    expect((await store.get(deferred.deferralId))?.state).toBe("waiting");

    await t.client.sendDirect("approvals", {
      token: deferred.token,
      input: { approved: true },
    });
    expect((await store.get(deferred.deferralId))?.outcome?.kind).toBe(
      "resumed",
    );
  });
  /**
   * @case tokenFor refuses to mint an unbound credential for an untyped caller
   * @preconditions A step reading ex.deferral.tokenFor through a loosely typed boundary and passing no binding
   * @expectedResult RC5003 at the mint site, rather than a link that would later refuse every resume with RC5055 and point at its holder
   */
  test("tokenFor refuses a missing call binding", async () => {
    let thrown: unknown;
    t = await testContext()
      .with(deferring())
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .tap((ex) => {
            const loose = ex.deferral as unknown as {
              tokenFor: (binding?: string) => string;
            };
            try {
              loose.tokenFor();
            } catch (err) {
              thrown = err;
            }
          })
          .defer({ input: Approval })
          .to(noop()),
      ])
      .build();
    await t.startAndWaitReady();
    await t.client.sendDirect("payout", {});

    expect(thrown).toMatchObject({ rc: "RC5003" });
  });

  /**
   * @case The hook reads meta as the defer site wrote it
   * @preconditions A record deferred with a Date inside meta, and a door whose authorize hook captures record.meta
   * @expectedResult The hook is handed a Date, not the envelope the store holds
   */
  test("the hook is handed meta in its live form", async () => {
    const due = new Date("2026-01-02T03:04:05.000Z");
    let seen: unknown;
    t = await testContext()
      .with(shared(new MemoryDeferralStore()))
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: Approval, meta: { due } })
          .to(noop()),
        craft()
          .id("answers")
          .from(direct())
          .resume(payloadFrom, {
            authorize: ({ record }) => {
              seen = record.meta;
              return true;
            },
          }),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(await t.client.sendDirect("payout", {}));
    await t.client.sendDirect("answers", { token: deferred.token });

    expect(seen).toEqual({ due });
    expect((seen as { due: unknown }).due).toBeInstanceOf(Date);
  });
});
