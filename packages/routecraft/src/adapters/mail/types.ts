/**
 * Mail adapter type definitions.
 *
 * Server options configure IMAP (read/receive).
 * Client options configure SMTP (send).
 */

import type { Duration } from "../../shared/duration.ts";
import type { Exchange } from "../../exchange.ts";
import { MailHeaders } from "./shared.ts";
import type { MailSender, MailTrusted } from "./analysis.ts";
import type { OnParseError } from "../shared/parse.ts";

/** A password login, an app password included. */
export interface MailAuth {
  user: string;
  pass: string;
  accessToken?: never;
}

/**
 * A login with an OAuth 2.0 access token, sent as XOAUTH2.
 *
 * A token lives about an hour, so give a function for anything that runs
 * longer: it is called for every new connection, and the token it returns is
 * not kept.
 *
 * @example
 * ```typescript
 * { user: "me@co.com", accessToken: () => tokens.current() }
 * ```
 */
export interface MailTokenAuth {
  user: string;
  accessToken: string | (() => string | Promise<string>);
  pass?: never;
}

/** How to log in to a mail server: a password or an access token, never both. */
export type MailCredentials = MailAuth | MailTokenAuth;

// ---------------------------------------------------------------------------
// Context-level configuration (named accounts)
// ---------------------------------------------------------------------------

/**
 * IMAP connection settings for a named account.
 */
export interface MailAccountImapConfig {
  /** IMAP host (e.g. 'imap.gmail.com') */
  host?: string;
  /** IMAP port (default 993) */
  port?: number;
  /** Use TLS from the first byte (default true). `false` starts in clear text and upgrades with STARTTLS. */
  secure?: boolean;
  /**
   * With `secure: false`, refuse to log in unless the connection was
   * upgraded with STARTTLS (default true). `false` goes on in clear text when
   * the server does not offer it, so somebody on the network path can hide the
   * offer and read the password: set it for a local test server only. No
   * effect with `secure: true`.
   */
  requireTLS?: boolean;
  /** Authentication credentials */
  auth?: MailCredentials;
  /** Max concurrent IMAP connections for this account (default 3) */
  poolSize?: number;
}

/**
 * SMTP connection settings for a named account.
 */
export interface MailAccountSmtpConfig {
  /** SMTP host (e.g. 'smtp.gmail.com') */
  host?: string;
  /** SMTP port (default 465) */
  port?: number;
  /** Use TLS from the first byte (default true). `false` starts in clear text and upgrades with STARTTLS. */
  secure?: boolean;
  /**
   * With `secure: false`, refuse to log in or send unless the connection was
   * upgraded with STARTTLS (default true). `false` goes on in clear text when
   * the server does not offer it, so somebody on the network path can hide the
   * offer and read the password: set it for a local test server only. No
   * effect with `secure: true`.
   */
  requireTLS?: boolean;
  /** Authentication credentials */
  auth?: MailCredentials;
  /** Default sender address */
  from?: string;
  /** Default reply-to address */
  replyTo?: string;
  /** Default CC recipients */
  cc?: string | string[];
  /** Default BCC recipients */
  bcc?: string | string[];
}

/**
 * Configuration for a named mail account.
 * Each account defines its own IMAP and/or SMTP connection.
 *
 * @example
 * ```typescript
 * {
 *   imap: { host: 'imap.gmail.com', auth: { user: 'me@co.com', pass: 'xxx' } },
 *   smtp: { host: 'smtp.gmail.com', auth: { user: 'me@co.com', pass: 'xxx' }, from: 'me@co.com' },
 * }
 * ```
 */
export interface MailAccountConfig {
  /** IMAP connection settings */
  imap?: MailAccountImapConfig;
  /** SMTP connection settings */
  smtp?: MailAccountSmtpConfig;
}

/**
 * Context-level mail configuration. Added to CraftConfig via `.with({ mail: {...} })`.
 *
 * @example
 * ```typescript
 * new ContextBuilder().with({
 *   mail: {
 *     accounts: {
 *       default: { imap: {...}, smtp: {...} },
 *       support: { imap: {...}, smtp: {...} },
 *     },
 *     folder: 'INBOX',
 *     markSeen: true,
 *   },
 * })
 * ```
 */
export interface MailContextConfig {
  /** Named mail accounts */
  accounts?: Record<string, MailAccountConfig>;
  /** Default IMAP folder across all accounts (default 'INBOX') */
  folder?: string;
  /** Default markSeen behavior across all accounts (default true) */
  markSeen?: boolean;
}

// ---------------------------------------------------------------------------
// Per-operation options (adapter-level overrides)
// ---------------------------------------------------------------------------

/**
 * Tuning for the mail source's connection-recovery behaviour. Applies to
 * every connection-type failure the source can hit: the initial connect at
 * route start, IDLE drops, and fetch failures in both IDLE and poll mode.
 * Authentication failures never reconnect; they are fatal immediately.
 *
 * Delays grow exponentially from `baseDelay` up to `maxDelay`, with full
 * jitter (each delay is drawn uniformly from [0, current backoff]).
 */
export interface MailReconnectOptions {
  /**
   * Give up after this many consecutive failed attempts; the source then
   * rejects with RC5010 and the route stops (`route:source:failed` fires).
   * Pass `Infinity` for a channel that must never give up.
   *
   * @default 30
   */
  maxAttempts?: number;
  /**
   * Backoff for the first retry.
   *
   * @default 1000
   */
  baseDelay?: Duration;
  /**
   * Upper bound for the exponential backoff.
   *
   * @default 60000
   */
  maxDelay?: Duration;
}

/**
 * Options when using the mail adapter as a Server (IMAP read).
 * Used with `.enrich(mail({...}))` or `.from(mail(folder, {...}))`.
 */
export interface MailServerOptions {
  /** IMAP host (e.g. 'imap.gmail.com') */
  host?: string;
  /** IMAP port (default 993) */
  port?: number;
  /** Use TLS from the first byte (default true). `false` starts in clear text and upgrades with STARTTLS. */
  secure?: boolean;
  /**
   * With `secure: false`, refuse to log in unless the connection was
   * upgraded with STARTTLS (default true). `false` goes on in clear text when
   * the server does not offer it, so somebody on the network path can hide the
   * offer and read the password: set it for a local test server only. No
   * effect with `secure: true`.
   */
  requireTLS?: boolean;
  /** Authentication credentials */
  auth?: MailCredentials;
  /**
   * IMAP mailbox folder. Required in the object-form fetch destination
   * (`mail({ folder: 'INBOX', ... })`), where it is the key that
   * distinguishes a fetch from an SMTP send. Optional on this type only
   * because the source form passes it positionally
   * (`mail('INBOX', { ... })`).
   */
  folder?: string;
  /** Mark fetched messages as seen (default true) */
  markSeen?: boolean;
  /**
   * Open the folder read-only (IMAP `EXAMINE`), so the server refuses any
   * change on this connection. Messages are then not marked seen, and a source
   * needs `pollInterval` as it does with `markSeen: false`. It limits this
   * call, not what the credential may do elsewhere.
   */
  readOnly?: boolean;
  /** Only fetch messages since this date */
  since?: Date;
  /** Only fetch unseen messages (default true) */
  unseen?: boolean;
  /** Filter by sender address (IMAP FROM search, case-insensitive). Array = OR. */
  from?: string | string[];
  /** Filter by recipient address (IMAP TO search, case-insensitive). Array = OR. */
  to?: string | string[];
  /** Filter by subject text (IMAP SUBJECT search, case-insensitive). Array = OR. */
  subject?: string | string[];
  /** Filter by body text (IMAP TEXT search, case-insensitive). Array = OR. */
  body?: string | string[];
  /**
   * Filter by arbitrary IMAP headers (IMAP HEADER search).
   * Keys are header names, values are substring matches. Array values = OR.
   *
   * @example
   * ```typescript
   * // Match emails with Reply-To containing "no-reply"
   * mail({ folder: "INBOX", header: { "Reply-To": "no-reply" } })
   *
   * // Match emails with a specific List-Id
   * mail({ folder: "INBOX", header: { "List-Id": "announcements.example.com" } })
   *
   * // OR within a header: match "noreply" or "no-reply" in Reply-To
   * mail({ folder: "INBOX", header: { "Reply-To": ["noreply", "no-reply"] } })
   * ```
   */
  header?: Record<string, string | string[]>;
  /**
   * Filter by a Gmail search query (Gmail's `X-GM-RAW` IMAP extension), the
   * same syntax as Gmail's search box. ANDed with every other filter.
   *
   * Gmail answers it from its own index, where an IMAP `HEADER` search scans
   * the folder: on a large folder such as `[Gmail]/All Mail` a header search
   * for one Message-ID can run for minutes, while `rfc822msgid:` returns at
   * once. Gmail only: a server without `X-GM-EXT-1` fails the fetch.
   *
   * The query searches the selected `folder` only, and `unseen` (true by
   * default) still applies, so finding a read or archived message takes
   * `[Gmail]/All Mail` and `unseen: false`.
   *
   * @example
   * ```typescript
   * // One message by its Message-ID, anywhere in the mailbox, read or not
   * mail({
   *   folder: "[Gmail]/All Mail",
   *   unseen: false,
   *   gmailSearch: "rfc822msgid:<id@example.com>",
   * })
   * ```
   */
  gmailSearch?: string;
  /** Maximum number of messages to fetch per call */
  limit?: number;
  /** Human-readable description for route discovery */
  description?: string;
  /** Keywords for route discovery and categorization */
  keywords?: string[];
  /** Poll interval for Source mode (default: use IMAP IDLE) */
  pollInterval?: Duration;
  /** Named account from context config (uses default if omitted) */
  account?: string;
  /**
   * Raw email headers to include on fetched messages.
   * Pass `true` to include all headers, or an array of header names to
   * include only specific ones (case-insensitive). Defaults to none.
   *
   * @example
   * ```typescript
   * // Include all headers (useful for discovery)
   * mail('INBOX', { includeHeaders: true })
   *
   * // Include specific headers only (keeps exchange size small)
   * mail('INBOX', { includeHeaders: ['Return-Path', 'DKIM-Signature', 'X-Spam-Status'] })
   * ```
   */
  includeHeaders?: true | string[];
  /**
   * How hard to verify the sender. Populates `MailMessage.sender` so apps can
   * gate on the real origin of mailing-list and auto-forwarded mail without
   * re-parsing headers themselves.
   *
   * - `"off"`: skip analysis, `sender` is omitted.
   * - `"headers"` (default): parse `Authentication-Results`, `ARC-*`, `List-Id` and
   *   `X-Original-From` as they are on the message. No network.
   * - `"strict"`: additionally run cryptographic verification via `mailauth`.
   *   Does DNS lookups and is slower; only use when the receiving server is
   *   not trusted to have verified the chain for you.
   *
   * Neither mode verifies forwarded mail on its ARC headers alone: see
   * {@link MailServerOptions.trusted}.
   */
  verify?: "off" | "headers" | "strict";

  /**
   * The servers whose statements about a message are believed. Without it,
   * no message is verified with `verify: "headers"`; with `"strict"` a
   * forwarded message is verified only when its `From:` address is unchanged
   * and passes DMARC.
   *
   * - `servers`: the names your receiving server writes
   *   `Authentication-Results` under. Needed with `verify: "headers"`.
   * - `forwarders`: the ARC signing domains believed about the original
   *   sender. Needed for ARC in both modes.
   *
   * @example
   * ```ts
   * // A Google Workspace mailbox that receives Google Groups mail
   * mail('INBOX', {
   *   trusted: { servers: ['mx.google.com'], forwarders: ['google.com'] },
   * })
   * ```
   */
  trusted?: MailTrusted;

  /**
   * How to handle a per-message MIME parse failure (`mailparser`'s
   * `simpleParser` throwing on malformed input). All modes mark the
   * malformed message as Seen so it does not refetch indefinitely.
   *
   * - `'fail'` (default): `route:exchange:failed` fires for the bad message,
   *   or `route:error:caught` when the route's `.error()` handler recovers
   *   it; the poll loop continues.
   * - `'abort'`: `route:exchange:failed` fires for the bad message, then the
   *   source rejects and `context:error` fires.
   * - `'drop'`: `route:exchange:dropped` fires with `reason: "parse-failed"` and
   *   the poll loop continues. Use this when malformed mail is expected
   *   and you want it counted in `route:exchange:dropped` metrics rather than
   *   surfaced as route errors.
   *
   * Pre-#187 behaviour was equivalent to `'drop'` but logged at debug
   * with no event; the new `'fail'` default routes the failure through
   * `.error()` and is observable. Set `onParseError: 'drop'` to keep the
   * lossy-ingest semantics with proper observability.
   *
   * @default "fail"
   */
  onParseError?: OnParseError;

  /**
   * Reconnect behaviour for connection-type failures on the long-running
   * source connection (initial connect, IDLE drops, fetch failures). Pass an
   * object to tune the backoff, or `false` to disable reconnection entirely
   * so the first connection failure stops the route. Defaults to
   * `{ maxAttempts: 30, baseDelay: 1000, maxDelay: 60000 }`.
   *
   * Only meaningful in Source mode (`.from(mail(folder, {...}))`); the fetch
   * destination performs one-shot fetches and ignores this option.
   *
   * Note that with reconnection enabled the source signals readiness before
   * the first connection succeeds, so `route:started` no longer guarantees
   * the mailbox was reachable: an unreachable server at startup leaves the
   * route running in a degraded-but-recovering state instead of failing.
   *
   * @example
   * ```typescript
   * // A channel that must never give up (multi-channel agent harness)
   * mail('INBOX', { reconnect: { maxAttempts: Infinity } })
   *
   * // Fail fast: any connection failure stops the route
   * mail('INBOX', { reconnect: false })
   * ```
   *
   * @default { maxAttempts: 30, baseDelay: 1000, maxDelay: 60000 }
   */
  reconnect?: MailReconnectOptions | false;
}

/**
 * Options when using the mail adapter as a Client (SMTP send).
 * Used with `.to(mail())` or `.to(mail({...}))`.
 */
export interface MailClientOptions {
  /** SMTP host (e.g. 'smtp.gmail.com') */
  host?: string;
  /** SMTP port (default 465) */
  port?: number;
  /** Use TLS from the first byte (default true). `false` starts in clear text and upgrades with STARTTLS. */
  secure?: boolean;
  /**
   * With `secure: false`, refuse to log in or send unless the connection was
   * upgraded with STARTTLS (default true). `false` goes on in clear text when
   * the server does not offer it, so somebody on the network path can hide the
   * offer and read the password: set it for a local test server only. No
   * effect with `secure: true`.
   */
  requireTLS?: boolean;
  /** Authentication credentials */
  auth?: MailCredentials;
  /** Default sender address */
  from?: string;
  /** Default reply-to address */
  replyTo?: string;
  /** Default CC recipients */
  cc?: string | string[];
  /** Default BCC recipients */
  bcc?: string | string[];
  /** Named account from context config (uses default if omitted) */
  account?: string;
}

/**
 * Options when using mail as a server or client (union).
 */
export type MailOptions = MailServerOptions | MailClientOptions;

// ---------------------------------------------------------------------------
// Action types (IMAP operations)
// ---------------------------------------------------------------------------

/**
 * Custom extractor for resolving message identity from an exchange.
 * Returns the UIDs and source folder needed to operate on messages.
 */
export type MailTargetExtractor = (exchange: Exchange<unknown>) => {
  uids: number[];
  folder: string;
};

/**
 * Shared base for all mail action types.
 * Every action can select a named account and provide a custom target extractor.
 */
interface MailActionBase {
  /** Named account from context config (uses default if omitted) */
  account?: string;
  /** Custom extractor for uid/folder when not using standard header/body locations */
  target?: MailTargetExtractor;
}

/**
 * Move message(s) to another IMAP folder.
 */
export type MailMoveAction = MailActionBase & {
  action: "move";
  folder: string;
};

/**
 * Copy message(s) to another IMAP folder.
 */
export type MailCopyAction = MailActionBase & {
  action: "copy";
  folder: string;
};

/**
 * Delete message(s) permanently.
 */
export type MailDeleteAction = MailActionBase & { action: "delete" };

/**
 * Add IMAP flags to message(s).
 */
export type MailFlagAction = MailActionBase & {
  action: "flag";
  flags: string | string[];
};

/**
 * Remove IMAP flags from message(s).
 */
export type MailUnflagAction = MailActionBase & {
  action: "unflag";
  flags: string | string[];
};

/**
 * Append a composed message to an IMAP folder (drafts, imports).
 */
export type MailAppendAction = MailActionBase & {
  action: "append";
  folder: string;
  flags?: string | string[];
  date?: Date;
};

/**
 * Discriminated union for IMAP operations on mail messages.
 * The `action` field narrows available options via TypeScript.
 */
export type MailAction =
  | MailMoveAction
  | MailCopyAction
  | MailDeleteAction
  | MailFlagAction
  | MailUnflagAction
  | MailAppendAction;

// ---------------------------------------------------------------------------
// Message types
// ---------------------------------------------------------------------------

/**
 * The payload an email message carries, delivered on `exchange.body` by the
 * mail source. This is the content a route operates on with `.transform()`,
 * `.filter()`, and friends. Envelope metadata (from, subject, recipients, ...)
 * travels on `routecraft.mail.*` headers instead. See
 * {@link MailMessage} for the full object returned by the fetch destination.
 *
 * `text` and `html` are two representations of the same content; either, both,
 * or neither may be populated depending on what the sender composed
 * (`multipart/alternative` vs a single-part message). Attachments are message
 * content (not envelope), so they stay on the body alongside `text`/`html`.
 */
export interface MailBody {
  /** Plain text body, when the message included a `text/plain` part. */
  text?: string;
  /** HTML body, when the message included a `text/html` part. */
  html?: string;
  /** File attachments carried by the message. */
  attachments?: MailAttachment[];
}

/**
 * A parsed email message returned by the mail adapter fetch destination
 * (`.enrich(mail(...))`), as an array element of {@link MailFetchResult}.
 *
 * The streaming source (`.from(mail(...))`) does not deliver this shape; it
 * splits the message into a {@link MailBody} on `exchange.body` and
 * `routecraft.mail.*` headers. This object keeps the whole message together
 * because a batch fetch returns many messages and single-valued headers cannot
 * hold N envelopes.
 */
export interface MailMessage {
  /** IMAP UID */
  uid: number;
  /** Message-ID header */
  messageId: string;
  /**
   * Literal `From:` header.
   *
   * For mailing-list forwards (e.g. Google Groups) this is the rewritten list
   * address. Use {@link MailSender.address} on {@link MailMessage.sender} for
   * the real sender when `verify !== "off"`.
   */
  from: string;
  /** Recipient address(es) */
  to: string | string[];
  /** Subject line */
  subject: string;
  /** Date the message was sent */
  date: Date;
  /**
   * Message body. `text` and `html` are two representations of the same
   * content and either, both, or neither may be populated depending on what
   * the sender composed (`multipart/alternative` vs a single-part message).
   */
  body: {
    /** Plain text body, when the message included a `text/plain` part. */
    text?: string;
    /** HTML body, when the message included a `text/html` part. */
    html?: string;
  };
  /** CC recipients */
  cc?: string[];
  /** BCC recipients */
  bcc?: string[];
  /** Reply-to address */
  replyTo?: string;
  /** File attachments */
  attachments?: MailAttachment[];
  /**
   * Raw email headers (only those requested via the `includeHeaders` option).
   * Keys are lowercased header names, values are strings or arrays for
   * multi-value headers (e.g. multiple Received lines).
   */
  rawHeaders?: Record<string, string | string[]>;
  /**
   * IMAP flags (e.g. `\Seen`, `\Flagged`), as an array so the message can
   * be deferred: the deferral store persists plain data only.
   */
  flags: string[];
  /** The IMAP folder this message was fetched from */
  folder: string;
  /**
   * Computed effective sender with forward-chain and authentication evidence.
   * Omitted when the adapter is configured with `verify: "off"`.
   *
   * For mailing-list forwards (e.g. Google Groups) this resolves to the
   * original sender, not the rewritten `From:` header. For auto-forwards it
   * mirrors `from`. See {@link MailSender} for the full shape.
   */
  sender?: MailSender;
}

/**
 * A file attachment on a mail message.
 */
export interface MailAttachment {
  /** Filename if available */
  filename?: string;
  /** MIME content type */
  contentType: string;
  /** Size in bytes */
  size: number;
  /** Raw attachment content */
  content: Buffer;
}

/**
 * Payload expected in exchange.body when sending email via `.to(mail())`.
 */
export interface MailSendPayload {
  /** Recipient address(es) */
  to: string | string[];
  /** Subject line */
  subject: string;
  /** Plain text body */
  text?: string;
  /** HTML body */
  html?: string;
  /** CC recipients */
  cc?: string | string[];
  /** BCC recipients */
  bcc?: string | string[];
  /** Sender address (overrides option-level from) */
  from?: string;
  /** Reply-to address (overrides option-level replyTo) */
  replyTo?: string;
  /**
   * `Message-ID` of the message this send replies to. Sets the
   * `In-Reply-To` header and, when `references` is not given (or is
   * empty), also seeds the `References` header so the reply stitches
   * into the original thread in real mail clients. The inbound side
   * exposes the value as the `routecraft.mail.messageId` header
   * ({@link MailHeaders.MESSAGE_ID}).
   */
  inReplyTo?: string;
  /**
   * Explicit `References` chain for threading (oldest first). Overrides
   * the chain derived from `inReplyTo`. Pass the original message's
   * `References` plus its `Message-ID` to preserve deep threads.
   */
  references?: string | string[];
  /**
   * Custom RFC 5322 headers set on the outgoing message (e.g.
   * `X-Auto-Response-Suppress`, `List-Id`). Threading is easier via
   * `inReplyTo` / `references`, which win over the same keys given here.
   */
  headers?: Record<string, string>;
  /** File attachments */
  attachments?: Array<{
    filename: string;
    content: Buffer | string;
    contentType?: string;
  }>;
}

/**
 * Result returned by the fetch role (array of messages).
 */
export type MailFetchResult = MailMessage[];

// --------------------------------------------------------------------------
// Header keys registry augmentation
// --------------------------------------------------------------------------

// The mail source puts the message payload on `body` and the envelope on
// `routecraft.mail.*` headers, mirroring the HTTP source convention. These
// declarations give consumers autocomplete and type-safety when reading those
// headers. The key constants live in `./shared.ts` (`MailHeaders`).
//
// See .standards/type-safety-and-schemas.md#module-augmentation for why this
// targets the package specifier and not a relative path.
declare module "@routecraft/routecraft" {
  interface RoutecraftHeaders {
    /** IMAP UID of the source message. */
    [MailHeaders.UID]?: number;
    /** IMAP folder the message was fetched from. */
    [MailHeaders.FOLDER]?: string;
    /** `Message-ID` header of the source message. */
    [MailHeaders.MESSAGE_ID]?: string;
    /**
     * Literal `From:` header. For mailing-list forwards this is the rewritten
     * list address; use {@link MailSender} on `routecraft.mail.sender` for the
     * real sender when `verify !== "off"`.
     */
    [MailHeaders.FROM]?: string;
    /** Recipient address(es), always normalised to an array. */
    [MailHeaders.TO]?: string[];
    /** CC recipient address(es). Absent when the message had none. */
    [MailHeaders.CC]?: string[];
    /** BCC recipient address(es). Absent when the message had none. */
    [MailHeaders.BCC]?: string[];
    /** Subject line. */
    [MailHeaders.SUBJECT]?: string;
    /** Date the message was sent. */
    [MailHeaders.DATE]?: Date;
    /** Reply-To address, when present. */
    [MailHeaders.REPLY_TO]?: string;
    /** IMAP flags (e.g. `\Seen`, `\Flagged`). */
    [MailHeaders.FLAGS]?: readonly string[];
    /**
     * Computed effective sender with forward-chain and authentication
     * evidence. Absent when the source is configured with `verify: "off"`.
     */
    [MailHeaders.SENDER]?: MailSender;
    /**
     * Raw email headers requested via the `includeHeaders` option. Keys are
     * lowercased header names; values are strings or arrays for multi-value
     * headers (e.g. multiple `Received` lines).
     */
    [MailHeaders.RAW_HEADERS]?: Readonly<Record<string, string | string[]>>;
    /**
     * SMTP send receipt: `Message-ID` of the SENT email (set by
     * `.to(mail())`). Distinct from {@link MailHeaders.MESSAGE_ID}, which
     * stays the SOURCE message's id.
     */
    [MailHeaders.SENT_MESSAGE_ID]?: string;
    /**
     * SMTP send receipt: accepted recipient addresses (set by `.to(mail())`).
     * `readonly` because exchange headers are frozen: a typed consumer that
     * pushed onto this array would compile and then throw.
     */
    [MailHeaders.ACCEPTED]?: readonly string[];
    /**
     * SMTP send receipt: rejected recipient addresses (set by `.to(mail())`).
     * `readonly` for the same reason as {@link MailHeaders.ACCEPTED}.
     */
    [MailHeaders.REJECTED]?: readonly string[];
    /** SMTP send receipt: raw SMTP server response string (set by `.to(mail())`). */
    [MailHeaders.RESPONSE]?: string;
  }
}
