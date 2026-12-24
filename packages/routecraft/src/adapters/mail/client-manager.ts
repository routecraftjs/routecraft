/**
 * Mail client manager with per-account IMAP connection pools and SMTP transporter reuse.
 *
 * Created by the ContextBuilder when `mail` config is present.
 * Adapters access it via the context store to acquire/release connections.
 */

import { rcError } from "../../error.ts";
import type {
  MailContextConfig,
  MailServerOptions,
  MailClientOptions,
  MailCredentials,
} from "./types.ts";
import {
  buildImapConfig,
  createSmtpTransport,
  isUnencryptedRefusal,
  throwMailConnectionError,
} from "./shared.ts";
import { loadOptionalPeer } from "../shared/optional-peer.ts";

// ---------------------------------------------------------------------------
// ImapPool: fixed-size, mailbox-aware IMAP connection pool for one account
// ---------------------------------------------------------------------------

function drainedError(): Error {
  return new Error("IMAP pool drained during shutdown");
}

/**
 * Fixed-size IMAP connection pool for a single account.
 * Tracks which mailbox each connection has open to avoid unnecessary switches.
 * @internal
 */
export class ImapPool {
  private readonly entries: Array<{
    /**
     * Null while the slot is reserved and its connect is still in flight.
     * The reservation is what bounds the pool, so it has to exist before
     * there is a client to put in it.
     */
    client: InstanceType<typeof import("imapflow").ImapFlow> | null;
    inUse: boolean;
    currentMailbox: string | null;
  }> = [];
  private readonly waitQueue: Array<{
    resolve: (client: InstanceType<typeof import("imapflow").ImapFlow>) => void;
    reject: (error: Error) => void;
  }> = [];
  private drained = false;
  private readonly poolSize: number;
  private readonly imapConfig: {
    host?: string;
    port?: number;
    secure?: boolean;
    requireTLS?: boolean;
    auth?: MailCredentials;
  };

  constructor(imapConfig: {
    host?: string;
    port?: number;
    secure?: boolean;
    requireTLS?: boolean;
    auth?: MailCredentials;
    poolSize?: number;
  }) {
    this.imapConfig = imapConfig;
    this.poolSize = imapConfig.poolSize ?? 3;
  }

  /**
   * Acquire an IMAP client from the pool.
   * Prefers connections that already have the target mailbox open.
   */
  async acquire(
    mailbox?: string,
  ): Promise<InstanceType<typeof import("imapflow").ImapFlow>> {
    // A drained pool never serves again, and every path below would strand
    // the caller: creating opens a fresh connection mid-shutdown, and
    // queueing waits on a queue drain() already emptied and will never
    // revisit, so that promise would never settle at all.
    if (this.drained) throw drainedError();

    // 1. Prefer idle connection with same mailbox already open
    if (mailbox) {
      const sameMailbox = this.entries.find(
        (c) => c.client !== null && !c.inUse && c.currentMailbox === mailbox,
      );
      if (sameMailbox?.client) {
        sameMailbox.inUse = true;
        if (sameMailbox.client.usable) return sameMailbox.client;
        // Dead connection, remove and fall through
        this.entries.splice(this.entries.indexOf(sameMailbox), 1);
      }
    }

    // 2. Any idle connection
    const idle = this.entries.find((c) => c.client !== null && !c.inUse);
    if (idle?.client) {
      idle.inUse = true;
      if (idle.client.usable) return idle.client;
      // Dead connection, remove and fall through
      this.entries.splice(this.entries.indexOf(idle), 1);
    }

    // 3. Create new if under limit (reserve slot before async connect)
    if (this.entries.length < this.poolSize) {
      const placeholder = {
        client: null as InstanceType<typeof import("imapflow").ImapFlow> | null,
        inUse: true,
        currentMailbox: null,
      };
      this.entries.push(placeholder);
      // Both the drained branch and the catch release the reservation, and
      // the drained branch reaches the catch by throwing. Removal has to be
      // idempotent: a bare splice(indexOf(x), 1) on an already-removed entry
      // splices at -1, which silently drops somebody else's slot and leaves
      // that connection with nothing to close it.
      const releaseReservation = () => {
        const index = this.entries.indexOf(placeholder);
        if (index >= 0) this.entries.splice(index, 1);
      };
      try {
        const client = await this.createClient();
        // The pool can be drained while this connect is in flight, which is
        // the ordinary shape of a shutdown that begins during startup. Drain
        // has already walked the entries by then, so this connection would
        // otherwise stay open with nothing left holding a reference to it.
        if (this.drained) {
          releaseReservation();
          await client.logout().catch(() => {});
          throw drainedError();
        }
        placeholder.client = client;
        return client;
      } catch (error) {
        releaseReservation();
        throw error;
      }
    }

    // 4. Queue and wait for release
    return new Promise((resolve, reject) =>
      this.waitQueue.push({ resolve, reject }),
    );
  }

  /**
   * Release an IMAP client back to the pool.
   */
  release(client: InstanceType<typeof import("imapflow").ImapFlow>): void {
    const entry = this.entries.find((c) => c.client === client);
    if (!entry) return;

    // Remove dead connections so their slot can be reused
    if (!client.usable) {
      this.entries.splice(this.entries.indexOf(entry), 1);
      return;
    }

    // If someone is waiting, hand directly
    const waiter = this.waitQueue.shift();
    if (waiter) {
      waiter.resolve(client);
      return;
    }

    entry.inUse = false;
  }

  /**
   * Update the tracked mailbox for a client after mailboxOpen().
   */
  trackMailbox(
    client: InstanceType<typeof import("imapflow").ImapFlow>,
    mailbox: string,
  ): void {
    const entry = this.entries.find((c) => c.client === client);
    if (entry) entry.currentMailbox = mailbox;
  }

  /**
   * Drain all connections. Called during context teardown.
   */
  async drain(): Promise<void> {
    this.drained = true;
    const drainError = drainedError();
    for (const waiter of this.waitQueue) {
      waiter.reject(drainError);
    }
    this.waitQueue.length = 0;
    for (const entry of this.entries) {
      // A slot whose connect has not resolved holds no client yet. That
      // acquire logs its own connection out when it lands, so skipping it
      // here leaves nothing open.
      if (entry.client) await entry.client.logout().catch(() => {});
    }
    this.entries.length = 0;
  }

  private async createClient(): Promise<
    InstanceType<typeof import("imapflow").ImapFlow>
  > {
    const config = await buildImapConfig(this.imapConfig);
    const { ImapFlow } = await loadOptionalPeer(() => import("imapflow"), {
      consumer: "mail adapter",
      packageName: "imapflow",
    });
    const client = new ImapFlow(config);
    try {
      await client.connect();
    } catch (error) {
      if (isUnencryptedRefusal(error)) throwMailConnectionError(error, "IMAP");
      throw error;
    }
    return client;
  }
}

// ---------------------------------------------------------------------------
// MailClientManager: per-account pools + SMTP transporters
// ---------------------------------------------------------------------------

/**
 * Manages per-account IMAP connection pools and SMTP transporters.
 * Created by the ContextBuilder when `mail` config is present.
 */
export class MailClientManager {
  private readonly pools = new Map<string, ImapPool>();
  private readonly transports = new Map<
    string,
    ReturnType<typeof import("nodemailer").createTransport>
  >();
  readonly config: MailContextConfig;
  readonly defaultAccount: string;

  constructor(config: MailContextConfig) {
    this.config = config;

    // Determine default account: key named "default", or first defined
    const accounts = config.accounts ?? {};
    this.defaultAccount =
      "default" in accounts ? "default" : (Object.keys(accounts)[0] ?? "");
  }

  /**
   * Acquire an IMAP client for the given account.
   * Creates the account pool lazily on first access.
   */
  async acquireImap(
    account?: string,
    mailbox?: string,
  ): Promise<InstanceType<typeof import("imapflow").ImapFlow>> {
    const name = account ?? this.defaultAccount;
    let pool = this.pools.get(name);
    if (!pool) {
      const accountConfig = this.config.accounts?.[name];
      if (!accountConfig?.imap) {
        throw rcError("RC5003", undefined, {
          message: `Mail account '${name}' has no IMAP configuration.`,
        });
      }
      pool = new ImapPool(accountConfig.imap);
      this.pools.set(name, pool);
    }
    return pool.acquire(mailbox);
  }

  /**
   * Release an IMAP client back to its account pool.
   */
  releaseImap(
    account: string | undefined,
    client: InstanceType<typeof import("imapflow").ImapFlow>,
  ): void {
    const name = account ?? this.defaultAccount;
    this.pools.get(name)?.release(client);
  }

  /**
   * Update the tracked mailbox for a pooled client.
   */
  trackMailbox(
    account: string | undefined,
    client: InstanceType<typeof import("imapflow").ImapFlow>,
    mailbox: string,
  ): void {
    const name = account ?? this.defaultAccount;
    this.pools.get(name)?.trackMailbox(client, mailbox);
  }

  /**
   * Get the SMTP transporter for the given account (lazy init).
   */
  async getSmtp(
    account?: string,
  ): Promise<ReturnType<typeof import("nodemailer").createTransport>> {
    const name = account ?? this.defaultAccount;
    const existing = this.transports.get(name);
    if (existing) return existing;

    const accountConfig = this.config.accounts?.[name];
    if (!accountConfig?.smtp) {
      throw rcError("RC5003", undefined, {
        message: `Mail account '${name}' has no SMTP configuration.`,
      });
    }

    const smtp = accountConfig.smtp;
    if (!smtp.host) {
      throw rcError("RC5003", undefined, {
        message: `Mail account '${name}' SMTP host is required.`,
      });
    }
    if (!smtp.auth) {
      throw rcError("RC5003", undefined, {
        message: `Mail account '${name}' SMTP auth is required.`,
      });
    }

    const transport = await createSmtpTransport(smtp);
    this.transports.set(name, transport);
    return transport;
  }

  /**
   * Resolve IMAP options: adapter overrides > account config > shared defaults > built-in defaults.
   */
  resolveImapOptions(
    account?: string,
    overrides: Partial<MailServerOptions> = {},
  ): MailServerOptions {
    const acct = this.config.accounts?.[account ?? this.defaultAccount];
    const result: MailServerOptions = {
      port: overrides.port ?? acct?.imap?.port ?? 993,
      secure: overrides.secure ?? acct?.imap?.secure ?? true,
      folder: overrides.folder ?? this.config.folder ?? "INBOX",
      markSeen: overrides.markSeen ?? this.config.markSeen ?? true,
      unseen: overrides.unseen ?? true,
    };

    const host = overrides.host ?? acct?.imap?.host;
    if (host !== undefined) result.host = host;

    const auth = overrides.auth ?? acct?.imap?.auth;
    if (auth !== undefined) result.auth = auth;

    const requireTLS = overrides.requireTLS ?? acct?.imap?.requireTLS;
    if (requireTLS !== undefined) result.requireTLS = requireTLS;

    if (overrides.readOnly !== undefined) result.readOnly = overrides.readOnly;
    if (overrides.since !== undefined) result.since = overrides.since;
    if (overrides.limit !== undefined) result.limit = overrides.limit;
    if (overrides.pollInterval !== undefined)
      result.pollInterval = overrides.pollInterval;
    if (overrides.includeHeaders !== undefined)
      result.includeHeaders = overrides.includeHeaders;
    if (overrides.verify !== undefined) result.verify = overrides.verify;
    if (overrides.trusted !== undefined) result.trusted = overrides.trusted;

    // Pass through search filters
    if (overrides.from !== undefined) result.from = overrides.from;
    if (overrides.to !== undefined) result.to = overrides.to;
    if (overrides.subject !== undefined) result.subject = overrides.subject;
    if (overrides.body !== undefined) result.body = overrides.body;
    if (overrides.header !== undefined) result.header = overrides.header;
    if (overrides.gmailSearch !== undefined)
      result.gmailSearch = overrides.gmailSearch;

    // Parse-error handling (#187).
    if (overrides.onParseError !== undefined)
      result.onParseError = overrides.onParseError;

    // Source connection-recovery tuning (#425).
    if (overrides.reconnect !== undefined)
      result.reconnect = overrides.reconnect;

    return result;
  }

  /**
   * Resolve SMTP options: adapter overrides > account config > shared defaults.
   */
  resolveSmtpOptions(
    account?: string,
    overrides: Partial<MailClientOptions> = {},
  ): MailClientOptions {
    const acct = this.config.accounts?.[account ?? this.defaultAccount];
    const result: MailClientOptions = {
      port: overrides.port ?? acct?.smtp?.port ?? 465,
      secure: overrides.secure ?? acct?.smtp?.secure ?? true,
    };

    const host = overrides.host ?? acct?.smtp?.host;
    if (host !== undefined) result.host = host;

    const auth = overrides.auth ?? acct?.smtp?.auth;
    if (auth !== undefined) result.auth = auth;

    const requireTLS = overrides.requireTLS ?? acct?.smtp?.requireTLS;
    if (requireTLS !== undefined) result.requireTLS = requireTLS;

    const from = overrides.from ?? acct?.smtp?.from;
    if (from !== undefined) result.from = from;

    const replyTo = overrides.replyTo ?? acct?.smtp?.replyTo;
    if (replyTo !== undefined) result.replyTo = replyTo;

    const cc = overrides.cc ?? acct?.smtp?.cc;
    if (cc !== undefined) result.cc = cc;

    const bcc = overrides.bcc ?? acct?.smtp?.bcc;
    if (bcc !== undefined) result.bcc = bcc;

    return result;
  }

  /**
   * Drain all pools and transports. Called during context teardown.
   */
  async drain(): Promise<void> {
    for (const pool of this.pools.values()) {
      await pool.drain();
    }
    this.pools.clear();
    for (const transport of this.transports.values()) {
      transport.close();
    }
    this.transports.clear();
  }
}
