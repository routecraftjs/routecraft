import type { CraftContext } from "../../context.ts";
import { expireDeferral } from "./resume.ts";
import type { ExpiredScanCursor, DeferralStore } from "./types.ts";

/** How often the sweeper looks for overdue deferrals, when unconfigured. */
export const DEFAULT_SWEEP_INTERVAL = "60s";

/**
 * How long a delivery claim is honoured without a renewal before it is
 * released for redelivery.
 *
 * A live delivery renews its claim on a heartbeat, so the lease bounds how
 * long a DEAD claimant's claim stands, not how long a delivery may take.
 * Generous because the lease only matters after a crash, where its length
 * costs one redelivery's delay, and because a heartbeat that stalls for
 * most of an hour (an unreachable store, a paused process) is a dead
 * claimant for every practical purpose.
 */
export const DEFAULT_EXPIRY_LEASE = "60m";

/**
 * How long settled deferrals are kept before the sweeper purges them,
 * when unconfigured. `"never"` opts out for audit deployments.
 */
export const DEFAULT_DEFERRAL_RETENTION = "90d";

/**
 * How long a deferral stays resumable when `.defer()` names no `ttl`.
 *
 * Three days. Long enough to survive a weekend, so an approver who is away
 * on Friday still has a live link on Monday, and short enough that an
 * unresumed deferral does not sit in the store forever. Configurable per
 * context, and overridable per defer.
 */
export const DEFAULT_DEFERRAL_TTL = "72h";

/**
 * Deferrals retired per `findExpired` call.
 *
 * The scan pages rather than loading the overdue set in one query, because
 * the backlog after a long outage is unbounded and each retirement runs a
 * route's error handler. Paging keeps memory flat and lets the startup scan
 * report progress instead of appearing hung.
 */
const SWEEP_BATCH = 100;

/**
 * Stranded resumes fetched for the boot summary.
 *
 * Bounded because this is a report, not a work queue: past a certain point
 * the count is the signal and the ids stop being individually actionable.
 */
const STRANDED_REPORT = 100;

/**
 * Distinct absent routes named per orphan warning. Same bounding logic as
 * {@link STRANDED_REPORT}: past this the count is the signal.
 */
const MISSING_ROUTE_REPORT = 20;

/** How often a sweep pass also purges settled records past retention. */
const PURGE_CADENCE_MS = 60 * 60 * 1000;

/** What a sweep pass is bounded by. */
export interface SweeperOptions {
  readonly leaseMs: number;
  /** Absent when the context opted out with `retention: "never"`. */
  readonly retentionMs?: number;
}

/**
 * The kernel's sweep: one pass retires what is overdue, heals claims whose
 * deliverer died, and purges settled records past retention. A plugin
 * drives it on a cadence through `continuations.sweep()`; the kernel owns what
 * a pass does.
 *
 * Expiry has to be pushed rather than pulled. A `ttl` exists so a route can
 * react when nobody resumes it, and by definition nobody is going to present a
 * token for a deferral that timed out, so without something firing on a
 * schedule the "escalate after 72 hours" flow never runs at all.
 *
 * The sweeper never decides an outcome by itself: it competes for the same
 * compare-and-swap a late resume competes for, so a deferral resumed at
 * the instant it expires has exactly one winner, and only that winner
 * notifies.
 *
 * @internal
 */
export class ContinuationSweeper {
  /** The sweep currently running. See {@link ContinuationSweeper.stop}. */
  private inFlight: Promise<number> | undefined;
  /**
   * Set the moment shutdown begins, which is earlier than teardown: routes
   * are aborted and drained before plugins are torn down, so a tick landing
   * in that window would retire into a route that can no longer notify.
   */
  private stopping = false;
  private offStopping: (() => void) | undefined;
  /** `performance.now()` of the last retention purge; the start value forces one on the boot scan. */
  private lastPurgeAt = -Infinity;

  constructor(
    private readonly context: CraftContext,
    private readonly store: DeferralStore,
    private readonly options: SweeperOptions,
  ) {
    // Subscribed at construction, not in start(): the boot scan runs before
    // the interval is armed, and a shutdown arriving during that scan must
    // stop it from claiming records whose routes are already draining.
    this.offStopping = this.context.on("context:stopping", () => {
      void this.stop();
    });
  }

  /**
   * Retire every deferral already overdue at `now`.
   *
   * Returns how many this pass retired, which is what makes the startup
   * scan able to say whether a restart had work waiting for it.
   */
  sweep(now: Date = new Date()): Promise<number> {
    return this.exclusive(() => this.runPass(now));
  }

  /**
   * One unit of store work at a time, held as the in-flight pass that
   * `stop()` waits for: a cadence tick landing while a pass runs joins it
   * rather than racing it for the same records, and the store is never
   * closed under a query.
   */
  private exclusive(work: () => Promise<number>): Promise<number> {
    if (this.stopping) return Promise.resolve(0);
    if (this.inFlight) return this.inFlight;
    const pass = work().finally(() => {
      this.inFlight = undefined;
    });
    this.inFlight = pass;
    return pass;
  }

  private async runPass(now: Date): Promise<number> {
    // Heal before scanning: a claim whose holder stopped renewing it is
    // released once its lease elapses, and the released records are past
    // their deadline, so this same pass redelivers them.
    const released = await this.store.releaseClaims(
      new Date(now.getTime() - this.options.leaseMs),
    );
    if (released > 0) {
      this.context.logger.info(
        { released },
        "Released stale delivery claims for redelivery; their holders stopped renewing them.",
      );
    }

    await this.purgeOnCadence(now);

    let retired = 0;
    let visited = 0;
    const missing = new Map<string, number>();
    // Keyset pages: the cursor advances strictly past every record visited,
    // retired or not, so an arbitrarily long unretirable prefix can never
    // starve the records behind it. `now` is frozen at pass start, which is
    // what bounds a pass while records keep coming due.
    let cursor: ExpiredScanCursor | undefined;
    for (;;) {
      if (this.stopping) break;
      const due = await this.store.findExpired(now, SWEEP_BATCH, cursor);
      if (due.length === 0) break;

      for (const deferral of due) {
        // Between retirements, not only between pages: shutdown can begin
        // mid-batch, and a claim taken after that point notifies nobody.
        if (this.stopping) break;
        const deadline = deferral.expiresAt;
        if (deadline === undefined) {
          // Contractually unreachable: findExpired only returns records with
          // a deadline. A backend that violates that cannot advance the
          // cursor, so the pass aborts rather than re-reading the same page.
          this.context.logger.error(
            { deferralId: deferral.id },
            "findExpired returned a deferral without a deadline; aborting this sweep pass.",
          );
          return retired;
        }
        cursor = { expiresAt: deadline, id: deferral.id };
        visited++;
        const route = this.context.getRouteById(deferral.routeId);
        if (!route) {
          // The store outlives any one deployment, so it can hold work for
          // a route this process does not have. Retiring it here would
          // consume the record with nobody able to run its error channel,
          // so it is left for the deployment that owns it. Counted rather
          // than logged per record: an orphaned route means one problem,
          // not one problem per deferred exchange.
          missing.set(
            deferral.routeId,
            (missing.get(deferral.routeId) ?? 0) + 1,
          );
          continue;
        }
        try {
          const { cas } = await expireDeferral(
            this.context,
            this.store,
            route,
            { ...deferral, expiresAt: deadline },
            this.options.leaseMs,
          );
          if (cas.won) retired++;
        } catch (err) {
          // One route's error handler throwing must not strand the rest of
          // the batch: the sweep is the only thing that will ever visit
          // them.
          this.context.logger.error(
            { err, deferralId: deferral.id, routeId: deferral.routeId },
            "Failed to retire an expired deferral; continuing the sweep.",
          );
        }
      }

      if (due.length < SWEEP_BATCH) break;
      this.context.logger.info({ retired }, "Still retiring expired deferrals");
    }

    this.reportMissingRoutes(missing);
    if (visited > 0 && retired === 0 && !this.stopping) {
      this.context.logger.warn(
        { visited },
        "Overdue deferrals were visited but none could be retired this pass. Each stays deferred and is revisited next sweep; the route warnings above say why.",
      );
    }
    return retired;
  }

  /**
   * Purge settled records past retention, at most once per
   * {@link PURGE_CADENCE_MS} and once on the boot scan. The store deletes
   * in one statement; there is nothing to page or notify.
   */
  private async purgeOnCadence(now: Date): Promise<void> {
    const retentionMs = this.options.retentionMs;
    if (retentionMs === undefined) return;
    if (performance.now() - this.lastPurgeAt < PURGE_CADENCE_MS) return;
    this.lastPurgeAt = performance.now();
    try {
      const purged = await this.store.purgeSettled(
        new Date(now.getTime() - retentionMs),
      );
      if (purged > 0) {
        this.context.logger.info(
          { purged },
          "Purged settled deferrals past retention.",
        );
      }
    } catch (err) {
      this.context.logger.error(
        { err },
        "Failed to purge settled deferrals; the next cadence will retry.",
      );
    }
  }

  /** One bounded warning per absent route, never one per record. */
  private reportMissingRoutes(missing: Map<string, number>): void {
    let reported = 0;
    let overflowRoutes = 0;
    let overflowRecords = 0;
    for (const [routeId, count] of missing) {
      if (reported >= MISSING_ROUTE_REPORT) {
        overflowRoutes++;
        overflowRecords += count;
        continue;
      }
      reported++;
      this.context.logger.warn(
        { routeId, count },
        `${count} expired deferral(s) belong to route "${routeId}", which this context does not have, so they were left for a context that does. Either that route was renamed or removed while deferrals for it were still deferred, or two deployments are sharing one deferral store and should not be.`,
      );
    }
    if (overflowRoutes > 0) {
      this.context.logger.warn(
        { routes: overflowRoutes, records: overflowRecords },
        "Further absent routes hold expired deferrals this context left alone.",
      );
    }
  }

  /**
   * Sweep what expired while the process was down, and report what is
   * deferred.
   *
   * Awaited by `start()` on purpose, so a context is not ready until its
   * overdue work has reached the routes that own it. An operator restarting
   * after an outage gets the escalations before the new traffic, which is
   * the order they would have arrived in had the process stayed up.
   */
  scanOnStart(): Promise<number> {
    return this.exclusive(async () => {
      const retired = await this.runPass(new Date());
      await this.reportOnStart(retired);
      return retired;
    });
  }

  /**
   * Throws on a store failure, deliberately: the boot scan is awaited by the
   * plugin's start() hook, and a store that cannot answer at boot is the
   * loud-degradation case the deferral config already fails on.
   *
   * @internal
   */
  private async reportOnStart(retired: number): Promise<void> {
    const summary = await this.store.pending();
    const stranded =
      await this.store.resumedWithoutContinuation(STRANDED_REPORT);

    this.context.logger.info(
      {
        retiredOnStart: retired,
        pending: summary.count,
        ...(summary.oldest !== undefined
          ? { oldestDeferredAt: summary.oldest.toISOString() }
          : {}),
        stranded: stranded.length,
        ...(stranded[0] !== undefined
          ? { oldestStrandedAt: stranded[0].deferredAt.toISOString() }
          : {}),
      },
      // `pending` counts every record the store holds, which includes the
      // records other tiers keep in it (agent session transcripts) and not
      // only deferred exchanges; the store cannot tell them apart.
      "Deferral store scanned (pending counts every stored record, deferred exchanges and agent session records alike)",
    );

    if (stranded.length > 0) {
      // Reported, never re-driven. Each of these spent its approval and may
      // have half applied its side effects, so an operator decides what
      // happens to it. Ids at debug because the count is what an alert
      // watches and the ids are what an investigation needs.
      this.context.logger.warn(
        { stranded: stranded.length },
        "Deferrals were resumed but never recorded an outcome, so a process died mid-continuation. Their approvals are spent and nothing will retry them; each needs an operator.",
      );
      this.context.logger.debug(
        { deferralIds: stranded.map((record) => record.id) },
        "Stranded deferral ids",
      );
    }
  }

  /**
   * Refuse further passes and wait for the one in flight. Idempotent.
   *
   * Awaiting matters: the store closes next, and a pass still running would
   * meet a closed handle. Worse, a retirement that already won its
   * transition would re-enter a route that has drained, leaving the record
   * `expired` with its approver never told and nothing left to revisit it.
   */
  async stop(): Promise<void> {
    this.stopping = true;
    this.offStopping?.();
    this.offStopping = undefined;
    try {
      await this.inFlight;
    } catch {
      // The boot scan's failure already reached whoever awaited scanOnStart();
      // re-raising it from every stop() caller would turn one startup error
      // into an unhandled rejection in the stopping listener and a second
      // failure in teardown.
    }
  }
}
