import { authorityOf } from "../authority.ts";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { CraftContext } from "../../context.ts";
import {
  inputValidationFailure,
  raisedInputValidation,
  validateAgainst,
} from "../../pipeline/validation.ts";
import { refusedBy } from "../../pipeline/settlement.ts";
import { clipText } from "../../shared/text.ts";
import { rcError } from "../../error.ts";
import { rcCodeOf } from "../../brand.ts";
import {
  type Exchange,
  DefaultExchange,
  endingOf,
  HeadersKeys,
  setExchangeRoute,
  setRevival,
  setStepHookResume,
} from "../../exchange.ts";
import type { Route } from "../../route.ts";
import type { Adapter, ExchangeScoped, Step } from "../../types.ts";
import {
  continuationDifference,
  continuationTailHash,
  describeSchema,
  isCurrentContinuationHash,
} from "./hash.ts";
import {
  type ResumeAuthorizer,
  type ResumeElevator,
  checkCallBinding,
  checkReidentified,
  deferredPrincipal,
  recordView,
  runAuthorizer,
  runElevator,
} from "./door.ts";
import { DeferralHeaders } from "./exchange-state.ts";
import { requireContinuations, type DeferralRuntime } from "./port.ts";
import {
  decodeOutcome,
  decodePersistable,
  deserializeExchange,
  detachPersistable,
  encodeOutcome,
} from "./serialize.ts";
import type { DetachedKind } from "../../pipeline/chain-policy.ts";
import { errorInputsOf } from "./identity.ts";
import { type DeferSite, resolvedSitesOf } from "./sites.ts";
import {
  admittedBy,
  routeTags,
  type ErrorHook,
  type StepHook,
} from "../hooks.ts";
import type { Principal } from "../../principal.ts";
import { DEFERRAL_FORMAT, MAX_STORED_MESSAGE, resumable } from "./types.ts";
import type {
  ErrorPathRecord,
  DeferralSchema,
  PrincipalRef,
  SerializedOutcome,
  Deferral,
  DeferralCasResult,
  DeferralClaimId,
  DeferralStore,
} from "./types.ts";

/**
 * How many times a delivery renews its claim per lease.
 *
 * Three, so a claim survives two missed heartbeats (a busy store, a paused
 * event loop) before the sweeper takes it for dead. Fewer would make a
 * single slow renewal a lost claim; more would spend store writes on a
 * lease that only matters after a crash.
 *
 * @internal
 */
export const RENEWALS_PER_LEASE = 3;

/**
 * What `.resume()`'s mapping function produces: which deferral to revive,
 * and the payload to revive it with.
 *
 * The split is the boundary between the two halves of a resume. The mapping
 * function owns SHAPE (find the token in a mail reply, lift an approval out
 * of a chat webhook), because only the ingress route knows what its
 * transport looks like. Revival owns VALIDATION, because only the
 * deferral knows the schema the deferring step declared.
 */
export interface ResumeRequest {
  /** The signed token minted when the exchange deferred. */
  token: string;
  /** The submitted payload, validated against the deferring step's `input` schema. */
  input: unknown;
  /**
   * Who resumed it. Defaults to the ingress exchange's own principal, which
   * is the value worth recording: it was verified live on the route that
   * accepted the submission, unlike anything read back out of the store.
   * Set it explicitly only when the resuming principal is not the caller
   * (an ops tool resuming on someone's behalf).
   */
  resumedBy?: PrincipalRef;
}

/**
 * What the resume DOOR contributes, as opposed to what its mapper produced.
 *
 * Kept separate from {@link ResumeRequest} deliberately. The mapper is user
 * code shaping a transport payload, and a payload is exactly what an
 * attacker controls; letting it name the resuming principal or supply the
 * hook would let the untrusted half of an ingress choose what the trusted
 * half checks.
 *
 * @internal
 */
export interface ResumeDoor {
  /** The door's own authorization policy, when it declares one. */
  readonly authorize?: ResumeAuthorizer;
  /**
   * The door's re-mint of the parked principal, when it declares one.
   *
   * On the trusted half with `authorize`, and for the same reason: this sets
   * the authority the continuation runs with, and the mapper is the
   * untrusted half of an ingress. Never set together with
   * {@link ResumeDoor.reidentified}: both name the principal the
   * continuation runs as, and a revival given both is refused with `RC5003`.
   */
  readonly elevate?: ResumeElevator;
  /** The principal this ingress route verified live, if any. */
  readonly principal?: Principal;
  /**
   * The parked identity re-verified live by a plugin that drives this
   * revival on its own behalf, with no door. Applied as the continuation's
   * principal once the claim is won, and only when it is the SAME identity
   * the exchange parked with: compared as `elevate` compares, with `scopes`
   * included, and refused with `RC5056` on any difference or on a restored
   * principal. See {@link RevivalOptions.reidentified}.
   */
  readonly reidentified?: Principal;
  /** The ingress step's abort signal, which is what bounds an async hook. */
  readonly signal?: AbortSignal;
  /**
   * The ingress route, so a door that dispatched it reads a rejected
   * payload (`RC5049`) as the submitter's input error, the way it reads
   * the route's own `.input()` refusal. Absent on a plugin-driven resume,
   * where no caller is waiting for an answer.
   */
  readonly routeId?: string;
  /**
   * The ingress exchange presenting the token, recorded on
   * `route:exchange:resumed` as `resumerExchangeId`: the edge from the
   * resume attempt's own chain to the exchange it revived. On a
   * plugin-driven resume, the exchange the plugin names in
   * {@link RevivalOptions.exchangeId}, when it names one.
   */
  readonly exchangeId?: string;
}

/**
 * What a plugin resuming a parked exchange on its own behalf may add to the
 * request. The request is the untrusted half of a resume (a mapper shapes
 * it from a transport payload); these options are the trusted half, so
 * they travel beside it rather than inside it.
 */
export interface RevivalOptions {
  /**
   * Run the continuation as this principal: the identity the exchange
   * parked with, re-verified from live state now. A plugin that revives a
   * stored exchange replays a principal read back from a record, which no
   * gate trusts, so the continuation would be refused wherever it is
   * authorized; this is how the plugin hands it a live one instead.
   *
   * It must be the same identity, not a different one and not the same one
   * with more or less authority: everything a resume door's `elevate`
   * compares is compared here, with `scopes` added on the subject and on
   * every actor. A restored principal, or any difference in either
   * direction, refuses the revival with `RC5056` before the record is
   * claimed, so the park stays exactly as it was.
   */
  readonly reidentified?: Principal;
  /**
   * The exchange whose outcome woke this revival, recorded on
   * `route:exchange:resumed` as `resumerExchangeId`, as a door records the
   * ingress that presented the token: a plugin that revives a session when
   * a parked call it was waiting on settles names that call's run here.
   */
  readonly exchangeId?: string;
}

/**
 * What `.resume()` puts in the ingress route's body once revival settles.
 *
 * The ingress route continues after this, which is what lets it reply on
 * the caller's own channel ("thanks, the payout is on its way"). It therefore
 * reports how execution two ended rather than just that the token was
 * accepted.
 */
export interface ResumeAcknowledgment {
  /**
   * `"resumed"` when this call revived the exchange; `"duplicate"` when the
   * deferral had already been resumed and this is the cached result of that
   * first revival. A duplicate re-runs nothing.
   */
  readonly status: "resumed" | "duplicate";
  readonly deferralId: string;
  /** Route the revived exchange belongs to. Not the ingress route. */
  readonly routeId: string;
  /**
   * How execution two ended.
   *
   * Named for the run rather than called an outcome, because
   * {@link Deferral.outcome} is how the DEFERRAL ended (resumed, expired,
   * denied) and the two would otherwise share a word while meaning
   * different things on adjacent types.
   *
   * Its `body` is the terminal body as the deferred route left it, a
   * detached copy: a `Date` is a `Date` and bytes are the `Buffer` or
   * `Uint8Array` they were, on the first acknowledgment and on a duplicate's
   * cached one alike. The store holds the encoded form, which the kernel
   * writes and revives.
   */
  readonly continuation: SerializedOutcome;
}

/**
 * Revive a deferred exchange and run its continuation to completion.
 *
 * The order of checks is the security contract, and it is ordered rather
 * than merely "pre-claim" because the window before the claim is NOT inert:
 * the deadline arm and the continuation arm each take a compare-and-swap
 * that settles the record and drives the deferred route's error channel,
 * which in practice sends the approver a message. A credential that has no
 * business here must be refused before it can reach either, or the wrong
 * holder can burn the rightful principal's claim and drive an outbound
 * notification with it.
 *
 * 1. The token verifies (`RC5041`) and the deferral exists (`RC5046`).
 * 2. The credential was minted for THIS call (`RC5055`), read from the
 *    record alone.
 * 3. The route's own `authorize` hook accepts the principal (`RC5056`), if
 *    it declared one. This is where an application's policy runs; the
 *    framework has none of its own. The door's `elevate` hook runs here
 *    too (see `runElevator`), and its answer is held until the claim is
 *    won. Neither hook can transition the record.
 * 4. Only now the lifecycle: a duplicate gets the cached continuation result
 *    rather than a second execution, an expired record `RC5047`, a denied
 *    one `RC5050`. Steps 2 and 3 sit above this deliberately, so a refused
 *    caller learns nothing about the record's state. The deadline is read
 *    after the hooks settle, so a hook that overran it reports `RC5047`
 *    rather than reviving into a closed window, and it is checked here as
 *    well as by the sweeper because a resume can land between the deadline
 *    and the sweep. Retiring it is a compare-and-swap: winning it is the
 *    right to notify, so replaying a dead token cannot amplify outbound
 *    messages.
 * 5. Its route is still registered and still leads to the same continuation
 *    (`RC5048`), so an approval cannot authorize steps that were edited
 *    under it. The hash is COMPARED non-destructively; only a mismatch
 *    reached by a caller steps 2 and 3 already accepted may settle it.
 *    A static site folds its LIVE schema descriptor into the comparison,
 *    absence included, because the deferring step's definition is excluded
 *    from the hashed tail and the stored descriptor compared against itself
 *    would accept a widened or removed schema. Every other site raised its
 *    schema in code the route cannot be asked about, so the stored
 *    descriptor is all there is and the head of the tail covers the
 *    definition. `meta` is not hashed: it lives only on the record, so the
 *    policy it snapshots travels with the deferral by construction.
 * 6. The payload satisfies the deferring step's `schema` (`RC5049`, in
 *    the ingress route only), and the compare-and-swap out of `deferred`
 *    is won here and not by a concurrent resume or the expiry sweeper.
 *    A site with no live schema skips validation; the door's hooks or the
 *    continuation are the validator. The deadline is re-checked after the
 *    claim, because a user schema can await past it.
 *
 * Once `markResumed` is won, nothing else will ever settle the record, so
 * every later failure is recorded as the continuation result before it is
 * rethrown, and a failed store write never masks the original error. A
 * store failure after the continuation completed is logged, not thrown: the
 * work is done, and only a duplicate resume's cached reply is lost.
 *
 * Every failure throws in the ingress route. A failure that leaves the
 * approver STRANDED (an expiry, a changed continuation, a denied
 * deferral) additionally re-enters the deferred route's error channel,
 * because only that route can notify and re-ask. A rejected payload
 * (`RC5049`) deliberately does not: it is a per-request input error rather
 * than a change in the world, the deferral stays resumable, and routing
 * it through the deferred route would let any token holder drive that
 * route's re-ask path with junk. The two authorization refusals are the
 * same: they leave the record exactly as they found it.
 *
 * @param context - The context reviving the exchange (the ingress route's)
 * @param request - Token plus submitted payload, as the mapper produced them
 * @param door - What the ingress route itself declares and verified
 * @returns The acknowledgment for the ingress route's body
 * @throws RC5003 when `door` carries both `elevate` and `reidentified`,
 *   before the token is read
 *
 * @internal
 */
export async function reviveDeferral(
  context: CraftContext,
  request: ResumeRequest,
  door: ResumeDoor = {},
): Promise<ResumeAcknowledgment> {
  if (door.elevate && door.reidentified) {
    throw rcError("RC5003", undefined, {
      message:
        "A revival was given both an elevate hook and a re-identified principal. Each names the principal the continuation runs as, so one of the two answers would be discarded: a resume door elevates, a plugin reviving on its own behalf re-identifies.",
    });
  }
  const runtime = requireContinuations(
    context,
    "Cannot resume: no token this application was handed can be verified",
  );

  const { id, sub } = runtime.signer.verify(request.token);
  const deferral = await runtime.store.get(id);
  if (!deferral) {
    throw rcError("RC5046", undefined, {
      message: `No deferral is stored under id "${id}".`,
    });
  }

  // Above the settled return, so a foreign credential learns nothing of the lifecycle.
  checkCallBinding(deferral, sub);

  const authority = authorityOf(context);
  const hookInput = {
    principal: door.principal,
    deferred: deferredPrincipal(deferral, authority),
    payload: request.input,
    record: recordView(deferral),
  };
  if (door.authorize) {
    await runAuthorizer(door.authorize, hookInput, context.logger, door.signal);
  }

  // Held, and applied by `rehydrate()` only once the claim is won.
  const elevated = door.elevate
    ? await runElevator(
        door.elevate,
        hookInput,
        context.logger,
        deferral.errorPath?.refusedScopes,
        door.signal,
        authority,
      )
    : undefined;
  // Checked above the lifecycle disclosure and the claim, as the hooks are.
  const reidentified = door.reidentified
    ? checkReidentified(door.reidentified, hookInput, context.logger, authority)
    : undefined;

  if (!resumable(deferral)) {
    return unresumable(deferral);
  }

  const route = context.getRouteById(deferral.routeId);
  if (!route) {
    throw rcError("RC5046", undefined, {
      message: `Deferral "${id}" belongs to route "${deferral.routeId}", which is not registered in this context. Resume must run in a context that has the deferred route.`,
    });
  }

  const deadline = deferral.expiresAt;
  if (deadline !== undefined && deadline.getTime() <= Date.now()) {
    const { cas, error } = await expireDeferral(
      context,
      runtime.store,
      route,
      { ...deferral, expiresAt: deadline },
      runtime.expiryLeaseMs,
    );
    if (!cas.won) {
      // A concurrent resume may have won on the deadline; whoever won says what happened.
      if (cas.deferral) return unresumable(cas.deferral);
    }
    throw error;
  }

  if (deferral.format !== DEFERRAL_FORMAT) {
    return await refuseContinuation(
      context,
      runtime,
      route,
      deferral,
      "record format changed",
      `Deferral "${id}" was written in record format ${String(deferral.format)} and this release reads format ${DEFERRAL_FORMAT}, so what it stored cannot be trusted to mean what it meant.`,
    );
  }

  const site = findSite(context, route, deferral);
  if (site === "ambiguous") {
    return await refuseContinuation(
      context,
      runtime,
      route,
      deferral,
      "ambiguous defer site",
      `Route "${deferral.routeId}" has more than one defer site with the continuation this exchange was deferred with, and none of them is at position ${deferral.position} any more, so the site it parked at cannot be told apart.`,
    );
  }
  if (!site) {
    return await refuseContinuation(
      context,
      runtime,
      route,
      deferral,
      "defer site removed",
      `Route "${deferral.routeId}" no longer has a .defer() at position ${deferral.position}.`,
    );
  }

  if (!isCurrentContinuationHash(deferral.continuationHash)) {
    return await refuseContinuation(
      context,
      runtime,
      route,
      deferral,
      "continuation digest format changed",
      `Deferral "${id}" was parked by a release that digested steps differently, so it cannot be compared with route "${deferral.routeId}" as it is now.`,
    );
  }
  const liveSchema = site.schemaIsLive
    ? describeSchema(site.schema)
    : deferral.schema;
  if (liveTailHash(site, deferral) !== deferral.continuationHash) {
    const difference = continuationDifference(
      deferral.continuationHash,
      site.site.continuation,
      liveSchema,
      deferral.errorPath?.origin,
      site.site.reentrant,
    );
    return await refuseContinuation(
      context,
      runtime,
      route,
      deferral,
      "continuation changed",
      `Route "${deferral.routeId}" changed after position ${deferral.position} while this exchange was deferred: ${difference}. The stored payload no longer authorizes what would run.`,
    );
  }

  // Checked before the claim: a decision nobody can apply must not spend the record.
  const parker = deferral.errorPath?.handler;
  let stepParker: string | undefined;
  if (parker !== undefined && parker !== "route" && parker !== "step") {
    const live = context.hooks?.stepParker(
      parker,
      deferral.routeId,
      routeTags(route.definition),
    );
    if (live && admittedBy(live.hook as StepHook, deferral.exchange)) {
      stepParker = parker;
    } else if (
      deferral.errorPath?.handlerSlot === "step" ||
      !context.errorHooks(route).decide.some((entry) => entry.id === parker)
    ) {
      return await refuseContinuation(
        context,
        runtime,
        route,
        deferral,
        "parking hook no longer applies",
        `Deferral "${id}" was parked by "${parker}", which no longer decides route "${deferral.routeId}". The resume is refused rather than run the step undecided.`,
      );
    }
  }

  // A Standard Schema cannot be persisted, so only the live one can validate.
  let payload: unknown = request.input;
  if (site.schema) {
    const result = await validateAgainst(site.schema, request.input);
    if (!result.ok) {
      const cause =
        door.routeId === undefined
          ? new Error(result.message)
          : inputValidationFailure(
              result.message,
              "body",
              result.issues,
              door.routeId,
            );
      throw raisedInputValidation(
        rcError("RC5049", cause, {
          message: `The payload for deferral "${id}" does not satisfy its declared schema: ${result.message}`,
        }),
        { exchangeId: door.exchangeId, by: "payload" },
      );
    }
    payload = result.value;
  }

  const resumedAt = new Date();
  const cas = await runtime.store.markResumed(id, {
    at: resumedAt,
    ...(request.resumedBy ? { by: request.resumedBy } : {}),
  });
  if (!cas.won) {
    if (!cas.deferral) {
      throw rcError("RC5046", undefined, {
        message: `Deferral "${id}" disappeared while it was being resumed.`,
      });
    }
    return unresumable(cas.deferral);
  }

  if (
    deferral.expiresAt !== undefined &&
    deferral.expiresAt.getTime() <= Date.now()
  ) {
    const expiry = rcError("RC5047", undefined, {
      message: `Deferral "${id}" expired at ${deferral.expiresAt.toISOString()} while its payload was being validated.`,
    });
    // Winning `markResumed` means the sweeper cannot also report this, so
    // the notification is ours to send exactly once, store failure or not.
    try {
      await runtime.store.recordContinuation(
        id,
        endedWith(expiry, "the deferral expired", resumedAt),
      );
    } catch (unrecorded) {
      route.logger.error(
        { deferralId: id, err: unrecorded },
        "Could not record the expiry of a claimed deferral. The deferral stays resumed with no result and needs an operator.",
      );
    }
    context.emit("route:exchange:expired", {
      ...deferralScope(deferral),
      deferralId: id,
      expiresAt: deferral.expiresAt,
    });
    throw await reask(context, route, deferral, expiry);
  }

  // At most one is set: the entry check refuses a door carrying both.
  const runAs = reidentified ?? elevated;
  let continuation: SerializedOutcome;
  try {
    const exchange = rehydrate(context, route, deferral, {
      input: payload,
      resumedAt,
      ...(request.resumedBy ? { resumedBy: request.resumedBy } : {}),
      ...(runAs ? { elevated: runAs } : {}),
    });
    if (stepParker !== undefined) {
      // The step hook that parked decides the step it parked in front of.
      setStepHookResume(exchange, { hook: stepParker, input: payload });
    }
    // Internals, not headers: step state must not re-serialize into a second deferral.
    // An error-path park re-enters the step that failed, which deferred nothing.
    if (site.site.reentrant && !deferral.errorPath) {
      setRevival(exchange, {
        deferralId: id,
        stepState:
          deferral.stepState !== undefined
            ? decodePersistable(deferral.stepState, "stepState")
            : undefined,
        input: payload,
      });
    }

    // Set here rather than filled by `emit`: the resumed run has not entered
    // the lineage index yet, and the event carries no exchange to read.
    const causationId = exchange.headers[HeadersKeys.CAUSATION_ID];
    context.emit("route:exchange:resumed", {
      routeId: deferral.routeId,
      exchangeId: exchange.id,
      correlationId: exchange.headers[HeadersKeys.CORRELATION_ID] as string,
      ...(typeof causationId === "string" ? { causationId } : {}),
      deferralId: id,
      position: deferral.position,
      ...(request.resumedBy ? { resumedBy: request.resumedBy } : {}),
      ...(door.exchangeId !== undefined
        ? { resumerExchangeId: door.exchangeId }
        : {}),
    });

    continuation = await runContinuation(
      route,
      id,
      exchange,
      site.site.continuation,
      resumedAt,
      deferral.errorPath?.origin === "admission" ? "admission" : "resume",
    );
  } catch (error) {
    // Best-effort, and the ordering is the point: the original error must
    // reach the ingress route whatever the store does. A throw from
    // `recordContinuation` here would mask it AND leave the record unsettled,
    // reproducing one level up the condition this block exists to remove.
    // `rc` is carried like the expiry path carries RC5047, so a duplicate
    // resume and an operator dashboard see the code rather than prose.
    try {
      await runtime.store.recordContinuation(
        id,
        endedWith(error, "the revival failed", resumedAt),
      );
    } catch (unrecorded) {
      route.logger.error(
        { deferralId: id, err: unrecorded },
        "Could not record the continuation result of a failed revival. The deferral stays resumed with no result and needs an operator.",
      );
    }
    throw error;
  }
  try {
    // The store receives the stored form, as it does the exchange at the
    // park: the kernel owns the encoding, a backend persists what it is given.
    await runtime.store.recordContinuation(id, encodeOutcome(continuation));
  } catch (err) {
    route.logger.error(
      { deferralId: id, err },
      "Could not cache the continuation result of a completed revival. The work finished; a duplicate resume will be told the result is unrecorded.",
    );
  }

  return {
    status: "resumed",
    deferralId: id,
    routeId: deferral.routeId,
    continuation,
  };
}

/**
 * Refuse a resume whose continuation no longer matches, exactly once.
 *
 * The transition is what bounds the notification. A continuation mismatch
 * is permanent for that record (the live hash is recomputed on every
 * attempt and will not match again), so without a latch every replay of a
 * still-valid token would re-drive the deferred route's error channel,
 * approver notifications included, for as long as the token lives. That is
 * the amplifier the expiry path is hardened against.
 *
 * It follows the same claim, deliver, finalize shape as expiry, so a crash
 * cannot finalize a denial whose re-ask was never delivered. A caller that
 * loses the claim reports what the winner did: a replay reads back the
 * stored denial, and a resume that won `markResumed` was accepted. A claim
 * released before the denial lands leaves the record resumable with a hash
 * that never matches, which is logged because every replay would re-drive
 * the re-ask.
 *
 * `denied` is the honest state: the deferral can no longer be honoured,
 * and the route has been told to re-ask rather than to wait. Rolling the
 * deploy back therefore no longer rescues this exchange.
 *
 * @internal
 */
async function refuseContinuation(
  context: CraftContext,
  runtime: Pick<DeferralRuntime, "store" | "expiryLeaseMs">,
  route: Route,
  deferral: Deferral,
  reason: string,
  message: string,
): Promise<ResumeAcknowledgment> {
  const { store } = runtime;
  const error = rcError("RC5048", undefined, { message });
  const cas = await store.claimExpiry(deferral.id, new Date());
  if (!cas.won) {
    if (cas.deferral) return unresumable(cas.deferral);
    throw error;
  }
  await underLease(
    context,
    store,
    deferral,
    cas.claim.id,
    runtime.expiryLeaseMs,
    () => reask(context, route, deferral, error),
  );
  const finalized = await store.markDenied(deferral.id, cas.claim.id, reason);
  if (finalized.won) {
    context.emit("route:exchange:denied", {
      ...deferralScope(deferral),
      deferralId: deferral.id,
      reason,
    });
  } else {
    context.logger.warn(
      { deferralId: deferral.id, routeId: deferral.routeId, reason },
      "A continuation refusal was released before its denial finalized, so the record is resumable again and a replay will re-drive the re-ask",
    );
  }
  throw error;
}

/**
 * Read an identity header straight off the stored exchange.
 *
 * Event payloads carry the DEFERRED exchange's identity, not the ingress
 * route's, because the events describe the deferred exchange's lifecycle:
 * a consumer correlating `:deferred` with `:resumed` has to see the same
 * ids on both. Rehydrating a whole exchange just to read two headers would
 * be wasteful, and would fail for a record the deserializer refuses, on a
 * path whose whole job is to report a failure.
 *
 * @internal
 */
function headerOf(deferral: Deferral, key: string): string {
  const value = deferral.exchange.headers[key];
  return typeof value === "string" ? value : deferral.id;
}

/**
 * The identity fields of an event about a deferral: the deferred route and
 * the deferred exchange's own ids, read off the stored headers.
 *
 * One helper for every emitter, core's and a tier's, so `:expired`,
 * `:denied` and whatever a tier announces about the same record correlate
 * on the same values.
 *
 * @internal
 */
export function deferralScope(deferral: Deferral): ExchangeScoped {
  return {
    routeId: deferral.routeId,
    exchangeId: headerOf(deferral, HeadersKeys.ID),
    correlationId: headerOf(deferral, HeadersKeys.CORRELATION_ID),
  };
}

/**
 * Reply to a resume that arrived at a deferral nothing can resume any more:
 * one that has settled, or one a delivery claim is outstanding on.
 *
 * A duplicate resume is the normal case here (an approver double-clicks, a
 * webhook is redelivered), and it must not re-run the continuation: the
 * cached continuation result is exactly what the first resume produced. The
 * other cases are failures the caller has to see.
 *
 * No re-ask is driven from here: whoever settled or claimed the record owns
 * the notification, and re-asking per replay would notify once per request
 * from a token anyone who saw the link still holds. An outstanding claim is
 * attributed by when it was taken, not by the clock now, so a slow denial
 * re-ask that crosses the deadline is still reported as a denial; see
 * `DeferralClaim.at` for the one denial claim taken past it.
 *
 * @internal
 */
function unresumable(deferral: Deferral): ResumeAcknowledgment {
  if (deferral.outcome?.kind === "resumed") {
    // The stored result is in the record's format too, and it is settled: refused, with nothing to re-ask.
    if (deferral.format !== DEFERRAL_FORMAT) {
      throw rcError("RC5048", undefined, {
        message: `Deferral "${deferral.id}" was resumed under record format ${String(deferral.format)} and this release reads format ${DEFERRAL_FORMAT}, so its stored result is not read back.`,
      });
    }
    return {
      status: "duplicate",
      deferralId: deferral.id,
      routeId: deferral.routeId,
      // Missing means execution two is still running or died mid-run.
      continuation: deferral.continuation
        ? decodeOutcome(deferral.continuation)
        : {
            status: "failed",
            error: {
              message:
                "The first resume of this deferral has not recorded a continuation result yet.",
            },
            at: deferral.outcome.at,
          },
    };
  }

  const claimRef = deferral.claim?.at ?? new Date();
  const expiryClaim =
    deferral.expiresAt !== undefined &&
    claimRef.getTime() >= deferral.expiresAt.getTime();
  throw deferral.outcome?.kind === "expired" ||
    (deferral.outcome === undefined && expiryClaim)
    ? rcError("RC5047", undefined, {
        message: `Deferral "${deferral.id}" expired before a resume arrived.`,
      })
    : rcError("RC5050", undefined, {
        message: `Deferral "${deferral.id}" was denied${deferral.outcome?.reason ? `: ${deferral.outcome.reason}` : ""}.`,
      });
}

/** A deferral the store gave a deadline, which is the only kind that expires. */
export type ExpiringDeferral = Deferral & { expiresAt: Date };

/**
 * Retire an overdue deferral and tell its route, exactly once.
 *
 * Shared by the two things that can discover an expiry: a late resume
 * arriving at `.resume()`, and the sweeper. Both must reach the same
 * outcome, and only one of them may notify, which is what the
 * compare-and-swap decides. The loser gets the post-attempt record back
 * and reports what the winner did rather than its own view, so a resume
 * that won `markResumed` on the deadline is reported as resumed, not
 * expired.
 *
 * Returns rather than throws: the sweeper has no caller to reply to, so an
 * expiry is not exceptional to it. The caller decides whether the error is
 * a return value or a throw.
 *
 * Claim, deliver, finalize: a claim left outstanding by a crash is released
 * once its lease elapses and the next sweep redelivers it, where a record
 * settled before delivery would strand its approver. A crash after delivery
 * but before finalize redelivers once, so notification is at-least-once.
 * The claim is renewed while the delivery runs, so only a holder whose
 * renewals stop landing spends the lease; `leaseMs` is the lease the
 * sweeper releases against, and the heartbeat is derived from it.
 *
 * @internal
 */
export async function expireDeferral(
  context: CraftContext,
  store: DeferralStore,
  route: Route,
  deferral: ExpiringDeferral,
  leaseMs: number,
): Promise<{ cas: DeferralCasResult; error: Error }> {
  const deadline = deferral.expiresAt;
  const error = rcError("RC5047", undefined, {
    message: `Deferral "${deferral.id}" expired at ${deadline.toISOString()}.`,
  });
  const cas = await store.claimExpiry(deferral.id, new Date());
  if (!cas.won) return { cas, error };

  context.emit("route:exchange:expired", {
    ...deferralScope(deferral),
    deferralId: deferral.id,
    expiresAt: deadline,
  });
  await underLease(context, store, deferral, cas.claim.id, leaseMs, () =>
    reask(context, route, deferral, error),
  );
  const finalized = await store.markExpired(deferral.id, cas.claim.id);
  if (!finalized.won) {
    // Only a claim that lapsed despite the heartbeat loses this: the store
    // was unreachable, or the process stalled, for most of a lease.
    context.logger.warn(
      { deferralId: deferral.id },
      "An expiry claim was released before its delivery finalized, so the next sweep will redeliver it.",
    );
  }
  return { cas, error };
}

/**
 * Run a delivery while renewing the claim it runs under.
 *
 * The lease exists so a claimant that died is healed, and a delivery that
 * merely outlives the lease is not dead; without the heartbeat the sweeper
 * could not tell them apart, and a slow `.error()` handler would have its
 * claim released and its re-ask repeated by the next pass. The heartbeat
 * stops the moment the delivery settles, so the finalize that follows is
 * made against a claim this caller still holds, or learns that it does not.
 *
 * A renewal that loses ends the heartbeat: the claim was released and
 * possibly reclaimed, and the finalize is fenced on the same identity, so
 * nothing this caller writes from here on can land. A renewal that throws
 * is retried on the next beat, because a busy store is exactly the
 * condition the slack in {@link RENEWALS_PER_LEASE} is for. Both are
 * boundaries: the delivery's own outcome must not depend on whether the
 * lease could be kept. Either answer is read only while the delivery is
 * still running: a renewal in flight when it settles loses to the finalize
 * that follows, and that is not a lost claim.
 *
 * The timer is unreferenced so a heartbeat never keeps a process alive on
 * its own; the delivery it serves is awaited by whoever started it.
 *
 * @internal
 */
async function underLease<T>(
  context: CraftContext,
  store: DeferralStore,
  deferral: Deferral,
  claimId: DeferralClaimId,
  leaseMs: number,
  deliver: () => Promise<T>,
): Promise<T> {
  const every = Math.max(1, Math.floor(leaseMs / RENEWALS_PER_LEASE));
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    timer = setTimeout(() => void beat(), every);
    timer.unref();
  };
  const beat = async () => {
    if (stopped) return;
    try {
      const renewed = await store.renewClaim(deferral.id, claimId, new Date());
      if (stopped) return;
      if (!renewed.won) {
        context.logger.warn(
          { deferralId: deferral.id, routeId: deferral.routeId },
          "A delivery claim was lost while its re-ask was running, so the re-ask may be repeated by whoever holds the record now and this delivery cannot finalize it.",
        );
        return;
      }
    } catch (err) {
      if (stopped) return;
      context.logger.warn(
        { deferralId: deferral.id, routeId: deferral.routeId, err },
        "Could not renew a delivery claim; the next heartbeat will retry.",
      );
    }
    if (!stopped) schedule();
  };
  schedule();
  try {
    return await deliver();
  } finally {
    stopped = true;
    clearTimeout(timer);
  }
}

/**
 * Re-enter the deferred route's error channel with a revival failure, then
 * hand the error back so the ingress route sees it too.
 *
 * Both halves matter. The ingress caller gets a typed error because it
 * made a request and deserves a reply. The deferred route gets the same
 * error through its own `.error()` handler because it is the only place
 * that can do something useful about it: notify, escalate, or re-ask with a
 * fresh deferral. Without that, a late resume strands its sender at a
 * dead link.
 *
 * The rehydrated exchange is what the handler receives, so it sees the
 * payload the approval was about. Its principal comes back marked restored
 * (see `auth/restored.ts`), so an `authorize()` in a re-ask path refuses it
 * rather than trusting a shape read off disk.
 *
 * @internal
 */
async function reask(
  context: CraftContext,
  route: Route,
  deferral: Deferral,
  error: Error,
): Promise<Error> {
  try {
    await route.enterErrorChannel(
      rehydrate(context, route, deferral),
      error,
      "resume",
    );
  } catch (channelError) {
    // Best effort: rethrowing would hide the actual revival failure.
    context.logger.error(
      {
        err: channelError,
        routeId: deferral.routeId,
        deferralId: deferral.id,
      },
      "Deferred route's error channel failed while handling a revival failure",
    );
  }
  return error;
}

/**
 * Rebuild the deferred exchange on this process, with the payload in place.
 *
 * The resume state goes on headers rather than being handed to the steps
 * some other way, because it has to survive a SECOND defer of the same
 * exchange, and headers are the exchange's state (see
 * `.standards/exchange-state-model.md`). It is stored LIVE (a `Date` in the
 * payload stays a `Date`); the serialization rules apply to it at the next
 * deferral, the same as to every other header.
 *
 * An elevated principal replaces the restored one only here, after the
 * claim, and by reference: `markAuthentic` freezes what it brands, and a
 * copy would drop the brand and refuse every elevated resume with `RC5023`.
 *
 * The refused-scopes header is rewritten on every resumption and deleted
 * when the record carries none, because a re-parked exchange re-serializes
 * the first park's header and a stale set would decide the loop-closing
 * rule for a park that recorded nothing.
 *
 * @internal
 */
function rehydrate(
  context: CraftContext,
  route: Route,
  deferral: Deferral,
  resumption?: {
    input: unknown;
    resumedAt: Date;
    resumedBy?: PrincipalRef;
    /**
     * What the door's `elevate` hook re-minted, or what a plugin-driven
     * revival re-identified, already checked against its identity rule.
     * Replaces the restored principal, which is what lets the continuation
     * re-run `.authorize()` and pass.
     */
    elevated?: Principal;
  },
): Exchange {
  const base = deserializeExchange(context, deferral.exchange);
  const headers: Record<string, unknown> = {
    ...base.headers,
    [HeadersKeys.ROUTE_ID]: deferral.routeId,
    ...(resumption
      ? {
          [DeferralHeaders.INPUT]: resumption.input,
          [DeferralHeaders.RESUMED_AT]: resumption.resumedAt,
          ...(resumption.resumedBy
            ? { [DeferralHeaders.RESUMED_BY]: resumption.resumedBy }
            : {}),
        }
      : {}),
    // By reference: a copy drops the authenticity brand.
    ...(resumption?.elevated
      ? { [HeadersKeys.AUTH_PRINCIPAL]: resumption.elevated }
      : {}),
  };

  // Delete, not assign undefined: an undefined header still serializes as present.
  if (resumption) {
    const refused = deferral.errorPath?.refusedScopes;
    if (refused) headers[DeferralHeaders.REFUSED_SCOPES] = refused;
    else delete headers[DeferralHeaders.REFUSED_SCOPES];
  }

  const exchange = DefaultExchange.rewrap(base, { headers });
  setExchangeRoute(exchange, route);
  return exchange;
}

/**
 * The outcome the store caches and the acknowledgment carries for a run that
 * ended with `error`: its code when it has one, its message cut to
 * {@link MAX_STORED_MESSAGE} so an interpolated upstream response cannot
 * grow the store by its size, and `fallback` when it carries no message.
 * The one producer, so the bound holds for every site that records an error
 * rather than by each site's memory.
 *
 * @param ownRefusal - The parked run refused. A refusal a nested `direct()`
 *   route raised was written for this route, not for the party waiting on
 *   it, so that one is a failure here.
 */
function endedWith(
  error: unknown,
  fallback: string,
  at: Date,
  ownRefusal = false,
): SerializedOutcome {
  const rc = rcCodeOf(error);
  const refused = ownRefusal ? refusedBy(error) : undefined;
  const carrier = error as
    { meta?: { message?: unknown }; message?: unknown } | undefined;
  // A thrown value's message is whatever it carries; only a non-empty
  // string is kept, so an empty one falls back like a missing one.
  const message = [carrier?.meta?.message, carrier?.message].find(
    (candidate): candidate is string =>
      typeof candidate === "string" && candidate.length > 0,
  );
  return {
    status: refused === undefined ? "failed" : "refused",
    error: {
      ...(rc === undefined ? {} : { rc }),
      message: clipText(message ?? fallback, MAX_STORED_MESSAGE),
      ...(refused === undefined
        ? {}
        : {
            refusal: {
              reason: clipText(refused.reason, MAX_STORED_MESSAGE),
              kind: refused.kind,
            },
          }),
    },
    at,
  };
}

/**
 * Run the continuation and reduce it to the outcome the store caches.
 *
 * A continuation that reaches another `.defer()` caches no body: the body
 * is the second deferral's acknowledgment, and handing its token to whoever
 * resumed the first would give approver A approver B's capability. A
 * completed run caches its terminal body only when it is storable. The
 * returned outcome carries the body in live form, for the acknowledgment;
 * {@link encodeOutcome} produces the form the store is handed.
 *
 * @internal
 */
async function runContinuation(
  route: Route,
  deferralId: string,
  exchange: Exchange,
  continuation: ReadonlyArray<Step<Adapter>>,
  at: Date,
  kind: DetachedKind,
): Promise<SerializedOutcome> {
  const result = await route.runContinuation(exchange, continuation, kind);
  if (result.deferred) {
    // The body here holds the next deferral's token; never cache it.
    return { status: "deferred", at };
  }
  if (result.dropped) {
    const reason = endingOf(result.exchange)?.reason ?? "dropped by the route";
    return { status: "dropped", reason, at };
  }
  if (result.failed || result.refused) {
    return endedWith(
      result.error,
      "the continuation failed",
      at,
      result.refused,
    );
  }
  let body: unknown;
  try {
    // A detached copy, so the ingress route cannot reach into the exchange;
    // the walk also proves the body storable before the store sees it.
    body = detachPersistable(result.exchange.body, "terminal body");
  } catch (err) {
    // The route ran and its effects stand, so the receipt is what is lost:
    // this line is the only place the omission and the offending path survive.
    route.logger.warn(
      { deferralId, routeId: route.definition.id, err },
      "The continuation's terminal body cannot be persisted and is omitted from the acknowledgment and the cached result",
    );
    body = undefined;
  }
  return {
    status: "completed",
    ...(body !== undefined ? { body } : {}),
    at,
  };
}

/**
 * Find the deferring step and its site by the address on the record.
 *
 * A static `.defer()` site can be read back off the route, so its live
 * schema comes back here when it declared one, gating payload validation
 * (`RC5049`). A re-entrant site carries none, because the schema was raised
 * inside the step's own code and cannot be read back, so its payload skips
 * validation and its hash comparison uses the stored descriptor. The step
 * itself heads the hashed tail there instead.
 *
 * An admission park is matched on the record's origin before anything else,
 * because it shares its position number with the first step's error-path
 * site. Any other error-path park is resolved only from the error-path
 * sites, and only for a record whose `errorPath` field says the error path
 * wrote it: every step carries an error-path site, a static `.defer()`
 * included, and an unguarded lookup would hand that step's own deferrals a
 * continuation that re-enters the defer.
 *
 * Among the sites of the record's kind, the one whose continuation still
 * digests to what the record stored is the site, wherever it now sits: a
 * step added or removed before a defer point moves its position and
 * nothing the approval covered. The position decides between several such
 * sites, and is the fallback when none matches, so the comparison that
 * follows can say which step changed.
 *
 * @returns `"ambiguous"` when several sites carry the stored continuation
 *   and none is at the stored position
 * @internal
 */
function findSite(
  context: CraftContext,
  route: Route,
  deferral: Deferral,
): FoundSite | "ambiguous" | undefined {
  const { errorPath } = deferral;
  if (errorPath) {
    const liveOf = (step?: Step<Adapter>): Omit<FoundSite, "site"> => {
      const schema = liveErrorPathSchema(
        context,
        route,
        errorPath,
        deferral.schema,
        step,
      );
      return {
        schemaIsLive: true,
        ...(schema !== undefined ? { schema } : {}),
      };
    };
    if (errorPath.origin === "admission") {
      const site = route.definition.admissionSite;
      return site ? { site, ...liveOf() } : undefined;
    }
    const candidates: FoundSite[] = [];
    for (const [step, resolved] of route.definition.errorPathSites ?? []) {
      if (resolved.kind === "site") {
        candidates.push({ site: resolved.site, step, ...liveOf(step) });
      }
    }
    return pickSite(candidates, deferral);
  }
  const candidates: FoundSite[] = [];
  for (const [step, declared] of resolvedSitesOf(route.definition)?.declared ??
    []) {
    if (declared.kind !== "site") continue;
    candidates.push(
      declared.revival === "this-step"
        ? { step, site: declared.site }
        : {
            step,
            site: declared.site,
            schemaIsLive: true,
            ...(declared.input !== undefined ? { schema: declared.input } : {}),
          },
    );
  }
  return pickSite(candidates, deferral);
}

/** A defer site a record can be addressed against, with what is live of it. */
interface FoundSite {
  step?: Step<Adapter>;
  site: DeferSite;
  schema?: StandardSchemaV1;
  /**
   * The site's schema can be read back off the route TODAY: a static
   * `.defer()` declares it on the step, and an error-path park on the
   * `.error()` or the error hook that parked it. A re-entrant step raised
   * its schema inside its own body, which the route cannot be asked
   * about.
   */
  schemaIsLive?: boolean;
}

/** What a site's continuation digests to now, as the record's was digested. */
function liveTailHash(found: FoundSite, deferral: Deferral): string {
  // Keyed on `schemaIsLive`, not `found.schema`: a removed schema must still hash as absent.
  return continuationTailHash(
    found.site.continuation,
    found.schemaIsLive ? describeSchema(found.schema) : deferral.schema,
    deferral.errorPath?.origin,
    found.site.reentrant,
  );
}

function pickSite(
  candidates: readonly FoundSite[],
  deferral: Deferral,
): FoundSite | "ambiguous" | undefined {
  const atPosition = (found: FoundSite): boolean =>
    found.site.position === deferral.position;
  const unchanged = candidates.filter(
    (found) => liveTailHash(found, deferral) === deferral.continuationHash,
  );
  if (unchanged.length === 1) return unchanged[0];
  if (unchanged.length > 1) return unchanged.find(atPosition) ?? "ambiguous";
  return candidates.find(atPosition);
}

/**
 * The schema an error-path park's resume payload is validated against, read
 * live off the handler that parked it: the route's `.error(handler, {
 * input })`, the one around the step the record is addressed to, or the error
 * hook the record names. A handler that declares
 * none, or that is gone, yields no schema, and the hash comparison that
 * follows decides whether that matches what was parked. A record written
 * before the handler was recorded falls back to the descriptor: the one
 * declared schema the stored hash identifies.
 */
function liveErrorPathSchema(
  context: CraftContext,
  route: Route,
  errorPath: ErrorPathRecord,
  stored: DeferralSchema,
  step: Step<Adapter> | undefined,
): StandardSchemaV1 | undefined {
  if (errorPath.handler === "route") return route.definition.errorPathSchema;
  if (errorPath.handler === "step") {
    // Several can wrap one step, and the record does not say which one parked.
    const inputs = step === undefined ? [] : errorInputsOf(step);
    const parked = inputs.find(
      (input) => describeSchema(input).hash === stored.hash,
    );
    return parked ?? (stored.absent ? undefined : inputs.find(Boolean));
  }
  const hooks = context.errorHooks(route).decide;
  if (errorPath.handler !== undefined) {
    const parker =
      (errorPath.handlerSlot === "step"
        ? undefined
        : hooks.find((entry) => entry.id === errorPath.handler)) ??
      context.hooks?.stepParker(
        errorPath.handler,
        route.definition.id,
        routeTags(route.definition),
      );
    return parker ? (parker.hook as ErrorHook | StepHook).input : undefined;
  }
  const declared = [
    route.definition.errorPathSchema,
    ...hooks.map((entry) => (entry.hook as ErrorHook).input),
  ].filter((schema): schema is StandardSchemaV1 => schema !== undefined);
  if (stored.absent) return declared[0];
  return declared.find((schema) => describeSchema(schema).hash === stored.hash);
}
