import { isMissingOptionalPeer } from "../shared/optional-peer.ts";
import type { Source, Subscription } from "../../operations/from.ts";
import type { Exchange } from "../../exchange.ts";
import { parseDuration } from "../../shared/duration.ts";
import { rcError } from "../../error.ts";
import { isRoutecraftError } from "../../brand.ts";
import type { MailBody, MailMessage, MailServerOptions } from "./types.ts";
import type { MailClientManager } from "./client-manager.ts";
import { DEFAULT_ON_PARSE_ERROR, isParseError } from "../shared/parse.ts";
import {
  getClientManager,
  createImapClient,
  fetchMessages,
  markMessagesSeen,
  marksSeen,
  openMailbox,
  buildSearchCriteriaSets,
  isMailAuthError,
  throwMailConnectionError,
  splitMailMessage,
  MAIL_PARSE_ERRORS,
  isMailConfigError,
  type MailLogger,
} from "./shared.ts";

type ImapClient = InstanceType<typeof import("imapflow").ImapFlow>;

/** Default cap on reconnect attempts; override via `reconnect.maxAttempts`. */
const MAIL_RECONNECT_MAX_ATTEMPTS = 30;
/** Default initial backoff between mail reconnect attempts. */
const MAIL_RECONNECT_BASE_MS = 1_000;
/** Default cap for exponential backoff. */
const MAIL_RECONNECT_MAX_MS = 60_000;

/**
 * Resolve `pollInterval` to milliseconds, with `0` for both "not declared"
 * and "declared as zero".
 *
 * One resolver so the mode switch, the poll loop and the validator cannot
 * disagree about what a given value means. They did: a presence test chose
 * poll mode while the validator's `> 0` said the same options were not
 * polling at all.
 */
function resolvePollIntervalMs(options: MailServerOptions): number {
  return options.pollInterval === undefined
    ? 0
    : parseDuration(options.pollInterval, "mail({ pollInterval })", 0);
}

/**
 * Resolve the `reconnect` option against defaults. `null` means reconnection
 * is disabled (`reconnect: false`) and connection failures are fatal
 * immediately.
 */
function resolveReconnect(
  options: MailServerOptions,
): ResolvedReconnect | null {
  if (options.reconnect === false) return null;
  const { baseDelay, maxDelay } = options.reconnect ?? {};
  return {
    maxAttempts: options.reconnect?.maxAttempts ?? MAIL_RECONNECT_MAX_ATTEMPTS,
    baseDelayMs:
      baseDelay === undefined
        ? MAIL_RECONNECT_BASE_MS
        : parseDuration(baseDelay, "mail({ reconnect: { baseDelay } })"),
    maxDelayMs:
      maxDelay === undefined
        ? MAIL_RECONNECT_MAX_MS
        : parseDuration(maxDelay, "mail({ reconnect: { maxDelay } })"),
  };
}

/**
 * `reconnect` with every default applied and every duration resolved to
 * milliseconds, which is what the backoff arithmetic needs.
 */
interface ResolvedReconnect {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

/**
 * Fail-fast path (`reconnect: false`): surface the connection failure as a
 * boundary error. Errors already wrapped by a lower boundary (RC5001 fetch
 * failures, RC5010 standalone connect failures) pass through unchanged; raw
 * socket errors (e.g. from `client.idle()`) get the RC5010 connection wrap.
 */
function throwFailFast(error: unknown): never {
  if (isRoutecraftError(error)) throw error;
  throwMailConnectionError(error, "IMAP");
}

/**
 * Source adapter that receives email messages from IMAP using IDLE or polling.
 * Used with `.from(mail(folder, options))` for push-based email processing.
 *
 * When a MailClientManager is available (via context mail config), uses pooled
 * connections. Otherwise falls back to standalone connections.
 *
 * Splits each message into a {@link MailBody} payload on `exchange.body`
 * (`text`, `html`, and `attachments`) and the envelope on `routecraft.mail.*`
 * headers (`uid`, `folder`, `from`, `to`, `cc`, `bcc`, `subject`, `date`,
 * `messageId`, `replyTo`, `flags`, `sender`, `rawHeaders`). This mirrors the
 * HTTP source convention so the same `.transform()` / `.filter()` operators
 * compose across adapters, and downstream IMAP operations can resolve the
 * target message from headers even after body transforms.
 *
 * ## IDLE vs poll
 *
 * - Default mode is IDLE: the server pushes new-arrival notifications and the
 *   \Seen flag is the cross-cycle dedupe state. This is the right model when
 *   each message should be delivered to the handler exactly once.
 * - Set `pollInterval` to run in poll mode. Poll mode is required whenever
 *   you opt out of the \Seen-flag model by setting `markSeen: false` or
 *   `unseen: false` (for example, to re-evaluate the inbox on every cycle and
 *   rely on a folder move as the done-signal). IDLE cannot bound re-delivery
 *   cycles, so combining it with those overrides would flood the handler on
 *   every inbound message.
 * - `limit` combined with IDLE is a latency trap: backlog beyond `limit` only
 *   drains when new mail arrives. A warning is logged at subscribe time.
 *
 * @example
 * ```typescript
 * // Default: IDLE, \Seen-based dedupe, exactly-once-ish delivery.
 * craft()
 *   .from(mail('INBOX', {}))
 *   .to(processMessage())
 *
 * // Re-evaluate the inbox on a cadence, move-to-archive as the done signal.
 * craft()
 *   .from(mail('INBOX', {
 *     markSeen: false,
 *     unseen: false,
 *     pollInterval: "60s",
 *   }))
 *   .filter(matchesCriteria)
 *   .to(mail({ action: 'move', folder: 'Archive' }))
 * ```
 */
export class MailSourceAdapter implements Source<MailBody> {
  readonly adapterId = "routecraft.adapter.mail";
  private readonly adapterOptions: MailServerOptions;
  private readonly folder: string | undefined;

  constructor(folder: string | undefined, options: MailServerOptions) {
    this.folder = folder;
    this.adapterOptions = options;
  }

  async subscribe(sub: Subscription<MailBody>): Promise<void> {
    const context = sub.context;
    // The poll/idle loops and shared fetch helpers take an AbortController;
    // bridge the subscription's signal onto an adapter-internal controller
    // so their signatures stay unchanged.
    const abortController = new AbortController();
    if (sub.signal.aborted) {
      abortController.abort(sub.signal.reason);
    } else {
      sub.signal.addEventListener(
        "abort",
        () => abortController.abort(sub.signal.reason),
        { once: true },
      );
    }
    const manager = getClientManager(context);
    const account = this.adapterOptions.account;

    // Only contribute `folder` when this adapter actually carries one:
    // spreading an explicit `undefined` would mask the context default that
    // `mail({ folder: undefined })` exists to reach.
    const folderOption =
      this.folder !== undefined ? { folder: this.folder } : {};
    const resolved: MailServerOptions = manager
      ? manager.resolveImapOptions(account, {
          ...this.adapterOptions,
          ...folderOption,
        })
      : ({ ...this.adapterOptions, ...folderOption } as MailServerOptions);

    // Same ladder the fetch role uses (adapter option, then context default,
    // then INBOX). `mail({ folder: undefined })` deliberately means "take the
    // folder from context config", so both read roles must agree on what
    // happens when the context has none either.
    const folder = resolved.folder ?? this.folder ?? "INBOX";
    const hasConnectionOverride =
      this.adapterOptions.host !== undefined ||
      this.adapterOptions.port !== undefined ||
      this.adapterOptions.secure !== undefined ||
      this.adapterOptions.requireTLS !== undefined ||
      this.adapterOptions.auth !== undefined;
    const usePool = !!manager && !hasConnectionOverride;

    const logger: MailLogger | undefined = context.logger;

    validateSourceOptions(resolved, logger);

    const markSeenEnabled = marksSeen(resolved);

    // Mutable ref so the connect/idle/poll paths can swap the client on
    // reconnect while the abort handler still releases whatever connection
    // is current.
    const clientRef: { current: ImapClient | null } = { current: null };

    let released = false;
    const releaseClient = () => {
      if (released) return;
      released = true;
      const c = clientRef.current;
      if (!c) return;
      clientRef.current = null;
      if (usePool) {
        manager!.releaseImap(account, c);
      } else {
        c.logout().catch(() => {});
      }
    };

    const onAbort = () => releaseClient();
    abortController.signal.addEventListener("abort", onAbort, { once: true });

    // The MIME parse failure mode is decided per-poll-cycle from
    // resolved options. `'fail'` (default) surfaces malformed messages
    // through the route's `.error()` handler; `'drop'` emits
    // `route:exchange:dropped` with `reason: "parse-failed"`; `'abort'` would
    // additionally re-throw out of the source loop.
    const parseFailureMode = resolved.onParseError ?? DEFAULT_ON_PARSE_ERROR;

    const handlerWithHeaders = (message: MailMessage) => {
      // Split the fetched message into payload (body) and envelope (headers)
      // so the route sees the same payload-on-body / envelope-on-headers shape
      // as the HTTP source.
      const { body, headers } = splitMailMessage(message);
      // When the message had a MIME parse failure during fetch, surface
      // the captured error from the synthetic parse step so the route
      // observes it via the configured failure mode. See #187.
      const parseError = MAIL_PARSE_ERRORS.get(message);
      if (parseError) {
        MAIL_PARSE_ERRORS.delete(message);
        return sub.emit({
          message: body,
          headers,
          parse: () => {
            throw parseError;
          },
          parseFailureMode,
        });
      }
      return sub.emit({ message: body, headers });
    };

    try {
      // Signal readiness before the first connection attempt: with reconnect
      // enabled, an IMAP server that is unreachable at route start leaves the
      // route running in a degraded-but-recovering state instead of failing
      // startup. The tradeoff is that `route:started` no longer guarantees
      // the mailbox was reachable.
      sub.ready();

      await this.initialConnect(
        clientRef,
        manager,
        account,
        resolved,
        folder,
        usePool,
        abortController,
        logger,
      );
      // Aborted while still connecting: nothing to drain or watch.
      if (!clientRef.current) return;

      const resolvedPollIntervalMs = resolvePollIntervalMs(resolved);
      // `> 0`, not merely "declared": `pollInterval: 0` reads as "no
      // polling" and must keep falling through to IDLE, which is what the
      // truthiness test did before this option took a Duration. A presence
      // test turns it into a poll loop whose wait is zero, hammering the
      // IMAP server as fast as it answers. `validateSourceOptions` already
      // decides "has poll" this way; the two must agree.
      if (resolvedPollIntervalMs > 0) {
        await this.pollLoop(
          clientRef,
          manager,
          account,
          resolved,
          folder,
          usePool,
          markSeenEnabled,
          handlerWithHeaders,
          abortController,
          logger,
        );
      } else {
        await this.idleLoop(
          clientRef,
          manager,
          account,
          resolved,
          folder,
          usePool,
          markSeenEnabled,
          handlerWithHeaders,
          abortController,
          logger,
        );
      }
    } finally {
      abortController.signal.removeEventListener("abort", onAbort);
      releaseClient();
    }
  }

  /** Acquire an IMAP client (pool or standalone) and open the mailbox. */
  private async acquireAndOpen(
    manager: MailClientManager | null,
    account: string | undefined,
    resolved: MailServerOptions,
    folder: string,
    usePool: boolean,
  ): Promise<ImapClient> {
    let client: ImapClient;
    if (usePool) {
      client = await manager!.acquireImap(account, folder);
    } else {
      client = await createImapClient(resolved);
      try {
        await client.connect();
      } catch (error) {
        try {
          client.close();
        } catch {
          // Ignore cleanup errors
        }
        throwMailConnectionError(error, "IMAP");
      }
    }
    try {
      await openMailbox(client, folder, resolved);
      if (usePool) manager!.trackMailbox(account, client, folder);
      return client;
    } catch (error) {
      if (usePool) {
        manager!.releaseImap(account, client);
      } else {
        await client.logout().catch(() => {});
      }
      throw error;
    }
  }

  /**
   * Establish the first connection of the subscription. With reconnect
   * enabled, a connection failure here enters the same backoff loop as a
   * mid-life drop, so a server that is unreachable at route start is retried
   * instead of killing the route. Auth failures and `reconnect: false` keep
   * the fail-fast behaviour. Leaves `clientRef.current` null when the
   * subscription is aborted before a connection could be established.
   */
  private async initialConnect(
    clientRef: { current: ImapClient | null },
    manager: MailClientManager | null,
    account: string | undefined,
    options: MailServerOptions,
    folder: string,
    usePool: boolean,
    abortController: AbortController,
    logger?: MailLogger,
  ): Promise<void> {
    try {
      clientRef.current = await this.acquireAndOpen(
        manager,
        account,
        options,
        folder,
        usePool,
      );
    } catch (error) {
      if (abortController.signal.aborted) return;
      if (isMissingOptionalPeer(error) || isMailConfigError(error)) {
        // A missing optional peer or a config fault: reconnecting fixes neither.
        throw error;
      }
      if (isMailAuthError(error)) {
        // Auth failures will not recover on reconnect; surface clearly and stop.
        throwMailConnectionError(error, "IMAP");
      }
      const reconnect = resolveReconnect(options);
      if (!reconnect) throwFailFast(error);
      logger?.warn(
        {
          err: error instanceof Error ? error : new Error(String(error)),
          folder,
        },
        "mail adapter initial connect failed; attempting reconnect",
      );
      await this.reconnectWithBackoff(
        clientRef,
        manager,
        account,
        options,
        folder,
        usePool,
        "connect",
        reconnect,
        abortController,
        logger,
      );
    }
  }

  /**
   * Reconnect on a dropped connection using the same backoff as IDLE. Without
   * this, a transient socket failure during a fetch would tear the
   * subscription down for good and the only recovery is a process restart.
   */
  private async pollLoop(
    clientRef: { current: ImapClient | null },
    manager: MailClientManager | null,
    account: string | undefined,
    options: MailServerOptions,
    folder: string,
    usePool: boolean,
    markSeenEnabled: boolean,
    handler: (message: MailMessage) => Promise<Exchange>,
    abortController: AbortController,
    logger?: MailLogger,
  ): Promise<void> {
    const onParseError = options.onParseError ?? DEFAULT_ON_PARSE_ERROR;
    const pollIntervalMs = resolvePollIntervalMs(options);
    const reconnect = resolveReconnect(options);
    while (!abortController.signal.aborted) {
      const client = clientRef.current;
      if (!client) return;

      let messages: MailMessage[];
      try {
        messages = await fetchMessages(client, options, folder, logger);
      } catch (error) {
        if (abortController.signal.aborted) return;
        if (isMissingOptionalPeer(error) || isMailConfigError(error)) {
          // A missing optional peer or a config fault: reconnecting fixes neither.
          throw error;
        }
        if (isMailAuthError(error)) {
          // Auth failures will not recover on reconnect; surface clearly and stop.
          throwMailConnectionError(error, "IMAP");
        }
        if (!reconnect) throwFailFast(error);
        logger?.warn(
          {
            err: error instanceof Error ? error : new Error(String(error)),
            folder,
          },
          "mail adapter poll fetch failed; attempting reconnect",
        );
        await this.reconnectWithBackoff(
          clientRef,
          manager,
          account,
          options,
          folder,
          usePool,
          "poll",
          reconnect,
          abortController,
          logger,
        );
        if (abortController.signal.aborted) return;
        continue;
      }

      for (const message of messages) {
        if (abortController.signal.aborted) break;
        try {
          // Mark-Seen-on-success covers two parse-failure paths via the
          // handler resolving cleanly:
          //   1. 'drop': synthetic parse step emits route:exchange:dropped and
          //      runPipeline returns without throwing.
          //   2. 'fail' with a route .error() handler that recovers: catch
          //      block sets exchange.body and runPipeline returns cleanly.
          // The catch block below covers the remaining parse-failure paths
          // ('fail' without handler, 'abort').
          await handler(message);
          if (markSeenEnabled) {
            await markMessagesSeen(client, message.uid, logger);
          }
        } catch (err) {
          // A parse failure (RC5016) is permanent: retrying will hit the
          // same malformed MIME forever. Mark Seen so the message exits
          // the unread set, then re-evaluate based on the configured mode.
          if (isParseError(err)) {
            if (markSeenEnabled) {
              await markMessagesSeen(client, message.uid, logger);
            }
            // 'abort': rethrow so the source dies (`context:error` fires).
            // The per-message `route:exchange:failed` already fired from the
            // synthetic parse step.
            if (onParseError === "abort") throw err;
          }
          // Non-parse handler errors are treated as transient and left
          // un-Seen for retry on the next cycle.
        }
      }

      if (abortController.signal.aborted) break;

      await waitWithAbort(pollIntervalMs, abortController);
    }
  }

  private async idleLoop(
    clientRef: { current: ImapClient | null },
    manager: MailClientManager | null,
    account: string | undefined,
    options: MailServerOptions,
    folder: string,
    usePool: boolean,
    markSeenEnabled: boolean,
    handler: (message: MailMessage) => Promise<Exchange>,
    abortController: AbortController,
    logger?: MailLogger,
  ): Promise<void> {
    const reconnect = resolveReconnect(options);
    // Drain on entry, after every IDLE wake, and after every reconnect: mail
    // that arrived during an outage would otherwise sit unseen until the
    // next new-arrival notification. The drain runs inside the same
    // catch-and-reconnect handling as idle() itself; a connection dropped
    // between the IDLE wake and the fetch must reconnect, not kill the
    // subscription (the failure mode behind #425).
    let needDrain = true;
    while (!abortController.signal.aborted) {
      const client = clientRef.current;
      if (!client) return;

      try {
        if (needDrain) {
          await this.drainOnce(
            clientRef,
            options,
            folder,
            markSeenEnabled,
            handler,
            abortController,
            logger,
          );
          needDrain = false;
        }
        if (abortController.signal.aborted) return;
        await client.idle();
        needDrain = true;
      } catch (error) {
        if (abortController.signal.aborted) return;
        if (isMissingOptionalPeer(error) || isMailConfigError(error)) {
          // A missing optional peer or a config fault: reconnecting fixes neither.
          throw error;
        }
        if (isMailAuthError(error)) {
          // Auth failures will not recover on reconnect; surface clearly and stop.
          throwMailConnectionError(error, "IMAP");
        }
        // A parse rethrow out of the drain (`onParseError: 'abort'`) is a
        // deliberate source kill, not a connection failure: never reconnect.
        if (isParseError(error)) throw error;
        if (!reconnect) throwFailFast(error);
        logger?.warn(
          {
            err: error instanceof Error ? error : new Error(String(error)),
            folder,
          },
          "mail adapter IDLE connection dropped; attempting reconnect",
        );
        await this.reconnectWithBackoff(
          clientRef,
          manager,
          account,
          options,
          folder,
          usePool,
          "idle",
          reconnect,
          abortController,
          logger,
        );
        if (abortController.signal.aborted) return;
        needDrain = true;
      }
    }
  }

  /**
   * Fetch matching messages once and deliver each to the handler.
   * Marks each message Seen only after the handler resolves successfully,
   * so a handler failure leaves the message in the pool for retry.
   */
  private async drainOnce(
    clientRef: { current: ImapClient | null },
    options: MailServerOptions,
    folder: string,
    markSeenEnabled: boolean,
    handler: (message: MailMessage) => Promise<Exchange>,
    abortController: AbortController,
    logger?: MailLogger,
  ): Promise<void> {
    const client = clientRef.current;
    if (!client) return;
    const onParseError = options.onParseError ?? DEFAULT_ON_PARSE_ERROR;

    const messages = await fetchMessages(client, options, folder, logger);
    for (const message of messages) {
      if (abortController.signal.aborted) return;
      try {
        await handler(message);
        if (markSeenEnabled) {
          await markMessagesSeen(client, message.uid, logger);
        }
      } catch (err) {
        // RC5016 is a permanent MIME parse failure; mark Seen so we don't
        // re-fetch the same malformed message forever, and rethrow when
        // the configured mode is `'abort'` so the source dies.
        if (isParseError(err)) {
          if (markSeenEnabled) {
            await markMessagesSeen(client, message.uid, logger);
          }
          if (onParseError === "abort") throw err;
        }
        // Non-parse handler errors are treated as transient and left
        // un-Seen for retry on the next cycle.
      }
    }
  }

  /**
   * Replace a dead IMAP client after a connect, fetch, or IDLE failure.
   * Exponential backoff with jitter; attempts, base, and cap come from the
   * resolved `reconnect` option. Releases the current client on the first
   * attempt so the pool slot is freed for the new connection. `mode` is
   * interpolated into log lines and the give-up error so operators can tell
   * which path the reconnect was driven from.
   */
  private async reconnectWithBackoff(
    clientRef: { current: ImapClient | null },
    manager: MailClientManager | null,
    account: string | undefined,
    options: MailServerOptions,
    folder: string,
    usePool: boolean,
    mode: "connect" | "idle" | "poll",
    reconnect: ResolvedReconnect,
    abortController: AbortController,
    logger?: MailLogger,
  ): Promise<void> {
    const dead = clientRef.current;
    clientRef.current = null;
    if (dead) {
      if (usePool) {
        try {
          manager!.releaseImap(account, dead);
        } catch {
          // Ignore release errors on a client we know is broken
        }
      } else {
        await dead.logout().catch(() => {});
      }
    }

    for (let attempt = 1; attempt <= reconnect.maxAttempts; attempt++) {
      if (abortController.signal.aborted) return;

      // 2**(attempt-1) overflows to Infinity for large attempt counts
      // (maxAttempts: Infinity); min() then pins the base to maxDelayMs.
      const base = Math.min(
        reconnect.baseDelayMs * 2 ** (attempt - 1),
        reconnect.maxDelayMs,
      );
      // Full jitter: pick uniformly in [0, base] so retries don't thunder.
      const delay = Math.floor(Math.random() * base);
      await waitWithAbort(delay, abortController);
      if (abortController.signal.aborted) return;

      try {
        const fresh = await this.acquireAndOpen(
          manager,
          account,
          options,
          folder,
          usePool,
        );
        if (abortController.signal.aborted) {
          // The subscription's abort handler already ran while no client was
          // current, so nothing will release this late arrival: do it here.
          if (usePool) {
            try {
              manager!.releaseImap(account, fresh);
            } catch {
              // Ignore release errors during teardown
            }
          } else {
            await fresh.logout().catch(() => {});
          }
          return;
        }
        clientRef.current = fresh;
        logger?.debug(
          { folder, attempt, mode },
          `mail adapter ${mode} reconnect succeeded`,
        );
        return;
      } catch (error) {
        if (isMissingOptionalPeer(error)) {
          // Missing optional peer: reconnecting cannot install the package.
          throw error;
        }
        if (isMailAuthError(error)) {
          throwMailConnectionError(error, "IMAP");
        }
        logger?.warn(
          {
            err: error instanceof Error ? error : new Error(String(error)),
            folder,
            attempt,
            mode,
          },
          `mail adapter ${mode} reconnect attempt failed`,
        );
      }
    }

    throw rcError("RC5010", undefined, {
      message: `Mail adapter ${mode} reconnect gave up after ${reconnect.maxAttempts} attempts on folder "${folder}".`,
    });
  }
}

/**
 * Subscribe-time validation.
 *
 * Re-evaluation mode (`markSeen: false` or `unseen: false`) requires an
 * explicit poll cadence: IDLE has no cycle boundary so it would re-fetch the
 * entire folder on every inbound message, flooding the handler.
 * `limit` without a poll interval is a latency trap but not dangerous, so it
 * only warns.
 */
function validateSourceOptions(
  options: MailServerOptions,
  logger?: MailLogger,
): void {
  const disabledSeen = !marksSeen(options);
  const disabledUnseen = options.unseen === false;
  const hasPoll = resolvePollIntervalMs(options) > 0;

  if ((disabledSeen || disabledUnseen) && !hasPoll) {
    const which = options.readOnly
      ? "readOnly: true"
      : disabledSeen
        ? "markSeen: false"
        : "unseen: false";
    throw rcError("RC5003", undefined, {
      message:
        `Mail source configured with ${which} requires pollInterval. ` +
        "IDLE mode cannot bound re-delivery cycles and would refetch the " +
        "entire folder on every incoming message. Set pollInterval to " +
        "poll on a cadence, or remove the readOnly/markSeen/unseen override.",
    });
  }

  // A malformed filter (an empty gmailSearch) is a config fault, so it must
  // fail here: thrown from a poll, the reconnect path would retry it forever.
  buildSearchCriteriaSets(options);

  if (typeof options.limit === "number" && !hasPoll) {
    logger?.warn(
      { limit: options.limit, folder: options.folder },
      "mail source `limit` with IDLE: backlog beyond the limit will only " +
        "drain when new mail arrives. Use pollInterval for predictable drain.",
    );
  }

  if (
    (options.verify ?? "headers") === "headers" &&
    !options.trusted?.servers?.some((name) => name.trim() !== "")
  ) {
    logger?.info(
      { folder: options.folder },
      "mail source names no `trusted.servers`, so no sender is verified. " +
        "Name your receiving server, use verify: 'strict', or set verify: " +
        "'off' when the route does not read the sender.",
    );
  }

  if (options.reconnect !== undefined && options.reconnect !== false) {
    const { maxAttempts, baseDelay, maxDelay } = options.reconnect;
    if (
      maxAttempts !== undefined &&
      maxAttempts !== Infinity &&
      !(Number.isInteger(maxAttempts) && maxAttempts >= 1)
    ) {
      throw rcError("RC5003", undefined, {
        message:
          "Mail source reconnect.maxAttempts must be a positive integer or Infinity.",
      });
    }
    const base =
      baseDelay === undefined
        ? MAIL_RECONNECT_BASE_MS
        : parseDuration(baseDelay, "mail({ reconnect: { baseDelay } })");
    const max =
      maxDelay === undefined
        ? MAIL_RECONNECT_MAX_MS
        : parseDuration(maxDelay, "mail({ reconnect: { maxDelay } })");
    if (max < base) {
      throw rcError("RC5003", undefined, {
        message:
          "Mail source reconnect.maxDelay must be greater than or equal to reconnect.baseDelay.",
      });
    }
  }
}

/**
 * Sleep for `ms` milliseconds, resolving early if the abort signal fires.
 * `ms <= 0` resolves immediately (still observing abort synchronously).
 */
function waitWithAbort(
  ms: number,
  abortController: AbortController,
): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timeout = setTimeout(() => {
      abortController.signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timeout);
      resolve();
    };
    abortController.signal.addEventListener("abort", onAbort, { once: true });
  });
}
