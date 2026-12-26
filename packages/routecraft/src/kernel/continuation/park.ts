import type { CraftContext } from "../../context.ts";
import { rcError } from "../../error.ts";
import { HOOK_ABORTED, settleOrAbort } from "../../shared/abort.ts";
import {
  type Exchange,
  DefaultExchange,
  HeadersKeys,
  asideSequenceOf,
  markDeferred,
  setEnding,
  noteAsideSequence,
} from "../../exchange.ts";
import type { DeferTicket } from "./sites.ts";
import {
  actionFingerprint,
  continuationTailHash,
  describeSchema,
} from "./hash.ts";
import {
  DeferralHeaders,
  effectiveSequence,
  deferralIdOf,
} from "./exchange-state.ts";
import { CONTINUATIONS, requireContinuations } from "./port.ts";
import { encodePersistable, serializeExchange } from "./serialize.ts";
import { deferralScope } from "./resume.ts";
import { type Deferred, createDeferred } from "./deferred.ts";
import { DEFERRAL_FORMAT, type NewDeferral } from "./types.ts";

/**
 * Deferring an exchange: everything that happens between a `.defer()`
 * producing its outcome and execution one answering.
 *
 * Ordering is deliberate and load-bearing. The exchange is serialized
 * FIRST, so the three serialization rules (no live values, no secrets, no
 * live-verified principal) fail the step before anything is written or
 * emitted; the store write comes next, so nothing is announced that cannot
 * be resumed; the mark and the event come last, once the deferral is
 * durable. A failure anywhere in here is an ordinary step failure and
 * reaches the route's `.error()` handler, because the exchange has not been
 * deferred and the route still owns it.
 *
 * Between the write and the event sit two checks that can still fail the
 * run, each denying the just-written record claim-first so a replayed token
 * reads `RC5050`: an abort that raced the write (`RC5054`), and a `notify`
 * hook that failed (`RC5067`, see {@link runNotify}). Both precede
 * `route:exchange:deferred`, so one exchange never reaches two terminal
 * events. The `RC5054` lands whatever the store does, but its message never
 * claims a denial that did not commit. The degraded-schema warning is also
 * held until after the write, so no operator is warned about a deferral
 * that never existed.
 *
 * Without a per-defer `ttl` the context default applies; only
 * `defaultTtl: "never"` yields a deferral with no deadline.
 *
 * @param context - Context whose deferral runtime holds the store and signer
 * @param exchange - The exchange as the defer step handed it over
 * @param request - What the defer step resolved: schema, meta, TTL, and site
 * @param routeId - Route the deferred exchange belongs to
 * @param abortSignal - The run's cancellation signal; an abort that lands
 *   during the store write denies the just-created deferral and fails the
 *   deferral with RC5054 before anything is announced
 * @returns The exchange execution one terminates with, its body replaced by
 *   the {@link Deferred} acknowledgment
 * @throws RC5052 when the context has no deferral runtime, RC5042 when
 *   the exchange cannot be persisted, RC5044 when the store write fails,
 *   RC5054 when the run was cancelled around the write
 *
 * @internal
 */
export async function deferExchange(
  context: CraftContext,
  exchange: Exchange,
  request: DeferTicket,
  routeId: string,
  abortSignal?: AbortSignal,
): Promise<Exchange> {
  const runtime = requireContinuations(
    context,
    `Route "${routeId}" reached a .defer()`,
  );

  const { id, deferring, record } = describeRecord(
    exchange,
    routeId,
    request,
    request.expiresInMs ?? runtime.defaultTtlMs,
    context.secretHeaderNames,
  );
  const schema = record.schema;

  await runtime.store.create(record);

  if (abortSignal?.aborted) {
    const settled = await denyDeferred(
      context,
      deferring,
      id,
      routeId,
      "run cancelled",
      record.expiresAt,
    );
    throw rcError("RC5054", abortSignal.reason, {
      message: settled
        ? `Route "${routeId}" deferred an exchange while its run was being cancelled; the deferral was denied so its resume link is dead.`
        : record.expiresAt
          ? `Route "${routeId}" deferred an exchange while its run was being cancelled, and denying the deferral failed; its resume link may stay live until the ttl retires it (deferral "${id}", see the error log).`
          : `Route "${routeId}" deferred an exchange while its run was being cancelled, and denying the deferral failed; its resume link has no expiry, so it stays live until an operator settles it (deferral "${id}", see the error log).`,
    });
  }

  if (schema.degraded) {
    deferring.logger.warn(
      { deferralId: id, routeId, position: request.site.position },
      "The resume-payload schema advertises a JSON Schema extension that produced nothing, so this deferral cannot detect a changed schema: only the step tail is covered. Zod throws for a Date, a bigint or any transform.",
    );
  }

  const ack: Deferred = createDeferred({
    ...request.notice,
    ...(request.details !== undefined ? { details: request.details } : {}),
    deferralId: id,
    token: runtime.signer.mint(id, new Date(), request.callBinding),
    ...(schema.jsonSchema !== undefined ? { input: schema.jsonSchema } : {}),
    ...(record.expiresAt ? { expiresAt: record.expiresAt.toISOString() } : {}),
  });

  const deferred = DefaultExchange.rewrap(deferring, { body: ack });

  if (request.notify) {
    await runNotify(context, deferred, request.notify, ack, {
      deferralId: id,
      routeId,
      ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}),
      ...(request.notifySignal ? { signal: request.notifySignal } : {}),
    });
  }

  markDeferred(deferred);
  if (request.headers !== undefined) {
    setEnding(deferred, { answer: { headers: request.headers } });
  }
  // Before the event, which ends the run's span: the line then carries it.
  deferred.logger.info(
    { deferralId: id, routeId, position: request.site.position },
    "Exchange deferred",
  );
  context.emit(
    "route:exchange:deferred",
    {
      routeId,
      exchangeId: deferred.id,
      correlationId: deferred.headers[HeadersKeys.CORRELATION_ID] as string,
      deferralId: id,
      position: request.site.position,
      ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}),
    },
    deferred,
  );
  return deferred;
}

/**
 * Hand the acknowledgment to the directive's `notify` hook, and make sure a
 * notification that did not go out leaves no live link behind.
 *
 * AFTER the store write, and BEFORE `route:exchange:deferred`.
 *
 * After the write is the safety property: the site is resolved when the
 * executor receives the directive, so a handler that notified on its own
 * would hand a human a correctly signed token for a park `RC5051` can still
 * refuse, and nothing retires a dead link in an inbox. The reverse of
 * `deferAside`'s `announce`, which commits BEFORE its write for the opposite
 * and equally correct reason; see its JSDoc.
 *
 * Before the event is the exactly-one-terminal-event invariant. This throws
 * `RC5067` and denies the record, so the run fails; announcing the park
 * first would give one exchange both `route:exchange:deferred` and
 * `route:exchange:failed`, and a subscriber would see a park that is already
 * dead. The event is the claim that an exchange IS parked, so it waits until
 * that is true of the notification as well as of the record.
 *
 * Bounded like {@link runAuthorizer} bounds the resume `authorize` hook, and
 * for the same reason: this is awaited inside the executor with a network
 * call in it, so an unsettled hook holds the step, which holds `drain()`, and
 * its latency is caller-visible. An abort is treated exactly as a throw.
 *
 * A crash between the write and the notification leaves a record nobody was
 * told about, which the record's ttl retires; the reverse order would leave a
 * dead link in a human's inbox, which nothing retires.
 *
 * @throws RC5067 when the hook throws or never settles, carrying the hook's
 *   own failure as the cause
 *
 * @internal
 */
async function runNotify(
  context: CraftContext,
  deferred: Exchange,
  notify: (ack: Deferred) => void | Promise<void>,
  ack: Deferred,
  ctx: {
    deferralId: string;
    routeId: string;
    expiresAt?: Date;
    signal?: AbortSignal;
  },
): Promise<void> {
  const { signal } = ctx;
  try {
    await settleOrAbort(() => notify(ack), signal);
  } catch (cause) {
    const aborted = cause === HOOK_ABORTED;
    const settled = await denyDeferred(
      context,
      deferred,
      ctx.deferralId,
      ctx.routeId,
      aborted ? "notification aborted" : "notification failed",
      ctx.expiresAt,
    );
    throw rcError("RC5067", aborted ? (signal?.reason ?? undefined) : cause, {
      message: settled
        ? `Route "${ctx.routeId}" parked an exchange but its notify hook ${aborted ? "did not settle before the run was cancelled" : "failed"}, so the deferral was denied and its resume link is dead.`
        : `Route "${ctx.routeId}" parked an exchange, its notify hook ${aborted ? "did not settle before the run was cancelled" : "failed"}, and denying the deferral failed; its resume link may stay live (deferral "${ctx.deferralId}", see the error log).`,
    });
  }
}

/**
 * The record a deferral writes, and the exchange it was taken from.
 *
 * Shared by the two ways an exchange reaches the store: a `.defer()`
 * deferral, which replaces the run's outcome with the acknowledgment, and an
 * aside deferral, which stores a continuation for a run that completes
 * normally. Both must agree on the id, the sequence, the serialised
 * exchange and the hash, or a revival of one would not find what the
 * other wrote.
 *
 * The hash covers exactly what a resume would run: a static `.defer()`
 * excludes itself from its continuation, a re-entrant site includes itself.
 * `stepState` and `meta` are encoded here, under the plain-JSON rule
 * (RC5042), and the store persists them as given.
 */
function describeRecord(
  exchange: Exchange,
  routeId: string,
  request: Pick<
    DeferTicket,
    "site" | "schema" | "meta" | "callBinding" | "stepState" | "errorPath"
  >,
  ttlMs: number | undefined,
  secretHeaderNames: ReadonlySet<string>,
): { id: string; deferring: Exchange; record: NewDeferral } {
  const floor = asideSequenceOf(exchange);
  const sequence = effectiveSequence(exchange.headers, floor);
  const id = deferralIdOf(exchange.headers, exchange.id, floor);
  // The deferred exchange carries the sequence its successor will use, so a
  // route that defers, resumes, and defers again mints a fresh id
  // rather than colliding with the record it just settled.
  const deferring = DefaultExchange.rewrap(exchange, {
    headers: {
      ...exchange.headers,
      [DeferralHeaders.SEQUENCE]: sequence + 1,
    },
  });

  const schema = describeSchema(request.schema);
  const serialized = serializeExchange(deferring, secretHeaderNames);
  const hash = continuationTailHash(
    request.site.continuation,
    schema,
    request.errorPath?.origin,
    request.site.reentrant,
  );
  // Encoded here, once: a store persists what it is handed and never encodes.
  const stepState = encodePersistable(request.stepState, "stepState");
  const meta = encodePersistable(request.meta, "meta");
  const deferredAt = new Date();
  const record: NewDeferral = {
    id,
    format: DEFERRAL_FORMAT,
    routeId,
    position: request.site.position,
    continuationHash: hash,
    exchange: serialized,
    schema,
    ...(meta !== undefined ? { meta } : {}),
    ...(request.callBinding !== undefined
      ? { callBinding: request.callBinding }
      : {}),
    ...(request.errorPath !== undefined
      ? { errorPath: request.errorPath }
      : {}),
    ...(stepState !== undefined ? { stepState } : {}),
    actionFingerprint: actionFingerprint({
      routeId,
      position: request.site.position,
      continuationHash: hash,
      exchange: serialized,
    }),
    deferredAt,
    waitingFor: "resume",
    ...(ttlMs !== undefined
      ? { expiresAt: new Date(deferredAt.getTime() + ttlMs) }
      : {}),
  };
  return { id, deferring, record };
}

/**
 * Store a continuation for an exchange that completes normally.
 *
 * A `.defer()` deferral ends the run and answers with the acknowledgment. An
 * aside deferral does not: the run goes on to complete, and what is stored is
 * a way to re-enter the route at `site` later, on this process, with the
 * exchange's body and headers exactly as a deferral stores them. The agent
 * tier uses it for a session turn that ends with work still outstanding
 * (a background tool running, messages queued): the caller has its reply,
 * and the continuation is what a completion revives to run the next turn
 * and the route's downstream steps.
 *
 * No `route:exchange:deferred` is emitted and the exchange is not marked
 * deferred, because it is not: it completes, and one `route:exchange:started`
 * must reach exactly one terminal. Revival is a first-class run of the
 * route with its own pair. The record carries no deadline, since what it
 * waits on has none the framework knows.
 *
 * @param stepState - Built from the deferral id, so the state a revival
 *   hands back can name the record it came from
 * @param announce - Awaited with the id BEFORE the record is written, so
 *   the caller's own record can name the deferral from the first write on:
 *   a crash between the two leaves a reference to release rather than a
 *   record nothing points at, which nothing would retire without a ttl.
 *   The opposite ordering to the `notify` hook a `outcome.defer()` directive
 *   carries, which is awaited AFTER its write: this one hands an id to an
 *   in-process caller that can release a dangling reference, while that one
 *   hands a token to a person, and a person must never hold a link to a
 *   record that does not exist. The commit ordering is the safety property in
 *   both, which is why they do not share a word.
 * @returns The deferral id, which `reviveDeferral` takes back
 * @throws RC5052 without a deferral runtime, RC5042 when the exchange
 *   cannot be persisted, RC5044 when the store write fails
 *
 * @internal
 */
export async function deferAside(
  context: CraftContext,
  exchange: Exchange,
  site: DeferTicket["site"],
  routeId: string,
  stepState: (deferralId: string) => unknown,
  announce?: (deferralId: string) => Promise<void>,
): Promise<{ deferralId: string }> {
  const runtime = requireContinuations(
    context,
    `Route "${routeId}" needs a continuation stored for a later turn`,
  );
  const floor = asideSequenceOf(exchange);
  const sequence = effectiveSequence(exchange.headers, floor);
  const id = deferralIdOf(exchange.headers, exchange.id, floor);
  const { record } = describeRecord(
    exchange,
    routeId,
    { site, stepState: stepState(id) },
    undefined,
    context.secretHeaderNames,
  );
  if (announce) await announce(id);
  await runtime.store.create(record);
  // Headers are frozen; without this a later `.defer()` in the run derives this id.
  noteAsideSequence(exchange, sequence + 1);
  return { deferralId: id };
}

/**
 * Deny a deferral that committed and must not stay resumable.
 *
 * Two raisers, one shape. A run cancelled after the store write: the abort
 * raced the write and lost, so a caller being told the run failed would
 * otherwise leave a live resume link, and an approver clicking it days later
 * would run a continuation for work whose caller already saw a cancellation.
 * And a `notify` hook that threw or never settled: nobody was successfully
 * told, so nobody may hold a working link.
 *
 * Claim-first, like expiry and the changed-continuation denial, so a crash
 * between the transition and the caller's error still leaves the record
 * deniable rather than stuck. No re-ask is delivered: the error the caller
 * receives IS the notification, and a later replay of the token reads the
 * denial as `RC5050` from the settled path.
 *
 * Best effort by design: the caller's error must reach it whatever the store
 * does, so a store failure here is logged and swallowed. The return value
 * keeps that error honest about what happened.
 *
 * @param reason - Recorded on the denial and read back by a later replay
 * @returns Whether the record is confirmed settled (denied here, or already
 *   settled by whoever won the claim). `false` means the denial failed and
 *   the resume link may still be live.
 *
 * @internal
 */
async function denyDeferred(
  context: CraftContext,
  exchange: Exchange,
  deferralId: string,
  routeId: string,
  reason: string,
  expiresAt?: Date,
): Promise<boolean> {
  const runtime = context.lookup(CONTINUATIONS);
  if (!runtime) return false;
  try {
    const claim = await runtime.store.claimExpiry(deferralId, new Date());
    // Losing the claim means someone else already settled the record (a
    // resume that raced in, the sweeper). Whoever won owns the outcome.
    if (!claim.won) return true;
    // Nothing runs between the claim and the denial, so there is no lease
    // to keep; the fence still decides, and only the CAS result confirms it.
    const denied = await runtime.store.markDenied(
      deferralId,
      claim.claim.id,
      reason,
    );
    if (denied.won) {
      context.emit("route:exchange:denied", {
        ...deferralScope(claim.deferral),
        deferralId,
        reason,
      });
    } else {
      exchange.logger.error(
        { deferralId, routeId, reason, expiresAt },
        "A deferral that had to be denied lost its denial transition, so its resume link may become live again when the expiry claim is released.",
      );
    }
    return denied.won;
  } catch (err) {
    exchange.logger.error(
      { deferralId, routeId, reason, expiresAt, err },
      expiresAt
        ? "Could not deny a deferral that had to be denied. Its resume link stays live until the ttl retires it."
        : 'Could not deny a deferral that had to be denied. It has no ttl (defaultTtl: "never"), so its resume link stays live until it is settled by hand.',
    );
    return false;
  }
}
