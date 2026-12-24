/**
 * Sender analysis for received mail messages.
 *
 * Derives the "effective sender" by unwinding mailing-list and auto-forward
 * rewrites using already-present headers (`List-Id`, `X-Original-From`,
 * `Authentication-Results`, `ARC-*`). No network, no crypto. For cryptographic
 * verification see `strict-verify.ts`.
 */

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * How a message reached the recipient.
 */
export type ForwardType = "direct" | "auto-forward" | "mailing-list";

/**
 * Trust state of the effective sender.
 */
export type TrustLevel = "verified" | "unverified" | "failed";

/**
 * Parsed email address.
 */
export interface EmailAddress {
  address: string;
  name?: string;
  domain: string;
}

/**
 * One hop in a forward chain.
 */
export interface ForwardHop {
  via: EmailAddress;
  type: "auto-forward" | "mailing-list";
  arcInstance?: number;
}

/**
 * Effective sender plus the evidence used to resolve it.
 */
export interface MailSender extends EmailAddress {
  /** How the message reached us. */
  forwardType: ForwardType;
  /** Chain of forwarders, nearest hop first. Empty for direct mail. */
  forwardChain: ForwardHop[];
  /** Trust state of this sender. */
  trust: TrustLevel;
  /** Machine-readable reason, e.g. "list-forward-arc-verified". */
  reason: string;
  /** Authentication verdicts from the receiving server's Authentication-Results. */
  authentication: {
    dkim: "pass" | "fail" | "neutral" | "none";
    spf: "pass" | "fail" | "neutral" | "none";
    dmarc: "pass" | "fail" | "neutral" | "none";
    arc: "pass" | "fail" | "none";
  };
  /** Literal `From:` header, only set when it differs from the effective sender. */
  headerFrom?: EmailAddress;
}

/**
 * The servers whose statements about a message are believed.
 *
 * A header is worth as much as the server that wrote it. These names say which
 * ones to act on.
 */
export interface MailTrusted {
  /**
   * Names your receiving mail server signs its `Authentication-Results` with,
   * the first word of that header (`mx.google.com`). Results under any other
   * name are ignored. With none named, a header can fail a message and never
   * verify one, since nothing says who wrote it. List only a server that
   * removes incoming headers carrying its own name (RFC 8601 section 5), as
   * mail providers do.
   */
  servers?: readonly string[];
  /**
   * ARC signing domains (the `d=` of `ARC-Seal`) whose account of the original
   * sender is believed on forwarded mail, matched exactly (`google.com`).
   * A forwarded message is verified only when every signer in its chain is
   * listed, so include your own provider's when it seals what it receives.
   */
  forwarders?: readonly string[];
}

// ---------------------------------------------------------------------------
// Header allowlist used for analysis
// ---------------------------------------------------------------------------

/**
 * Lowercased header names relevant to sender analysis. Always extracted from
 * a parsed message even when the caller has not requested `includeHeaders`.
 */
export const ANALYSIS_HEADER_NAMES = [
  "from",
  "sender",
  "reply-to",
  "x-original-from",
  "x-original-sender",
  "list-id",
  "list-post",
  "list-unsubscribe",
  "precedence",
  "authentication-results",
  "arc-authentication-results",
  "arc-message-signature",
  "arc-seal",
  "received",
] as const;

const AUTH_RESULTS = "authentication-results";

/**
 * Extract the auth-relevant headers from a mailparser `headerLines` array.
 * Keys are lowercased. Multi-value headers become arrays.
 *
 * Mail software disagrees on malformed lines, so each is read the way that
 * leads to less trust. `Authentication-Results` counts only under exactly that
 * name and stands as its server wrote it. An ARC header with blanks around its
 * name becomes an empty value, which spoils the chain. Any other header counts
 * under such a name too. A line without a colon below a header becomes one more
 * value of it, which every rule about a single value then refuses.
 */
export function extractAnalysisHeaders(
  headerLines: ReadonlyArray<{ key: string; line: string }> | undefined,
): Record<string, string | string[]> {
  if (!headerLines) return {};
  const wanted = new Set<string>(ANALYSIS_HEADER_NAMES);
  const values = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const { line } of headerLines) {
    const colon = line.indexOf(":");
    const name = line.slice(0, Math.max(colon, 0)).toLowerCase();
    const key = name.trim();
    if (!wanted.has(key) || (key === AUTH_RESULTS && name !== key)) {
      const newline = line.indexOf("\n");
      const hasName = colon >= 0 && (newline < 0 || newline > colon);
      if (hasName) current = undefined;
      else if (current !== values.get(AUTH_RESULTS)) current?.push(line);
      continue;
    }
    const value = line.slice(colon + 1);
    current = values.get(key) ?? [];
    if (key === AUTH_RESULTS) current.push(value);
    else
      current.push(name !== key && key.startsWith("arc-") ? "" : value.trim());
    values.set(key, current);
  }
  return Object.fromEntries(
    [...values].map(([key, all]) => [key, all.length > 1 ? all : all[0]!]),
  );
}

// ---------------------------------------------------------------------------
// Address parsing
// ---------------------------------------------------------------------------

/** Read an `addr-spec`, or null when the text is not exactly one address. */
function parseAddrSpec(raw: string): Omit<EmailAddress, "name"> | null {
  const addr = raw.trim();
  const at = addr.lastIndexOf("@");
  if (at <= 0 || at === addr.length - 1) return null;
  const local = addr.slice(0, at);
  const domain = addr.slice(at + 1);
  if (/[\s<>()[\]\\,;:@"]/.test(domain)) return null;
  const quoted = /^"(?:[^"\\]|\\.)+"$/s.test(local);
  if (!quoted && /[\s<>()[\]\\,;:@"]/.test(local)) return null;
  return { address: addr.toLowerCase(), domain: domain.toLowerCase() };
}

/**
 * Read every mailbox in an address header (RFC 5322 section 3.4), in one pass
 * over the value. Quoted strings and comments are honoured, so an address
 * inside a display name is never taken for the mailbox. A comma after text
 * without an `@` is kept as part of the name, since `Doe, John <j@x.y>` is
 * common in the wild.
 *
 * `malformed` says that some of the text is not a mailbox, or that an unquoted
 * name holds another address. When a quote or
 * comment never closes, the text after the last `<` is the best guess.
 */
function parseMailboxes(value: string): {
  mailboxes: EmailAddress[];
  malformed: boolean;
} {
  const found: EmailAddress[] = [];
  let raw = "";
  let name = "";
  let angle: string | undefined;
  let sawAt = false;
  let inAngle = false;
  let inQuote = false;
  let comment = 0;
  let malformed = false;

  const flush = (): void => {
    const spec = parseAddrSpec(angle ?? raw);
    if (!spec && (angle !== undefined || raw.trim())) malformed = true;
    if (spec) {
      const label = angle === undefined ? "" : name.replace(/\s+/g, " ").trim();
      if (
        angle !== undefined &&
        sawAt &&
        label.toLowerCase() !== spec.address
      ) {
        malformed = true;
      }
      found.push(label ? { ...spec, name: label } : spec);
    }
    raw = "";
    name = "";
    angle = undefined;
    sawAt = false;
  };

  for (let i = 0; i < value.length; i++) {
    let char = value[i]!;
    const escaped = char === "\\" && (inQuote || comment > 0);
    if (escaped) char = value[++i] ?? "";

    if (comment > 0) {
      if (!escaped && char === "(") comment++;
      else if (!escaped && char === ")") comment--;
      continue;
    }
    if (!escaped && char === '"') {
      inQuote = !inQuote;
      if (inAngle) angle += char;
      else raw += char;
      continue;
    }
    if (!inQuote) {
      if (char === "(") {
        comment = 1;
        continue;
      }
      if (inAngle && char === ">") {
        inAngle = false;
        continue;
      }
      if (!inAngle && char === "<") {
        if (angle !== undefined) flush();
        inAngle = true;
        angle = "";
        continue;
      }
      if (!inAngle && char === "," && (angle !== undefined || sawAt)) {
        flush();
        continue;
      }
    }
    if (inAngle) {
      angle += char;
    } else if (angle !== undefined) {
      if (!/\s/.test(char)) malformed = true;
    } else {
      if (char === "@" && !inQuote) sawAt = true;
      raw += char;
      name += char;
    }
  }
  if (inQuote || comment > 0) {
    const guess = value.slice(value.lastIndexOf("<") + 1);
    const spec = parseAddrSpec(guess.slice(0, guess.lastIndexOf(">")));
    return { mailboxes: spec ? [spec] : [], malformed: true };
  }
  flush();
  return { mailboxes: found, malformed: malformed || inAngle };
}

/**
 * Parse an address header value like `"Team Flextender" <x@y.nl>` or `x@y.nl`.
 * Returns the first mailbox, or null when there is none.
 */
export function parseAddress(value: string | undefined): EmailAddress | null {
  if (!value) return null;
  return parseMailboxes(value).mailboxes[0] ?? null;
}

/** Pick the first value of a possibly-multi-value header. */
function firstHeader(
  headers: Record<string, string | string[]>,
  key: string,
): string | undefined {
  const v = headers[key];
  if (Array.isArray(v)) return v[0];
  return v;
}

/** All values of a possibly-multi-value header. */
function allHeaders(
  headers: Record<string, string | string[]>,
  key: string,
): string[] {
  const v = headers[key];
  if (v === undefined) return [];
  return Array.isArray(v) ? v : [v];
}

// ---------------------------------------------------------------------------
// Authentication-Results parsing
// ---------------------------------------------------------------------------

type AuthVerdict = "pass" | "fail" | "neutral" | "none";

interface ParsedAuthResults {
  /** Name of the server that wrote the header (RFC 8601 `authserv-id`), if given. */
  server?: string;
  dkim: AuthVerdict;
  spf: AuthVerdict;
  dmarc: AuthVerdict;
  arc: AuthVerdict;
  /** header.from reported by dmarc, if present. */
  dmarcHeaderFrom?: string;
  /** header.i (or header.d) reported by the strongest dkim result. */
  dkimDomain?: string;
}

/**
 * Split a structured header value into its `;`-separated parts, each a list of
 * words with `=` as a word of its own. Comments are dropped, and a `;`, `=` or
 * space inside a quoted string is ordinary text.
 */
function splitParts(value: string): string[][] {
  const parts: string[][] = [];
  let words: string[] = [];
  let word = "";
  let inQuote = false;
  let comment = 0;

  const endWord = (): void => {
    if (word) words.push(word);
    word = "";
  };

  for (let i = 0; i < value.length; i++) {
    let char = value[i]!;
    const escaped = char === "\\" && (inQuote || comment > 0);
    if (escaped) char = value[++i] ?? "";

    if (comment > 0) {
      if (!escaped && char === "(") comment++;
      else if (!escaped && char === ")") comment--;
    } else if (!escaped && char === '"') {
      inQuote = !inQuote;
    } else if (inQuote) {
      word += char;
    } else if (char === "(") {
      endWord();
      comment = 1;
    } else if (char === ";") {
      endWord();
      parts.push(words);
      words = [];
    } else if (char === "=" && words.at(-1) !== "=") {
      endWord();
      words.push("=");
    } else if (/[ \t\r\n]/.test(char)) {
      endWord();
    } else {
      word += char;
    }
  }
  endWord();
  parts.push(words);
  return parts.filter((part) => part.length > 0);
}

/** The `name=value` pairs of one part, names lowercased, first value kept. */
function pairsOf(words: string[]): Map<string, string> {
  const pairs = new Map<string, string>();
  for (let i = 1; i < words.length - 1; i++) {
    if (words[i] !== "=") continue;
    const name = words[i - 1]!.toLowerCase();
    if (!pairs.has(name)) pairs.set(name, words[i + 1]!);
  }
  return pairs;
}

/**
 * The server name at the start of an `Authentication-Results`: a plain word,
 * then at most a version and comments. Any other spelling names no server,
 * since the server itself would not recognise it as its own.
 */
const AUTHSERV_ID =
  /^[ \t\r\n]*((?:(?![;()"=])[!-~])+)(?:[ \t\r\n]*\([^()]*\))?(?:[ \t\r\n]+\d+)?(?:[ \t\r\n]*\([^()]*\))?[ \t\r\n]*(?:;|$)/;

function authServer(value: string): string | undefined {
  return AUTHSERV_ID.exec(value)?.[1]?.toLowerCase();
}

function domainPart(value: string): string {
  return value.slice(value.lastIndexOf("@") + 1).toLowerCase();
}

/**
 * Read the verdicts, topmost first. The first `dmarc` and the first `arc`
 * decide whatever they say, since trust rests on them. A message can carry
 * several DKIM or SPF results, so there the first real verdict is kept.
 */
function readAuthResults(parts: string[][]): ParsedAuthResults {
  const out: ParsedAuthResults = {
    dkim: "none",
    spf: "none",
    dmarc: "none",
    arc: "none",
  };
  const decided = new Set<string>();
  for (const words of parts) {
    if (words[1] !== "=") continue;
    const method = words[0]!.toLowerCase().split("/")[0];
    if (
      method !== "dkim" &&
      method !== "spf" &&
      method !== "dmarc" &&
      method !== "arc"
    ) {
      continue;
    }
    const verdict = words[2]?.toLowerCase();
    const pairs = pairsOf(words.slice(3));
    if (out[method] === "none" && !decided.has(method)) {
      out[method] =
        verdict === "pass" || verdict === "fail" || verdict === "neutral"
          ? verdict
          : "none";
      if (method === "dmarc" || method === "arc") decided.add(method);
      const from = pairs.get("header.from");
      if (method === "dmarc" && from) out.dmarcHeaderFrom = domainPart(from);
    }
    if (method === "dkim" && !out.dkimDomain) {
      const signer = pairs.get("header.i") ?? pairs.get("header.d");
      if (signer) out.dkimDomain = signer.replace(/^@/, "").toLowerCase();
    }
  }
  return out;
}

/**
 * Parse an `Authentication-Results` style header value.
 *
 * Format (RFC 8601): `authserv-id; method=result (comment) property=value; ...`
 * We pluck out the server name, the method verdicts and a couple of properties
 * we care about.
 */
export function parseAuthResults(value: string | undefined): ParsedAuthResults {
  const out = readAuthResults(splitParts(value ?? ""));
  const server = authServer(value ?? "");
  if (server) out.server = server;
  return out;
}

// ---------------------------------------------------------------------------
// ARC parsing
// ---------------------------------------------------------------------------

/** RFC 8617 section 4.2.1: a chain holds at most 50 sets. */
const MAX_ARC_INSTANCE = 50;

interface ArcSet {
  /** The signer's domain, from the ARC-Seal `d=`. */
  sealer?: string;
  /** What that signer reported seeing, from its ARC-Authentication-Results. */
  results?: ParsedAuthResults;
}

interface ArcChain {
  /** ARC sets by instance, lowest first. */
  sets: Map<number, ArcSet>;
  /** The newest seal's `cv=`: a claim by whoever wrote the seal, not a verdict. */
  claimed: "pass" | "fail" | "none";
  /** Whether every instance from 1 up has one seal and one set of results. */
  wellFormed: boolean;
}

function arcInstance(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d{1,2}$/.test(value)) return undefined;
  const instance = Number(value);
  return instance >= 1 && instance <= MAX_ARC_INSTANCE ? instance : undefined;
}

function parseArcChain(headers: Record<string, string | string[]>): ArcChain {
  const sets = new Map<number, ArcSet>();
  let claimed: ArcChain["claimed"] = "none";
  let newest = 0;
  let wellFormed = true;

  const setOf = (instance: number): ArcSet => {
    const existing = sets.get(instance);
    if (existing) return existing;
    const created: ArcSet = {};
    sets.set(instance, created);
    return created;
  };

  for (const value of allHeaders(headers, "arc-seal")) {
    // A DKIM tag list has no quotes or comments, unlike the other headers here.
    // Readers differ on text outside its grammar, so a seal with any is refused.
    if (/[^\t\r\n\x20-\x7e]/.test(value)) wellFormed = false;
    const tags = new Map<string, string>();
    for (const part of value.split(";")) {
      if (!part.trim()) continue;
      const equals = part.indexOf("=");
      const name = part.slice(0, Math.max(equals, 0)).trim().toLowerCase();
      if (!/^[a-z][a-z0-9_]*$/.test(name) || tags.has(name)) wellFormed = false;
      else
        tags.set(
          name,
          part
            .slice(equals + 1)
            .trim()
            .toLowerCase(),
        );
    }
    const instance = arcInstance(tags.get("i"));
    const sealer = tags.get("d");
    if (instance === undefined || !sealer) {
      wellFormed = false;
      continue;
    }
    const set = setOf(instance);
    if (set.sealer !== undefined) wellFormed = false;
    else set.sealer = sealer;
    if (instance > newest) {
      newest = instance;
      const cv = tags.get("cv");
      claimed = cv === "pass" || cv === "fail" ? cv : "none";
    }
  }

  for (const value of allHeaders(headers, "arc-authentication-results")) {
    const [head, ...rest] = splitParts(value);
    const instance =
      head?.[0]?.toLowerCase() === "i" && head[1] === "="
        ? arcInstance(head[2])
        : undefined;
    if (instance === undefined) {
      wellFormed = false;
      continue;
    }
    const set = setOf(instance);
    if (set.results !== undefined) wellFormed = false;
    else set.results = readAuthResults(rest);
  }

  const ordered = new Map([...sets].sort(([a], [b]) => a - b));
  let expected = 1;
  for (const [instance, set] of ordered) {
    if (instance !== expected++ || !set.sealer || !set.results) {
      wellFormed = false;
    }
  }
  return { sets: ordered, claimed, wellFormed };
}

/**
 * Build a placeholder {@link EmailAddress} when only the sending domain is
 * known (e.g. from ARC `d=` or DMARC `header.from=<domain>`). The synthesised
 * local part is a stable marker so equality checks against real addresses
 * never collide.
 */
function addressFromDomain(domain: string, marker: string): EmailAddress {
  return { address: `${marker}@${domain}`, domain };
}

// ---------------------------------------------------------------------------
// Trust
// ---------------------------------------------------------------------------

/** What the headers say about a {@link MailSender} beside its own fields. */
export interface SenderEvidence {
  /** The effective sender is the message's one and only `From:` address. */
  isAuthor: boolean;
  /** The message names more than one author, so no verdict fits one address. */
  ambiguousAuthor: boolean;
  /**
   * The first ARC signer reports that the effective sender's domain passed
   * DMARC. Worth something only when every signer is a trusted forwarder.
   */
  attested: boolean;
  /** The trusted forwarders, lowercased. */
  forwarders: ReadonlySet<string>;
}

/** Whether a DMARC result for `checked` covers `domain`. */
function covers(checked: string | undefined, domain: string): boolean {
  if (!checked || !domain) return false;
  return domain === checked || domain.endsWith(`.${checked}`);
}

/**
 * Decide the trust state from the evidence and a set of verdicts. Both
 * verification modes decide here; they differ in where the verdicts come from.
 *
 * @param sender - The effective sender
 * @param evidence - What the headers say about that sender
 * @param verdicts - DMARC and ARC results, `arc` being "pass" only when a
 *   party the operator trusts validated the chain, and `signers` the domains
 *   that signed it
 * @returns The trust state and the outcome part of the reason
 */
export function judgeTrust(
  sender: Pick<MailSender, "forwardType" | "domain">,
  evidence: SenderEvidence,
  verdicts: {
    dmarc: AuthVerdict;
    dmarcHeaderFrom: string | undefined;
    arc: "pass" | "fail" | "none";
    signers: ReadonlyArray<string | undefined>;
  },
): {
  trust: TrustLevel;
  outcome:
    | "ambiguous-author"
    | "arc-fail"
    | "arc-verified"
    | "dmarc-fail"
    | "dmarc-aligned"
    | "unverified";
} {
  const { dmarc, dmarcHeaderFrom, arc, signers } = verdicts;
  const vouched =
    evidence.attested &&
    signers.length > 0 &&
    signers.every((d) => d !== undefined && evidence.forwarders.has(d));
  const forwarded = sender.forwardType !== "direct";
  if (forwarded && arc === "fail") {
    return { trust: "failed", outcome: "arc-fail" };
  }
  if (evidence.ambiguousAuthor) {
    return {
      trust: dmarc === "fail" ? "failed" : "unverified",
      outcome: "ambiguous-author",
    };
  }
  if (forwarded && arc === "pass" && vouched) {
    return { trust: "verified", outcome: "arc-verified" };
  }
  if (dmarc === "fail") return { trust: "failed", outcome: "dmarc-fail" };
  if (
    dmarc === "pass" &&
    evidence.isAuthor &&
    covers(dmarcHeaderFrom, sender.domain)
  ) {
    return { trust: "verified", outcome: "dmarc-aligned" };
  }
  return { trust: "unverified", outcome: "unverified" };
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * Derive a {@link MailSender} from the auth-relevant headers of a received
 * message. Pure function, no I/O.
 *
 * Only an `Authentication-Results` header under a name in `trusted.servers`
 * can verify a message. With `servers` left out, the topmost one is still
 * read, and can only fail it; an empty list reads none. ARC headers verify a
 * forwarded message only together with {@link MailTrusted.forwarders}.
 *
 * @param headers - Lowercased header map, as returned by {@link extractAnalysisHeaders}.
 * @param trusted - The servers whose statements about a message are believed.
 */
export function analyzeHeaders(
  headers: Record<string, string | string[]>,
  trusted?: MailTrusted,
): MailSender {
  return analyzeSender(headers, trusted).sender;
}

/** {@link analyzeHeaders}, with the evidence strict verification judges again. */
export function analyzeSender(
  headers: Record<string, string | string[]>,
  trusted?: MailTrusted,
): { sender: MailSender; evidence: SenderEvidence } {
  const names = (list: readonly string[] | undefined): Set<string> =>
    new Set(list?.map((name) => name.trim().toLowerCase()).filter(Boolean));
  const servers = trusted?.servers && names(trusted.servers);
  const forwarders = names(trusted?.forwarders);

  const fromHeaders = allHeaders(headers, "from");
  const froms = fromHeaders.map(parseMailboxes);
  const authors = froms.flatMap((from) => from.mailboxes);
  const headerFrom = authors[0] ?? null;
  const listId = firstHeader(headers, "list-id");
  const precedence = firstHeader(headers, "precedence");
  const sender = parseAddress(firstHeader(headers, "sender"));
  const xOriginalFrom = parseAddress(firstHeader(headers, "x-original-from"));
  const xOriginalSender = parseAddress(
    firstHeader(headers, "x-original-sender"),
  );

  const reported = allHeaders(headers, AUTH_RESULTS);
  const authResults = servers
    ? readAuthResults(
        // Some servers write one header per method, so theirs are read as one.
        reported
          .filter((value) => servers.has(authServer(value) ?? ""))
          .flatMap(splitParts),
      )
    : parseAuthResults(reported[0]);
  const chain = parseArcChain(headers);
  // A seal's own `cv=` is believed only when it admits a broken chain.
  const arc: "pass" | "fail" | "none" =
    authResults.arc === "fail" || chain.claimed === "fail"
      ? "fail"
      : authResults.arc === "pass"
        ? "pass"
        : "none";

  const isList =
    listId !== undefined ||
    /^\s*(list|bulk)\b/i.test(precedence ?? "") ||
    (sender !== null &&
      headerFrom !== null &&
      sender.domain !== headerFrom.domain);
  // The delivering MX adds a single first-hop ARC set (i=1, cv=none) to direct
  // mail (Gmail/Workspace seals everything it accepts), so the presence of ARC
  // headers is not by itself evidence of forwarding. Real forwarding shows
  // either a chain sealed as validated (cv=pass/fail) or more than one instance.
  const hasArc =
    chain.claimed !== "none" || [...chain.sets.keys()].some((i) => i >= 2);

  let forwardType: ForwardType = "direct";
  let effective: EmailAddress | null = headerFrom;
  const forwardChain: ForwardHop[] = [];

  if (isList) {
    forwardType = "mailing-list";
    // Prefer explicit X-Original-From (Google Groups), then X-Original-Sender,
    // then the domain the earliest ARC instance reports (synthesised because
    // `header.from=` is domain-only), else Sender.
    const arcFirst = [...chain.sets].find(([, set]) => set.results);
    const arcFromDomain = arcFirst?.[1].results?.dmarcHeaderFrom;
    const arcFrom: EmailAddress | null =
      arcFromDomain && (!headerFrom || headerFrom.domain !== arcFromDomain)
        ? addressFromDomain(arcFromDomain, "unknown")
        : null;
    effective =
      xOriginalFrom ?? xOriginalSender ?? arcFrom ?? sender ?? headerFrom;
    const via = headerFrom ?? sender;
    if (via) {
      const hop: ForwardHop = { via, type: "mailing-list" };
      if (arcFirst) hop.arcInstance = arcFirst[0];
      forwardChain.push(hop);
    }
  } else if (hasArc) {
    forwardType = "auto-forward";
    // One hop per ARC instance, nearest (highest i=) first. Prefer the ARC
    // signer domain from ARC-Seal `d=`; fall back to the instance's
    // authentication-results header.from domain.
    for (const [instance, set] of [...chain.sets].reverse()) {
      const arcDomain = set.sealer ?? set.results?.dmarcHeaderFrom;
      forwardChain.push({
        via: arcDomain
          ? addressFromDomain(arcDomain, "arc")
          : { address: "", domain: "" },
        type: "auto-forward",
        arcInstance: instance,
      });
    }
  }

  const resolvedAddress: EmailAddress = effective ??
    sender ?? { address: "", domain: "" };

  const isAuthor =
    headerFrom !== null && headerFrom.address === resolvedAddress.address;
  const original = chain.sets.get(1)?.results;
  const evidence: SenderEvidence = {
    isAuthor,
    ambiguousAuthor:
      fromHeaders.length > 1 ||
      authors.length > 1 ||
      froms.some((from) => from.malformed),
    attested:
      chain.wellFormed &&
      original?.dmarc === "pass" &&
      covers(original.dmarcHeaderFrom, resolvedAddress.domain) &&
      // DMARC passed for the `From:` the signer saw. While `From:` is still in
      // that domain it was not rewritten, so it names the sender and no other
      // header does.
      (isAuthor ||
        (!covers(original.dmarcHeaderFrom, headerFrom?.domain ?? "") &&
          allHeaders(headers, "x-original-from").length <= 1 &&
          allHeaders(headers, "x-original-sender").length <= 1)),
    forwarders,
  };

  const judged = judgeTrust(
    { forwardType, domain: resolvedAddress.domain },
    evidence,
    {
      dmarc: authResults.dmarc,
      dmarcHeaderFrom: authResults.dmarcHeaderFrom,
      // An ARC verdict needs a named server; see MailTrusted.servers.
      arc: arc === "pass" && !servers ? "none" : arc,
      signers: [...chain.sets.values()].map((set) => set.sealer),
    },
  );
  // A pass is worth nothing until the server that reports it is named.
  const { trust, outcome } =
    judged.trust === "verified" && !servers
      ? ({ trust: "unverified", outcome: "no-trusted-server" } as const)
      : judged;
  const prefix =
    forwardType === "mailing-list"
      ? "list-forward"
      : forwardType === "auto-forward"
        ? "auto-forward"
        : "direct";

  const result: MailSender = {
    address: resolvedAddress.address,
    domain: resolvedAddress.domain,
    forwardType,
    forwardChain,
    trust,
    reason:
      outcome === "unverified" && forwardType !== "direct" && hasArc
        ? `${prefix}-arc-unverified`
        : `${prefix}-${outcome}`,
    authentication: {
      dkim: authResults.dkim,
      spf: authResults.spf,
      dmarc: authResults.dmarc,
      arc,
    },
  };
  if (resolvedAddress.name) result.name = resolvedAddress.name;
  if (headerFrom && headerFrom.address !== resolvedAddress.address) {
    result.headerFrom = headerFrom;
  }
  return { sender: result, evidence };
}
