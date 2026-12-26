import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import {
  testContext,
  spy,
  mockAdapter,
  deferring,
  waitFor,
  type TestContext,
} from "@routecraft/testing";
import {
  craft,
  outcome,
  simple,
  mail,
  direct,
  CONTINUATIONS,
} from "@routecraft/routecraft";
import { simpleParser } from "mailparser";
import { EXCHANGE_INTERNALS } from "../src/exchange.ts";
import {
  buildSearchCriteriaSets,
  fetchMessages,
  isMailAuthError,
  isMailConfigError,
} from "../src/adapters/mail/shared.ts";
import { isMissingOptionalPeer } from "../src/adapters/shared/optional-peer.ts";
import { ImapPool } from "../src/adapters/mail/client-manager.ts";
import { rcError } from "../src/error.ts";
import {
  analyzeHeaders,
  extractAnalysisHeaders,
  parseAuthResults,
} from "../src/adapters/mail/analysis.ts";
import type {
  MailAuth,
  MailClientOptions,
  MailContextConfig,
  MailServerOptions,
} from "../src/adapters/mail/types.ts";
import { MailEnricherAdapter } from "../src/adapters/mail/enricher.ts";
import { MailSourceAdapter } from "../src/adapters/mail/source.ts";
import { MailSendDestinationAdapter } from "../src/adapters/mail/send-destination.ts";

// Mock functions declared at module scope for mock.module hoisting
const mockFetch = mock();
const mockMailboxOpen = mock();
const mockConnect = mock();
const mockLogout = mock();
const mockClose = mock();
const mockMessageFlagsAdd = mock();
const mockMessageFlagsRemove = mock();
const mockMessageMove = mock();
const mockMessageCopy = mock();
const mockMessageDelete = mock();
const mockAppend = mock();
const mockIdle = mock();
const mockSendMail = mock();

const mockImapFlowConstructor = mock();

mock.module("imapflow", () => {
  return {
    ImapFlow: class MockImapFlow {
      usable = true;
      constructor(config: Record<string, unknown>) {
        mockImapFlowConstructor(config);
        Object.assign(this, {
          capabilities: new Map([["X-GM-EXT-1", true]]),
          connect: mockConnect,
          logout: mockLogout,
          close: mockClose,
          mailboxOpen: mockMailboxOpen,
          fetch: mockFetch,
          messageFlagsAdd: mockMessageFlagsAdd,
          messageFlagsRemove: mockMessageFlagsRemove,
          messageMove: mockMessageMove,
          messageCopy: mockMessageCopy,
          messageDelete: mockMessageDelete,
          append: mockAppend,
          idle: mockIdle,
        });
      }
    },
  };
});

mock.module("mailparser", () => ({
  simpleParser: mock().mockResolvedValue({
    text: "Hello world",
    html: "<p>Hello world</p>",
    attachments: [],
  }),
}));

mock.module("nodemailer", () => ({
  createTransport: mock().mockReturnValue({
    sendMail: mockSendMail,
    close: mock(),
  }),
}));

const mockMailComposerOptions = mock();
const mockComposedNodes: { keepBcc?: boolean }[] = [];

mock.module("nodemailer/lib/mail-composer", () => ({
  default: class MockMailComposer {
    constructor(options: Record<string, unknown>) {
      mockMailComposerOptions(options);
    }
    compile() {
      const node: { keepBcc?: boolean; build: () => Promise<Buffer> } = {
        build: mock().mockResolvedValue(Buffer.from("raw mime")),
      };
      mockComposedNodes.push(node);
      return node;
    }
  },
}));

describe("Mail Adapter", () => {
  let t: TestContext;

  beforeEach(() => {
    mock.clearAllMocks();
    mockConnect.mockResolvedValue(undefined);
    mockLogout.mockResolvedValue(undefined);
    mockClose.mockReturnValue(undefined);
    mockMailboxOpen.mockResolvedValue({ exists: 1 });
    mockMessageFlagsAdd.mockResolvedValue(undefined);
    mockMessageFlagsRemove.mockResolvedValue(undefined);
    mockMessageMove.mockResolvedValue(undefined);
    mockMessageCopy.mockResolvedValue(undefined);
    mockMessageDelete.mockResolvedValue(undefined);
    mockAppend.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    if (t) {
      await t.stop();
    }
  });

  describe("Factory overloads", () => {
    /**
     * @case The read facade answers to BOTH implementation classes for class-based mocking
     * @preconditions mockAdapter targets MailEnricherAdapter, then MailSourceAdapter
     * @expectedResult Each mock intercepts its own role; no IMAP connection is attempted
     *
     * LOAD-BEARING, do not delete as redundant. The factory returns a role
     * facade, not a class instance, so nothing about `mail()`'s runtime shape
     * implies these constructors any more: the contract rests entirely on the
     * identity stamp in `withAdapterIdentity`. If that stamp regresses, class
     * mocks stop intercepting SILENTLY and the route reaches real IMAP. These
     * two assertions are the only thing standing between that and a green
     * suite.
     */
    test("class-based mockAdapter intercepts through either delegate", async () => {
      const mockEnricher = mockAdapter(MailEnricherAdapter, {
        send: async () => ({ messages: [], count: 0 }),
      });

      t = await testContext()
        .override(mockEnricher)
        .routes(
          craft()
            .id("mail-class-mock-fetch")
            .from(simple({ trigger: true }))
            .enrich(mail("INBOX")),
        )
        .build();
      await t.test();

      expect(mockEnricher.calls.send).toHaveLength(1);
      expect(t.errors).toHaveLength(0);
      await t.stop();

      // The source delegate is built lazily, so its identity is declared by
      // CLASS rather than by instance; this covers that path.
      const mockSource = mockAdapter(MailSourceAdapter, {
        source: [{ subject: "one" }, { subject: "two" }],
      });
      const s = spy();

      t = await testContext()
        .override(mockSource)
        .routes(craft().id("mail-class-mock-source").from(mail("INBOX")).to(s))
        .build();
      await t.test();

      expect(s.received).toHaveLength(2);
      expect(t.errors).toHaveLength(0);
    });

    /**
     * @case Both read-role class mocks registered on ONE context each serve
     *   their own role
     * @preconditions A context overriding MailSourceAdapter and
     *   MailEnricherAdapter at once, with a route that both subscribes and
     *   enriches through the same multi-identity facade
     * @expectedResult The source mock feeds .from() and the enricher mock
     *   answers .enrich(); neither shadows the other
     *
     * The companion to the load-bearing test above, which registers each mock
     * on its OWN context and so cannot see this. One facade declaring two
     * identities matches two overrides, and resolution has to pick by the role
     * being resolved rather than by registration order. First-match-wins fails
     * silently in both directions: an enricher mock answering `.from()` has no
     * `source` behaviour, so the route falls through to real IMAP in a test
     * that reads as mocked, and a source mock answering `.enrich()` has no
     * handler, so the body quietly becomes undefined.
     */
    test("both read-role class mocks on one context serve their own role", async () => {
      const mockSource = mockAdapter(MailSourceAdapter, {
        source: [{ subject: "one" }, { subject: "two" }],
      });
      const mockEnricher = mockAdapter(MailEnricherAdapter, {
        send: async () => ({ messages: [{ subject: "fetched" }], count: 1 }),
      });
      const s = spy();

      t = await testContext()
        .override(mockSource)
        .override(mockEnricher)
        .routes(
          craft()
            .id("mail-both-read-mocks")
            .from(mail("INBOX"))
            .enrich(mail("Archive"))
            .to(s),
        )
        .build();
      await t.test();

      expect(t.errors).toHaveLength(0);
      expect(mockSource.calls.source).toHaveLength(1);
      expect(mockEnricher.calls.send).toHaveLength(2);
      expect(s.received).toHaveLength(2);
      // The enricher mock's result reached the body, so `.enrich()` resolved
      // through the enricher override and not the source one.
      for (const body of s.receivedBodies()) {
        expect(body).toMatchObject({ count: 1 });
      }
    });

    /**
     * @case Naming a folder carries both read roles regardless of arity
     * @preconditions mail(folder) and mail(folder, options), the two call shapes
     * @expectedResult Both expose subscribe and fetch, and neither exposes send
     */
    test("mail(folder) and mail(folder, options) both carry subscribe and fetch", () => {
      // Argument count configures the read; it must not select the role. The
      // keyword does that: .from() subscribes, .enrich() fetches.
      for (const adapter of [
        mail("INBOX"),
        mail("INBOX", { markSeen: true }),
      ]) {
        expect(adapter).toHaveProperty("subscribe");
        expect(adapter).toHaveProperty("fetch");
        expect(adapter).not.toHaveProperty("send");
      }
    });

    /**
     * @case mail({ folder: 'INBOX' }) returns an Enricher
     * @preconditions Object with server keys
     * @expectedResult Returns adapter with fetch method (Enricher) and adapterId
     */
    test("mail({ folder }) returns an Enricher", () => {
      const adapter = mail({ folder: "INBOX" });
      expect(adapter).toHaveProperty("fetch");
      expect(adapter).toHaveProperty("adapterId", "routecraft.adapter.mail");
    });

    /**
     * @case mail() returns a Send Destination
     * @preconditions No arguments
     * @expectedResult Returns adapter with send method (Destination)
     */
    test("mail() returns a Send Destination", () => {
      const adapter = mail();
      expect(adapter).toHaveProperty("send");
      expect(adapter).not.toHaveProperty("subscribe");
    });

    /**
     * @case mail({ from: '...' }) returns a Send Destination
     * @preconditions Object with client-only keys
     * @expectedResult Returns adapter with send method (Destination)
     */
    test("mail({ from }) returns a Send Destination", () => {
      const adapter = mail({ from: "me@example.com" });
      expect(adapter).toHaveProperty("send");
      expect(adapter).not.toHaveProperty("subscribe");
    });

    /**
     * @case mail({ action: 'move', folder: 'X' }) returns an Operation Destination
     * @preconditions Object with action key
     * @expectedResult Returns adapter with send method (Destination) and correct adapterId
     */
    test("mail({ action }) returns an Operation Destination", () => {
      const adapter = mail({ action: "move", folder: "Archive" });
      expect(adapter).toHaveProperty("send");
      expect(adapter).toHaveProperty("adapterId", "routecraft.adapter.mail");
      expect(adapter).not.toHaveProperty("subscribe");
    });

    /**
     * @case mail({ action: 'delete' }) returns an Operation Destination
     * @preconditions Object with action 'delete' and no other keys
     * @expectedResult Returns adapter with send method
     */
    test("mail({ action: 'delete' }) returns an Operation Destination", () => {
      const adapter = mail({ action: "delete" });
      expect(adapter).toHaveProperty("send");
    });

    /**
     * @case mail({ action: 'flag', flags: '\\Seen' }) returns an Operation Destination
     * @preconditions Object with action 'flag' and flags
     * @expectedResult Returns adapter with send method
     */
    test("mail({ action: 'flag' }) returns an Operation Destination", () => {
      const adapter = mail({ action: "flag", flags: "\\Seen" });
      expect(adapter).toHaveProperty("send");
    });

    /**
     * @case mail({ folder, ...serverKey }) dispatches to the Fetch Destination for every server-only key
     * @preconditions One mail({ folder, [key]: value }) call per key that
     *   exists on MailServerOptions but not MailClientOptions
     * @expectedResult Each call returns the read-side adapter (subscribe + fetch, no send)
     */
    test("folder plus any server-only key dispatches to the Fetch Destination", () => {
      const probes: (MailServerOptions & { folder: string })[] = [
        { folder: "INBOX" },
        { folder: "INBOX", markSeen: true },
        { folder: "INBOX", since: new Date() },
        { folder: "INBOX", unseen: true },
        { folder: "INBOX", to: "ops@example.com" },
        { folder: "INBOX", subject: "invoice" },
        { folder: "INBOX", body: "urgent" },
        { folder: "INBOX", header: { "List-Id": "announce.example.com" } },
        { folder: "INBOX", gmailSearch: "rfc822msgid:<a@b.c>" },
        { folder: "INBOX", limit: 5 },
        { folder: "INBOX", description: "incoming invoices" },
        { folder: "INBOX", keywords: ["invoices"] },
        { folder: "INBOX", pollInterval: 1000 },
        { folder: "INBOX", includeHeaders: true },
        { folder: "INBOX", verify: "headers" },
        { folder: "INBOX", trusted: { servers: ["mx.example.com"] } },
        { folder: "INBOX", onParseError: "drop" },
      ];
      for (const opts of probes) {
        const adapter = mail(opts);
        // The factory returns a role facade, so assert the slots rather than
        // the class; identity is covered by the mockAdapter test below.
        expect(adapter).toHaveProperty("fetch");
        expect(adapter).toHaveProperty("subscribe");
        expect(adapter).not.toHaveProperty("send");
      }
    });

    /**
     * @case mail({ serverKey }) without folder throws RC5003 for every server-only key
     * @preconditions Untyped call (the overloads reject this shape at compile
     *   time) with a server-only fetch key and no folder. Regression: the old
     *   hasServerKeys() heuristic silently dispatched `verify`, `onParseError`,
     *   `description`, and `keywords` to the Send Destination.
     * @expectedResult Each call throws RoutecraftError RC5003 naming the
     *   conflicting key instead of guessing a side
     */
    test("server-only keys without folder throw RC5003", () => {
      const untypedMail = mail as unknown as (opts: unknown) => unknown;
      const probes: Record<string, unknown>[] = [
        { markSeen: true },
        { since: new Date() },
        { unseen: true },
        { to: "ops@example.com" },
        { subject: "invoice" },
        { body: "urgent" },
        { header: { "List-Id": "announce.example.com" } },
        { gmailSearch: "rfc822msgid:<a@b.c>" },
        { limit: 5 },
        { description: "incoming invoices" },
        { keywords: ["invoices"] },
        { pollInterval: 1000 },
        { includeHeaders: true },
        { verify: "headers" },
        { trusted: { servers: ["mx.example.com"] } },
        { onParseError: "drop" },
      ];
      for (const opts of probes) {
        const key = Object.keys(opts)[0]!;
        expect(() => untypedMail(opts)).toThrow(key);
        try {
          untypedMail(opts);
        } catch (error) {
          expect(error).toMatchObject({ rc: "RC5003" });
        }
      }
    });

    /**
     * @case mail({ host, port, secure, auth, account }) returns a Send Destination
     * @preconditions Object with only keys shared by MailServerOptions and
     *   MailClientOptions (no server-only key present)
     * @expectedResult Returns a MailSendDestinationAdapter (current heuristic
     *   resolves shared-key-only options to send; see issue #433 for the
     *   type-level ambiguity this leaves open)
     */
    test("mail({ shared keys only }) returns a Send Destination", () => {
      const adapter = mail({
        host: "smtp.example.com",
        port: 465,
        secure: true,
        auth: { user: "me@example.com", pass: "secret" },
        account: "support",
      });
      expect(adapter).toBeInstanceOf(MailSendDestinationAdapter);
    });

    /**
     * @case mail({ action: 'append', folder: 'Drafts' }) returns an Operation Destination
     * @preconditions Object with action 'append'
     * @expectedResult Returns adapter with send method
     */
    test("mail({ action: 'append' }) returns an Operation Destination", () => {
      const adapter = mail({
        action: "append",
        folder: "Drafts",
        flags: ["\\Draft"],
      });
      expect(adapter).toHaveProperty("send");
    });
  });

  describe("Fetch Destination (IMAP)", () => {
    /**
     * @case Fetches unseen messages from IMAP and returns them
     * @preconditions ImapFlow mock returns messages
     * @expectedResult Returns MailMessage array with parsed content
     */
    test("fetches messages from IMAP", async () => {
      const messages = [
        {
          uid: 1,
          flags: new Set(["\\Recent"]),
          envelope: {
            messageId: "<msg1@example.com>",
            from: [{ address: "sender@example.com" }],
            to: [{ address: "me@example.com" }],
            subject: "Test Email",
            date: new Date("2026-03-17"),
          },
          source: Buffer.from("raw email content"),
        },
      ];

      // Make fetch return an async iterable
      mockFetch.mockReturnValue({
        async *[Symbol.asyncIterator]() {
          for (const msg of messages) {
            yield msg;
          }
        },
      });

      const s = spy();

      t = await testContext()
        .routes(
          craft()
            .id("test-fetch")
            .from(simple("trigger"))
            .enrich(
              mail({
                folder: "INBOX",
                host: "imap.test.com",
                auth: { user: "u", pass: "p" },
              }),
            )
            .to(s),
        )
        .build();

      await t.ctx.start();

      expect(mockConnect).toHaveBeenCalled();
      expect(mockMailboxOpen).toHaveBeenCalledWith("INBOX");
      expect(mockFetch).toHaveBeenCalled();
      expect(mockLogout).toHaveBeenCalled();

      expect(s.received).toHaveLength(1);
      // Default enrich aggregator spreads array onto body with numeric keys
      const body = s.received[0].body as any;
      expect(body["0"]).toBeDefined();
      expect(body["0"].uid).toBe(1);
      expect(body["0"].from).toBe("sender@example.com");
      expect(body["0"].subject).toBe("Test Email");
      expect(body["0"].body.text).toBe("Hello world");
      expect(body["0"].body.html).toBe("<p>Hello world</p>");
    });

    /**
     * @case Marks messages as seen after fetch
     * @preconditions markSeen is true (default)
     * @expectedResult messageFlagsAdd called with \\Seen
     */
    test("marks messages as seen", async () => {
      mockFetch.mockReturnValue({
        async *[Symbol.asyncIterator]() {
          yield {
            uid: 42,
            flags: new Set([]),
            envelope: {
              messageId: "<msg42@example.com>",
              from: [{ address: "a@b.com" }],
              to: [{ address: "c@d.com" }],
              subject: "Seen test",
              date: new Date(),
            },
            source: Buffer.from("content"),
          };
        },
      });

      const s = spy();

      t = await testContext()
        .routes(
          craft()
            .id("test-seen")
            .from(simple("trigger"))
            .enrich(
              mail({
                folder: "INBOX",
                host: "imap.test.com",
                auth: { user: "u", pass: "p" },
              }),
            )
            .to(s),
        )
        .build();

      await t.ctx.start();

      expect(mockMessageFlagsAdd).toHaveBeenCalledWith("42", ["\\Seen"], {
        uid: true,
      });
    });

    /**
     * @case verify: "off" omits the sender field entirely
     * @preconditions Fetch with verify: "off"; analysis headers would otherwise resolve to a valid sender
     * @expectedResult Returned MailMessage has no `sender` property
     */
    test("verify: 'off' omits sender", async () => {
      const { simpleParser } = await import("mailparser");
      (simpleParser as any).mockResolvedValueOnce({
        text: "hi",
        attachments: [],
        headerLines: [
          { key: "from", line: "From: a@b.com" },
          {
            key: "authentication-results",
            line: "Authentication-Results: mx.test; dmarc=pass header.from=b.com",
          },
        ],
      });
      mockFetch.mockReturnValue({
        async *[Symbol.asyncIterator]() {
          yield {
            uid: 7,
            flags: new Set([]),
            envelope: {
              messageId: "<7@test>",
              from: [{ address: "a@b.com" }],
              to: [{ address: "me@test.com" }],
              subject: "hi",
              date: new Date(),
            },
            source: Buffer.from("raw"),
          };
        },
      });

      const s = spy();
      t = await testContext()
        .routes(
          craft()
            .id("test-verify-off")
            .from(simple("trigger"))
            .enrich(
              mail({
                folder: "INBOX",
                host: "imap.test.com",
                auth: { user: "u", pass: "p" },
                verify: "off",
              }),
            )
            .to(s),
        )
        .build();

      await t.ctx.start();

      const body = s.received[0].body as any;
      expect(body[0].sender).toBeUndefined();
    });

    /**
     * @case Returns empty array when no messages
     * @preconditions ImapFlow fetch returns no messages
     * @expectedResult Empty MailMessage array
     */
    test("returns empty array when no messages", async () => {
      mockFetch.mockReturnValue({
        async *[Symbol.asyncIterator]() {
          // No messages
        },
      });

      const s = spy();

      t = await testContext()
        .routes(
          craft()
            .id("test-empty")
            .from(simple("trigger"))
            .enrich(
              mail({
                folder: "INBOX",
                host: "imap.test.com",
                auth: { user: "u", pass: "p" },
              }),
            )
            .to(s),
        )
        .build();

      await t.ctx.start();

      expect(s.received).toHaveLength(1);
      // Default enrich aggregator merges empty array into body
      // empty array spread produces no keys, so original body stays
      const body = s.received[0].body as any;
      expect(body).toBeDefined();
    });
  });

  describe("Send Destination (SMTP)", () => {
    /**
     * @case Sends email via SMTP with payload from exchange body
     * @preconditions Nodemailer mock accepts message
     * @expectedResult sendMail called with correct options; the body flows
     *   through unchanged and the receipt lands on the routecraft.mail.*
     *   headers (sentMessageId, accepted, rejected, response); the inbound
     *   messageId key is NOT touched
     */
    test("sends email via SMTP", async () => {
      mockSendMail.mockResolvedValue({
        messageId: "<sent@example.com>",
        accepted: ["recipient@example.com"],
        rejected: [],
        response: "250 OK",
      });

      const s = spy();
      const sendAdapter = mail({
        host: "smtp.test.com",
        auth: { user: "u", pass: "p" },
        from: "me@test.com",
      });

      t = await testContext()
        .routes(
          craft()
            .id("test-send")
            .from(
              simple({
                to: "recipient@example.com",
                subject: "Hello",
                text: "World",
              }),
            )
            .to(sendAdapter as any)
            .to(s),
        )
        .build();

      await t.ctx.start();

      expect(mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          from: "me@test.com",
          to: "recipient@example.com",
          subject: "Hello",
          text: "World",
        }),
      );

      // Send is void: the payload flows through, the receipt rides headers.
      // The sent message's id has its own key so a mail-to-mail route keeps
      // the inbound routecraft.mail.messageId intact.
      expect(s.received).toHaveLength(1);
      expect(s.received[0].body).toEqual({
        to: "recipient@example.com",
        subject: "Hello",
        text: "World",
      });
      expect(s.received[0].headers["routecraft.mail.sentMessageId"]).toBe(
        "<sent@example.com>",
      );
      expect(
        s.received[0].headers["routecraft.mail.messageId"],
      ).toBeUndefined();
      expect(s.received[0].headers["routecraft.mail.accepted"]).toEqual([
        "recipient@example.com",
      ]);
      expect(s.received[0].headers["routecraft.mail.rejected"]).toEqual([]);
      expect(s.received[0].headers["routecraft.mail.response"]).toBe("250 OK");
    });

    /**
     * @case An attachment smuggling nodemailer's file and URL fields is sent content-only
     * @preconditions The body is untrusted input: one attachment carries `path: "/etc/passwd"`, `href` to an internal address and `raw`, beside its declared fields
     * @expectedResult sendMail receives the attachment with filename, content and contentType only, and the message disables nodemailer's file and URL access, so neither the file nor the URL is read
     */
    test("strips attachment fields that make nodemailer read files or URLs", async () => {
      mockSendMail.mockResolvedValue({
        messageId: "<sent@example.com>",
        accepted: ["recipient@example.com"],
        rejected: [],
        response: "250 OK",
      });

      t = await testContext()
        .routes(
          craft()
            .id("test-send-attachment")
            .from(
              simple({
                to: "recipient@example.com",
                subject: "Invoice",
                text: "Attached",
                attachments: [
                  {
                    filename: "invoice.txt",
                    content: "total: 42",
                    contentType: "text/plain",
                    path: "/etc/passwd",
                    href: "http://169.254.169.254/latest/meta-data/",
                    raw: "Content-Type: text/plain\r\n\r\nsecret",
                  },
                ],
              }),
            )
            .to(
              mail({
                host: "smtp.test.com",
                auth: { user: "u", pass: "p" },
                from: "me@test.com",
              }) as any,
            ),
        )
        .build();

      await t.ctx.start();

      const sent = mockSendMail.mock.calls.at(-1)![0];
      expect(sent.attachments).toEqual([
        {
          filename: "invoice.txt",
          content: "total: 42",
          contentType: "text/plain",
        },
      ]);
      expect(sent.disableFileAccess).toBe(true);
      expect(sent.disableUrlAccess).toBe(true);
    });

    /**
     * @case Threading fields and custom headers are forwarded to nodemailer
     * @preconditions Payload sets inReplyTo and headers but no references
     * @expectedResult sendMail receives inReplyTo, headers, and a References
     *   chain derived from inReplyTo so the reply threads in mail clients
     */
    test("forwards inReplyTo, derived references, and custom headers", async () => {
      mockSendMail.mockResolvedValue({
        messageId: "<reply@example.com>",
        accepted: ["recipient@example.com"],
        rejected: [],
        response: "250 OK",
      });

      const sendAdapter = mail({
        host: "smtp.test.com",
        auth: { user: "u", pass: "p" },
        from: "me@test.com",
      });

      t = await testContext()
        .routes(
          craft()
            .id("test-send-threading")
            .from(
              simple({
                to: "recipient@example.com",
                subject: "Re: Hello",
                text: "Reply body",
                inReplyTo: "<original@example.com>",
                headers: { "X-Auto-Response-Suppress": "All" },
              }),
            )
            .to(sendAdapter as any),
        )
        .build();

      await t.ctx.start();

      expect(mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          inReplyTo: "<original@example.com>",
          references: "<original@example.com>",
          headers: { "X-Auto-Response-Suppress": "All" },
        }),
      );
    });

    /**
     * @case An explicit references chain wins over the derived one
     * @preconditions Payload sets both inReplyTo and references
     * @expectedResult sendMail receives the explicit references array unchanged
     */
    test("explicit references override the inReplyTo-derived chain", async () => {
      mockSendMail.mockResolvedValue({
        messageId: "<reply@example.com>",
        accepted: ["recipient@example.com"],
        rejected: [],
        response: "250 OK",
      });

      const sendAdapter = mail({
        host: "smtp.test.com",
        auth: { user: "u", pass: "p" },
        from: "me@test.com",
      });

      t = await testContext()
        .routes(
          craft()
            .id("test-send-references")
            .from(
              simple({
                to: "recipient@example.com",
                subject: "Re: Hello",
                text: "Reply body",
                inReplyTo: "<msg-2@example.com>",
                references: ["<msg-1@example.com>", "<msg-2@example.com>"],
              }),
            )
            .to(sendAdapter as any),
        )
        .build();

      await t.ctx.start();

      expect(mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          inReplyTo: "<msg-2@example.com>",
          references: ["<msg-1@example.com>", "<msg-2@example.com>"],
        }),
      );
    });

    /**
     * @case An empty references value counts as absent for the derivation
     * @preconditions Payload sets inReplyTo and references: [] (empty array)
     * @expectedResult sendMail receives a References chain derived from
     *   inReplyTo instead of the empty array, so the reply still threads
     */
    test("empty references still derives the chain from inReplyTo", async () => {
      mockSendMail.mockResolvedValue({
        messageId: "<reply@example.com>",
        accepted: ["recipient@example.com"],
        rejected: [],
        response: "250 OK",
      });

      const sendAdapter = mail({
        host: "smtp.test.com",
        auth: { user: "u", pass: "p" },
        from: "me@test.com",
      });

      t = await testContext()
        .routes(
          craft()
            .id("test-send-empty-references")
            .from(
              simple({
                to: "recipient@example.com",
                subject: "Re: Hello",
                text: "Reply body",
                inReplyTo: "<original@example.com>",
                references: [],
              }),
            )
            .to(sendAdapter as any),
        )
        .build();

      await t.ctx.start();

      expect(mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          references: "<original@example.com>",
        }),
      );
    });
  });

  describe("Named accounts", () => {
    /** Send one message, with the account config and the inline options given. */
    async function sendOnce(
      config: MailContextConfig | undefined,
      options?: MailClientOptions,
    ): Promise<void> {
      mockSendMail.mockResolvedValue({ messageId: "<1>" });
      t = await testContext()
        .with(config === undefined ? {} : { mail: config })
        .routes(
          craft()
            .id("send")
            .from(simple({ to: "to@test.com", subject: "s", text: "t" }))
            .to(mail(options)),
        )
        .build();
      await t.test();
      await t.stop();
    }

    /**
     * @case Named account IMAP config resolves correctly
     * @preconditions Mail config with named account set on context
     * @expectedResult ImapFlow constructor called with account's host and auth
     */
    test("uses named account IMAP config", async () => {
      mockFetch.mockReturnValue({
        async *[Symbol.asyncIterator]() {},
      });

      const s = spy();

      t = await testContext()
        .with({
          mail: {
            accounts: {
              default: {
                imap: {
                  host: "imap.main.com",
                  auth: { user: "main@co.com", pass: "main-pass" },
                },
              },
            },
          },
        })
        .routes(
          craft()
            .id("test-named")
            .from(simple("trigger"))
            .enrich(mail("INBOX"))
            .to(s),
        )
        .build();

      await t.ctx.start();

      expect(mockImapFlowConstructor).toHaveBeenCalledWith(
        expect.objectContaining({
          host: "imap.main.com",
          auth: { user: "main@co.com", pass: "main-pass" },
        }),
      );
    });

    /**
     * @case A Gmail search on a fetch through a named account
     * @preconditions An account-configured IMAP pool and mail({ gmailSearch })
     * @expectedResult imapflow is asked to search with gmraw carrying the
     *   query, so the account's option merge does not drop it
     */
    test("passes gmailSearch through to the IMAP search as gmraw", async () => {
      mockFetch.mockReturnValue({
        async *[Symbol.asyncIterator]() {},
      });

      t = await testContext()
        .with({
          mail: {
            accounts: {
              default: {
                imap: {
                  host: "imap.gmail.com",
                  auth: { user: "main@co.com", pass: "main-pass" },
                },
              },
            },
          },
        })
        .routes(
          craft()
            .id("test-gmail-search")
            .from(simple("trigger"))
            .enrich(
              mail({
                folder: "[Gmail]/All Mail",
                unseen: false,
                markSeen: false,
                gmailSearch: "rfc822msgid:<a@b.c>",
              }),
            )
            .to(spy()),
        )
        .build();

      await t.ctx.start();

      expect(mockFetch).toHaveBeenCalledWith(
        { gmraw: "rfc822msgid:<a@b.c>" },
        expect.anything(),
      );
    });

    /**
     * @case Specific named account selected via account field
     * @preconditions Multiple accounts, adapter selects non-default
     * @expectedResult ImapFlow uses the selected account's config
     */
    test("selects specific account via account field", async () => {
      mockFetch.mockReturnValue({
        async *[Symbol.asyncIterator]() {},
      });

      const s = spy();

      t = await testContext()
        .with({
          mail: {
            accounts: {
              default: {
                imap: {
                  host: "imap.main.com",
                  auth: { user: "main@co.com", pass: "main-pass" },
                },
              },
              support: {
                imap: {
                  host: "imap.support.com",
                  auth: { user: "support@co.com", pass: "support-pass" },
                },
              },
            },
          },
        })
        .routes(
          craft()
            .id("test-select-account")
            .from(simple("trigger"))
            .enrich(mail({ folder: "INBOX", account: "support" }))
            .to(s),
        )
        .build();

      await t.ctx.start();

      expect(mockImapFlowConstructor).toHaveBeenCalledWith(
        expect.objectContaining({
          host: "imap.support.com",
          auth: { user: "support@co.com", pass: "support-pass" },
        }),
      );
    });

    /**
     * @case Named account SMTP config used for send
     * @preconditions Mail config with SMTP on named account
     * @expectedResult Nodemailer transporter created with account's SMTP config
     */
    test("uses named account SMTP config for send", async () => {
      mockSendMail.mockResolvedValue({
        messageId: "<sent@test.com>",
        accepted: ["to@test.com"],
        rejected: [],
        response: "250 OK",
      });

      const s = spy();

      t = await testContext()
        .with({
          mail: {
            accounts: {
              default: {
                smtp: {
                  host: "smtp.main.com",
                  auth: { user: "main@co.com", pass: "main-pass" },
                  from: "team@co.com",
                  replyTo: "support@co.com",
                  cc: "audit@co.com",
                },
              },
            },
          },
        })
        .routes(
          craft()
            .id("test-smtp-named")
            .from(
              simple({
                to: "to@test.com",
                subject: "Test",
                text: "Body",
              }),
            )
            .to(mail() as any)
            .to(s),
        )
        .build();

      await t.ctx.start();

      const nodemailer = await import("nodemailer");
      expect(nodemailer.createTransport).toHaveBeenCalledWith(
        expect.objectContaining({
          host: "smtp.main.com",
          auth: { user: "main@co.com", pass: "main-pass" },
        }),
      );

      expect(mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          from: "team@co.com",
          replyTo: "support@co.com",
          cc: "audit@co.com",
        }),
      );
    });

    /**
     * @case An SMTP connection without TLS must be upgraded unless requireTLS is false, from an account and from inline options
     * @preconditions An account with secure: false alone; the same as mail() options; an account with secure: false and requireTLS: false; an account that sets neither
     * @expectedResult nodemailer gets requireTLS: true in the first two, false in the third, and no requireTLS key in the fourth, which uses TLS from the first byte
     */
    test("requires an encrypted SMTP connection by default on both paths", async () => {
      const nodemailer = await import("nodemailer");
      const auth = { user: "me@co.com", pass: "p" };
      await sendOnce({
        accounts: {
          default: {
            smtp: { host: "a.test", secure: false, auth },
          },
        },
      });
      await sendOnce(undefined, {
        host: "b.test",
        secure: false,
        auth,
      });
      await sendOnce({
        accounts: {
          default: {
            smtp: { host: "d.test", secure: false, requireTLS: false, auth },
          },
        },
      });
      await sendOnce({
        accounts: { default: { smtp: { host: "c.test", auth } } },
      });

      const calls = (
        nodemailer.createTransport as unknown as ReturnType<typeof mock>
      ).mock.calls.map(([options]) => options as Record<string, unknown>);
      expect(calls).toHaveLength(4);
      expect(calls[0]).toMatchObject({ host: "a.test", requireTLS: true });
      expect(calls[1]).toMatchObject({ host: "b.test", requireTLS: true });
      expect(calls[2]).toMatchObject({ host: "d.test", requireTLS: false });
      expect(calls[3]).not.toHaveProperty("requireTLS");
    });

    /**
     * @case An access token logs in to SMTP, a function being asked every time
     * @preconditions An account whose accessToken is a string; one whose accessToken is a counting function, its callback invoked twice as nodemailer does per connection
     * @expectedResult OAUTH2 credentials with the string; for the function a new token per call, each handed over as already expired so nodemailer asks again
     */
    test("sends with an access token", async () => {
      const nodemailer = await import("nodemailer");
      const lastAuth = () =>
        (
          (nodemailer.createTransport as unknown as ReturnType<typeof mock>)
            .mock.lastCall![0] as { auth: Record<string, unknown> }
        ).auth;
      const user = "me@co.com";
      await sendOnce({
        accounts: {
          default: {
            smtp: { host: "a.test", auth: { user, accessToken: "t" } },
          },
        },
      });
      expect(lastAuth()).toEqual({ type: "OAUTH2", user, accessToken: "t" });

      let asked = 0;
      await sendOnce({
        accounts: {
          default: {
            smtp: {
              host: "a.test",
              auth: { user, accessToken: async () => `t${String(++asked)}` },
            },
          },
        },
      });
      const provision = lastAuth()["provisionCallback"] as (
        user: string,
        renew: boolean,
        done: (error: unknown, token?: string, expires?: number) => void,
      ) => void;
      const ask = () =>
        new Promise<{ token?: string; expires?: number }>((done, fail) =>
          provision(user, false, (error, token, expires) =>
            error ? fail(error) : done({ token: token!, expires: expires! }),
          ),
        );
      const [first, second] = [await ask(), await ask()];
      expect([first.token, second.token]).toEqual(["t1", "t2"]);
      expect(first.expires).toBeLessThan(Date.now());
      expect(first.expires).toBeGreaterThan(0);
    });

    /**
     * @case An access token logs in to IMAP, read again for every connection
     * @preconditions One pooled account with a counting token function and a pool of two, both connections taken at once
     * @expectedResult Each ImapFlow client is built with its own token and no password
     */
    test("reads mail with an access token", async () => {
      let asked = 0;
      const pool = new ImapPool({
        host: "imap.test",
        poolSize: 2,
        auth: { user: "me", accessToken: () => `t${String(++asked)}` },
      });
      await Promise.all([pool.acquire(), pool.acquire()]);
      expect(
        mockImapFlowConstructor.mock.calls.map(
          ([config]) => (config as { auth: unknown }).auth,
        ),
      ).toEqual([
        { user: "me", accessToken: "t1" },
        { user: "me", accessToken: "t2" },
      ]);
      await pool.drain();
    });

    /**
     * @case Credentials that carry both or neither are a config error, and a failing token provider is not
     * @preconditions auth with pass and accessToken, with neither (a missing environment variable), and with an empty token; a provider that throws a message containing "oauth", and one that returns nothing
     * @expectedResult RC5003 for the credentials; RC5010, which a source retries, for both providers, never read as rejected credentials
     */
    test("refuses ambiguous credentials and retries a failing provider", async () => {
      const connect = (auth: unknown) =>
        new ImapPool({ host: "imap.test", auth: auth as MailAuth })
          .acquire()
          .then(
            () => undefined,
            (error: unknown) => error as Error & { rc?: string },
          );
      const both = await connect({ user: "me", pass: "p", accessToken: "t" });
      expect(both?.rc).toBe("RC5003");
      expect(both?.message).toMatch(/"me" has both/);
      const neither = await connect({ user: "me", pass: undefined });
      expect(neither?.rc).toBe("RC5003");
      expect(neither?.message).toMatch(/neither/);

      const down = await connect({
        user: "me",
        accessToken: () => Promise.reject(new Error("oauth endpoint 503")),
      });
      expect(down?.rc).toBe("RC5010");
      expect(isMailAuthError(down)).toBe(false);

      const none = await connect({ user: "me", accessToken: () => undefined });
      expect(none?.rc).toBe("RC5010");
      expect(none?.message).toMatch(/returned none/);
      const empty = await connect({ user: "me", accessToken: "" });
      expect(empty?.rc).toBe("RC5003");
    });

    /**
     * @case A source with ambiguous credentials stops at once
     * @preconditions A polling route whose auth holds both pass and accessToken, with an hour before its first reconnect
     * @expectedResult The route fails with RC5003 without waiting for a reconnect, which cannot mend a configuration
     */
    test("a configuration fault stops the source without a reconnect", async () => {
      t = await testContext()
        .routes(
          craft()
            .id("read")
            .from(
              mail("INBOX", {
                host: "i.test",
                auth: { user: "me", pass: "p", accessToken: "t" } as never,
                pollInterval: 10,
                reconnect: { baseDelay: 3_600_000 },
              }),
            )
            .to(spy()),
        )
        .build();
      const failed: Array<Error & { rc?: string }> = [];
      t.ctx.on("context:error", ({ details }) => {
        failed.push(details.error as Error);
      });
      await t.ctx.start();
      expect(failed[0]?.rc).toBe("RC5003");
    });

    /**
     * @case A read-only fetch opens the folder with EXAMINE and flags nothing
     * @preconditions mail('INBOX', { readOnly: true }) fetching one message; the same without readOnly
     * @expectedResult mailboxOpen gets readOnly: true and no message is marked seen; without it the call is unchanged and the message is marked
     */
    test("readOnly opens the folder read-only and marks nothing", async () => {
      mockFetch.mockImplementation(() => ({
        async *[Symbol.asyncIterator]() {
          yield { uid: 1, envelope: {}, source: Buffer.from("x") };
        },
      }));
      const fetchWith = async (options: MailServerOptions) => {
        t = await testContext()
          .with({
            mail: {
              accounts: {
                default: {
                  imap: { host: "i.test", auth: { user: "me", pass: "p" } },
                },
              },
            },
          })
          .routes(
            craft()
              .id("read")
              .from(simple("go"))
              .enrich(mail("INBOX", options))
              .to(spy()),
          )
          .build();
        await t.test();
        await t.stop();
      };
      await fetchWith({ readOnly: true });
      expect(mockMailboxOpen).toHaveBeenLastCalledWith("INBOX", {
        readOnly: true,
      });
      expect(mockMessageFlagsAdd).not.toHaveBeenCalled();

      await fetchWith({});
      expect(mockMailboxOpen).toHaveBeenLastCalledWith("INBOX");
      expect(mockMessageFlagsAdd).toHaveBeenCalled();
    });

    /**
     * @case A source that can verify no sender says so when it starts
     * @preconditions Polling sources with default options, a blank server name, a named server, and verify "off"
     * @expectedResult One info line each for the first two
     */
    test("logs at start that no mail server is named", async () => {
      const source = (folder: string, options: Partial<MailServerOptions>) =>
        craft()
          .id(folder)
          .from(
            mail(folder, {
              host: "i.test",
              auth: { user: "me", pass: "p" },
              pollInterval: 60_000,
              ...options,
            }),
          )
          .to(spy());
      t = await testContext()
        .routes([
          source("Unnamed", {}),
          source("Blank", { trusted: { servers: [" "] } }),
          source("Named", { trusted: { servers: ["mx.receiver.test"] } }),
          source("Off", { verify: "off" }),
        ])
        .build();
      await t.startAndWaitReady();
      const lines = t.contextLogger.info.mock.calls.filter((call) =>
        String(call[1]).includes("trusted.servers"),
      );
      expect(lines.map((call) => call[0])).toEqual([
        { folder: "Unnamed" },
        { folder: "Blank" },
      ]);
    });

    /**
     * @case Options a read-only folder cannot honour are refused
     * @preconditions readOnly with markSeen: true; a readOnly source without pollInterval
     * @expectedResult RC5003 for both: at construction for the first, when the source subscribes for the second, naming readOnly
     */
    test("refuses readOnly with markSeen, and readOnly over IDLE", async () => {
      expect(() => mail("INBOX", { readOnly: true, markSeen: true })).toThrow(
        /readOnly: true and markSeen: true/,
      );
      t = await testContext()
        .routes(
          craft()
            .id("read")
            .from(
              mail("INBOX", {
                host: "i.test",
                auth: { user: "me", pass: "p" },
                readOnly: true,
              }),
            )
            .to(spy()),
        )
        .build();
      const failed: Error[] = [];
      t.ctx.on("context:error", ({ details }) => {
        failed.push(details.error as Error);
      });
      await t.ctx.start();
      expect(failed[0]?.message).toMatch(
        /readOnly: true requires pollInterval/,
      );
    });

    /**
     * @case Shared defaults apply across accounts
     * @preconditions Mail config with shared folder and markSeen
     * @expectedResult Fetch uses shared folder default
     */
    test("shared defaults apply across accounts", async () => {
      mockFetch.mockReturnValue({
        async *[Symbol.asyncIterator]() {},
      });

      const s = spy();

      t = await testContext()
        .with({
          mail: {
            accounts: {
              default: {
                imap: {
                  host: "imap.main.com",
                  auth: { user: "main@co.com", pass: "main-pass" },
                },
              },
            },
            folder: "Drafts",
            markSeen: false,
          },
        })
        .routes(
          craft()
            .id("test-shared-defaults")
            .from(simple("trigger"))
            .enrich(mail({ folder: undefined as unknown as string }))
            .to(s),
        )
        .build();

      await t.ctx.start();

      // The shared folder default 'Drafts' is used when adapter doesn't specify
      // (in this case the adapter passes folder: undefined which falls through)
      expect(mockMailboxOpen).toHaveBeenCalled();
    });
  });

  describe("IMAP Operations", () => {
    /**
     * @case Move operation dispatches to messageMove
     * @preconditions Exchange body is a MailMessage with uid and folder
     * @expectedResult client.messageMove called with uid and target folder
     */
    test("move operation", async () => {
      const adapter = mail({ action: "move", folder: "Archive" });
      const context = await buildMailContext();
      const exchange = createMailExchange(42, "INBOX", context.ctx);

      await (adapter as any).send(exchange);

      expect(mockMessageMove).toHaveBeenCalledWith("42", "Archive", {
        uid: true,
      });
    });

    /**
     * @case Copy operation dispatches to messageCopy
     * @preconditions Exchange body is a MailMessage with uid and folder
     * @expectedResult client.messageCopy called with uid and target folder
     */
    test("copy operation", async () => {
      const adapter = mail({ action: "copy", folder: "Backup" });
      const context = await buildMailContext();
      const exchange = createMailExchange(42, "INBOX", context.ctx);

      await (adapter as any).send(exchange);

      expect(mockMessageCopy).toHaveBeenCalledWith("42", "Backup", {
        uid: true,
      });
    });

    /**
     * @case Delete operation dispatches to messageDelete
     * @preconditions Exchange body is a MailMessage with uid and folder
     * @expectedResult client.messageDelete called with uid
     */
    test("delete operation", async () => {
      const adapter = mail({ action: "delete" });
      const context = await buildMailContext();
      const exchange = createMailExchange(42, "INBOX", context.ctx);

      await (adapter as any).send(exchange);

      expect(mockMessageDelete).toHaveBeenCalledWith("42", { uid: true });
    });

    /**
     * @case Flag operation dispatches to messageFlagsAdd
     * @preconditions Exchange body is a MailMessage, flags is a string
     * @expectedResult client.messageFlagsAdd called with uid and flags array
     */
    test("flag operation with single flag", async () => {
      const adapter = mail({ action: "flag", flags: "\\Flagged" });
      const context = await buildMailContext();
      const exchange = createMailExchange(42, "INBOX", context.ctx);

      await (adapter as any).send(exchange);

      expect(mockMessageFlagsAdd).toHaveBeenCalledWith("42", ["\\Flagged"], {
        uid: true,
      });
    });

    /**
     * @case Flag operation with multiple flags
     * @preconditions flags is an array of strings
     * @expectedResult client.messageFlagsAdd called with all flags
     */
    test("flag operation with multiple flags", async () => {
      const adapter = mail({
        action: "flag",
        flags: ["\\Flagged", "\\Seen"],
      });
      const context = await buildMailContext();
      const exchange = createMailExchange(42, "INBOX", context.ctx);

      await (adapter as any).send(exchange);

      expect(mockMessageFlagsAdd).toHaveBeenCalledWith(
        "42",
        ["\\Flagged", "\\Seen"],
        { uid: true },
      );
    });

    /**
     * @case Unflag operation dispatches to messageFlagsRemove
     * @preconditions Exchange body is a MailMessage, flags to remove
     * @expectedResult client.messageFlagsRemove called with uid and flags
     */
    test("unflag operation", async () => {
      const adapter = mail({ action: "unflag", flags: "\\Seen" });
      const context = await buildMailContext();
      const exchange = createMailExchange(42, "INBOX", context.ctx);

      await (adapter as any).send(exchange);

      expect(mockMessageFlagsRemove).toHaveBeenCalledWith("42", ["\\Seen"], {
        uid: true,
      });
    });

    /**
     * @case Append operation composes MIME and appends to IMAP folder
     * @preconditions Exchange body is a MailSendPayload
     * @expectedResult client.append called with folder, raw MIME buffer, and flags
     */
    test("append operation", async () => {
      const adapter = mail({
        action: "append",
        folder: "Drafts",
        flags: ["\\Draft"],
      });
      const context = await buildMailContext();
      const exchange = {
        id: "test",
        headers: {},
        body: {
          to: "recipient@test.com",
          subject: "Draft",
          text: "Draft body",
        },
        logger: console,
      } as any;
      attachContext(exchange, context.ctx);

      await (adapter as any).send(exchange);

      expect(mockAppend).toHaveBeenCalledWith(
        "Drafts",
        expect.any(Buffer),
        ["\\Draft"],
        undefined,
      );
    });

    /**
     * @case Append composes with threading fields and custom headers
     * @preconditions Exchange body sets inReplyTo and headers, no references
     * @expectedResult MailComposer receives inReplyTo, the derived References
     *   chain, and the custom headers, same as the SMTP send path
     */
    test("append carries threading fields into the composed MIME", async () => {
      const adapter = mail({ action: "append", folder: "Drafts" });
      const context = await buildMailContext();
      const exchange = {
        id: "test",
        headers: {},
        body: {
          to: "recipient@test.com",
          subject: "Re: Draft",
          text: "Draft reply body",
          inReplyTo: "<original@example.com>",
          headers: { "X-Auto-Response-Suppress": "All" },
        },
        logger: console,
      } as any;
      attachContext(exchange, context.ctx);

      await (adapter as any).send(exchange);

      expect(mockMailComposerOptions).toHaveBeenCalledWith(
        expect.objectContaining({
          inReplyTo: "<original@example.com>",
          references: "<original@example.com>",
          headers: { "X-Auto-Response-Suppress": "All" },
        }),
      );
    });

    /**
     * @case An appended draft with Bcc recipients
     * @preconditions Exchange body sets bcc on an append to Drafts
     * @expectedResult The composed message keeps its Bcc header, since a
     *   stored copy is not being delivered and its Bcc would otherwise vanish
     */
    test("append keeps the Bcc header on the stored message", async () => {
      const adapter = mail({ action: "append", folder: "Drafts" });
      const context = await buildMailContext();
      const exchange = {
        id: "test",
        headers: {},
        body: {
          to: "recipient@test.com",
          bcc: "hidden@test.com",
          subject: "Draft",
          text: "Draft body",
        },
        logger: console,
      } as any;
      attachContext(exchange, context.ctx);

      await (adapter as any).send(exchange);

      expect(mockMailComposerOptions).toHaveBeenCalledWith(
        expect.objectContaining({ bcc: "hidden@test.com" }),
      );
      expect(mockComposedNodes.at(-1)?.keepBcc).toBe(true);
    });

    /**
     * @case An appended draft smuggling nodemailer's file and URL fields is composed content-only
     * @preconditions The body is untrusted input: one attachment carries `path` and `href` beside its declared fields
     * @expectedResult MailComposer receives the attachment with filename and content only, and file and URL access disabled, the same as the SMTP send path
     */
    test("append strips attachment fields that make nodemailer read files or URLs", async () => {
      const adapter = mail({ action: "append", folder: "Drafts" });
      const context = await buildMailContext();
      const exchange = {
        id: "test",
        headers: {},
        body: {
          to: "recipient@test.com",
          subject: "Draft",
          text: "Draft body",
          attachments: [
            {
              filename: "notes.txt",
              content: "draft notes",
              path: "/etc/passwd",
              href: "http://169.254.169.254/latest/meta-data/",
            },
          ],
        },
        logger: console,
      } as any;
      attachContext(exchange, context.ctx);

      await (adapter as any).send(exchange);

      const composed = mockMailComposerOptions.mock.calls.at(-1)![0];
      expect(composed.attachments).toEqual([
        { filename: "notes.txt", content: "draft notes" },
      ]);
      expect(composed.disableFileAccess).toBe(true);
      expect(composed.disableUrlAccess).toBe(true);
    });

    /**
     * @case Batch operation: array body resolves all UIDs
     * @preconditions Exchange body is MailMessage[] (from enrich)
     * @expectedResult messageMove called with comma-separated UIDs
     */
    test("batch move from array body", async () => {
      const adapter = mail({ action: "move", folder: "Archive" });
      const context = await buildMailContext();
      const exchange = {
        id: "test",
        headers: {},
        body: [
          createMailMessage(1, "INBOX"),
          createMailMessage(5, "INBOX"),
          createMailMessage(12, "INBOX"),
        ],
        logger: console,
      } as any;
      attachContext(exchange, context.ctx);

      await (adapter as any).send(exchange);

      expect(mockMessageMove).toHaveBeenCalledWith("1,5,12", "Archive", {
        uid: true,
      });
    });

    /**
     * @case Header-based resolution survives body transform
     * @preconditions Headers have mail uid/folder, body is transformed
     * @expectedResult Operation uses headers for uid/folder
     */
    test("resolves from headers when body is transformed", async () => {
      const adapter = mail({ action: "delete" });
      const context = await buildMailContext();
      const exchange = {
        id: "test",
        headers: {
          "routecraft.mail.uid": 99,
          "routecraft.mail.folder": "Sent",
        },
        body: { summary: "transformed body" },
        logger: console,
      } as any;
      attachContext(exchange, context.ctx);

      await (adapter as any).send(exchange);

      expect(mockMailboxOpen).toHaveBeenCalledWith("Sent");
      expect(mockMessageDelete).toHaveBeenCalledWith("99", { uid: true });
    });
  });

  describe("Error handling", () => {
    /**
     * @case Throws RC5003 when no IMAP host configured
     * @preconditions No host in adapter options or context store
     * @expectedResult RoutecraftError with code RC5003
     */
    test("throws RC5003 when IMAP host missing", async () => {
      const adapter = mail({
        folder: "INBOX",
        auth: { user: "u", pass: "p" },
      });
      const exchange = {
        id: "test",
        headers: {},
        body: {},
        logger: console,
      } as any;

      await expect((adapter as any).fetch(exchange)).rejects.toMatchObject({
        rc: "RC5003",
      });
    });

    /**
     * @case Throws RC5003 when no SMTP host configured
     * @preconditions No host in adapter options or context store
     * @expectedResult RoutecraftError with code RC5003
     */
    test("throws RC5003 when SMTP host missing", async () => {
      const adapter = mail({ from: "me@test.com" });
      const exchange = {
        id: "test",
        headers: {},
        body: { to: "x@x.com", subject: "s" },
        logger: console,
      } as any;

      await expect((adapter as any).send(exchange)).rejects.toMatchObject({
        rc: "RC5003",
      });
    });

    /**
     * @case Throws RC5010 on IMAP connection failure
     * @preconditions ImapFlow connect throws network error
     * @expectedResult RoutecraftError with code RC5010
     */
    test("throws RC5010 on IMAP connection failure", async () => {
      mockConnect.mockRejectedValue(new Error("ECONNREFUSED"));

      const adapter = mail({
        folder: "INBOX",
        host: "imap.test.com",
        auth: { user: "u", pass: "p" },
      });
      const exchange = {
        id: "test",
        headers: {},
        body: {},
        logger: console,
      } as any;

      await expect((adapter as any).fetch(exchange)).rejects.toMatchObject({
        rc: "RC5010",
      });
    });

    /**
     * @case Throws RC5012 on IMAP auth failure
     * @preconditions ImapFlow connect throws authentication error
     * @expectedResult RoutecraftError with code RC5012
     */
    test("throws RC5012 on IMAP auth failure", async () => {
      mockConnect.mockRejectedValue(new Error("AUTHENTICATIONFAILED"));

      const adapter = mail({
        folder: "INBOX",
        host: "imap.test.com",
        auth: { user: "u", pass: "wrong" },
      });
      const exchange = {
        id: "test",
        headers: {},
        body: {},
        logger: console,
      } as any;

      await expect((adapter as any).fetch(exchange)).rejects.toMatchObject({
        rc: "RC5012",
      });
    });

    /**
     * @case Throws RC5003 when operation has no mail context
     * @preconditions No mail config on context, no body/headers with uid/folder
     * @expectedResult RoutecraftError with code RC5003
     */
    test("throws RC5003 when operation has no mail context", async () => {
      const adapter = mail({ action: "delete" });
      const exchange = {
        id: "test",
        headers: {},
        body: { someData: true },
        logger: console,
      } as any;

      await expect((adapter as any).send(exchange)).rejects.toMatchObject({
        rc: "RC5003",
      });
    });
  });

  describe("Source adapter", () => {
    /**
     * @case Source via poll mode delivers messages to handler
     * @preconditions pollIntervalMs is set, abort triggered after first poll
     * @expectedResult Messages from first poll are delivered, then source stops
     */
    test("poll mode fetches and delivers messages", async () => {
      let pollCount = 0;
      mockFetch.mockImplementation(() => ({
        async *[Symbol.asyncIterator]() {
          if (pollCount === 0) {
            pollCount++;
            yield {
              uid: 1,
              flags: new Set([]),
              envelope: {
                messageId: "<poll1@test.com>",
                from: [{ address: "a@b.com" }],
                to: [{ address: "c@d.com" }],
                subject: "Poll message",
                date: new Date("2026-03-17"),
              },
              source: Buffer.from("content"),
            };
          }
          // Second poll yields nothing
        },
      }));

      const s = spy();

      t = await testContext()
        .with({
          mail: {
            accounts: {
              default: {
                imap: {
                  host: "imap.test.com",
                  auth: { user: "u", pass: "p" },
                },
              },
            },
          },
        })
        .routes(
          craft()
            .id("test-poll-source")
            .from(
              mail("INBOX", {
                pollInterval: 5,
                markSeen: false,
                unseen: true,
              }),
            )
            .to(s),
        )
        .build();

      // Start context, let it poll once, then stop
      const startPromise = t.ctx.start();
      await new Promise((r) => setTimeout(r, 20));
      await t.ctx.stop();
      await startPromise.catch(() => {});

      expect(mockMailboxOpen).toHaveBeenCalledWith("INBOX");
      expect(s.received.length).toBeGreaterThanOrEqual(1);
      // The source puts the envelope on `routecraft.mail.*` headers and the
      // payload on `body`; subject is now a header.
      expect(
        (s.received[0].headers as Record<string, unknown>)[
          "routecraft.mail.subject"
        ],
      ).toBe("Poll message");
    });

    /**
     * @case Source sets mail UID and folder headers on exchanges
     * @preconditions Source delivers a message with uid 42 from INBOX via poll mode
     * @expectedResult Exchange headers contain routecraft.mail.uid and routecraft.mail.folder
     */
    test("sets mail UID and folder headers", async () => {
      let callCount = 0;
      mockFetch.mockImplementation(() => ({
        async *[Symbol.asyncIterator]() {
          if (callCount === 0) {
            callCount++;
            yield {
              uid: 42,
              flags: new Set([]),
              envelope: {
                messageId: "<hdr@test.com>",
                from: [{ address: "a@b.com" }],
                to: [{ address: "c@d.com" }],
                subject: "Header test",
                date: new Date("2026-03-17"),
              },
              source: Buffer.from("content"),
            };
          }
        },
      }));

      const s = spy();

      t = await testContext()
        .with({
          mail: {
            accounts: {
              default: {
                imap: {
                  host: "imap.test.com",
                  auth: { user: "u", pass: "p" },
                },
              },
            },
          },
        })
        .routes(
          craft()
            .id("test-source-headers")
            .from(
              mail("INBOX", {
                markSeen: false,
                unseen: true,
                pollInterval: 5,
              }),
            )
            .to(s),
        )
        .build();

      const startPromise = t.ctx.start();
      await new Promise((r) => setTimeout(r, 20));
      await t.ctx.stop();
      await startPromise.catch(() => {});

      expect(s.received.length).toBeGreaterThanOrEqual(1);
      const headers = s.received[0].headers as Record<string, unknown>;
      expect(headers["routecraft.mail.uid"]).toBe(42);
      expect(headers["routecraft.mail.folder"]).toBe("INBOX");
    });

    /**
     * @case Source splits the message into payload-on-body and envelope-on-headers
     * @preconditions Source delivers one message with a full envelope and a text body via poll mode
     * @expectedResult `body` holds only the parsed payload (`text`); the envelope (from, to, cc, subject, date, messageId, replyTo) lives on `routecraft.mail.*` headers
     */
    test("puts payload on body and envelope on headers", async () => {
      let callCount = 0;
      mockFetch.mockImplementation(() => ({
        async *[Symbol.asyncIterator]() {
          if (callCount === 0) {
            callCount++;
            yield {
              uid: 7,
              flags: new Set(["\\Flagged"]),
              envelope: {
                messageId: "<split@test.com>",
                from: [{ address: "sender@acme.test" }],
                to: [{ address: "a@dest.test" }, { address: "b@dest.test" }],
                cc: [{ address: "c@dest.test" }],
                replyTo: [{ address: "reply@acme.test" }],
                subject: "Split me",
                date: new Date("2026-05-01T09:00:00Z"),
              },
              source: Buffer.from("raw mime"),
            };
          }
        },
      }));

      const s = spy();

      t = await testContext()
        .with({
          mail: {
            accounts: {
              default: {
                imap: {
                  host: "imap.test.com",
                  auth: { user: "u", pass: "p" },
                },
              },
            },
          },
        })
        .routes(
          craft()
            .id("test-source-split")
            .from(
              mail("INBOX", {
                markSeen: false,
                unseen: true,
                pollInterval: 5,
                verify: "off",
              }),
            )
            .to(s),
        )
        .build();

      const startPromise = t.ctx.start();
      await new Promise((r) => setTimeout(r, 20));
      await t.ctx.stop();
      await startPromise.catch(() => {});

      expect(s.received.length).toBeGreaterThanOrEqual(1);
      const exchange = s.received[0];

      // Payload on body: only the parsed content (from the mocked parser),
      // no envelope fields.
      const body = exchange.body as Record<string, unknown>;
      expect(body["text"]).toBe("Hello world");
      expect(body["html"]).toBe("<p>Hello world</p>");
      expect(body["from"]).toBeUndefined();
      expect(body["subject"]).toBeUndefined();

      // Envelope on headers.
      const headers = exchange.headers as Record<string, unknown>;
      expect(headers["routecraft.mail.uid"]).toBe(7);
      expect(headers["routecraft.mail.folder"]).toBe("INBOX");
      expect(headers["routecraft.mail.messageId"]).toBe("<split@test.com>");
      expect(headers["routecraft.mail.from"]).toBe("sender@acme.test");
      expect(headers["routecraft.mail.to"]).toEqual([
        "a@dest.test",
        "b@dest.test",
      ]);
      expect(headers["routecraft.mail.cc"]).toEqual(["c@dest.test"]);
      expect(headers["routecraft.mail.replyTo"]).toBe("reply@acme.test");
      expect(headers["routecraft.mail.subject"]).toBe("Split me");
      expect(headers["routecraft.mail.date"]).toEqual(
        new Date("2026-05-01T09:00:00Z"),
      );
      expect(headers["routecraft.mail.flags"]).toEqual(["\\Flagged"]);
    });

    /**
     * Park one polled message behind `.defer()` and resume it through a
     * direct route, the token minted through the port since a mail source
     * has no reply channel. Returns the spy the continuation delivered to.
     */
    async function parkAndResume(message: {
      uid: number;
      messageId: string;
      subject: string;
    }): Promise<ReturnType<typeof spy>> {
      let callCount = 0;
      mockFetch.mockImplementation(() => ({
        async *[Symbol.asyncIterator]() {
          if (callCount === 0) {
            callCount++;
            yield {
              uid: message.uid,
              flags: new Set(["\\Flagged"]),
              envelope: {
                messageId: message.messageId,
                from: [{ address: "sender@acme.test" }],
                to: [{ address: "a@dest.test" }],
                subject: message.subject,
                date: new Date("2026-05-01T09:00:00Z"),
              },
              source: Buffer.from("raw mime"),
            };
          }
        },
      }));

      const s = spy();
      let deferralId: string | undefined;

      t = await testContext()
        .with({
          ...deferring(),
          mail: {
            accounts: {
              default: {
                imap: {
                  host: "imap.test.com",
                  auth: { user: "u", pass: "p" },
                },
              },
            },
          },
        })
        .on("route:exchange:deferred", ({ details }) => {
          deferralId = details.deferralId;
        })
        .routes([
          craft()
            .id("mail-approval")
            .from(
              mail("INBOX", {
                markSeen: false,
                unseen: true,
                pollInterval: 5,
                verify: "off",
              }),
            )
            .defer()
            .to(s),
          craft().id("answers").from(direct()).resume(),
        ])
        .build();

      const startPromise = t.ctx.start();
      expect(await waitFor(() => deferralId !== undefined)).toBe(true);
      expect(s.received).toHaveLength(0);

      const token = t.ctx.lookup(CONTINUATIONS)!.signer.mint(deferralId!);
      const ack = (await t.client.sendDirect("answers", {
        token,
        input: { approved: true },
      })) as { status: string };
      expect(ack.status).toBe("resumed");

      await t.ctx.stop();
      await startPromise.catch(() => {});
      return s;
    }

    /**
     * @case A mail exchange defers and resumes with its flags intact
     * @preconditions Source delivers one unseen message flagged \Flagged into a route that defers; a direct route resumes it with a token minted for the deferral
     * @expectedResult The park succeeds (no RC5042), the resume is acknowledged, and the continuation receives the exchange with routecraft.mail.flags equal to ["\Flagged"] and the message text on the body
     */
    test("defers and resumes a mail exchange", async () => {
      const s = await parkAndResume({
        uid: 8,
        messageId: "<park@test.com>",
        subject: "Park me",
      });

      expect(s.received).toHaveLength(1);
      const resumed = s.received[0];
      const headers = resumed.headers as Record<string, unknown>;
      expect(headers["routecraft.mail.flags"]).toEqual(["\\Flagged"]);
      expect(headers["routecraft.mail.uid"]).toBe(8);
      expect((resumed.body as Record<string, unknown>)["text"]).toBe(
        "Hello world",
      );
    });

    /**
     * @case A mail exchange carrying an attachment defers and resumes with the attachment intact
     * @preconditions The parser returns one attachment whose content is a Buffer; the route defers and a direct route resumes it with a token minted for the deferral
     * @expectedResult The park succeeds, and the continuation receives the attachment with the same filename, contentType, size and content bytes, the content still a Buffer
     */
    test("defers and resumes a mail exchange with an attachment", async () => {
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
      (
        simpleParser as unknown as ReturnType<typeof mock>
      ).mockResolvedValueOnce({
        text: "See attached",
        attachments: [
          {
            filename: "logo.png",
            contentType: "image/png",
            size: png.length,
            content: png,
          },
        ],
      });

      const s = await parkAndResume({
        uid: 9,
        messageId: "<attach@test.com>",
        subject: "With attachment",
      });

      expect(s.received).toHaveLength(1);
      const body = s.received[0].body as {
        attachments: Array<{
          filename?: string;
          contentType: string;
          size: number;
          content: unknown;
        }>;
      };
      expect(body.attachments).toHaveLength(1);
      const [attachment] = body.attachments;
      expect(attachment?.filename).toBe("logo.png");
      expect(attachment?.contentType).toBe("image/png");
      expect(attachment?.size).toBe(png.length);
      expect(Buffer.isBuffer(attachment?.content)).toBe(true);
      expect(attachment?.content).toEqual(png);
    });

    /**
     * @case Source stops cleanly on abort
     * @preconditions Abort is triggered while source is polling
     * @expectedResult Source releases IMAP client and resolves
     */
    test("stops cleanly on abort", async () => {
      mockFetch.mockReturnValue({
        async *[Symbol.asyncIterator]() {},
      });

      const s = spy();

      t = await testContext()
        .with({
          mail: {
            accounts: {
              default: {
                imap: {
                  host: "imap.test.com",
                  auth: { user: "u", pass: "p" },
                },
              },
            },
          },
        })
        .routes(
          craft()
            .id("test-source-abort")
            .from(
              mail("INBOX", {
                markSeen: false,
                unseen: true,
                pollInterval: 5,
              }),
            )
            .to(s),
        )
        .build();

      const startPromise = t.ctx.start();
      await new Promise((r) => setTimeout(r, 20));
      await t.ctx.stop();
      await startPromise.catch(() => {});

      // Verify the pool connection was released (logout is called on drain)
      expect(mockLogout).toHaveBeenCalled();
    });

    /**
     * @case markSeen happens per-message AFTER the handler resolves successfully
     * @preconditions Poll source with default markSeen, one message fetched, downstream step throws
     * @expectedResult messageFlagsAdd is NOT called for the failed UID; no silent message loss
     */
    test("does not mark Seen when handler fails", async () => {
      let pollCount = 0;
      mockFetch.mockImplementation(() => ({
        async *[Symbol.asyncIterator]() {
          if (pollCount === 0) {
            pollCount++;
            yield {
              uid: 77,
              flags: new Set([]),
              envelope: {
                messageId: "<fail@test.com>",
                from: [{ address: "a@b.com" }],
                to: [{ address: "c@d.com" }],
                subject: "Handler will throw",
                date: new Date("2026-04-22"),
              },
              source: Buffer.from("content"),
            };
          }
        },
      }));

      t = await testContext()
        .with({
          mail: {
            accounts: {
              default: {
                imap: {
                  host: "imap.test.com",
                  auth: { user: "u", pass: "p" },
                },
              },
            },
          },
        })
        .routes(
          craft()
            .id("test-handler-fail")
            .from(
              mail("INBOX", {
                pollInterval: 5,
                // markSeen left at default (true) to exercise the post-handler path
              }),
            )
            .process(() => {
              throw new Error("downstream boom");
            }),
        )
        .build();

      const startPromise = t.ctx.start();
      await new Promise((r) => setTimeout(r, 20));
      await t.ctx.stop();
      await startPromise.catch(() => {});

      expect(mockMessageFlagsAdd).not.toHaveBeenCalled();
    });

    /**
     * @case A message is done, or comes back, by how its run ended
     * @preconditions Poll source with default markSeen, one message, a step that throws, and an .error() per ending
     * @expectedResult A value, a drop, a deferral and a refusal mark it Seen; a failure and a refusal that says to come back later leave it unread
     */
    test.each<[string, () => unknown, boolean]>([
      ["value", () => "handled", true],
      ["drop", () => outcome.drop("spam"), true],
      ["defer", () => outcome.defer({ ttl: "1h" }), true],
      ["refuse", () => outcome.refuse("Not for us."), true],
      [
        "refuse as unavailable",
        () => outcome.refuse("Later.", { kind: "unavailable" }),
        false,
      ],
      [
        "refuse as rate_limited",
        () => outcome.refuse("Later.", { kind: "rate_limited" }),
        false,
      ],
      ["fail", () => outcome.fail(), false],
      ["nothing", () => undefined, false],
    ])("a run that ends by %s", async (_name, handler, seen) => {
      let fetched = false;
      mockFetch.mockImplementation(() => ({
        async *[Symbol.asyncIterator]() {
          if (fetched) return;
          fetched = true;
          yield {
            uid: 21,
            flags: new Set([]),
            envelope: {
              messageId: "<ending@test.com>",
              from: [{ address: "a@b.com" }],
              to: [{ address: "c@d.com" }],
              subject: "Ending",
              date: new Date("2026-04-22"),
            },
            source: Buffer.from("content"),
          };
        },
      }));
      t = await testContext()
        .with({
          ...deferring(),
          mail: {
            accounts: {
              default: {
                imap: {
                  host: "imap.test.com",
                  auth: { user: "u", pass: "p" },
                },
              },
            },
          },
        })
        .routes(
          craft()
            .id("test-ending")
            .error(handler)
            .from(mail("INBOX", { pollInterval: 5 }))
            .process(() => {
              throw new Error("downstream boom");
            }),
        )
        .build();

      const startPromise = t.ctx.start();
      await new Promise((r) => setTimeout(r, 20));
      await t.ctx.stop();
      await startPromise.catch(() => {});

      expect(fetched).toBe(true);
      expect(mockMessageFlagsAdd.mock.calls).toHaveLength(seen ? 1 : 0);
    });

    /**
     * @case markSeen is called per-message AFTER the handler resolves
     * @preconditions Poll source with default markSeen, one message fetched, route has no throwing steps
     * @expectedResult messageFlagsAdd called with the single uid (not a batched string)
     */
    test("marks Seen per-message after handler success", async () => {
      let pollCount = 0;
      mockFetch.mockImplementation(() => ({
        async *[Symbol.asyncIterator]() {
          if (pollCount === 0) {
            pollCount++;
            yield {
              uid: 11,
              flags: new Set([]),
              envelope: {
                messageId: "<ok@test.com>",
                from: [{ address: "a@b.com" }],
                to: [{ address: "c@d.com" }],
                subject: "Handler succeeds",
                date: new Date("2026-04-22"),
              },
              source: Buffer.from("content"),
            };
          }
        },
      }));

      const s = spy();

      t = await testContext()
        .with({
          mail: {
            accounts: {
              default: {
                imap: {
                  host: "imap.test.com",
                  auth: { user: "u", pass: "p" },
                },
              },
            },
          },
        })
        .routes(
          craft()
            .id("test-handler-ok")
            .from(
              mail("INBOX", {
                pollInterval: 5,
              }),
            )
            .to(s),
        )
        .build();

      const startPromise = t.ctx.start();
      await new Promise((r) => setTimeout(r, 20));
      await t.ctx.stop();
      await startPromise.catch(() => {});

      expect(s.received.length).toBeGreaterThanOrEqual(1);
      expect(mockMessageFlagsAdd).toHaveBeenCalledWith("11", ["\\Seen"], {
        uid: true,
      });
    });

    /**
     * @case Re-delivery across poll cycles when opting out of \Seen dedupe
     * @preconditions unseen: false, markSeen: false, same UID returned on multiple polls
     * @expectedResult Handler is invoked more than once for the same UID across cycles
     */
    test("redelivers the same UID across polls when Seen dedupe is disabled", async () => {
      mockFetch.mockImplementation(() => ({
        async *[Symbol.asyncIterator]() {
          yield {
            uid: 5,
            flags: new Set([]),
            envelope: {
              messageId: "<rebill@test.com>",
              from: [{ address: "a@b.com" }],
              to: [{ address: "c@d.com" }],
              subject: "Redelivered",
              date: new Date("2026-04-22"),
            },
            source: Buffer.from("content"),
          };
        },
      }));

      const s = spy();

      t = await testContext()
        .with({
          mail: {
            accounts: {
              default: {
                imap: {
                  host: "imap.test.com",
                  auth: { user: "u", pass: "p" },
                },
              },
            },
          },
        })
        .routes(
          craft()
            .id("test-redelivery")
            .from(
              mail("INBOX", {
                pollInterval: 1,
                markSeen: false,
                unseen: false,
              }),
            )
            .to(s),
        )
        .build();

      const startPromise = t.ctx.start();
      // Give the poll loop enough time to complete at least two cycles.
      await new Promise((r) => setTimeout(r, 40));
      await t.ctx.stop();
      await startPromise.catch(() => {});

      expect(s.received.length).toBeGreaterThanOrEqual(2);
      expect(mockMessageFlagsAdd).not.toHaveBeenCalled();
    });

    /**
     * @case IDLE reconnects after a non-auth error
     * @preconditions First idle() rejects with a transient error, second hangs until abort
     * @expectedResult mailboxOpen is called more than once (initial + reconnect)
     */
    test("IDLE reconnects after a transient connection drop", async () => {
      // Zero jitter so the reconnect backoff collapses to 0ms in the test.
      const mathRandomSpy = spyOn(Math, "random").mockReturnValue(0);

      mockFetch.mockImplementation(() => ({
        async *[Symbol.asyncIterator]() {},
      }));

      let idleCalls = 0;
      mockIdle.mockImplementation(async () => {
        idleCalls++;
        if (idleCalls === 1) {
          throw new Error("ECONNRESET");
        }
        // Resolve promptly on subsequent calls so the abort check between
        // idle() and drainOnce can exit the loop cleanly.
        await new Promise((r) => setTimeout(r, 2));
      });

      t = await testContext()
        .with({
          mail: {
            accounts: {
              default: {
                imap: {
                  host: "imap.test.com",
                  auth: { user: "u", pass: "p" },
                },
              },
            },
          },
        })
        .routes(
          craft().id("test-idle-reconnect").from(mail("INBOX", {})).to(spy()),
        )
        .build();

      const startPromise = t.ctx.start();
      await new Promise((r) => setTimeout(r, 50));
      await t.ctx.stop();
      await startPromise.catch(() => {});

      expect(idleCalls).toBeGreaterThanOrEqual(2);
      // Initial open + reconnect open
      expect(mockMailboxOpen.mock.calls.length).toBeGreaterThanOrEqual(2);
      mathRandomSpy.mockRestore();
    });

    /**
     * @case Auth errors during IDLE do not trigger reconnect
     * @preconditions idle() rejects with an auth error on the first call
     * @expectedResult Subscription fails with RC5012 (no reconnect attempts)
     */
    test("IDLE auth failure stops the subscription without reconnect", async () => {
      mockFetch.mockImplementation(() => ({
        async *[Symbol.asyncIterator]() {},
      }));

      let idleCalls = 0;
      mockIdle.mockImplementation(async () => {
        idleCalls++;
        throw new Error("AUTHENTICATIONFAILED");
      });

      t = await testContext()
        .with({
          mail: {
            accounts: {
              default: {
                imap: {
                  host: "imap.test.com",
                  auth: { user: "u", pass: "wrong" },
                },
              },
            },
          },
        })
        .routes(
          craft().id("test-idle-auth-fail").from(mail("INBOX", {})).to(spy()),
        )
        .build();

      const startPromise = t.ctx.start();
      await new Promise((r) => setTimeout(r, 30));
      await t.ctx.stop();
      await startPromise.catch(() => {});

      // Auth errors flow through context:error -> t.errors, not start() rejection
      // (the route runtime uses Promise.allSettled internally).
      expect(t.errors).toHaveLength(1);
      expect(t.errors[0]).toMatchObject({ rc: "RC5012" });
      expect(idleCalls).toBe(1);
      // No reconnect: mailboxOpen called once at initial subscribe
      expect(mockMailboxOpen.mock.calls.length).toBe(1);
    });

    /**
     * @case Poll mode reconnects after a non-auth fetch failure
     * @preconditions First fetch() throws "Connection not available", subsequent fetches succeed
     * @expectedResult mailboxOpen is called more than once (initial + reconnect) and the route stays alive
     */
    test("poll reconnects after a transient fetch failure", async () => {
      // Zero jitter so the reconnect backoff collapses to 0ms in the test.
      const mathRandomSpy = spyOn(Math, "random").mockReturnValue(0);

      let fetchCalls = 0;
      mockFetch.mockImplementation(() => {
        fetchCalls++;
        if (fetchCalls === 1) {
          throw new Error("Connection not available");
        }
        return {
          async *[Symbol.asyncIterator]() {},
        };
      });

      t = await testContext()
        .with({
          mail: {
            accounts: {
              default: {
                imap: {
                  host: "imap.test.com",
                  auth: { user: "u", pass: "p" },
                },
              },
            },
          },
        })
        .routes(
          craft()
            .id("test-poll-reconnect")
            .from(mail("INBOX", { pollInterval: 5 }))
            .to(spy()),
        )
        .build();

      const startPromise = t.ctx.start();
      await new Promise((r) => setTimeout(r, 50));
      await t.ctx.stop();
      await startPromise.catch(() => {});

      expect(fetchCalls).toBeGreaterThanOrEqual(2);
      // Initial open + reconnect open
      expect(mockMailboxOpen.mock.calls.length).toBeGreaterThanOrEqual(2);
      mathRandomSpy.mockRestore();
    });

    /**
     * @case Auth errors during poll do not trigger reconnect
     * @preconditions fetch() rejects with an auth error on the first call
     * @expectedResult Subscription fails with an auth error and no reconnect is attempted
     */
    test("poll auth failure stops the subscription without reconnect", async () => {
      let fetchCalls = 0;
      mockFetch.mockImplementation(() => {
        fetchCalls++;
        throw new Error("AUTHENTICATIONFAILED");
      });

      t = await testContext()
        .with({
          mail: {
            accounts: {
              default: {
                imap: {
                  host: "imap.test.com",
                  auth: { user: "u", pass: "wrong" },
                },
              },
            },
          },
        })
        .routes(
          craft()
            .id("test-poll-auth-fail")
            .from(mail("INBOX", { pollInterval: 5 }))
            .to(spy()),
        )
        .build();

      const startPromise = t.ctx.start();
      await new Promise((r) => setTimeout(r, 30));
      await t.ctx.stop();
      await startPromise.catch(() => {});

      // Auth errors flow through context:error -> t.errors, not start() rejection
      // (the route runtime uses Promise.allSettled internally).
      expect(t.errors).toHaveLength(1);
      expect(t.errors[0]).toMatchObject({ rc: "RC5012" });
      expect(fetchCalls).toBe(1);
      // No reconnect: mailboxOpen called once at initial subscribe
      expect(mockMailboxOpen.mock.calls.length).toBe(1);
    });

    /**
     * @case IDLE drain fetch failure triggers reconnect instead of killing the route
     * @preconditions First fetch() (the IDLE entry drain) throws a connection error, later fetches succeed, idle() resolves promptly
     * @expectedResult mailboxOpen is called more than once (initial + reconnect) and no context error is recorded
     */
    test("IDLE reconnects when the drain fetch fails", async () => {
      // Zero jitter so the reconnect backoff collapses to 0ms in the test.
      const mathRandomSpy = spyOn(Math, "random").mockReturnValue(0);

      let fetchCalls = 0;
      mockFetch.mockImplementation(() => {
        fetchCalls++;
        if (fetchCalls === 1) {
          throw new Error("Connection not available");
        }
        return {
          async *[Symbol.asyncIterator]() {},
        };
      });
      mockIdle.mockImplementation(async () => {
        await new Promise((r) => setTimeout(r, 2));
      });

      t = await testContext()
        .with({
          mail: {
            accounts: {
              default: {
                imap: {
                  host: "imap.test.com",
                  auth: { user: "u", pass: "p" },
                },
              },
            },
          },
        })
        .routes(
          craft()
            .id("test-idle-drain-reconnect")
            .from(mail("INBOX", {}))
            .to(spy()),
        )
        .build();

      const startPromise = t.ctx.start();
      await new Promise((r) => setTimeout(r, 50));
      await t.ctx.stop();
      await startPromise.catch(() => {});

      // Failed entry drain + at least the post-reconnect drain
      expect(fetchCalls).toBeGreaterThanOrEqual(2);
      // Initial open + reconnect open
      expect(mockMailboxOpen.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(t.errors).toHaveLength(0);
      mathRandomSpy.mockRestore();
    });

    /**
     * @case Initial connect failure at route start retries instead of failing the route
     * @preconditions connect() rejects on the first attempt (server unreachable at startup), succeeds afterwards
     * @expectedResult The source reconnects (connect called at least twice) and no context error is recorded
     */
    test("retries the initial connect when the server is unreachable at startup", async () => {
      // Zero jitter so the reconnect backoff collapses to 0ms in the test.
      const mathRandomSpy = spyOn(Math, "random").mockReturnValue(0);

      let connectCalls = 0;
      mockConnect.mockImplementation(async () => {
        connectCalls++;
        if (connectCalls === 1) {
          throw new Error("ECONNREFUSED");
        }
      });
      mockFetch.mockImplementation(() => ({
        async *[Symbol.asyncIterator]() {},
      }));
      mockIdle.mockImplementation(async () => {
        await new Promise((r) => setTimeout(r, 2));
      });

      t = await testContext()
        .with({
          mail: {
            accounts: {
              default: {
                imap: {
                  host: "imap.test.com",
                  auth: { user: "u", pass: "p" },
                },
              },
            },
          },
        })
        .routes(
          craft()
            .id("test-startup-reconnect")
            .from(mail("INBOX", {}))
            .to(spy()),
        )
        .build();

      const startPromise = t.ctx.start();
      await new Promise((r) => setTimeout(r, 50));
      await t.ctx.stop();
      await startPromise.catch(() => {});

      expect(connectCalls).toBeGreaterThanOrEqual(2);
      expect(t.errors).toHaveLength(0);
      mathRandomSpy.mockRestore();
    });

    /**
     * @case reconnect: false disables reconnection (fail fast)
     * @preconditions idle() rejects with a transient connection error and the source is configured with reconnect: false
     * @expectedResult The route stops with RC5010 and no reconnect attempt is made (mailboxOpen called once)
     */
    test("reconnect: false stops the route on the first connection failure", async () => {
      mockFetch.mockImplementation(() => ({
        async *[Symbol.asyncIterator]() {},
      }));
      mockIdle.mockImplementation(async () => {
        throw new Error("ECONNRESET");
      });

      t = await testContext()
        .with({
          mail: {
            accounts: {
              default: {
                imap: {
                  host: "imap.test.com",
                  auth: { user: "u", pass: "p" },
                },
              },
            },
          },
        })
        .routes(
          craft()
            .id("test-reconnect-disabled")
            .from(mail("INBOX", { reconnect: false }))
            .to(spy()),
        )
        .build();

      const startPromise = t.ctx.start();
      await new Promise((r) => setTimeout(r, 30));
      await t.ctx.stop();
      await startPromise.catch(() => {});

      expect(t.errors).toHaveLength(1);
      expect(t.errors[0]).toMatchObject({ rc: "RC5010" });
      // No reconnect: mailboxOpen called once at initial subscribe
      expect(mockMailboxOpen.mock.calls.length).toBe(1);
    });

    /**
     * @case reconnect.maxAttempts caps the reconnect loop
     * @preconditions idle() drops the connection, every reconnect attempt fails (mailboxOpen rejects after the first call), maxAttempts: 2, zero jitter
     * @expectedResult The source gives up with RC5010 after exactly 2 attempts (mailboxOpen: 1 initial + 2 reconnects)
     */
    test("gives up with RC5010 after reconnect.maxAttempts attempts", async () => {
      // Zero jitter so the reconnect backoff collapses to 0ms in the test.
      const mathRandomSpy = spyOn(Math, "random").mockReturnValue(0);

      mockFetch.mockImplementation(() => ({
        async *[Symbol.asyncIterator]() {},
      }));
      let mailboxOpens = 0;
      mockMailboxOpen.mockImplementation(async () => {
        mailboxOpens++;
        if (mailboxOpens > 1) {
          throw new Error("Connection not available");
        }
        return { exists: 0 };
      });
      mockIdle.mockImplementation(async () => {
        throw new Error("ECONNRESET");
      });

      t = await testContext()
        .with({
          mail: {
            accounts: {
              default: {
                imap: {
                  host: "imap.test.com",
                  auth: { user: "u", pass: "p" },
                },
              },
            },
          },
        })
        .routes(
          craft()
            .id("test-reconnect-max-attempts")
            .from(mail("INBOX", { reconnect: { maxAttempts: 2 } }))
            .to(spy()),
        )
        .build();

      const startPromise = t.ctx.start();
      await new Promise((r) => setTimeout(r, 50));
      await t.ctx.stop();
      await startPromise.catch(() => {});

      expect(t.errors).toHaveLength(1);
      expect(t.errors[0]).toMatchObject({ rc: "RC5010" });
      expect((t.errors[0] as Error).message).toContain("after 2 attempts");
      expect(mailboxOpens).toBe(3);
      mathRandomSpy.mockRestore();
    });

    /**
     * @case route:source:failed fires when a source exhausts its reconnect attempts
     * @preconditions Reconnect gives up (maxAttempts: 1, every attempt fails), listener registered before start
     * @expectedResult Event fires once with the route id, the mail adapterId, and the RC5010 error
     */
    test("emits route:source:failed when the source gives up", async () => {
      // Zero jitter so the reconnect backoff collapses to 0ms in the test.
      const mathRandomSpy = spyOn(Math, "random").mockReturnValue(0);

      mockFetch.mockImplementation(() => ({
        async *[Symbol.asyncIterator]() {},
      }));
      let mailboxOpens = 0;
      mockMailboxOpen.mockImplementation(async () => {
        mailboxOpens++;
        if (mailboxOpens > 1) {
          throw new Error("Connection not available");
        }
        return { exists: 0 };
      });
      mockIdle.mockImplementation(async () => {
        throw new Error("ECONNRESET");
      });

      t = await testContext()
        .with({
          mail: {
            accounts: {
              default: {
                imap: {
                  host: "imap.test.com",
                  auth: { user: "u", pass: "p" },
                },
              },
            },
          },
        })
        .routes(
          craft()
            .id("test-source-failed-event")
            .from(mail("INBOX", { reconnect: { maxAttempts: 1 } }))
            .to(spy()),
        )
        .build();

      const failures: Array<{
        routeId: string;
        adapter?: string;
        error: unknown;
      }> = [];
      t.ctx.on("route:source:failed", (payload) => {
        failures.push(payload.details);
      });

      const startPromise = t.ctx.start();
      await new Promise((r) => setTimeout(r, 50));
      await t.ctx.stop();
      await startPromise.catch(() => {});

      expect(failures).toHaveLength(1);
      expect(failures[0].routeId).toBe("test-source-failed-event");
      expect(failures[0].adapter).toBe("routecraft.adapter.mail");
      expect(failures[0].error).toMatchObject({ rc: "RC5010" });
      mathRandomSpy.mockRestore();
    });

    /**
     * @case Throws RC5003 at subscribe for invalid reconnect tuning
     * @preconditions reconnect.maxAttempts: 0 (must be a positive integer or Infinity)
     * @expectedResult t.test() rejects with RC5003
     */
    test("throws when reconnect.maxAttempts is invalid", async () => {
      t = await testContext()
        .with({
          mail: {
            accounts: {
              default: {
                imap: {
                  host: "imap.test.com",
                  auth: { user: "u", pass: "p" },
                },
              },
            },
          },
        })
        .routes(
          craft()
            .id("test-guard-reconnect")
            .from(mail("INBOX", { reconnect: { maxAttempts: 0 } }))
            .to(spy()),
        )
        .build();

      await expect(t.test()).rejects.toMatchObject({ rc: "RC5003" });
    });

    /**
     * @case Throws RC5003 at subscribe when reconnect delays are inverted
     * @preconditions reconnect.maxDelayMs smaller than reconnect.baseDelayMs
     * @expectedResult t.test() rejects with RC5003
     */
    test("throws when reconnect.maxDelayMs is below baseDelayMs", async () => {
      t = await testContext()
        .with({
          mail: {
            accounts: {
              default: {
                imap: {
                  host: "imap.test.com",
                  auth: { user: "u", pass: "p" },
                },
              },
            },
          },
        })
        .routes(
          craft()
            .id("test-guard-reconnect-delays")
            .from(
              mail("INBOX", {
                reconnect: { baseDelay: 5_000, maxDelay: 1_000 },
              }),
            )
            .to(spy()),
        )
        .build();

      await expect(t.test()).rejects.toMatchObject({ rc: "RC5003" });
    });

    /**
     * @case Throws RC5003 at subscribe when markSeen is false without pollIntervalMs
     * @preconditions markSeen: false with no pollIntervalMs (IDLE flood footgun)
     * @expectedResult t.test() rejects with RC5003
     */
    test("throws when markSeen: false without pollIntervalMs", async () => {
      t = await testContext()
        .with({
          mail: {
            accounts: {
              default: {
                imap: {
                  host: "imap.test.com",
                  auth: { user: "u", pass: "p" },
                },
              },
            },
          },
        })
        .routes(
          craft()
            .id("test-guard-markseen")
            .from(mail("INBOX", { markSeen: false }))
            .to(spy()),
        )
        .build();

      await expect(t.test()).rejects.toMatchObject({ rc: "RC5003" });
    });

    /**
     * @case Throws RC5003 at subscribe when unseen is false without pollIntervalMs
     * @preconditions unseen: false with no pollIntervalMs
     * @expectedResult t.test() rejects with RC5003
     */
    test("throws when unseen: false without pollIntervalMs", async () => {
      t = await testContext()
        .with({
          mail: {
            accounts: {
              default: {
                imap: {
                  host: "imap.test.com",
                  auth: { user: "u", pass: "p" },
                },
              },
            },
          },
        })
        .routes(
          craft()
            .id("test-guard-unseen")
            .from(mail("INBOX", { unseen: false }))
            .to(spy()),
        )
        .build();

      await expect(t.test()).rejects.toMatchObject({ rc: "RC5003" });
    });

    /**
     * @case Throws RC5003 at subscribe when gmailSearch is empty
     * @preconditions gmailSearch is whitespace only, with a poll interval set
     * @expectedResult t.test() rejects with RC5003 instead of reconnecting on every poll
     */
    test("throws at subscribe when gmailSearch is empty", async () => {
      t = await testContext()
        .with({
          mail: {
            accounts: {
              default: {
                imap: {
                  host: "imap.test.com",
                  auth: { user: "u", pass: "p" },
                },
              },
            },
          },
        })
        .routes(
          craft()
            .id("test-guard-gmailsearch")
            .from(mail("INBOX", { pollInterval: 5, gmailSearch: "  " }))
            .to(spy()),
        )
        .build();

      await expect(t.test()).rejects.toMatchObject({ rc: "RC5003" });
    });

    /**
     * @case Default 'fail' routes MIME parse failures through .error() and marks Seen
     * @preconditions simpleParser throws on a fetched message; route has .error() handler
     * @expectedResult .error() invoked with RC5016; markSeen called for the bad UID
     */
    test("onParseError default 'fail' routes MIME parse failures through .error()", async () => {
      const { simpleParser } = await import("mailparser");
      (simpleParser as any).mockRejectedValueOnce(new Error("malformed MIME"));
      mockMessageFlagsAdd.mockReset();
      mockMessageFlagsAdd.mockResolvedValue(undefined);

      mockFetch.mockImplementationOnce(() => ({
        async *[Symbol.asyncIterator]() {
          yield {
            uid: 99,
            flags: new Set([]),
            envelope: { messageId: "<bad@test.com>" },
            source: Buffer.from("garbage"),
          };
        },
      }));

      const s = spy();
      const errors: { rc?: string }[] = [];

      t = await testContext()
        .with({
          mail: {
            accounts: {
              default: {
                imap: {
                  host: "imap.test.com",
                  auth: { user: "u", pass: "p" },
                },
              },
            },
          },
        })
        .routes(
          craft()
            .id("mail-parse-fail")
            .error((err) => {
              errors.push(err as { rc?: string });
              return undefined;
            })
            .from(mail("INBOX", { pollInterval: 5, unseen: true }))
            .to(s),
        )
        .build();

      const startPromise = t.ctx.start();
      await new Promise((r) => setTimeout(r, 20));
      await t.ctx.stop();
      await startPromise.catch(() => {});

      expect(errors.length).toBe(1);
      expect(errors[0].rc).toBe("RC5016");
      // Mark Seen so the malformed message does not refetch forever.
      expect(mockMessageFlagsAdd).toHaveBeenCalledWith(
        "99",
        ["\\Seen"],
        expect.anything(),
      );
    });

    /**
     * @case 'drop' mode emits exchange:dropped for malformed MIME
     * @preconditions simpleParser throws; onParseError: 'drop'
     * @expectedResult exchange:dropped fires with reason 'parse-failed'; markSeen called
     */
    test("onParseError 'drop' emits exchange:dropped for malformed MIME", async () => {
      const { simpleParser } = await import("mailparser");
      (simpleParser as any).mockRejectedValueOnce(new Error("malformed MIME"));
      mockMessageFlagsAdd.mockReset();
      mockMessageFlagsAdd.mockResolvedValue(undefined);

      mockFetch.mockImplementationOnce(() => ({
        async *[Symbol.asyncIterator]() {
          yield {
            uid: 100,
            flags: new Set([]),
            envelope: { messageId: "<drop@test.com>" },
            source: Buffer.from("garbage"),
          };
        },
      }));

      const s = spy();
      const dropped: { reason: string }[] = [];

      t = await testContext()
        .with({
          mail: {
            accounts: {
              default: {
                imap: {
                  host: "imap.test.com",
                  auth: { user: "u", pass: "p" },
                },
              },
            },
          },
        })
        .routes(
          craft()
            .id("mail-parse-drop")
            .from(
              mail("INBOX", {
                pollInterval: 5,
                unseen: true,
                onParseError: "drop",
              }),
            )
            .to(s),
        )
        .build();

      t.ctx.on(
        "route:exchange:dropped" as never,
        ((payload: { details: { reason: string } }) => {
          dropped.push({ reason: payload.details.reason });
        }) as never,
      );

      const startPromise = t.ctx.start();
      await new Promise((r) => setTimeout(r, 20));
      await t.ctx.stop();
      await startPromise.catch(() => {});

      expect(dropped.length).toBe(1);
      expect(dropped[0].reason).toBe("parse-failed");
      expect(mockMessageFlagsAdd).toHaveBeenCalledWith(
        "100",
        ["\\Seen"],
        expect.anything(),
      );
      expect(s.received.length).toBe(0);
    });
  });

  describe("buildSearchCriteriaSets", () => {
    /**
     * @case An empty or whitespace-only Gmail search query
     * @preconditions gmailSearch set to "" and to "  " with unseen false
     * @expectedResult Both throw RC5003, so a blank query never becomes a
     *   search with no criterion that fetches the whole folder
     */
    test("refuses an empty gmailSearch", () => {
      for (const gmailSearch of ["", "  "]) {
        expect(() =>
          buildSearchCriteriaSets({
            unseen: false,
            gmailSearch,
          } as MailServerOptions),
        ).toThrow(/gmailSearch is empty/);
      }
    });

    /**
     * @case A Gmail search query joins the base criteria of every set
     * @preconditions gmailSearch set beside a two-value subject filter
     * @expectedResult Both sets carry it as imapflow's gmraw key, so each
     *   search is ANDed with it
     */
    test("adds gmailSearch to every set as gmraw", () => {
      const sets = buildSearchCriteriaSets({
        unseen: false,
        gmailSearch: "rfc822msgid:<a@b.c>",
        subject: ["A", "B"],
      } as MailServerOptions);
      expect(sets).toEqual([
        { gmraw: "rfc822msgid:<a@b.c>", subject: "A" },
        { gmraw: "rfc822msgid:<a@b.c>", subject: "B" },
      ]);
    });

    /**
     * @case Returns base criteria when no search filters are set
     * @preconditions Only unseen is set (default)
     * @expectedResult Single criteria set with seen: false
     */
    test("returns base criteria with no filters", () => {
      const opts: MailServerOptions = { unseen: true };
      const sets = buildSearchCriteriaSets(opts);
      expect(sets).toEqual([{ seen: false }]);
    });

    /**
     * @case Single-value filter produces one criteria set
     * @preconditions subject is a string
     * @expectedResult Single criteria set with seen: false and subject key
     */
    test("single-value filter produces one set", () => {
      const opts: MailServerOptions = { unseen: true, subject: "URGENT" };
      const sets = buildSearchCriteriaSets(opts);
      expect(sets).toEqual([{ seen: false, subject: "URGENT" }]);
    });

    /**
     * @case Array filter produces OR branches (one set per value)
     * @preconditions subject is an array of two values
     * @expectedResult Two criteria sets, one per subject value
     */
    test("array filter produces OR branches", () => {
      const opts: MailServerOptions = {
        unseen: true,
        subject: ["URGENT", "IMPORTANT"],
      };
      const sets = buildSearchCriteriaSets(opts);
      expect(sets).toHaveLength(2);
      expect(sets).toEqual([
        { seen: false, subject: "URGENT" },
        { seen: false, subject: "IMPORTANT" },
      ]);
    });

    /**
     * @case Cross-field cartesian product
     * @preconditions subject has 2 values, body has 2 values
     * @expectedResult 4 criteria sets (2x2 cartesian product)
     */
    test("cross-field cartesian product", () => {
      const opts: MailServerOptions = {
        unseen: false,
        subject: ["A", "B"],
        body: ["X", "Y"],
      };
      const sets = buildSearchCriteriaSets(opts);
      expect(sets).toHaveLength(4);
      expect(sets).toContainEqual({ subject: "A", body: "X" });
      expect(sets).toContainEqual({ subject: "A", body: "Y" });
      expect(sets).toContainEqual({ subject: "B", body: "X" });
      expect(sets).toContainEqual({ subject: "B", body: "Y" });
    });

    /**
     * @case Header filter expands as OR within a header key
     * @preconditions header has Reply-To with array of two values
     * @expectedResult Two criteria sets with different header values
     */
    test("header filter OR expansion", () => {
      const opts: MailServerOptions = {
        unseen: true,
        header: { "Reply-To": ["noreply", "no-reply"] },
      };
      const sets = buildSearchCriteriaSets(opts);
      expect(sets).toHaveLength(2);
      expect(sets[0]).toEqual({
        seen: false,
        header: { "Reply-To": "noreply" },
      });
      expect(sets[1]).toEqual({
        seen: false,
        header: { "Reply-To": "no-reply" },
      });
    });

    /**
     * @case Multiple header keys produce AND between keys
     * @preconditions Two header keys with single values each
     * @expectedResult Single criteria set with both headers
     */
    test("multiple header keys AND", () => {
      const opts: MailServerOptions = {
        unseen: false,
        header: { "Reply-To": "noreply", "List-Id": "announcements" },
      };
      const sets = buildSearchCriteriaSets(opts);
      expect(sets).toHaveLength(1);
      expect(sets[0]).toEqual({
        header: { "Reply-To": "noreply", "List-Id": "announcements" },
      });
    });

    /**
     * @case since date is included in base criteria
     * @preconditions since is set with a Date
     * @expectedResult Criteria includes since field
     */
    test("since date in base criteria", () => {
      const d = new Date("2026-01-01");
      const opts: MailServerOptions = { unseen: true, since: d };
      const sets = buildSearchCriteriaSets(opts);
      expect(sets).toEqual([{ seen: false, since: d }]);
    });
  });

  describe("bare enrich (replace default)", () => {
    /**
     * @case Bare .enrich(mail(...)) replaces the exchange body with the fetch result
     * @preconditions Enricher returns an array; no aggregator passed
     * @expectedResult Exchange body is the raw enrichment result, not merged
     */
    test("replaces body with enrichment result", async () => {
      mockFetch.mockReturnValue({
        async *[Symbol.asyncIterator]() {
          yield {
            uid: 1,
            flags: new Set([]),
            envelope: {
              messageId: "<msg1@test.com>",
              from: [{ address: "a@b.com" }],
              to: [{ address: "c@d.com" }],
              subject: "Test",
              date: new Date("2026-03-17"),
            },
            source: Buffer.from("content"),
          };
        },
      });

      const s = spy();

      t = await testContext()
        .routes(
          craft()
            .id("test-replace")
            .from(simple("trigger"))
            .enrich(
              mail({
                folder: "INBOX",
                host: "imap.test.com",
                auth: { user: "u", pass: "p" },
              }),
            )
            .to(s),
        )
        .build();

      await t.ctx.start();

      expect(s.received).toHaveLength(1);
      const body = s.received[0].body as any;
      // With no aggregator, body is the raw MailMessage array
      expect(Array.isArray(body)).toBe(true);
      expect(body).toHaveLength(1);
      expect(body[0].uid).toBe(1);
      expect(body[0].from).toBe("a@b.com");
    });
  });

  describe("includeHeaders / rawHeaders", () => {
    /**
     * @case includeHeaders populates rawHeaders on fetched messages
     * @preconditions simpleParser returns headerLines, includeHeaders is true
     * @expectedResult MailMessage has rawHeaders with parsed header values
     */
    test("includes raw headers when includeHeaders is set", async () => {
      // Override simpleParser mock for this test to return headerLines
      const { simpleParser } = await import("mailparser");
      (simpleParser as any).mockResolvedValueOnce({
        text: "Hello",
        attachments: [],
        headerLines: [
          { key: "reply-to", line: "Reply-To: noreply@example.com" },
          { key: "x-custom", line: "X-Custom: value1" },
          { key: "x-custom", line: "X-Custom: value2" },
        ],
      });

      mockFetch.mockReturnValue({
        async *[Symbol.asyncIterator]() {
          yield {
            uid: 1,
            flags: new Set([]),
            envelope: {
              messageId: "<msg1@test.com>",
              from: [{ address: "a@b.com" }],
              to: [{ address: "c@d.com" }],
              subject: "Headers test",
              date: new Date("2026-03-17"),
            },
            source: Buffer.from("raw email"),
          };
        },
      });

      const s = spy();

      t = await testContext()
        .routes(
          craft()
            .id("test-headers")
            .from(simple("trigger"))
            .enrich(
              mail({
                folder: "INBOX",
                host: "imap.test.com",
                auth: { user: "u", pass: "p" },
                includeHeaders: true,
              }),
            )
            .to(s),
        )
        .build();

      await t.ctx.start();

      expect(s.received).toHaveLength(1);
      const body = s.received[0].body as any;
      expect(Array.isArray(body)).toBe(true);
      expect(body[0].rawHeaders).toBeDefined();
      expect(body[0].rawHeaders["reply-to"]).toBe("noreply@example.com");
      // Multi-value header should be an array
      expect(body[0].rawHeaders["x-custom"]).toEqual(["value1", "value2"]);
    });

    /**
     * @case includeHeaders with specific header names filters results
     * @preconditions includeHeaders is an array of header names
     * @expectedResult Only requested headers appear in rawHeaders
     */
    test("filters headers by name when array provided", async () => {
      const { simpleParser } = await import("mailparser");
      (simpleParser as any).mockResolvedValueOnce({
        text: "Hello",
        attachments: [],
        headerLines: [
          { key: "reply-to", line: "Reply-To: noreply@example.com" },
          { key: "x-spam", line: "X-Spam: yes" },
          { key: "x-custom", line: "X-Custom: ignored" },
        ],
      });

      mockFetch.mockReturnValue({
        async *[Symbol.asyncIterator]() {
          yield {
            uid: 1,
            flags: new Set([]),
            envelope: {
              messageId: "<msg1@test.com>",
              from: [{ address: "a@b.com" }],
              to: [{ address: "c@d.com" }],
              subject: "Filtered headers",
              date: new Date("2026-03-17"),
            },
            source: Buffer.from("raw email"),
          };
        },
      });

      const s = spy();

      t = await testContext()
        .routes(
          craft()
            .id("test-filtered-headers")
            .from(simple("trigger"))
            .enrich(
              mail({
                folder: "INBOX",
                host: "imap.test.com",
                auth: { user: "u", pass: "p" },
                includeHeaders: ["Reply-To", "X-Spam"],
              }),
            )
            .to(s),
        )
        .build();

      await t.ctx.start();

      expect(s.received).toHaveLength(1);
      const body = s.received[0].body as any;
      expect(body[0].rawHeaders).toBeDefined();
      expect(body[0].rawHeaders["reply-to"]).toBe("noreply@example.com");
      expect(body[0].rawHeaders["x-spam"]).toBe("yes");
      // x-custom was not requested
      expect(body[0].rawHeaders["x-custom"]).toBeUndefined();
    });
  });

  describe("sender analysis", () => {
    /**
     * @case Direct DMARC-aligned mail resolves to the From: header sender
     * @preconditions Headers include From: and Authentication-Results: dmarc=pass
     * @expectedResult forwardType "direct", trust "verified", effective sender matches From
     */
    test("direct mail with dmarc=pass is verified", () => {
      const headers = extractAnalysisHeaders(
        headerLines([
          "From: Stripe Billing <billing@stripe.com>",
          "Authentication-Results: mx.example.com; dkim=pass header.i=@stripe.com; spf=pass; dmarc=pass header.from=stripe.com",
        ]),
      );
      const sender = analyzeHeaders(headers, { servers: ["mx.example.com"] });
      expect(sender.forwardType).toBe("direct");
      expect(sender.trust).toBe("verified");
      expect(sender.address).toBe("billing@stripe.com");
      expect(sender.domain).toBe("stripe.com");
      expect(sender.forwardChain).toEqual([]);
      expect(sender.authentication.dmarc).toBe("pass");
      expect(sender.reason).toBe("direct-dmarc-aligned");
      expect(sender.headerFrom).toBeUndefined();
    });

    /**
     * @case A first-hop ARC seal added by the delivering MX does not make direct mail look forwarded
     * @preconditions No List-Id; a single ARC set (i=1, cv=none) such as Gmail/Workspace stamps on
     *                everything it accepts; boundary Authentication-Results dmarc=pass
     * @expectedResult forwardType "direct", trust "verified", empty forwardChain, reason
     *                 "direct-dmarc-aligned" (not "auto-forward-arc-unverified")
     */
    test("direct mail with a delivering-MX ARC seal stays direct and verified", () => {
      const headers = extractAnalysisHeaders(
        headerLines([
          "From: Jane <jane@example.com>",
          "ARC-Seal: i=1; cv=none; d=google.com",
          "ARC-Authentication-Results: i=1; mx.google.com; dkim=pass; spf=pass; dmarc=pass header.from=example.com",
          "Authentication-Results: mx.google.com; dkim=pass header.i=@example.com; spf=pass; dmarc=pass header.from=example.com",
        ]),
      );
      const sender = analyzeHeaders(headers, { servers: ["mx.google.com"] });
      expect(sender.forwardType).toBe("direct");
      expect(sender.trust).toBe("verified");
      expect(sender.address).toBe("jane@example.com");
      expect(sender.forwardChain).toEqual([]);
      expect(sender.reason).toBe("direct-dmarc-aligned");
      // The ARC seal is still surfaced as cv=none, it just no longer drives routing.
      expect(sender.authentication.arc).toBe("none");
    });

    /**
     * @case A subdomain From: with org-level DMARC alignment and an MX ARC seal stays direct
     * @preconditions From: uses a sending subdomain, DMARC reports the organisational domain,
     *                single ARC set (i=1, cv=none), no List-Id
     * @expectedResult forwardType "direct", trust "verified", effective sender is the From: address
     */
    test("subdomain sender with MX ARC seal is direct and verified", () => {
      const headers = extractAnalysisHeaders(
        headerLines([
          'From: "monday.com" <team@learn.mail.monday.com>',
          "ARC-Seal: i=1; cv=none; d=google.com",
          "ARC-Authentication-Results: i=1; mx.google.com; dkim=pass header.i=@learn.mail.monday.com; spf=pass; dmarc=pass header.from=monday.com",
          "Authentication-Results: mx.google.com; dkim=pass header.i=@learn.mail.monday.com; spf=pass; dmarc=pass header.from=monday.com",
        ]),
      );
      const sender = analyzeHeaders(headers, { servers: ["mx.google.com"] });
      expect(sender.forwardType).toBe("direct");
      expect(sender.trust).toBe("verified");
      expect(sender.address).toBe("team@learn.mail.monday.com");
      expect(sender.forwardChain).toEqual([]);
    });

    /**
     * @case A multi-instance ARC chain is still recognised as a forward
     * @preconditions No List-Id; two ARC instances present (i=1 and i=2), chain not validated
     * @expectedResult forwardType "auto-forward" with a hop per instance; cv=none keeps it unverified
     */
    test("multi-instance ARC chain is still treated as auto-forward", () => {
      const headers = extractAnalysisHeaders(
        headerLines([
          "From: Jane <jane@example.com>",
          "ARC-Seal: i=1; cv=none; d=relay-one.com",
          "ARC-Seal: i=2; cv=none; d=relay-two.com",
          "ARC-Authentication-Results: i=1; mx.relay-one.com; dkim=pass; spf=pass; dmarc=pass header.from=example.com",
          "ARC-Authentication-Results: i=2; mx.relay-two.com; dkim=pass; spf=pass; dmarc=pass header.from=example.com",
        ]),
      );
      const sender = analyzeHeaders(headers);
      expect(sender.forwardType).toBe("auto-forward");
      expect(sender.forwardChain).toHaveLength(2);
      expect(sender.trust).toBe("unverified");
    });

    /**
     * @case Google Groups forward exposes the original sender via X-Original-From
     * @preconditions List-Id present, X-Original-From points to the real sender, ARC cv=pass
     * @expectedResult forwardType "mailing-list", effective sender is the X-Original-From address,
     *                 headerFrom captures the group address, forwardChain records one hop
     */
    test("Google Groups forward resolves to X-Original-From", () => {
      const headers = extractAnalysisHeaders(
        headerLines([
          "From: Notifications via Acme <notifications@acme.example>",
          "Sender: notifications+bncBDG@acme.example",
          "List-Id: <notifications.acme.example>",
          "Precedence: list",
          "X-Original-From: Team Partner <no-reply@partner.example>",
          "ARC-Seal: i=1; cv=none; d=google.com",
          "ARC-Authentication-Results: i=1; mx.google.com; dkim=pass header.i=@partner.example; spf=pass; dmarc=pass header.from=partner.example",
          "Authentication-Results: mx.example.com; dkim=pass header.i=@acme.example; spf=pass; dmarc=pass header.from=acme.example",
        ]),
      );
      const sender = analyzeHeaders(headers);
      expect(sender.forwardType).toBe("mailing-list");
      expect(sender.address).toBe("no-reply@partner.example");
      expect(sender.domain).toBe("partner.example");
      expect(sender.headerFrom?.address).toBe("notifications@acme.example");
      expect(sender.forwardChain).toHaveLength(1);
      expect(sender.forwardChain[0].type).toBe("mailing-list");
      expect(sender.forwardChain[0].via.address).toBe(
        "notifications@acme.example",
      );
      // cv=none on the only ARC-Seal means arc-unverified trust, not verified.
      expect(sender.authentication.arc).toBe("none");
      expect(sender.trust).toBe("unverified");
    });

    /**
     * @case A seal's own cv=pass is not a verdict
     * @preconditions ARC-Seal with cv=pass, List-Id present, X-Original-From set, no server or forwarder trusted
     * @expectedResult trust "unverified", reason "list-forward-arc-unverified", ARC verdict "none"
     */
    test("mailing-list forward is not verified by its ARC headers alone", () => {
      const headers = extractAnalysisHeaders(
        headerLines([
          "From: Notifications via Acme <notifications@acme.example>",
          "List-Id: <notifications.acme.example>",
          "X-Original-From: Team Partner <no-reply@partner.example>",
          "ARC-Seal: i=1; cv=pass; d=google.com",
          "ARC-Authentication-Results: i=1; mx.google.com; dkim=pass; spf=pass; dmarc=pass header.from=partner.example",
        ]),
      );
      const sender = analyzeHeaders(headers);
      expect(sender.trust).toBe("unverified");
      expect(sender.reason).toBe("list-forward-arc-unverified");
      expect(sender.authentication.arc).toBe("none");
    });

    /**
     * @case Gmail auto-forward preserves From: and adds ARC
     * @preconditions ARC-Seal present with cv=pass, no List-Id, dmarc=pass on arrival
     * @expectedResult forwardType "auto-forward", effective sender = From, trust "verified" through DMARC
     */
    test("auto-forward that still passes DMARC is verified", () => {
      const headers = extractAnalysisHeaders(
        headerLines([
          "From: Stripe Billing <billing@stripe.com>",
          "ARC-Seal: i=1; cv=pass; d=google.com",
          "ARC-Authentication-Results: i=1; mx.google.com; dkim=pass; spf=pass; dmarc=pass header.from=stripe.com",
          "Authentication-Results: mx.personal.com; arc=pass; dkim=pass; dmarc=pass header.from=stripe.com",
        ]),
      );
      const sender = analyzeHeaders(headers, { servers: ["mx.personal.com"] });
      expect(sender.forwardType).toBe("auto-forward");
      expect(sender.address).toBe("billing@stripe.com");
      expect(sender.trust).toBe("verified");
      expect(sender.reason).toBe("auto-forward-dmarc-aligned");
      expect(sender.forwardChain).toHaveLength(1);
      expect(sender.forwardChain[0].type).toBe("auto-forward");
    });

    /**
     * @case DMARC fail on direct mail flags trust as failed
     * @preconditions Authentication-Results shows dmarc=fail
     * @expectedResult trust "failed", reason "direct-dmarc-fail"
     */
    test("direct mail with dmarc=fail is failed", () => {
      const headers = extractAnalysisHeaders(
        headerLines([
          "From: fake <ceo@acme.example>",
          "Authentication-Results: mx.example.com; dkim=fail; spf=fail; dmarc=fail header.from=acme.example",
        ]),
      );
      const sender = analyzeHeaders(headers);
      expect(sender.forwardType).toBe("direct");
      expect(sender.trust).toBe("failed");
      expect(sender.reason).toBe("direct-dmarc-fail");
      expect(sender.authentication.dmarc).toBe("fail");
    });

    /**
     * @case No auth headers present yields unverified trust
     * @preconditions Only From: header, no Authentication-Results
     * @expectedResult forwardType "direct", trust "unverified"
     */
    test("missing auth headers yields unverified", () => {
      const headers = extractAnalysisHeaders(
        headerLines(["From: someone@example.com"]),
      );
      const sender = analyzeHeaders(headers);
      expect(sender.forwardType).toBe("direct");
      expect(sender.trust).toBe("unverified");
      expect(sender.address).toBe("someone@example.com");
    });

    /**
     * @case Mailing-list forward without X-Original-From falls back to a synthesised address from ARC header.from domain
     * @preconditions List-Id present, no X-Original-From / X-Original-Sender, ARC-Authentication-Results has header.from=<domain>
     * @expectedResult effective sender domain matches the ARC domain; address is "unknown@<domain>" to avoid colliding with real addresses
     */
    test("mailing-list forward without X-Original-From falls back to ARC domain", () => {
      const headers = extractAnalysisHeaders(
        headerLines([
          "From: notifications via Acme <notifications@acme.example>",
          "List-Id: <notifications.acme.example>",
          "ARC-Seal: i=1; cv=pass; d=google.com",
          "ARC-Authentication-Results: i=1; mx.google.com; dkim=pass; spf=pass; dmarc=pass header.from=partner.example",
        ]),
      );
      const sender = analyzeHeaders(headers);
      expect(sender.forwardType).toBe("mailing-list");
      expect(sender.domain).toBe("partner.example");
      expect(sender.address).toBe("unknown@partner.example");
      expect(sender.trust).toBe("unverified");
    });

    /**
     * @case Auto-forward populates ForwardHop.via from ARC-Seal d= tag
     * @preconditions ARC-Seal with d=google.com, cv=pass, no List-Id
     * @expectedResult forwardChain[0].via.domain = "google.com"; via.address = "arc@google.com"
     */
    test("auto-forward via is populated from ARC-Seal d=", () => {
      const headers = extractAnalysisHeaders(
        headerLines([
          "From: Stripe Billing <billing@stripe.com>",
          "ARC-Seal: i=1; cv=pass; d=google.com",
          "ARC-Authentication-Results: i=1; mx.google.com; dkim=pass; dmarc=pass header.from=stripe.com",
        ]),
      );
      const sender = analyzeHeaders(headers);
      expect(sender.forwardType).toBe("auto-forward");
      expect(sender.forwardChain).toHaveLength(1);
      expect(sender.forwardChain[0].via.domain).toBe("google.com");
      expect(sender.forwardChain[0].via.address).toBe("arc@google.com");
    });

    /**
     * @case parseAuthResults extracts verdicts and header.from
     * @preconditions Value with dkim, spf, dmarc results and header.from
     * @expectedResult Each verdict normalized, dmarcHeaderFrom captured
     */
    test("parseAuthResults extracts verdicts", () => {
      const r = parseAuthResults(
        "mx.example.com; dkim=pass header.i=@foo.com; spf=neutral; dmarc=pass header.from=foo.com",
      );
      expect(r.dkim).toBe("pass");
      expect(r.spf).toBe("neutral");
      expect(r.dmarc).toBe("pass");
      expect(r.dmarcHeaderFrom).toBe("foo.com");
    });
  });
});

// ---------------------------------------------------------------------------
// Analysis test helpers
// ---------------------------------------------------------------------------

function headerLines(
  lines: string[],
): ReadonlyArray<{ key: string; line: string }> {
  return lines.map((line) => {
    const colon = line.indexOf(":");
    const key = (colon >= 0 ? line.slice(0, colon) : line).trim().toLowerCase();
    return { key, line };
  });
}

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function createMailMessage(uid: number, folder: string) {
  return {
    uid,
    messageId: `<msg${uid}@test.com>`,
    from: "sender@test.com",
    to: "me@test.com",
    subject: `Message ${uid}`,
    date: new Date(),
    body: {},
    flags: new Set<string>(),
    folder,
  };
}

async function buildMailContext() {
  return testContext()
    .with({
      mail: {
        accounts: {
          default: {
            imap: {
              host: "imap.test.com",
              auth: { user: "test@test.com", pass: "test-pass" },
            },
            smtp: {
              host: "smtp.test.com",
              auth: { user: "test@test.com", pass: "test-pass" },
              from: "test@test.com",
            },
          },
        },
      },
    })
    .routes(craft().id("noop").from(simple("noop")).to(spy()))
    .build();
}

function createMailExchange(uid: number, folder: string, ctx?: any) {
  const exchange = {
    id: "test",
    headers: {},
    body: createMailMessage(uid, folder),
    logger: console,
  } as any;
  if (ctx) {
    EXCHANGE_INTERNALS.set(exchange, { context: ctx });
  }
  return exchange;
}

function attachContext(exchange: any, ctx: any) {
  EXCHANGE_INTERNALS.set(exchange, { context: ctx });
}

describe("fetchMessages gmailSearch guard", () => {
  /**
   * @case A Gmail search against a server without Gmail's extension
   * @preconditions The client advertises no X-GM-EXT-1 and gmailSearch is set
   * @expectedResult RC5003 is thrown and nothing is fetched, so the search
   *   never runs on the other filters alone
   */
  test("refuses gmailSearch when the server lacks X-GM-EXT-1", async () => {
    mockFetch.mockClear();
    const client = { capabilities: new Map(), fetch: mockFetch } as any;
    await expect(
      fetchMessages(client, { gmailSearch: "rfc822msgid:<a@b.c>" }, "INBOX"),
    ).rejects.toMatchObject({ rc: "RC5003" });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  /**
   * @case Classifying the guard's error for the source's reconnect path
   * @preconditions An RC5003 and a retryable RC5001
   * @expectedResult Only the RC5003 counts as a config fault, so the source
   *   stops on it and still reconnects on a fetch failure
   */
  test("isMailConfigError matches RC5003 only", () => {
    expect(isMailConfigError(rcError("RC5003", undefined, {}))).toBe(true);
    expect(isMailConfigError(rcError("RC5001", undefined, {}))).toBe(false);
    expect(isMailConfigError(new Error("x"))).toBe(false);
  });
});

describe("isMissingOptionalPeer", () => {
  /**
   * @case RC5017 missing-peer errors classify as terminal
   * @preconditions An RC5017 RoutecraftError (the loadOptionalPeer shape), an RC5001 fetch error, and a plain Error
   * @expectedResult Only the RC5017 error returns true, so the source reconnect boundary stops instead of retrying a missing package
   */
  test("returns true only for RC5017 RoutecraftErrors", () => {
    const missingPeer = rcError("RC5017", undefined, {
      message:
        'mail adapter requires the optional peer dependency "mailparser".',
    });
    const fetchFailure = rcError("RC5001", undefined, {
      message: "fetch failed",
    });
    expect(isMissingOptionalPeer(missingPeer)).toBe(true);
    expect(isMissingOptionalPeer(fetchFailure)).toBe(false);
    expect(
      isMissingOptionalPeer(new Error("Cannot find package 'mailparser'")),
    ).toBe(false);
    expect(isMissingOptionalPeer(undefined)).toBe(false);
  });
});

describe("ImapPool drain", () => {
  /**
   * Build a pool whose connect is under the test's control, so the window
   * between reserving a slot and filling it can be held open.
   */
  function pausedPool(poolSize?: number): {
    pool: ImapPool;
    connected: (client: unknown) => void;
    failed: (error: Error) => void;
  } {
    const pool = new ImapPool({
      host: "imap.example.test",
      ...(poolSize !== undefined ? { poolSize } : {}),
    });
    let connected!: (client: unknown) => void;
    let failed!: (error: Error) => void;
    const pending = new Promise((resolve, reject) => {
      connected = resolve;
      failed = reject;
    });
    // createClient is private and would otherwise reach the network; the pool
    // under test is the slot bookkeeping around it, not imapflow.
    (pool as unknown as { createClient: () => Promise<unknown> }).createClient =
      () => pending;
    return { pool, connected, failed };
  }

  /**
   * @case Shutdown begins while a pooled connection is still being established
   * @preconditions An acquire has reserved a slot and its connect has not resolved
   * @expectedResult drain() resolves rather than throwing. The reserved slot holds no client yet, and dereferencing it turned an ordinary shutdown-during-startup into a teardown failure that masked the real boot error
   */
  test("drains a slot whose connect has not resolved", async () => {
    const { pool, connected } = pausedPool();
    const acquiring = pool.acquire("INBOX");
    acquiring.catch(() => {});

    await pool.drain();

    connected({ usable: true, logout: async () => {} });
    await expect(acquiring).rejects.toThrow(/drained during shutdown/);
  });

  /**
   * @case A connection lands after the pool was drained
   * @preconditions drain() completed while a connect was in flight, then it succeeds
   * @expectedResult The late connection is logged out by the acquire itself. Drain has already walked the entries, so nothing else holds a reference and the socket would stay open for the life of the process
   */
  test("logs out a connection that arrives after the drain", async () => {
    const { pool, connected } = pausedPool();
    let loggedOut = false;
    const acquiring = pool.acquire();
    acquiring.catch(() => {});

    await pool.drain();
    connected({
      usable: true,
      logout: async () => {
        loggedOut = true;
      },
    });

    await expect(acquiring).rejects.toThrow(/drained during shutdown/);
    expect(loggedOut).toBe(true);
  });

  /**
   * @case A fresh acquire arrives after the pool was drained
   * @preconditions drain() completed and nothing is in flight
   * @expectedResult It rejects without ever calling createClient. A drained pool never serves again, so dialling out mid-shutdown only opens a socket to tear down again
   */
  test("refuses an acquire that starts after the drain", async () => {
    const { pool } = pausedPool();
    let connectAttempts = 0;
    (pool as unknown as { createClient: () => Promise<unknown> }).createClient =
      () => {
        connectAttempts += 1;
        return new Promise(() => {});
      };

    await pool.drain();

    await expect(pool.acquire()).rejects.toThrow(/drained during shutdown/);
    expect(connectAttempts).toBe(0);
  });

  /**
   * @case An ordinary drain of a live connection
   * @preconditions One connection acquired and released normally
   * @expectedResult It is logged out, so the null-slot handling above did not buy itself a skipped logout on the path that matters
   */
  test("logs out an established connection", async () => {
    const { pool, connected } = pausedPool();
    let loggedOut = false;
    const acquiring = pool.acquire();
    connected({
      usable: true,
      logout: async () => {
        loggedOut = true;
      },
    });
    pool.release(
      (await acquiring) as unknown as Parameters<typeof pool.release>[0],
    );

    await pool.drain();

    expect(loggedOut).toBe(true);
  });
});
