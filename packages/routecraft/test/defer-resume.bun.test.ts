import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { testContext, type TestContext } from "@routecraft/testing";
import {
  callerRefusalOf,
  MemoryDeferralStore,
  CONTINUATIONS,
  definePlugin,
  authorize,
  craft,
  direct,
  isDeferred,
  noop,
  otherwise,
  outcome,
  type ResumeAcknowledgment,
  simple,
  when,
  type CraftConfig,
  type EventName,
  type Exchange,
  deferralOf,
} from "../src/index.ts";
import { asDeferred, storeWith, deferring } from "./helpers/deferral.ts";
import {
  DEFERRAL_FORMAT,
  MAX_STORED_MESSAGE,
} from "../src/kernel/continuation/types.ts";

/**
 * A signing secret for the two-context tests, which share one store across
 * a simulated redeploy and therefore need tokens that survive it. The
 * 32-byte floor is enforced, so this is deliberately long.
 */
const SECRET = "defer-resume-test-secret-key-0123456789";

const Approval = z.object({
  approved: z.boolean(),
  note: z.string().optional(),
});

interface Payout {
  amountCents: number;
  payee: string;
}

/** The payout every resume test defers. */
const PAYOUT = { amountCents: 25_000, payee: "acme" };

/** Presents `token` to "answers" twice: the first resume and its duplicate. */
async function resumeTwice(
  client: TestContext["client"],
  token: string,
): Promise<[ResumeAcknowledgment, ResumeAcknowledgment]> {
  const answer = () =>
    client.sendDirect("answers", {
      token,
      input: { approved: true },
    }) as Promise<ResumeAcknowledgment>;
  return [await answer(), await answer()];
}

describe("defer and resume", () => {
  let t: TestContext | undefined;

  afterEach(async () => {
    if (t) await t.stop();
    t = undefined;
  });

  /**
   * @case A route defers at .defer() and answers execution one with the Deferred acknowledgment
   * @preconditions direct() ingress, one .defer({ expect }), a sink after it
   * @expectedResult The caller receives a branded Deferred value carrying the deferral id, a token and the expect rendering; the steps after the defer have not run
   */
  test("defer defers the exchange and answers with an acknowledgment", async () => {
    const after: unknown[] = [];
    t = await testContext()
      .with(deferring())
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: Approval })
          .tap((ex) => {
            after.push(ex.body);
          })
          .to(noop()),
      ])
      .build();
    await t.startAndWaitReady();

    const answer = await t.client.sendDirect("payout", {
      amountCents: 90_000,
      payee: "acme",
    });

    const deferred = asDeferred(answer);
    expect(deferred.status).toBe("deferred");
    expect(deferred.deferralId).toBeString();
    expect(deferred.token).toBeString();
    expect(deferred.input).toBeDefined();
    expect(after).toHaveLength(0);
  });

  /**
   * @case A resume revives the deferred exchange at position N+1 with the answer in place
   * @preconditions A deferred payout, and a second route ending in .resume() fed by its own direct() ingress
   * @expectedResult Only the steps after the defer run, ex.deferral.input carries the validated answer, and the acknowledgment reports the continuation's result
   */
  test("resume runs the continuation with ex.deferral.input populated", async () => {
    const ran: Array<{ body: unknown; approved: boolean }> = [];
    t = await testContext()
      .with(deferring())
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: Approval })
          .tap((ex) => {
            ran.push({
              body: ex.body,
              approved: ex.deferral.input.approved,
            });
          })
          .to(noop()),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(
      await t.client.sendDirect("payout", {
        amountCents: 90_000,
        payee: "acme",
      }),
    );

    const acknowledgment = await t.client.sendDirect("answers", {
      token: deferred.token,
      input: { approved: true, note: "ok" },
    });

    expect(acknowledgment).toMatchObject({
      status: "resumed",
      routeId: "payout",
      deferralId: deferred.deferralId,
    });
    expect(ran).toHaveLength(1);
    expect(ran[0]?.approved).toBe(true);
    // The body crossed the deferral untouched, which is what lets a defer
    // branch rejoin the main flow on the contract it left on.
    expect(ran[0]?.body).toEqual({ amountCents: 90_000, payee: "acme" });
    expect(t.errors).toHaveLength(0);
  });

  /**
   * @case A duplicate resume returns the cached continuation result instead of re-running the continuation
   * @preconditions A deferral already resumed once; the same token presented again
   * @expectedResult The second call reports status "duplicate" with the first run's outcome, and the continuation ran exactly once
   */
  test("a duplicate resume is idempotent", async () => {
    let runs = 0;
    t = await testContext()
      .with(deferring())
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: Approval })
          .transform((body) => {
            runs++;
            return { paid: (body as Payout).amountCents };
          })
          .to(noop()),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(await t.client.sendDirect("payout", PAYOUT));
    const [first, second] = await resumeTwice(t.client, deferred.token);

    expect(first.status).toBe("resumed");
    expect(second.status).toBe("duplicate");
    expect(second.continuation.status).toBe("completed");
    expect(second.continuation.body).toEqual(first.continuation.body);
    expect(runs).toBe(1);
  });

  /**
   * @case The acknowledgment carries the terminal body as the route left it
   * @preconditions A continuation whose terminal body holds a Date and a Buffer; the token is presented twice
   * @expectedResult Both the first acknowledgment and the duplicate's cached one carry a Date and a Buffer with the original values, not the store's envelopes, and the duplicate reports completed, so the cached result was recorded
   */
  test("the acknowledgment revives a Date and bytes in the terminal body", async () => {
    const paidAt = new Date("2026-05-01T09:00:00.000Z");
    t = await testContext()
      .with(deferring())
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: Approval })
          .transform(() => ({ when: paidAt, receipt: Buffer.from("paid") }))
          .to(noop()),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(await t.client.sendDirect("payout", PAYOUT));
    const [first, second] = await resumeTwice(t.client, deferred.token);

    for (const ack of [first, second]) {
      expect(ack.continuation.status).toBe("completed");
      const body = ack.continuation.body as { when: Date; receipt: Buffer };
      expect(body.when).toBeInstanceOf(Date);
      expect(body.when.toISOString()).toBe(paidAt.toISOString());
      expect(Buffer.isBuffer(body.receipt)).toBe(true);
      expect(body.receipt.toString()).toBe("paid");
    }
    expect(first.status).toBe("resumed");
    expect(second.status).toBe("duplicate");
  });

  /**
   * @case A continuation ends with a terminal body the serializer cannot persist
   * @preconditions A deferred payout whose continuation leaves a function on the body, which the deferral serializer refuses
   * @expectedResult Both acknowledgments report completed with no body rather than failing a run whose effects stand, and the route logs one warning naming the deferral, the route and the offending path, since it is the only record of the omission
   */
  test("a terminal body the serializer refuses is omitted and warned about", async () => {
    t = await testContext()
      .with(deferring())
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: Approval })
          .transform(() => ({ paid: true, notify: () => undefined }))
          .to(noop()),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(await t.client.sendDirect("payout", PAYOUT));
    const [first, second] = await resumeTwice(t.client, deferred.token);

    for (const ack of [first, second]) {
      expect(ack.continuation.status).toBe("completed");
      expect("body" in ack.continuation).toBe(false);
    }
    const warned = t.logger.warn.mock.calls.filter((call) =>
      String(call[1]).includes("terminal body cannot be persisted"),
    );
    expect(warned).toHaveLength(1);
    const bindings = warned[0]?.[0] as {
      deferralId: string;
      routeId: string;
      err: { message: string };
    };
    expect(bindings.deferralId).toBe(deferred.deferralId);
    expect(bindings.routeId).toBe("payout");
    expect(bindings.err.message).toContain("notify");
  });

  /**
   * @case A continuation fails with a message longer than the recorded outcome keeps
   * @preconditions A deferred payout whose continuation throws an Error with a 5000-character message
   * @expectedResult The failed outcome on the first acknowledgment and on the duplicate's cached one carries the message cut to 1024 characters ending in an ellipsis, so an upstream body in a cause cannot grow the store by its size
   */
  test("a failed outcome stores its message cut to the bound", async () => {
    const long = "x".repeat(5000);
    t = await testContext()
      .with(deferring())
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: Approval })
          .transform(() => {
            throw new Error(long);
          })
          .to(noop()),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(await t.client.sendDirect("payout", PAYOUT));
    const [first, second] = await resumeTwice(t.client, deferred.token);

    for (const ack of [first, second]) {
      expect(ack.continuation.status).toBe("failed");
      const message = ack.continuation.error?.message ?? "";
      expect(message).toHaveLength(MAX_STORED_MESSAGE);
      expect(message.endsWith("...")).toBe(true);
      expect(message.startsWith("xxxx")).toBe(true);
    }
  });

  /**
   * @case A continuation fails with an empty message
   * @preconditions A deferred payout whose continuation throws an Error whose message is the empty string
   * @expectedResult The failed outcome on both acknowledgments carries a non-empty message, the fallback in place of the empty one, so a duplicate never reads a failure with no words
   */
  test("a failed outcome with an empty message records a fallback", async () => {
    t = await testContext()
      .with(deferring())
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: Approval })
          .transform(() => {
            throw new Error("");
          })
          .to(noop()),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(await t.client.sendDirect("payout", PAYOUT));
    const [first, second] = await resumeTwice(t.client, deferred.token);

    for (const ack of [first, second]) {
      expect(ack.continuation.status).toBe("failed");
      expect(ack.continuation.error?.message ?? "").not.toBe("");
    }
  });

  /**
   * @case A continuation's own .validate() step refuses the resumed exchange
   * @preconditions A deferred payout refused with a kind and a reason longer than the record keeps
   * @expectedResult Both acknowledgments and the stored record carry the kind and the reason as fields, the reason cut to the bound
   */
  test("a refused continuation records the refusal's reason and kind", async () => {
    const reason = `The budget is closed. ${"x".repeat(2000)}`;
    t = await testContext()
      .with(deferring())
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: Approval })
          .validate(() => outcome.refuse(reason, { kind: "unavailable" }))
          .to(noop()),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(await t.client.sendDirect("payout", PAYOUT));
    const acks = await resumeTwice(t.client, deferred.token);
    const stored = await t.ctx
      .lookup(CONTINUATIONS)
      ?.store.get(deferred.deferralId);

    for (const ending of [
      ...acks.map((ack) => ack.continuation),
      stored!.continuation!,
    ]) {
      expect(ending.status).toBe("refused");
      expect(ending.error?.rc).toBe("RC5068");
      expect(ending.error?.refusal?.kind).toBe("unavailable");
      expect(ending.error?.refusal?.reason).toHaveLength(MAX_STORED_MESSAGE);
      expect(ending.error?.refusal?.reason).toStartWith(
        "The budget is closed.",
      );
    }
  });

  /**
   * @case A continuation fails for a reason nobody wrote for the refused party
   * @preconditions One payout whose continuation throws, one whose continuation calls a direct() route that refuses
   * @expectedResult Neither record carries a refusal
   */
  test("a failure that is not the route's own refusal records none", async () => {
    t = await testContext()
      .with(deferring())
      .routes([
        craft()
          .id("throws")
          .from(direct())
          .defer({ input: Approval })
          .transform(() => {
            throw new Error("db-7.internal: connection refused");
          })
          .to(noop()),
        craft()
          .id("nested")
          .from(direct())
          .defer({ input: Approval })
          .to(direct("inner")),
        craft()
          .id("inner")
          .from(direct())
          .validate(() => outcome.refuse("not for you"))
          .to(noop()),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();

    for (const route of ["throws", "nested"]) {
      const deferred = asDeferred(await t.client.sendDirect(route, PAYOUT));
      const [ack] = await resumeTwice(t.client, deferred.token);
      expect(ack.continuation.status).toBe("failed");
      expect(ack.continuation.error).not.toHaveProperty("refusal");
    }
  });

  /**
   * @case A duplicate resume meets a corrupted cached terminal body
   * @preconditions A resumed record whose cached continuation body holds a date envelope that does not parse, as a hand-edited row would
   * @expectedResult The duplicate is refused with RC5042 naming the continuation body, rather than answered with the envelope object or an Invalid Date, and the record is left as it was
   */
  test("a duplicate resume refuses a corrupted cached body", async () => {
    const backing = new MemoryDeferralStore();
    let corrupt = false;
    const store = storeWith(backing, {
      get: async (id: string) => {
        const record = await backing.get(id);
        if (!record || !corrupt || !record.continuation) return record;
        return {
          ...record,
          continuation: {
            ...record.continuation,
            body: { when: { "$routecraft.date": "not-a-date" } },
          },
        };
      },
    });
    t = await testContext()
      .with({ deferral: { store } } as CraftConfig)
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: Approval })
          .transform(() => ({ when: new Date() }))
          .to(noop()),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(
      await t.client.sendDirect("payout", {
        amountCents: 25_000,
        payee: "acme",
      }),
    );
    const first = (await t.client.sendDirect("answers", {
      token: deferred.token,
      input: { approved: true },
    })) as ResumeAcknowledgment;
    expect(first.continuation.status).toBe("completed");

    corrupt = true;
    await expect(
      t.client.sendDirect("answers", {
        token: deferred.token,
        input: { approved: true },
      }),
    ).rejects.toThrow(
      expect.objectContaining({
        rc: "RC5042",
        message: expect.stringContaining("continuation.body"),
      }),
    );
    expect((await backing.get(deferred.deferralId))?.outcome?.kind).toBe(
      "resumed",
    );
  });

  /**
   * @case An exchange defers while carrying credential headers
   * @preconditions A payout sent with an Authorization header, a plugin-declared secret header, and wire headers nested under one header that hold a cookie beside an ordinary header
   * @expectedResult The stored record holds none of the three credentials at any depth and keeps the ordinary header, and the resumed exchange runs without them
   */
  test("credential headers are not written to the deferral store", async () => {
    const store = new MemoryDeferralStore();
    const resumed: Array<Record<string, unknown>> = [];
    const vault = definePlugin({
      id: "acme.vault",
      secretHeaders: ["acme.session"],
    });
    t = await testContext()
      .with({ deferral: { store, secret: SECRET }, plugins: [vault] })
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: Approval })
          .tap((ex) => {
            resumed.push(ex.headers as Record<string, unknown>);
          })
          .to(noop()),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(
      await t.client.sendDirect("payout", PAYOUT, {
        Authorization: "Bearer tok-1",
        "acme.session": "sess-2",
        "x.wire": { cookie: "sid=3", "x-trace": "abc" },
      }),
    );
    const stored = (await store.get(deferred.deferralId))!.exchange.headers;
    const written = JSON.stringify(stored);
    expect(written).not.toContain("tok-1");
    expect(written).not.toContain("sess-2");
    expect(written).not.toContain("sid=3");
    expect(stored["x.wire"]).toEqual({ "x-trace": "abc" });

    await t.client.sendDirect("answers", {
      token: deferred.token,
      input: { approved: true },
    });
    expect(resumed).toHaveLength(1);
    expect(resumed[0]!["Authorization"]).toBeUndefined();
    expect(resumed[0]!["x.wire"]).toEqual({ "x-trace": "abc" });
  });

  /**
   * @case The continuation changed under a deferred exchange
   * @preconditions The exchange defers in one context; a second context runs the same route with an edited step after the defer point, sharing the store
   * @expectedResult The resume is refused with RC5048 before any continuation step runs, the ingress caller sees the error, and the deferred route's .error() handler receives it
   */
  test("a changed continuation re-enters the route error channel with RC5048", async () => {
    const store = new MemoryDeferralStore();
    const shared: CraftConfig = {
      deferral: { store, secret: SECRET },
    };

    const deferContext = await testContext()
      .with(shared)
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: Approval })
          .transform((body) => ({ paid: (body as Payout).amountCents }))
          .to(noop()),
      ])
      .build();
    await deferContext.startAndWaitReady();
    const deferred = asDeferred(
      await deferContext.client.sendDirect("payout", {
        amountCents: 25_000,
        payee: "acme",
      }),
    );
    await deferContext.stop();

    const caught: unknown[] = [];
    const paid: unknown[] = [];
    t = await testContext()
      .with(shared)
      .routes([
        craft()
          .id("payout")
          .error((err) => {
            caught.push(err);
            return { reasked: true };
          })
          .from(direct())
          .defer({ input: Approval })
          // The edit: the tail now pays a different amount than the one
          // the approver was shown.
          .transform((body) => ({ paid: (body as Payout).amountCents * 2 }))
          .tap((ex) => {
            paid.push(ex.body);
          })
          .to(noop()),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();

    await expect(
      t.client.sendDirect("answers", {
        token: deferred.token,
        input: { approved: true },
      }),
    ).rejects.toMatchObject({ rc: "RC5048" });

    expect(paid).toHaveLength(0);
    expect(caught).toHaveLength(1);
    expect(caught[0]).toMatchObject({ rc: "RC5048" });
  });

  /**
   * @case A stored record carries a record format this release does not write
   * @preconditions Three deferred payouts whose records read back with format 0 (written before records carried one), one lower than the current format, and one higher (a rollback reading a newer release's record)
   * @expectedResult Each resume is RC5048 naming both formats, nothing after the defer runs, the deferred route's .error() handler is told, and each record is denied with reason "record format changed". A record already resumed that reads back in another format is RC5048 on a duplicate resume too: its stored result is not decoded, and nothing is re-asked
   */
  test("a record in another format is refused with RC5048, older and newer", async () => {
    const backing = new MemoryDeferralStore();
    const formats = new Map<string, number>();
    const store = storeWith(backing, {
      get: async (id: string) => {
        const read = await backing.get(id);
        const format = formats.get(id);
        return read && format !== undefined ? { ...read, format } : read;
      },
    });
    const ran: unknown[] = [];
    const caught: unknown[] = [];
    t = await testContext()
      .with({ deferral: { store, secret: SECRET } })
      .routes([
        craft()
          .id("payout")
          .error((err) => {
            caught.push(err);
            return { reasked: true };
          })
          .from(direct())
          .defer({ input: Approval })
          .tap((ex) => {
            ran.push(ex.body);
          })
          .to(noop()),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();

    for (const format of [0, DEFERRAL_FORMAT - 1, DEFERRAL_FORMAT + 1]) {
      const deferred = asDeferred(await t.client.sendDirect("payout", PAYOUT));
      expect((await backing.get(deferred.deferralId))?.format).toBe(
        DEFERRAL_FORMAT,
      );
      formats.set(deferred.deferralId, format);

      const answered = t.client.sendDirect("answers", {
        token: deferred.token,
        input: { approved: true },
      });
      await expect(answered).rejects.toMatchObject({ rc: "RC5048" });
      await expect(answered).rejects.toThrow(
        `record format ${format} and this release reads format ${DEFERRAL_FORMAT}`,
      );
      expect((await backing.get(deferred.deferralId))?.outcome).toMatchObject({
        kind: "denied",
        reason: "record format changed",
      });
    }

    expect(ran).toHaveLength(0);
    expect(caught).toHaveLength(3);

    const settled = asDeferred(await t.client.sendDirect("payout", PAYOUT));
    const answer = () =>
      t!.client.sendDirect("answers", {
        token: settled.token,
        input: { approved: true },
      });
    expect(await answer()).toMatchObject({ status: "resumed" });
    formats.set(settled.deferralId, DEFERRAL_FORMAT + 1);
    const replayed = answer();
    await expect(replayed).rejects.toMatchObject({ rc: "RC5048" });
    await expect(replayed).rejects.toThrow(/not read back/);
    expect(ran).toHaveLength(1);
    expect(caught).toHaveLength(3);
  });

  /**
   * @case An answer that does not satisfy the deferring step's expect schema
   * @preconditions A deferred payout; the resume presents { approved: "yes" }
   * @expectedResult RC5049 in the ingress route ONLY (the deferred route's own .error() never sees it), classified as the submitter's input error for the ingress route and nobody else's, nothing after the defer runs, and the deferral stays resumable so a corrected answer completes normally
   */
  test("an answer that fails expect is refused with RC5049 and leaves the deferral resumable", async () => {
    const ran: unknown[] = [];
    const caught: unknown[] = [];
    t = await testContext()
      .with(deferring())
      .routes([
        craft()
          .id("payout")
          // The deferred route must NOT see a malformed answer: it is a
          // per-request input error, not a change in the world worth
          // re-asking about, and routing it here would let any token holder
          // drive this handler (and the notification it sends) with junk.
          .error((err) => {
            caught.push(err);
            return { reasked: true };
          })
          .from(direct())
          .defer({ input: Approval })
          .tap((ex) => {
            ran.push(ex.deferral.input);
          })
          .to(noop()),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(
      await t.client.sendDirect("payout", {
        amountCents: 10,
        payee: "acme",
      }),
    );

    const rejected: unknown = await t.client
      .sendDirect("answers", {
        token: deferred.token,
        input: { approved: "yes" },
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(rejected).toMatchObject({ rc: "RC5049" });
    expect(
      callerRefusalOf(rejected, { routeId: "answers", principal: undefined }),
    ).toMatchObject({ kind: "input", in: "body" });
    expect(
      callerRefusalOf(rejected, { routeId: "payout", principal: undefined }),
    ).toBeUndefined();
    expect(ran).toHaveLength(0);
    expect(caught).toHaveLength(0);

    // Still resumable: the answerer corrects the payload and the
    // continuation runs exactly as it would have the first time.
    const acknowledgment = (await t.client.sendDirect("answers", {
      token: deferred.token,
      input: { approved: true },
    })) as { status: string; continuation: { status: string } };
    expect(acknowledgment.status).toBe("resumed");
    expect(acknowledgment.continuation.status).toBe("completed");
    expect(ran).toHaveLength(1);
    expect(caught).toHaveLength(0);
  });

  /**
   * @case A resume arriving after the deferral's ttl elapsed
   * @preconditions .defer({ ttl: "1ms" }); the answer is presented after the deadline
   * @expectedResult RC5047 in the ingress route, route:exchange:expired on the registry, and the deferred route's .error() handler sees it so it can re-ask
   */
  test("an expired deferral refuses the answer with RC5047", async () => {
    const caught: unknown[] = [];
    const expired: unknown[] = [];
    t = await testContext()
      .with(deferring())
      .on(
        "route:exchange:expired" as EventName,
        ((payload: { details: unknown }) => {
          expired.push(payload.details);
        }) as never,
      )
      .routes([
        craft()
          .id("payout")
          .error((err) => {
            caught.push(err);
            return { reasked: true };
          })
          .from(direct())
          .defer({ input: Approval, ttl: "1ms" })
          .to(noop()),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(
      await t.client.sendDirect("payout", { amountCents: 1, payee: "acme" }),
    );
    expect(deferred.expiresAt).toBeString();
    await new Promise((resolve) => setTimeout(resolve, 10));

    await expect(
      t.client.sendDirect("answers", {
        token: deferred.token,
        input: { approved: true },
      }),
    ).rejects.toMatchObject({ rc: "RC5047" });

    expect(expired).toHaveLength(1);
    expect(caught).toHaveLength(1);
    expect(caught[0]).toMatchObject({ rc: "RC5047" });
  });

  /**
   * @case A forged or unknown resume token
   * @preconditions A token this deployment never minted, and a well-formed token naming no stored deferral
   * @expectedResult RC5041 for the forgery and RC5046 for the unknown id, both in the ingress route
   */
  test("a forged token is RC5041 and an unknown deferral is RC5046", async () => {
    t = await testContext()
      .with(deferring())
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: Approval })
          .to(noop()),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();

    await expect(
      t.client.sendDirect("answers", {
        token: "not-a-token.at-all",
        input: { approved: true },
      }),
    ).rejects.toMatchObject({ rc: "RC5041" });

    const runtime = t.ctx.require(CONTINUATIONS);
    const orphan = runtime!.signer.mint("no-such-deferral~0");
    await expect(
      t.client.sendDirect("answers", {
        token: orphan,
        input: { approved: true },
      }),
    ).rejects.toMatchObject({ rc: "RC5046" });
  });

  /**
   * @case The route keeps serving other exchanges while one is deferred
   * @preconditions One exchange deferred at a defer inside a .choice() branch; a second exchange takes the fast path while it is deferred
   * @expectedResult The second exchange completes normally and the deferred one still resumes afterwards, proving nothing waits on the route
   */
  test("a deferred exchange does not block the route", async () => {
    const completed: unknown[] = [];
    t = await testContext()
      .with(deferring())
      .routes([
        craft()
          .id("payout")
          .from<Payout>(direct())
          .choice(
            when<Payout>(
              (ex) => ex.body.amountCents >= 50_000,
              (b) => b
                .defer({ input: Approval })
                .filter((ex) =>
                  ex.deferral.input.approved ? true : outcome.drop("rejected"),
                ),
            ),
            otherwise((b) => b),
          )
          .tap((ex) => {
            completed.push(ex.body);
          })
          .to(noop()),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(
      await t.client.sendDirect("payout", {
        amountCents: 90_000,
        payee: "big",
      }),
    );
    // The route is still live: this one never touches the defer branch.
    const fast = await t.client.sendDirect("payout", {
      amountCents: 100,
      payee: "small",
    });
    expect(isDeferred(fast)).toBe(false);
    expect(completed).toEqual([{ amountCents: 100, payee: "small" }]);

    await t.client.sendDirect("answers", {
      token: deferred.token,
      input: { approved: true },
    });
    // The approved payout rejoined the main flow behind the fast one, on
    // the same contract: the branch restored the body it was handed.
    expect(completed).toEqual([
      { amountCents: 100, payee: "small" },
      { amountCents: 90_000, payee: "big" },
    ]);
  });

  /**
   * @case A rejected verdict is consumed inside the defer branch
   * @preconditions The branch ends in .filter() reading ex.deferral.input; the answer is a rejection
   * @expectedResult The exchange is dropped inside the branch and never reaches the main flow's steps
   */
  test("a rejected verdict drops the exchange inside the branch", async () => {
    const paid: unknown[] = [];
    t = await testContext()
      .with(deferring())
      .routes([
        craft()
          .id("payout")
          .from<Payout>(direct())
          .choice(
            when<Payout>(
              (ex) => ex.body.amountCents >= 50_000,
              (b) => b
                .defer({ input: Approval })
                .filter((ex) =>
                  ex.deferral.input.approved
                    ? true
                    : outcome.drop(
                        `rejected by ${ex.deferral.resumedBy?.subject ?? "anonymous"}`,
                      ),
                ),
            ),
            otherwise((b) => b),
          )
          .tap((ex) => {
            paid.push(ex.body);
          })
          .to(noop()),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(
      await t.client.sendDirect("payout", {
        amountCents: 90_000,
        payee: "big",
      }),
    );
    const acknowledgment = (await t.client.sendDirect("answers", {
      token: deferred.token,
      input: { approved: false },
    })) as { continuation: { status: string } };

    expect(acknowledgment.continuation.status).toBe("dropped");
    expect(paid).toHaveLength(0);
  });

  /**
   * @case The deferral token is readable before the defer step runs
   * @preconditions A .tap() ahead of the .defer() reads ex.deferral.token and ex.deferral.id
   * @expectedResult The values it read are the ones the eventual acknowledgment carries, so a notification sent before the deferral contains a working link
   */
  test("ex.deferral.token is mintable before the defer step", async () => {
    const notified: Array<{ id: string; token: string }> = [];
    t = await testContext()
      .with(deferring())
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .tap((ex) => {
            notified.push({
              id: ex.deferral.id,
              token: ex.deferral.token,
            });
          })
          .defer({ input: Approval })
          .to(noop()),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(
      await t.client.sendDirect("payout", { amountCents: 1, payee: "acme" }),
    );
    await t.drain();

    expect(notified).toHaveLength(1);
    expect(notified[0]?.id).toBe(deferred.deferralId);
    // Tokens are minted per call, so compare what they resolve to rather
    // than the strings: what matters is that the early one resumes.
    const acknowledgment = await t.client.sendDirect("answers", {
      token: notified[0]!.token,
      input: { approved: true },
    });
    expect(acknowledgment).toMatchObject({ status: "resumed" });
  });

  /**
   * @case The answering principal is recorded on the deferral
   * @preconditions The resume ingress authenticates its caller before .resume()
   * @expectedResult ex.deferral.resumedBy carries that subject on the continuation, so the receipt reads "this principal authorized this operation" rather than "someone answered"
   */
  test("resumedBy is recorded from the ingress route's principal", async () => {
    const receipts: Array<{
      subject: string | undefined;
      at: Date | undefined;
    }> = [];
    t = await testContext()
      .with(deferring())
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: Approval })
          .tap((ex) => {
            receipts.push({
              subject: ex.deferral.resumedBy?.subject,
              at: ex.deferral.resumedAt,
            });
          })
          .to(noop()),
        craft()
          .id("answers")
          .from(direct())
          .authenticate(() => ({
            scheme: "test",
            subject: "approver@acme.test",
            issuer: "https://idp.test",
          }))
          .resume(),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(
      await t.client.sendDirect("payout", { amountCents: 1, payee: "acme" }),
    );
    await t.client.sendDirect("answers", {
      token: deferred.token,
      input: { approved: true },
    });
    await t.drain();

    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.subject).toBe("approver@acme.test");
    expect(receipts[0]?.at).toBeInstanceOf(Date);
  });

  /**
   * @case A principal that came back from the store is not a verified one
   * @preconditions The deferred exchange carried an authenticated principal; the continuation runs authorize()
   * @expectedResult RC5043: the restored shape has no live credential behind it, so the continuation must re-verify rather than trust what was read off disk (#355)
   */
  test("a resumed exchange's principal is refused by authorize", async () => {
    const reached: unknown[] = [];
    t = await testContext()
      .with(deferring())
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .authenticate(() => ({
            scheme: "test",
            subject: "requester@acme.test",
            roles: ["payer"],
          }))
          .defer({ input: Approval })
          .validate(authorize({ roles: ["payer"] }))
          .tap((ex) => {
            reached.push(ex.body);
          })
          .to(noop()),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(
      await t.client.sendDirect("payout", { amountCents: 1, payee: "acme" }),
    );
    const acknowledgment = (await t.client.sendDirect("answers", {
      token: deferred.token,
      input: { approved: true },
    })) as { continuation: { status: string; error?: { rc?: string } } };

    expect(acknowledgment.continuation.status).toBe("refused");
    expect(acknowledgment.continuation.error?.rc).toBe("RC5043");
    expect(reached).toHaveLength(0);
  });

  /**
   * @case A revived exchange keeps the identity it deferred with
   * @preconditions An exchange defers, then resumes; ids are captured on both sides of the deferral
   * @expectedResult Execution two runs under the SAME routecraft.id and correlation id as execution one, because a resume is a continuation rather than a route ingress (#573 mints a fresh id at every ingress); deferral ids are derived from the exchange id, and the deferred / resumed / expired events key off it
   */
  test("a resumed exchange retains its exchange id and correlation id", async () => {
    const seen: Array<{ phase: string; id: string; correlationId: unknown }> =
      [];
    // `.process()`, not `.tap()`: a tap runs against a snapshot with a fresh
    // `routecraft.id` by design, so it cannot answer a question about the
    // identity of the exchange itself.
    const capture =
      (phase: string) =>
      (ex: Exchange<unknown>): Exchange<unknown> => {
        seen.push({
          phase,
          id: ex.id,
          correlationId: ex.headers["routecraft.correlation_id"],
        });
        return ex;
      };

    t = await testContext()
      .with(deferring())
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .process(capture("before"))
          .defer({ input: Approval })
          .process(capture("after"))
          .to(noop()),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(
      await t.client.sendDirect("payout", { amountCents: 1, payee: "acme" }),
    );
    await t.client.sendDirect("answers", {
      token: deferred.token,
      input: { approved: true },
    });
    await t.drain();

    expect(seen.map((entry) => entry.phase)).toEqual(["before", "after"]);
    expect(seen[1]?.id).toBe(seen[0]!.id);
    expect(seen[1]?.correlationId).toBe(seen[0]!.correlationId);
    // And the deferral the token named is derived from that same id, which
    // is what keeps the :deferred and :resumed events on one exchange.
    expect(deferred.deferralId.startsWith(seen[0]!.id)).toBe(true);
  });

  /**
   * @case A continuation that reaches a second .defer() is not a completion
   * @preconditions A two-stage approval: the continuation of the first deferral contains another .defer()
   * @expectedResult The first deferral's continuation result is "deferred" with no body, so the receipt does not claim the work finished and the first approver's response does not carry the second approver's resume token
   */
  test("a chained deferral records a deferred outcome, not a completion", async () => {
    t = await testContext()
      .with(deferring())
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: Approval })
          .defer({ input: Approval })
          .transform(() => ({ paid: true }))
          .to(noop()),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(
      await t.client.sendDirect("payout", { amountCents: 1, payee: "acme" }),
    );
    const first = (await t.client.sendDirect("answers", {
      token: deferred.token,
      input: { approved: true },
    })) as {
      status: string;
      continuation: { status: string; body?: unknown };
    };

    expect(first.status).toBe("resumed");
    expect(first.continuation.status).toBe("deferred");
    // No body: it would be the SECOND acknowledgment, token included.
    expect(first.continuation.body).toBeUndefined();

    const duplicate = (await t.client.sendDirect("answers", {
      token: deferred.token,
      input: { approved: true },
    })) as { status: string; continuation: { status: string; body?: unknown } };
    expect(duplicate.status).toBe("duplicate");
    expect(duplicate.continuation.status).toBe("deferred");
    expect(duplicate.continuation.body).toBeUndefined();
  });

  /**
   * @case A changed continuation is reported to the deferred route once, not once per replay
   * @preconditions A deferred exchange whose route changed under it; the same token is presented twice
   * @expectedResult Both attempts fail in the ingress, but the deferred route's .error() handler runs exactly once: a replayed token cannot drive its re-ask notifications
   */
  test("a changed continuation re-asks exactly once across replays", async () => {
    const store = new MemoryDeferralStore();
    const shared: CraftConfig = {
      deferral: { store, secret: SECRET },
    };

    const deferContext = await testContext()
      .with(shared)
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: Approval })
          .transform((body) => ({ paid: (body as Payout).amountCents }))
          .to(noop()),
      ])
      .build();
    await deferContext.startAndWaitReady();
    const deferred = asDeferred(
      await deferContext.client.sendDirect("payout", {
        amountCents: 25_000,
        payee: "acme",
      }),
    );
    await deferContext.stop();

    const caught: unknown[] = [];
    t = await testContext()
      .with(shared)
      .routes([
        craft()
          .id("payout")
          .error((err) => {
            caught.push(err);
            return { reasked: true };
          })
          .from(direct())
          .defer({ input: Approval })
          .transform((body) => ({ paid: (body as Payout).amountCents * 2 }))
          .to(noop()),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();

    const answer = () =>
      t!.client.sendDirect("answers", {
        token: deferred.token,
        input: { approved: true },
      });

    await expect(answer()).rejects.toMatchObject({ rc: "RC5048" });
    // The replay still fails, and still fails in the ingress route.
    await expect(answer()).rejects.toMatchObject({ rc: "RC5050" });
    expect(caught).toHaveLength(1);
  });

  /**
   * @case The route lost its .defer() entirely, rather than changing its tail
   * @preconditions The exchange defers; the redeployed route has no .defer() at the stored position; the token is then replayed
   * @expectedResult The stored denial reason names the cause it was actually refused for, so the RC5050 a replay reads back does not report a changed continuation for a route that no longer defers at all
   */
  test("a removed defer site records its own denial reason", async () => {
    const store = new MemoryDeferralStore();
    const shared: CraftConfig = {
      deferral: { store, secret: SECRET },
    };

    const deferContext = await testContext()
      .with(shared)
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: Approval })
          .to(noop()),
      ])
      .build();
    await deferContext.startAndWaitReady();
    const deferred = asDeferred(
      await deferContext.client.sendDirect("payout", {
        amountCents: 25_000,
        payee: "acme",
      }),
    );
    await deferContext.stop();

    t = await testContext()
      .with(shared)
      .routes([
        // The approval step is gone: this route no longer defers at all.
        craft().id("payout").from(direct()).to(noop()),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();

    const answer = () =>
      t!.client.sendDirect("answers", {
        token: deferred.token,
        input: { approved: true },
      });

    await expect(answer()).rejects.toMatchObject({ rc: "RC5048" });
    await expect(answer()).rejects.toMatchObject({
      rc: "RC5050",
      message: expect.stringContaining("defer site removed"),
    });
  });

  /**
   * @case A continuation refusal that loses its compare-and-swap to a concurrent sweep
   * @preconditions The route changed under a deferred exchange, and the record reaches a terminal state between the read and the denial
   * @expectedResult The losing request reports the winner's terminal state (RC5047) rather than its own RC5048, matching the expiry and duplicate paths: whoever won the transition says what happened
   */
  test("a denial that loses the race reports the winner's outcome", async () => {
    /** A store whose denial claim always arrives second, as a sweep would make it. */
    class SweptStore extends MemoryDeferralStore {
      override async claimExpiry(id: string, at: Date) {
        const sweep = await super.claimExpiry(id, at);
        if (sweep.won) await super.markExpired(id, sweep.claim.id);
        return super.claimExpiry(id, at);
      }
    }

    const store = new SweptStore();
    const shared: CraftConfig = {
      deferral: { store, secret: SECRET },
    };

    const deferContext = await testContext()
      .with(shared)
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: Approval })
          .transform((body) => ({ paid: (body as Payout).amountCents }))
          .to(noop()),
      ])
      .build();
    await deferContext.startAndWaitReady();
    const deferred = asDeferred(
      await deferContext.client.sendDirect("payout", {
        amountCents: 25_000,
        payee: "acme",
      }),
    );
    await deferContext.stop();

    const caught: unknown[] = [];
    t = await testContext()
      .with(shared)
      .routes([
        craft()
          .id("payout")
          .error((err) => {
            caught.push(err);
            return { reasked: true };
          })
          .from(direct())
          .defer({ input: Approval })
          .transform((body) => ({ paid: (body as Payout).amountCents * 2 }))
          .to(noop()),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();

    await expect(
      t.client.sendDirect("answers", {
        token: deferred.token,
        input: { approved: true },
      }),
    ).rejects.toMatchObject({ rc: "RC5047" });
    // The sweep owned the notification, so this request must not send a
    // second one for the same deferral.
    expect(caught).toHaveLength(0);
  });

  /**
   * @case A resume-only ingress in a context with no deferral runtime
   * @preconditions A route ending in .resume() and no `deferral` config; no route defers
   * @expectedResult The context refuses to start with RC5052, rather than becoming live and rejecting every answer at request time
   */
  test("starting a resume-only route without a deferral runtime is RC5052", async () => {
    const unconfigured = await testContext()
      .routes([craft().id("answers").from(direct()).resume().to(noop())])
      .build();

    await expect(unconfigured.ctx.start()).rejects.toMatchObject({
      rc: "RC5052",
    });
  });

  /**
   * @case Deferral lifecycle events land on the fixed event registry
   * @preconditions A deferral and a resume observed through ctx.on()
   * @expectedResult route:exchange:deferred carries the deferral id and position and replaces :completed for execution one; route:exchange:resumed precedes execution two's :started / :completed
   */
  test("deferred and resumed events fire on the fixed registry", async () => {
    const seen: string[] = [];
    const details: Record<string, unknown[]> = {
      deferred: [],
      resumed: [],
    };
    const record = (name: string) =>
      ((payload: { details: unknown }) => {
        seen.push(name);
        details[name]?.push(payload.details);
      }) as never;

    t = await testContext()
      .with(deferring())
      .on("route:exchange:deferred" as EventName, record("deferred"))
      .on("route:exchange:resumed" as EventName, record("resumed"))
      .on("route:exchange:completed" as EventName, record("completed"))
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: Approval })
          .to(noop()),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(
      await t.client.sendDirect("payout", { amountCents: 1, payee: "acme" }),
    );
    expect(seen.filter((name) => name === "deferred")).toHaveLength(1);
    expect(details["deferred"]?.[0]).toMatchObject({
      routeId: "payout",
      deferralId: deferred.deferralId,
      position: 0,
    });

    await t.client.sendDirect("answers", {
      token: deferred.token,
      input: { approved: true },
    });
    expect(details["resumed"]?.[0]).toMatchObject({
      routeId: "payout",
      deferralId: deferred.deferralId,
    });
    expect(seen.indexOf("resumed")).toBeLessThan(seen.lastIndexOf("completed"));
  });

  /**
   * @case An exchange holding a value that cannot be persisted
   * @preconditions A step puts a function on the body before the defer
   * @expectedResult The defer fails with RC5042 at deferral time (not at resume), naming the offending path, and the exchange never reaches the store
   */
  test("defer refuses an exchange that cannot be persisted", async () => {
    t = await testContext()
      .with(deferring())
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .transform(() => ({ callback: () => "nope" }))
          .defer({ input: Approval })
          .to(noop()),
      ])
      .build();
    await t.startAndWaitReady();

    await expect(
      t.client.sendDirect("payout", { amountCents: 1, payee: "acme" }),
    ).rejects.toMatchObject({ rc: "RC5042" });
  });

  /**
   * @case A route that can defer runs in a context with no deferral config
   * @preconditions No `deferral` block on the context
   * @expectedResult context.start() refuses with RC5052 rather than deferring into a store nobody chose
   */
  test("starting a deferrable route without a deferral runtime is RC5052", async () => {
    // Deliberately not assigned to `t`: the context never starts, so there
    // is nothing to tear down, and `TestContext.stop()` re-throws a failed
    // start.
    const unconfigured = await testContext()
      .routes([
        craft()
          .id("payout")
          .from(simple({ amountCents: 1 }))
          .defer({ input: Approval })
          .to(noop()),
      ])
      .build();

    await expect(unconfigured.ctx.start()).rejects.toMatchObject({
      rc: "RC5052",
    });
  });

  /**
   * @case .defer() inside an unbalanced .split()
   * @preconditions A route that splits an array and defers per child
   * @expectedResult craft().build() refuses with RC5051 rather than deferring children nothing can aggregate
   */
  test("defer inside .split() is refused at build time", () => {
    expect(() =>
      craft()
        .id("bulk")
        .from(direct())
        .split()
        .defer({ input: Approval })
        .to(noop())
        .build(),
    ).toThrow(expect.objectContaining({ rc: "RC5051" }) as unknown as Error);
  });

  /**
   * @case .defer() inside a .multicast() path
   * @preconditions A route that fans out and defers inside one path
   * @expectedResult craft().build() refuses with RC5051: a path exchange is an isolated side flow with nowhere to rejoin
   */
  test("defer inside a .multicast() path is refused at build time", () => {
    expect(() =>
      craft()
        .id("fanout")
        .from(direct())
        .multicast((b) => b.defer({ input: Approval }).to(noop()))
        .to(noop())
        .build(),
    ).toThrow(expect.objectContaining({ rc: "RC5051" }) as unknown as Error);
  });

  /**
   * @case Route-scope .cache() on a route that can defer
   * @preconditions .cache() staged before .from(), and a .defer() in the pipeline
   * @expectedResult craft().build() refuses with RC5003: the cache filters wrap the user pipeline, which a deferral exits and a resume re-enters partway down, so the cache would silently never run
   */
  test("route-scope .cache() with a reachable defer is refused at build time", () => {
    expect(() =>
      craft()
        .id("payout")
        .cache()
        .from(direct())
        .defer({ input: Approval })
        .to(noop())
        .build(),
    ).toThrow(expect.objectContaining({ rc: "RC5003" }) as unknown as Error);
  });

  /**
   * @case The deferred route's error-channel re-entry is a complete run
   * @preconditions An expired deferral whose route has a route-scope .error() that recovers
   * @expectedResult The re-ask emits one exchange:started and one terminal event for that exchange, so the lifecycle guarantee holds for the re-entry as well
   */
  test("the error-channel re-entry emits a balanced lifecycle pair", async () => {
    const lifecycle: Array<{ event: string; routeId: string }> = [];
    const record = (event: string) =>
      ((payload: { details: { routeId: string } }) => {
        lifecycle.push({ event, routeId: payload.details.routeId });
      }) as never;

    t = await testContext()
      .with(deferring())
      .on("route:exchange:started" as EventName, record("started"))
      .on("route:exchange:completed" as EventName, record("completed"))
      .on("route:exchange:failed" as EventName, record("failed"))
      .on("route:exchange:deferred" as EventName, record("deferred"))
      .routes([
        craft()
          .id("payout")
          .error(() => ({ reasked: true }))
          .from(direct())
          .defer({ input: Approval, ttl: "1ms" })
          .to(noop()),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(
      await t.client.sendDirect("payout", { amountCents: 1, payee: "acme" }),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    await expect(
      t.client.sendDirect("answers", {
        token: deferred.token,
        input: { approved: true },
      }),
    ).rejects.toMatchObject({ rc: "RC5047" });

    // Execution one: started then deferred. The re-ask: started then
    // completed, because the route-scope handler recovered. The ingress
    // route has its own pair and is filtered out by routeId.
    expect(
      lifecycle
        .filter((entry) => entry.routeId === "payout")
        .map((entry) => entry.event),
    ).toEqual(["started", "deferred", "started", "completed"]);
  });

  /**
   * @case A step-scope wrapper around .defer()
   * @preconditions .retry() staged immediately before a .defer()
   * @expectedResult The wrapper refuses at construction (RC5003): deferring is not a failure to re-attempt, and a wrapped deferral has no coherent recovery
   */
  test("a step-scope wrapper cannot wrap .defer()", () => {
    expect(() =>
      craft()
        .id("payout")
        .from(direct())
        .retry()
        .defer({ input: Approval })
        .to(noop()),
    ).toThrow(expect.objectContaining({ rc: "RC5003" }) as unknown as Error);
  });

  /**
   * @case The declared input schema types ex.deferral.input downstream of the defer
   * @preconditions A chain whose defer declares a zod object schema
   * @expectedResult The narrowed field is readable without a cast, and stays unknown before any defer (compile-time assertion; the runtime body is incidental)
   */
  test("the declared input threads its type into ex.deferral.input", async () => {
    const seen: string[] = [];
    t = await testContext()
      .with(deferring())
      .routes([
        craft()
          .id("typed")
          .from(direct())
          .tap((ex: Exchange<unknown>) => {
            const before: unknown = deferralOf(ex).input;
            seen.push(typeof before);
          })
          .defer({ input: Approval })
          .tap((ex) => {
            // No cast: `approved` is boolean because `expect` said so.
            const approved: boolean = ex.deferral.input.approved;
            seen.push(String(approved));
          })
          .to(noop()),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(
      await t.client.sendDirect("typed", { amountCents: 1, payee: "acme" }),
    );
    await t.client.sendDirect("answers", {
      token: deferred.token,
      input: { approved: true },
    });
    await t.drain();

    expect(seen).toEqual(["undefined", "true"]);
  });

  /**
   * @case An answer that arrives in time but validates past the deadline
   * @preconditions .defer({ ttl: "200ms" }) with an expect schema whose async validate sleeps well past it; the answer is presented before the deadline
   * @expectedResult RC5047 in the ingress route, a failed continuation result carrying RC5047, and one re-ask. The deadline is re-checked AFTER winning markResumed because validation is user code that can await; without the re-check a slow validation would run the continuation past the window its route declared closed
   */
  test("a slow validation cannot carry an answer past the deadline", async () => {
    const caught: unknown[] = [];
    const continued: unknown[] = [];
    const SlowApproval = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: async (value: unknown) => {
          // Comfortably past the 200ms ttl; the ttl itself is generous so a
          // slow CI cannot let the answer ARRIVE after the deadline, which
          // would exercise the entry check instead of the post-CAS one.
          await new Promise((resolve) => setTimeout(resolve, 450));
          return { value };
        },
      },
    };

    t = await testContext()
      .with(deferring())
      .routes([
        craft()
          .id("payout")
          .error((err) => {
            caught.push(err);
            return { reasked: true };
          })
          .from(direct())
          .defer({ input: SlowApproval as never, ttl: "200ms" })
          .tap((ex) => {
            continued.push(ex.body);
          })
          .to(noop()),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(
      await t.client.sendDirect("payout", { amountCents: 1, payee: "acme" }),
    );

    // Presented immediately, so the entry deadline check passes; the
    // validation sleep is what carries the clock past the deadline.
    await expect(
      t.client.sendDirect("answers", {
        token: deferred.token,
        input: { approved: true },
      }),
    ).rejects.toMatchObject({ rc: "RC5047" });

    expect(continued).toHaveLength(0);
    expect(caught).toHaveLength(1);
    const runtime = t.ctx.require(CONTINUATIONS);
    const record = await runtime?.store.get(deferred.deferralId);
    expect(record?.outcome?.kind).toBe("resumed");
    expect(record?.continuation?.status).toBe("failed");
    expect(record?.continuation?.error?.rc).toBe("RC5047");
  });

  /**
   * @case The continuation cache write fails after a continuation succeeded
   * @preconditions A store whose recordContinuation throws once execution two completes
   * @expectedResult The answerer still receives the completed acknowledgment. The work is done and destinations fired, so a transient store error at that moment must not report the work as failed; the only cost is that a duplicate resume is told the outcome is unrecorded
   */
  test("a failed continuation cache write does not fail a completed resume", async () => {
    const backing = new MemoryDeferralStore();
    const store = storeWith(backing, {
      recordContinuation: async (id, continuation) => {
        if (continuation.status === "completed") {
          throw new Error("the database went away");
        }
        return backing.recordContinuation(id, continuation);
      },
    });

    t = await testContext()
      .with({ deferral: { store } } as CraftConfig)
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .defer({ input: Approval })
          .transform((body) => ({ paid: (body as Payout).amountCents }))
          .to(noop()),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();

    const deferred = asDeferred(
      await t.client.sendDirect("payout", {
        amountCents: 25_000,
        payee: "acme",
      }),
    );

    const acknowledgment = (await t.client.sendDirect("answers", {
      token: deferred.token,
      input: { approved: true },
    })) as { status: string; continuation: { status: string } };

    expect(acknowledgment.status).toBe("resumed");
    expect(acknowledgment.continuation.status).toBe("completed");
    expect(
      (await backing.get(deferred.deferralId))?.continuation,
    ).toBeUndefined();
  });
});

describe("a claimed continuation at a step-scope bulkhead", () => {
  let t: TestContext | undefined;

  afterEach(async () => {
    if (t) await t.stop();
    t = undefined;
  });

  /**
   * @case Two claimed continuations contend for a rejecting step bulkhead
   * @preconditions A route parking at .defer() ahead of .concurrency({ max: 1, mode: "reject" }) around its work; two exchanges parked; the first resumed and held inside the work while the second is resumed
   * @expectedResult Both continuations complete and the work ran twice: the second queued for the slot instead of being refused, since a refusal below the claim would spend an approval, as the route-scope bulkhead already does
   */
  test("queues the second continuation instead of refusing it", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const queued = Promise.withResolvers<void>();
    let calls = 0;
    t = await testContext()
      .on("route:concurrency:queued", () => queued.resolve())
      .with(deferring())
      .routes([
        craft()
          .id("limited")
          .from(direct())
          .defer()
          .concurrency({ max: 1, mode: "reject" })
          .transform(async (body) => {
            if (++calls === 1) {
              entered.resolve();
              await release.promise;
            }
            return body;
          }),
        craft().id("answers").from(direct()).resume(),
      ])
      .build();
    await t.startAndWaitReady();
    const first = asDeferred(await t.client.sendDirect("limited", { n: 1 }));
    const second = asDeferred(await t.client.sendDirect("limited", { n: 2 }));
    const resumeFirst = t.client.sendDirect("answers", {
      token: first.token,
      input: null,
    });
    await entered.promise;
    const resumeSecond = t.client.sendDirect("answers", {
      token: second.token,
      input: null,
    });
    // The second continuation is at the bulkhead, waiting, before the first
    // is released: what the test is about.
    await queued.promise;
    release.resolve();
    const answers = (await Promise.all([resumeFirst, resumeSecond])) as Array<{
      status: string;
      continuation: { status: string };
    }>;
    expect(answers.map((a) => a.continuation.status)).toEqual([
      "completed",
      "completed",
    ]);
    expect(calls).toBe(2);
  });
});

describe("the deferral sequence guard", () => {
  let t: TestContext | undefined;

  afterEach(async () => {
    if (t) await t.stop();
    t = undefined;
  });

  /**
   * @case A missing sequence header is the counter at zero
   * @preconditions Headers without the framework-owned sequence entry
   * @expectedResult readSequence returns 0 and the derived id carries ~0,
   *   because every exchange that has never deferred legitimately carries no
   *   counter
   */
  test("a missing header reads as zero", async () => {
    const { readSequence, deferralIdOf } =
      await import("../src/kernel/continuation/exchange-state.ts");
    expect(readSequence({})).toBe(0);
    expect(deferralIdOf({}, "ex-1")).toBe("ex-1~0");
  });

  /**
   * @case A tampered sequence header refuses instead of resetting
   * @preconditions Header values a counter cannot use: a string, a negative,
   *   a float, and a non-safe integer
   * @expectedResult RC5057 naming the header as malformed for each, never a
   *   silent reset to 0: a reset re-derives an id an earlier deferral already
   *   used, and resume tokens sign the id
   */
  test("a malformed header refuses with RC5057", async () => {
    const { readSequence } =
      await import("../src/kernel/continuation/exchange-state.ts");
    const key = "routecraft.deferral.sequence";
    for (const bad of ["3", -1, 1.5, Number.MAX_SAFE_INTEGER + 2]) {
      try {
        readSequence({ [key]: bad as never });
        throw new Error(`accepted ${String(bad)}`);
      } catch (error) {
        expect(error).toMatchObject({ rc: "RC5057" });
        expect(String((error as Error).message)).toContain("malformed");
      }
    }
  });

  /**
   * @case Exhaustion is refused distinguishably, and the bound is coherent
   * @preconditions The bound value, and the last acceptable value below it
   * @expectedResult The bound refuses with an exhaustion message (not
   *   "malformed"); its predecessor is accepted, and the successor a deferral
   *   would write for it is exactly the bound, so the failure surfaces on
   *   the next read instead of resetting
   */
  test("the exhaustion bound refuses distinguishably from tampering", async () => {
    const { readSequence } =
      await import("../src/kernel/continuation/exchange-state.ts");
    const key = "routecraft.deferral.sequence";
    const bound = Number.MAX_SAFE_INTEGER - 1;
    try {
      readSequence({ [key]: bound });
      throw new Error("accepted the bound");
    } catch (error) {
      expect(error).toMatchObject({ rc: "RC5057" });
      expect(String((error as Error).message)).toContain("exhausted");
    }
    expect(readSequence({ [key]: bound - 1 })).toBe(bound - 1);
  });

  /**
   * @case A route that mangles the framework header cannot defer
   * @preconditions A step overwrites the sequence header with a string
   *   before .defer()
   * @expectedResult The deferral fails with RC5057 as an ordinary step failure
   *   (the exchange was never deferred and no record exists), instead of
   *   deriving a reused id from a reset counter
   */
  test("a deferral after header tampering fails with RC5057 and writes nothing", async () => {
    t = await testContext()
      .with(deferring())
      .routes([
        craft()
          .id("payout")
          .from(direct())
          .header("routecraft.deferral.sequence", "oops")
          .defer({ input: Approval })
          .to(noop()),
      ])
      .build();
    await t.startAndWaitReady();

    await expect(
      t.client.sendDirect("payout", { amountCents: 1_000, payee: "acme" }),
    ).rejects.toMatchObject({ rc: "RC5057" });

    const runtime = t.ctx.require(CONTINUATIONS)!;
    expect((await runtime.store.pending()).count).toBe(0);
  });
});
