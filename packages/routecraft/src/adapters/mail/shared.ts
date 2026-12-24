import type { Logger } from "../../logger.ts";

/** What the mail fetch and poll helpers log through. */
export type MailLogger = Pick<Logger, "debug" | "info" | "warn">;
import type { CraftContext } from "../../context.ts";
import { port } from "../../kernel/port.ts";
import type { Exchange, ExchangeHeaders } from "../../exchange.ts";
import { rcError } from "../../error.ts";
import { lookupOf } from "../../kernel/application.ts";
import { isRoutecraftError } from "../../brand.ts";
import type {
  MailCredentials,
  MailTokenAuth,
  MailBody,
  MailMessage,
  MailServerOptions,
  MailClientOptions,
  MailSendPayload,
  MailTargetExtractor,
} from "./types.ts";
import type { MailClientManager } from "./client-manager.ts";
import { loadOptionalPeer } from "../shared/optional-peer.ts";
import {
  analyzeSender,
  extractAnalysisHeaders,
  type MailSender,
} from "./analysis.ts";

// ---------------------------------------------------------------------------
// Store keys
// ---------------------------------------------------------------------------

/** The mail client manager, provided by the `mail` config key. */
export const MAIL = port<MailClientManager>("routecraft.mail@1");

// ---------------------------------------------------------------------------
// Header constants
// ---------------------------------------------------------------------------

/**
 * Header keys the mail source sets for the message envelope. Keys live
 * under the reserved `routecraft.mail.*` namespace; the value types are
 * merged into `RoutecraftHeaders` in `./types.ts`.
 */
export const MailHeaders = {
  /** IMAP UID of the source message. */
  UID: "routecraft.mail.uid",
  /** IMAP folder of the source message. */
  FOLDER: "routecraft.mail.folder",
  /** `Message-ID` of the source message. */
  MESSAGE_ID: "routecraft.mail.messageId",
  /** Literal `From:` address. */
  FROM: "routecraft.mail.from",
  /** Recipient address(es) (always an array). */
  TO: "routecraft.mail.to",
  /** CC recipient address(es). */
  CC: "routecraft.mail.cc",
  /** BCC recipient address(es). */
  BCC: "routecraft.mail.bcc",
  /** Subject line. */
  SUBJECT: "routecraft.mail.subject",
  /** Date the message was sent. */
  DATE: "routecraft.mail.date",
  /** Reply-To address. */
  REPLY_TO: "routecraft.mail.replyTo",
  /** IMAP flags. */
  FLAGS: "routecraft.mail.flags",
  /** Computed effective sender (when `verify !== "off"`). */
  SENDER: "routecraft.mail.sender",
  /** Raw email headers (requested via `includeHeaders`). */
  RAW_HEADERS: "routecraft.mail.rawHeaders",
  /**
   * SMTP send receipt: `Message-ID` of the SENT email. Deliberately not
   * {@link MailHeaders.MESSAGE_ID}: the inbound message and an outbound
   * reply are different entities, so a `.from(mail(...))....to(mail())`
   * route keeps the source message's id intact for correlation.
   */
  SENT_MESSAGE_ID: "routecraft.mail.sentMessageId",
  /** SMTP send receipt: accepted recipient addresses. */
  ACCEPTED: "routecraft.mail.accepted",
  /** SMTP send receipt: rejected recipient addresses. */
  REJECTED: "routecraft.mail.rejected",
  /** SMTP send receipt: raw SMTP server response string. */
  RESPONSE: "routecraft.mail.response",
} as const satisfies Record<string, `routecraft.mail.${string}`>;

// ---------------------------------------------------------------------------
// Client manager access
// ---------------------------------------------------------------------------

/**
 * Get the MailClientManager from the exchange context.
 * Returns null if no mail config was provided (standalone mode).
 */
export function getClientManager(
  context: CraftContext | undefined,
): MailClientManager | null {
  if (!context) return null;
  return context.lookup(MAIL) ?? null;
}

/** The manager of the application an exchange runs in; null in standalone mode. */
export function clientManagerOf(exchange: Exchange): MailClientManager | null {
  return lookupOf(exchange, MAIL) ?? null;
}

/**
 * The manager, or RC5003 when the application has no mail configuration.
 */
export function requireClientManager(
  manager: MailClientManager | null,
): MailClientManager {
  if (!manager) {
    throw rcError("RC5003", undefined, {
      message:
        "Mail adapter requires mail configuration. Add mail config via .with({ mail: { accounts: {...} } }).",
    });
  }
  return manager;
}

// ---------------------------------------------------------------------------
// Target resolution
// ---------------------------------------------------------------------------

/**
 * Resolve the UIDs and folder for a mail operation.
 * Three-tier: custom extractor > headers > body fallback (single or array).
 */
export function resolveMailTarget(
  exchange: Exchange<unknown>,
  extractor?: MailTargetExtractor,
): { uids: number[]; folder: string } {
  // 1. Custom extractor
  if (extractor) return extractor(exchange);

  // 2. Headers (survive .transform())
  const headerUid = exchange.headers[MailHeaders.UID];
  const headerFolder = exchange.headers[MailHeaders.FOLDER];
  if (headerUid !== undefined && headerFolder !== undefined) {
    const uid = Number(headerUid);
    if (!Number.isFinite(uid) || uid < 1) {
      throw rcError("RC5003", undefined, {
        message: `Invalid mail UID header value: ${String(headerUid)}`,
      });
    }
    return { uids: [uid], folder: String(headerFolder) };
  }

  // 3a. Body: array (batch from .enrich())
  const body = exchange.body;
  if (
    Array.isArray(body) &&
    body.length > 0 &&
    "uid" in body[0] &&
    "folder" in body[0]
  ) {
    return {
      uids: body.map((m: { uid: number }) => m.uid),
      folder: (body[0] as { folder: string }).folder,
    };
  }

  // 3b. Body: single message
  if (body && typeof body === "object" && "uid" in body && "folder" in body) {
    const msg = body as { uid: number; folder: string };
    return { uids: [msg.uid], folder: msg.folder };
  }

  throw rcError("RC5003", undefined, {
    message:
      "Mail operation requires a mail message context. Ensure the exchange originates from a mail source, has routecraft.mail.uid/routecraft.mail.folder headers, or provide a custom target extractor.",
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Normalize a string or string array to an array.
 */
export function toArray(value: string | string[]): string[] {
  return Array.isArray(value) ? value : [value];
}

/**
 * Split a fetched {@link MailMessage} into the shape the streaming source
 * delivers: message content on `body` (a {@link MailBody}) and envelope
 * metadata on `routecraft.mail.*` headers.
 *
 * This mirrors the HTTP source convention (payload on `body`, envelope on
 * `headers`) so the same `.transform()` / `.filter()` operators compose across
 * adapters. Attachments are message content, not envelope, so they stay on the
 * body alongside `text`/`html`. IMAP routing identity (`uid`/`folder`) and the
 * rest of the envelope move to headers.
 *
 * @param message - A message produced by {@link fetchMessages}
 * @returns The `body`/`headers` pair to hand to the source's exchange handler
 */
export function splitMailMessage(message: MailMessage): {
  body: MailBody;
  headers: ExchangeHeaders;
} {
  const body: MailBody = {};
  if (message.body.text !== undefined) body.text = message.body.text;
  if (message.body.html !== undefined) body.html = message.body.html;
  if (message.attachments !== undefined) body.attachments = message.attachments;

  // `ExchangeHeaders` is `Readonly`, so build the map in one literal (with
  // conditional spreads for the optional envelope fields) rather than
  // post-assigning. Empty cc/bcc arrays are omitted to keep headers clean.
  const headers: ExchangeHeaders = {
    [MailHeaders.UID]: message.uid,
    [MailHeaders.FOLDER]: message.folder,
    [MailHeaders.MESSAGE_ID]: message.messageId,
    [MailHeaders.FROM]: message.from,
    [MailHeaders.TO]: toArray(message.to),
    [MailHeaders.SUBJECT]: message.subject,
    [MailHeaders.DATE]: message.date,
    [MailHeaders.FLAGS]: message.flags,
    ...(message.cc !== undefined && message.cc.length > 0
      ? { [MailHeaders.CC]: message.cc }
      : {}),
    ...(message.bcc !== undefined && message.bcc.length > 0
      ? { [MailHeaders.BCC]: message.bcc }
      : {}),
    ...(message.replyTo !== undefined
      ? { [MailHeaders.REPLY_TO]: message.replyTo }
      : {}),
    ...(message.rawHeaders !== undefined
      ? { [MailHeaders.RAW_HEADERS]: message.rawHeaders }
      : {}),
    ...(message.sender !== undefined
      ? { [MailHeaders.SENDER]: message.sender }
      : {}),
  };

  return { body, headers };
}

/**
 * Composed message options accepted by both nodemailer's `sendMail` and
 * `MailComposer`. One shape for the two egress paths (SMTP send and IMAP
 * append) so a composed reply threads identically wherever it ends up.
 */
export interface MailMessageOptions {
  from?: string | undefined;
  to: string | string[];
  subject: string;
  text?: string | undefined;
  html?: string | undefined;
  cc?: string | string[] | undefined;
  bcc?: string | string[] | undefined;
  replyTo?: string | undefined;
  headers?: Record<string, string> | undefined;
  inReplyTo?: string | undefined;
  references?: string | string[] | undefined;
  attachments?: MailSendPayload["attachments"] | undefined;
  disableFileAccess: true;
  disableUrlAccess: true;
}

/**
 * Map a {@link MailSendPayload} onto nodemailer message options, merging
 * option-level defaults (from, replyTo, cc, bcc) and deriving the
 * threading headers. Shared by the SMTP send destination and the IMAP
 * append flow so the threading contract lives in one place.
 *
 * The payload is often untrusted (an HTTP body, an MCP tool call), and
 * nodemailer reads a local file for an attachment's `path` and fetches a URL
 * for its `href`. Attachments are therefore rebuilt from their declared
 * fields only, and file and URL access are disabled for the whole message, so
 * a crafted payload cannot attach `/etc/passwd` or reach an internal address.
 */
export function buildMessageOptions(
  payload: MailSendPayload,
  defaults: MailClientOptions,
): MailMessageOptions {
  // Threading sugar: a reply that only knows the original Message-ID
  // still gets a References header, so clients stitch the thread. An
  // empty string or empty array counts as "not given", matching the
  // documented inReplyTo contract.
  const hasReferences = Array.isArray(payload.references)
    ? payload.references.length > 0
    : payload.references !== undefined && payload.references !== "";
  const references = hasReferences ? payload.references : payload.inReplyTo;

  return {
    from: payload.from ?? defaults.from,
    to: payload.to,
    subject: payload.subject,
    text: payload.text,
    html: payload.html,
    cc: payload.cc ?? defaults.cc,
    bcc: payload.bcc ?? defaults.bcc,
    replyTo: payload.replyTo ?? defaults.replyTo,
    headers: payload.headers,
    inReplyTo: payload.inReplyTo,
    references,
    attachments: payload.attachments?.map(
      ({ filename, content, contentType }) => ({
        filename,
        content,
        ...(contentType !== undefined ? { contentType } : {}),
      }),
    ),
    disableFileAccess: true,
    disableUrlAccess: true,
  };
}

/**
 * Build a raw MIME message from a MailSendPayload using nodemailer's
 * MailComposer, for appending to a folder. The Bcc header is kept: an
 * appended message is a stored copy (a draft, a Sent copy), and nodemailer
 * strips Bcc by default because it assumes the message is being delivered,
 * which would drop a draft's Bcc recipients without a word.
 */
export async function buildMimeMessage(
  payload: MailSendPayload,
  smtpDefaults: MailClientOptions,
): Promise<Buffer> {
  const MailComposer = (
    await loadOptionalPeer(() => import("nodemailer/lib/mail-composer"), {
      consumer: "mail adapter",
      packageName: "nodemailer",
    })
  ).default;
  const composer = new MailComposer(buildMessageOptions(payload, smtpDefaults));
  const root = composer.compile();
  root.keepBcc = true;
  return root.build();
}

// ---------------------------------------------------------------------------
// Shared IMAP config builder
// ---------------------------------------------------------------------------

/**
 * Validate IMAP connection options and return a config object for ImapFlow.
 * Shared by both standalone `createImapClient` and `ImapPool.createClient`.
 */
export async function buildImapConfig(options: {
  host?: string;
  port?: number;
  secure?: boolean;
  requireTLS?: boolean;
  auth?: MailCredentials;
}): Promise<{
  host: string;
  port: number;
  secure: boolean;
  doSTARTTLS?: true;
  auth: { user: string; pass: string } | { user: string; accessToken: string };
  logger: false;
}> {
  if (!options.host) {
    throw rcError("RC5003", undefined, {
      message:
        "Mail adapter IMAP host is required. Set host in account config or adapter options.",
    });
  }
  if (!options.auth) {
    throw rcError("RC5003", undefined, {
      message:
        "Mail adapter auth is required. Set auth in account config or adapter options.",
    });
  }
  const secure = options.secure ?? true;
  return {
    host: options.host,
    port: options.port ?? 993,
    secure,
    // imapflow refuses the option together with `secure: true`.
    ...(!secure && options.requireTLS !== false ? { doSTARTTLS: true } : {}),
    auth: hasAccessToken(options.auth)
      ? {
          user: options.auth.user,
          accessToken: await readAccessToken(options.auth.accessToken),
        }
      : { user: options.auth.user, pass: options.auth.pass },
    logger: false,
  };
}

/** Open a folder the way its options ask: read-only (`EXAMINE`) or not. */
export async function openMailbox(
  client: InstanceType<typeof import("imapflow").ImapFlow>,
  folder: string,
  { readOnly }: Pick<MailServerOptions, "readOnly">,
): Promise<void> {
  await (readOnly === true
    ? client.mailboxOpen(folder, { readOnly })
    : client.mailboxOpen(folder));
}

/** Whether a read marks what it fetched as seen, which a read-only one cannot. */
export function marksSeen(
  options: Pick<MailServerOptions, "markSeen" | "readOnly">,
): boolean {
  return options.markSeen !== false && options.readOnly !== true;
}

/**
 * Whether these credentials carry an access token rather than a password.
 *
 * @throws RC5003 when they carry both or neither, which untyped callers and a
 *   missing environment variable can produce
 */
function hasAccessToken(auth: MailCredentials): auth is MailTokenAuth {
  const token = auth.accessToken !== undefined;
  if (token === (auth.pass !== undefined)) {
    throw rcError("RC5003", undefined, {
      message: `Mail adapter auth for "${auth.user}" has ${token ? "both pass and accessToken" : "neither pass nor accessToken"}. Set exactly one.`,
    });
  }
  if (auth.accessToken === "") {
    throw rcError("RC5003", undefined, {
      message: `Mail adapter auth for "${auth.user}" has an empty accessToken.`,
    });
  }
  return token;
}

/**
 * The access token as it is now.
 *
 * @throws RC5010 when the provider fails or returns no token: getting a token is a step of
 *   connecting, so a source retries it as it retries an unreachable server
 */
async function readAccessToken(
  token: MailTokenAuth["accessToken"],
): Promise<string> {
  if (typeof token === "string") return token;
  try {
    const current: unknown = await token();
    if (typeof current !== "string" || current === "") {
      throw new Error("the accessToken function returned none");
    }
    return current;
  } catch (error: unknown) {
    throw rcError("RC5010", error instanceof Error ? error : undefined, {
      message: `Mail adapter could not get an access token: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
}

// ---------------------------------------------------------------------------
// Standalone IMAP client (for inline overrides without named account)
// ---------------------------------------------------------------------------

/**
 * Create a standalone ImapFlow client from resolved server options.
 * Used when an adapter provides inline host/auth overrides (no named account).
 */
export async function createImapClient(
  options: MailServerOptions,
): Promise<InstanceType<typeof import("imapflow").ImapFlow>> {
  const config = await buildImapConfig(options);
  const { ImapFlow } = await loadOptionalPeer(() => import("imapflow"), {
    consumer: "mail adapter",
    packageName: "imapflow",
  });
  return new ImapFlow(config);
}

/**
 * Create a nodemailer SMTP transporter, for a named account and for inline
 * options alike.
 */
export async function createSmtpTransport(
  options: Pick<
    MailClientOptions,
    "host" | "port" | "secure" | "requireTLS" | "auth"
  >,
): Promise<ReturnType<typeof import("nodemailer").createTransport>> {
  if (!options.host) {
    throw rcError("RC5003", undefined, {
      message:
        "Mail adapter SMTP host is required. Set host in account config or adapter options.",
    });
  }
  if (!options.auth) {
    throw rcError("RC5003", undefined, {
      message:
        "Mail adapter auth is required. Set auth in account config or adapter options.",
    });
  }
  const auth = smtpAuth(options.auth);
  const secure = options.secure ?? true;

  const nodemailer = await loadOptionalPeer(() => import("nodemailer"), {
    consumer: "mail adapter",
    packageName: "nodemailer",
  });
  return nodemailer.createTransport({
    host: options.host,
    port: options.port ?? 465,
    secure,
    ...(secure ? {} : { requireTLS: options.requireTLS ?? true }),
    auth,
  });
}

const UNENCRYPTED_HINT =
  ". The connection is not encrypted, so it was closed before the password was sent. Use `secure: true` on the server's TLS port, or `requireTLS: false` for a local test server.";

/** Expiry handed to nodemailer with every token, so it never reuses one. */
const ALREADY_EXPIRED = 1;

/** The credentials in nodemailer's shape. */
function smtpAuth(auth: MailCredentials) {
  if (!hasAccessToken(auth)) return { user: auth.user, pass: auth.pass };
  const { user, accessToken } = auth;
  if (typeof accessToken === "string") {
    return { type: "OAUTH2" as const, user, accessToken };
  }
  return {
    type: "OAUTH2" as const,
    user,
    provisionCallback: (
      _user: string,
      _renew: boolean,
      done: (error: Error | null, token?: string, expires?: number) => void,
    ): void => {
      readAccessToken(accessToken).then(
        (token) => done(null, token, ALREADY_EXPIRED),
        (error: Error) => done(error),
      );
    },
  };
}

// ---------------------------------------------------------------------------
// Error helpers
// ---------------------------------------------------------------------------

/**
 * True when the error is an RC5003 configuration fault, such as a
 * `gmailSearch` sent to a server without Gmail's extension. Like a missing
 * peer, reconnecting cannot fix it, so the source stops instead of retrying.
 */
export function isMailConfigError(error: unknown): boolean {
  return isRoutecraftError(error) && error.rc === "RC5003";
}

/**
 * The IMAP response codes (RFC 5530) that say the credentials are refused.
 * imapflow words every refused login "Command failed", a server that is only
 * too busy to log anybody in included, so the code tells the two apart.
 */
const REFUSED_LOGIN: ReadonlySet<string> = new Set([
  "AUTHENTICATIONFAILED",
  "AUTHORIZATIONFAILED",
  "EXPIRED",
]);

/**
 * Check whether an error is an authentication failure.
 */
export function isMailAuthError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  // Already classed as a connection failure, whatever its text mentions.
  if (isRoutecraftError(error) && error.rc === "RC5010") return false;
  const { serverResponseCode } = error as { serverResponseCode?: string };
  if (REFUSED_LOGIN.has(serverResponseCode ?? "")) return true;
  const msg = error.message.toLowerCase();
  return (
    msg.includes("auth") ||
    msg.includes("credentials") ||
    msg.includes("login") ||
    msg.includes("535")
  );
}

/**
 * Whether a connection was given up because it could not be encrypted with
 * STARTTLS: the server did not offer it, or somebody on the path hid the offer.
 */
function isUnencryptedRefusal(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { tlsFailed } = error as { tlsFailed?: boolean };
  // imapflow marks every TLS failure the same way, so its text decides.
  return tlsFailed === true
    ? /^(Server does not support STARTTLS|STARTTLS is not possible)/.test(
        error.message,
      )
    : /^(Error upgrading connection with STARTTLS|EHLO failed but HELO does not support required STARTTLS)/.test(
        error.message,
      );
}

/**
 * Throw a RoutecraftError for a mail connection or authentication failure.
 */
export function throwMailConnectionError(
  error: unknown,
  protocol: "IMAP" | "SMTP",
): never {
  // The connection pool already named it.
  if (
    isRoutecraftError(error) &&
    (error.rc === "RC5010" || error.rc === "RC5012")
  ) {
    throw error;
  }
  const unencrypted = isUnencryptedRefusal(error);
  const auth = !unencrypted && isMailAuthError(error);
  throw rcError(
    auth ? "RC5012" : "RC5010",
    error instanceof Error ? error : undefined,
    {
      message: `Mail adapter ${protocol} ${auth ? "authentication" : "connection"} failed: ${error instanceof Error ? error.message : String(error)}${unencrypted ? UNENCRYPTED_HINT : ""}`,
    },
  );
}

// ---------------------------------------------------------------------------
// IMAP search and message parsing
// ---------------------------------------------------------------------------

/**
 * Normalize a search field value to an array.
 */
function toSearchArray(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

/**
 * Build one or more IMAP search criteria sets from server options.
 *
 * Scalar filters (unseen, since, gmailSearch) are shared across all sets.
 * Array filters (from, to, subject, body) produce the cartesian product
 * so each combination is a separate IMAP search (OR within a field,
 * AND between fields). Results are deduped by UID after fetching.
 */
export function buildSearchCriteriaSets(
  options: MailServerOptions,
): Record<string, unknown>[] {
  // Shared base criteria (AND between fields)
  const base: Record<string, unknown> = {};
  if (options.unseen !== false) base["seen"] = false;
  if (options.since) base["since"] = options.since;
  // imapflow compiles `gmraw` to X-GM-RAW and refuses it without X-GM-EXT-1.
  // An empty query is refused rather than dropped: dropped, it would leave a
  // search with no criterion, which fetches (and may mark seen) the folder.
  if (options.gmailSearch !== undefined) {
    if (options.gmailSearch.trim() === "") {
      throw rcError("RC5003", undefined, {
        message: "mail() gmailSearch is empty",
        suggestion:
          "Pass a Gmail search query (e.g. 'rfc822msgid:<id>') or leave gmailSearch out",
      });
    }
    base["gmraw"] = options.gmailSearch;
  }

  // Collect per-field arrays
  const fromValues = toSearchArray(options.from);
  const toValues = toSearchArray(options.to);
  const subjectValues = toSearchArray(options.subject);
  const bodyValues = toSearchArray(options.body);

  // Build field entries: [imapKey, values[]]
  const fields: Array<[string, string[]]> = [];
  if (fromValues.length > 0) fields.push(["from", fromValues]);
  if (toValues.length > 0) fields.push(["to", toValues]);
  if (subjectValues.length > 0) fields.push(["subject", subjectValues]);
  if (bodyValues.length > 0) fields.push(["body", bodyValues]);

  // Raw header filters: each header key expands as OR, AND between keys
  const headerEntries: Array<[string, string[]]> = [];
  if (options.header) {
    for (const [headerName, headerValue] of Object.entries(options.header)) {
      const values = toSearchArray(headerValue);
      if (values.length > 0) headerEntries.push([headerName, values]);
    }
  }

  if (fields.length === 0 && headerEntries.length === 0) return [base];

  // Cartesian product of all field values
  let combinations: Record<string, unknown>[] = [{ ...base }];
  for (const [key, values] of fields) {
    const expanded: Record<string, unknown>[] = [];
    for (const combo of combinations) {
      for (const val of values) {
        expanded.push({ ...combo, [key]: val });
      }
    }
    combinations = expanded;
  }

  // Expand header filters into the cartesian product.
  // ImapFlow expects: { header: { "Header-Name": "value" } }
  // Each header key with multiple values produces OR branches.
  for (const [headerName, values] of headerEntries) {
    const expanded: Record<string, unknown>[] = [];
    for (const combo of combinations) {
      for (const val of values) {
        const existingHeader =
          (combo["header"] as Record<string, string> | undefined) ?? {};
        expanded.push({
          ...combo,
          header: { ...existingHeader, [headerName]: val },
        });
      }
    }
    combinations = expanded;
  }

  return combinations;
}

/** One address of an IMAP envelope, as imapflow 1 and 2 both type it. */
interface EnvelopeAddress {
  address?: string | undefined;
  name?: string | undefined;
}

/**
 * Convert an imapflow message object to a MailMessage.
 *
 * @param msg - Raw message data with uid, flags, and envelope
 * @param folder - The IMAP folder this message was fetched from
 * @param content - Parsed text/html/attachments content
 */
export function toMailMessage(
  msg: {
    uid: number;
    flags: ReadonlySet<string> | readonly string[];
    envelope: {
      messageId?: string | undefined;
      from?: EnvelopeAddress[] | undefined;
      to?: EnvelopeAddress[] | undefined;
      cc?: EnvelopeAddress[] | undefined;
      bcc?: EnvelopeAddress[] | undefined;
      replyTo?: EnvelopeAddress[] | undefined;
      subject?: string | undefined;
      date?: Date | string | undefined;
    };
  },
  folder: string,
  content?: {
    text?: string;
    html?: string;
    attachments?: Array<{
      filename?: string;
      contentType: string;
      size: number;
      content: Buffer;
    }>;
    rawHeaders?: Record<string, string | string[]>;
  },
): MailMessage {
  const envelope = msg.envelope;
  const fromAddrs = envelope.from ?? [];
  const toAddrs = envelope.to ?? [];
  const ccAddrs = envelope.cc ?? [];
  const bccAddrs = envelope.bcc ?? [];
  const replyToAddrs = envelope.replyTo ?? [];

  const toList = toAddrs
    .map((a) => a.address)
    .filter((a): a is string => a !== undefined);

  const body: { text?: string; html?: string } = {};
  if (content?.text !== undefined) body.text = content.text;
  if (content?.html !== undefined) body.html = content.html;

  const result: MailMessage = {
    uid: msg.uid,
    messageId: envelope.messageId ?? "",
    from: fromAddrs[0]?.address ?? "",
    to: toList.length === 1 ? toList[0] : toList,
    subject: envelope.subject ?? "",
    // imapflow hands back the raw header text when it cannot parse the Date.
    date:
      envelope.date instanceof Date && !Number.isNaN(envelope.date.getTime())
        ? envelope.date
        : new Date(),
    body,
    cc: ccAddrs
      .map((a) => a.address)
      .filter((a): a is string => a !== undefined),
    bcc: bccAddrs
      .map((a) => a.address)
      .filter((a): a is string => a !== undefined),
    flags: [...msg.flags],
    folder,
  };

  if (replyToAddrs[0]?.address !== undefined)
    result.replyTo = replyToAddrs[0].address;
  if (content?.attachments !== undefined)
    result.attachments = content.attachments;
  if (content?.rawHeaders !== undefined) result.rawHeaders = content.rawHeaders;

  return result;
}

/**
 * Parse a single IMAP message into content fields using mailparser.
 *
 * When `includeAnalysisHeaders` is true, auth-relevant headers are also
 * extracted (independently of `requestedHeaders`) and returned via
 * `analysisHeaders` for sender analysis.
 */
async function parseMessageContent(
  source: Buffer | undefined,
  simpleParser: typeof import("mailparser").simpleParser,
  requestedHeaders?: true | string[],
  includeAnalysisHeaders?: boolean,
): Promise<{
  text?: string;
  html?: string;
  attachments?: Array<{
    filename?: string;
    contentType: string;
    size: number;
    content: Buffer;
  }>;
  rawHeaders?: Record<string, string | string[]>;
  analysisHeaders?: Record<string, string | string[]>;
}> {
  if (!source) return {};
  // Throws on malformed MIME. Callers decide whether to swallow, route the
  // error through the route pipeline, or abort (see `onParseError` and #187).
  const parsed = await simpleParser(source);
  const content: {
    text?: string;
    html?: string;
    attachments?: Array<{
      filename?: string;
      contentType: string;
      size: number;
      content: Buffer;
    }>;
    rawHeaders?: Record<string, string | string[]>;
    analysisHeaders?: Record<string, string | string[]>;
  } = {};
  if (parsed.text) content.text = parsed.text;
  if (typeof parsed.html === "string") content.html = parsed.html;
  if (parsed.attachments && parsed.attachments.length > 0) {
    content.attachments = parsed.attachments.map((att) => {
      const a: {
        filename?: string;
        contentType: string;
        size: number;
        content: Buffer;
      } = {
        contentType: att.contentType,
        size: att.size,
        content: att.content,
      };
      if (att.filename) a.filename = att.filename;
      return a;
    });
  }
  if (requestedHeaders && parsed.headerLines) {
    const hdrs: Record<string, string | string[]> = {};
    const wanted =
      requestedHeaders === true
        ? null
        : new Set(requestedHeaders.map((h) => h.toLowerCase()));
    for (const entry of parsed.headerLines as Array<{
      key: string;
      line: string;
    }>) {
      if (wanted && !wanted.has(entry.key)) continue;
      // Extract value portion after "Header-Name: "
      const colonIdx = entry.line.indexOf(":");
      const value =
        colonIdx >= 0 ? entry.line.slice(colonIdx + 1).trim() : entry.line;
      // Accumulate multi-value headers (e.g. Received) as arrays
      const existing = hdrs[entry.key];
      if (existing === undefined) {
        hdrs[entry.key] = value;
      } else if (Array.isArray(existing)) {
        existing.push(value);
      } else {
        hdrs[entry.key] = [existing, value];
      }
    }
    if (Object.keys(hdrs).length > 0) content.rawHeaders = hdrs;
  }
  if (includeAnalysisHeaders && parsed.headerLines) {
    const analysis = extractAnalysisHeaders(
      parsed.headerLines as ReadonlyArray<{ key: string; line: string }>,
    );
    if (Object.keys(analysis).length > 0) content.analysisHeaders = analysis;
  }
  return content;
}

/**
 * Per-message parse error attached to a `MailMessage` when the source's
 * `onParseError` is `'fail'`. The mail source loop reads this and routes the
 * error through the route's `.error()` handler via the `parse` argument so
 * malformed MIME becomes a normal pipeline error instead of a silent
 * degraded delivery. See #187.
 *
 * @internal Module-level registry. Safe globally because each `MailMessage`
 * is constructed for one and only one fetch cycle, and entries are deleted
 * by the source loop as soon as they are consumed. WeakMap GC handles any
 * messages that go unread (e.g. after an abort mid-fetch).
 */
export const MAIL_PARSE_ERRORS = new WeakMap<MailMessage, Error>();

/**
 * Fetch messages from an open IMAP mailbox using the given client.
 * The client must already be connected and have a mailbox open.
 *
 * When search options contain array values (OR semantics within a field),
 * multiple IMAP searches are executed and results are deduped by UID.
 *
 * @param client - Connected ImapFlow client with open mailbox
 * @param options - Resolved IMAP options (for search criteria, limit, markSeen)
 * @param folder - The folder name (for setting on MailMessage)
 * @param logger - Optional logger for parse/verify diagnostics
 */
export async function fetchMessages(
  client: InstanceType<typeof import("imapflow").ImapFlow>,
  options: MailServerOptions,
  folder: string,
  logger?: MailLogger,
): Promise<MailMessage[]> {
  const criteriaSets = buildSearchCriteriaSets(options);
  const messages: MailMessage[] = [];
  const seenUids = new Set<number>();

  // Load the parser BEFORE the fetch try/catch: its catch wraps every error
  // in retryable RC5001, which would bury the RC5017 install hint and spin
  // reconnect loops on a missing optional peer.
  const { simpleParser } = await loadOptionalPeer(() => import("mailparser"), {
    consumer: "mail adapter",
    packageName: "mailparser",
  });

  // imapflow before 1.0.101 drops gmraw without X-GM-EXT-1 rather than
  // refusing it, which would leave a search on the other filters alone and
  // mark unrelated mail seen. Checked here so every imapflow refuses it, and
  // outside the try so it is not wrapped as a retryable RC5001.
  if (
    options.gmailSearch !== undefined &&
    !client.capabilities.has("X-GM-EXT-1")
  ) {
    throw rcError("RC5003", undefined, {
      message: "mail() gmailSearch needs a Gmail server",
      suggestion:
        "The server does not advertise X-GM-EXT-1; use header, subject or from filters instead",
    });
  }

  try {
    const fetchOptions = {
      envelope: true,
      uid: true,
      flags: true,
      source: true,
    };

    const verify = options.verify ?? "headers";

    for (const criteria of criteriaSets) {
      let searchQuery: Record<string, unknown> | string = criteria;
      if (Object.keys(criteria).length === 0) {
        searchQuery = "1:*";
      }

      for await (const msg of client.fetch(searchQuery, fetchOptions)) {
        // Dedupe across criteria sets
        if (seenUids.has(msg.uid)) continue;
        seenUids.add(msg.uid);

        let content:
          Awaited<ReturnType<typeof parseMessageContent>> | undefined;
        let parseError: Error | undefined;
        try {
          content = await parseMessageContent(
            msg.source,
            simpleParser,
            options.includeHeaders,
            verify !== "off",
          );
        } catch (err) {
          const wrapped = err instanceof Error ? err : new Error(String(err));
          // 'fail', 'abort', and 'drop' all capture the error so the per-
          // message lifecycle event fires from the synthetic parse step.
          // For 'abort' the source loop rethrows after the event fires so
          // the source still dies; for 'drop' the route emits
          // `route:exchange:dropped`; for 'fail' the route's `.error()` handler
          // catches it. See #187.
          parseError = wrapped;
          content = {};
        }

        const mailMessage = toMailMessage(
          {
            uid: msg.uid,
            flags: msg.flags ?? [],
            envelope: msg.envelope ?? {},
          },
          folder,
          content,
        );

        if (parseError) {
          MAIL_PARSE_ERRORS.set(mailMessage, parseError);
        }

        if (verify !== "off") {
          const analysisHeaders = content.analysisHeaders;
          // Only populate `sender` when we have headers to analyse. An empty
          // map means the source buffer was missing or unparseable; stamping
          // a degenerate `sender` with empty address would be worse than
          // omitting it, since consumers cannot distinguish "analysis ran"
          // from "analysis found nothing".
          if (analysisHeaders && Object.keys(analysisHeaders).length > 0) {
            const analysis = analyzeSender(analysisHeaders, options.trusted);
            let sender: MailSender = analysis.sender;
            if (verify === "strict") {
              try {
                const { verifyStrict } = await import("./strict-verify.ts");
                sender = await verifyStrict(
                  msg.source,
                  sender,
                  analysis.evidence,
                );
              } catch (error) {
                // Do not let a single verification failure (transient DNS,
                // malformed signature, missing mailauth install surfacing
                // mid-fetch) tear down the whole poll cycle. Degrade trust
                // and continue.
                sender = {
                  ...sender,
                  trust: "failed",
                  reason: "strict-verify-error",
                };
                logger?.warn(
                  {
                    err:
                      error instanceof Error ? error : new Error(String(error)),
                    uid: msg.uid,
                    folder,
                  },
                  "mail adapter strict verify failed; continuing with header-only verdict",
                );
              }
            }
            mailMessage.sender = sender;
            // Observability: one structured log line per message describing the
            // verdict. Debug for verified/unverified (can be noisy), warn for
            // failed so security graphs can scrape "DMARC failures per hour"
            // without needing a bespoke event type.
            const verdictLog = {
              uid: msg.uid,
              folder,
              mode: verify,
              forwardType: sender.forwardType,
              trust: sender.trust,
              reason: sender.reason,
              authentication: sender.authentication,
            };
            if (sender.trust === "failed") {
              logger?.warn(verdictLog, "mail adapter verify: trust failed");
            } else {
              logger?.debug(verdictLog, "mail adapter verify: completed");
            }
          }
        }

        messages.push(mailMessage);

        if (options.limit && messages.length >= options.limit) {
          break;
        }
      }

      // Stop searching further criteria sets if limit reached
      if (options.limit && messages.length >= options.limit) {
        break;
      }
    }
  } catch (error) {
    throw rcError("RC5001", error instanceof Error ? error : undefined, {
      message: `Failed to fetch messages from IMAP: ${error instanceof Error ? error.message : String(error)}`,
    });
  }

  return messages;
}

/**
 * Mark one or more messages as \Seen on an open IMAP mailbox.
 *
 * Never throws: flagging failure degrades correctness (a message may be
 * redelivered) but must not tear down the fetch cycle or source subscription.
 * Callers that care about the failure should pass a logger.
 *
 * @param client - Connected ImapFlow client with the target mailbox open
 * @param uids - UIDs to flag. May be a single uid or an array. Empty arrays are a no-op.
 * @param logger - Optional logger for flagging diagnostics
 */
export async function markMessagesSeen(
  client: InstanceType<typeof import("imapflow").ImapFlow>,
  uids: number | number[],
  logger?: MailLogger,
): Promise<void> {
  const list = Array.isArray(uids) ? uids : [uids];
  if (list.length === 0) return;
  try {
    await client.messageFlagsAdd(list.join(","), ["\\Seen"], {
      uid: true,
    });
  } catch (error) {
    logger?.warn(
      {
        err: error instanceof Error ? error : new Error(String(error)),
        uids: list,
      },
      "mail adapter failed to mark messages as seen",
    );
  }
}
