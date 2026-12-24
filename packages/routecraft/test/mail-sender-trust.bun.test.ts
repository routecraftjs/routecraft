import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { promises as dns } from "node:dns";
import { sealMessage } from "mailauth";
import {
  analyzeHeaders,
  analyzeSender,
  extractAnalysisHeaders,
  parseAddress,
  parseAuthResults,
  type MailSender,
  type MailTrusted,
} from "../src/adapters/mail/analysis.ts";
import { MailClientManager } from "../src/adapters/mail/client-manager.ts";
import { fetchMessages } from "../src/adapters/mail/shared.ts";
import { verifyStrict } from "../src/adapters/mail/strict-verify.ts";

const TRUSTED: MailTrusted = {
  servers: ["mx.receiver.test"],
  forwarders: ["lists.test"],
};

const PASS =
  "Authentication-Results: mx.receiver.test; dmarc=pass header.from=partner.test";

/** Header lines the way mailparser hands them over. */
function read(lines: string[]): Record<string, string | string[]> {
  return extractAnalysisHeaders(
    lines.map((line) => ({ key: line.slice(0, line.indexOf(":")), line })),
  );
}

/** A list post from partner.test, rewritten and sealed by lists.test. */
function listPost(
  overrides: {
    results?: string | null;
    sealer?: string;
    original?: string;
    seen?: string;
    extra?: string[];
  } = {},
): string[] {
  const {
    results = "mx.receiver.test; arc=pass (i=1); dmarc=pass header.from=lists.test",
    sealer = "lists.test",
    original = "jane@partner.test",
    seen = "dmarc=pass header.from=partner.test",
    extra = [],
  } = overrides;
  return [
    ...(results === null ? [] : [`Authentication-Results: ${results}`]),
    ...extra,
    `ARC-Seal: i=1; a=rsa-sha256; cv=none; d=${sealer}; s=sel; b=AAAA`,
    `ARC-Authentication-Results: i=1; mx.${sealer}; ${seen}`,
    "From: Jane via Team <team@lists.test>",
    "List-Id: <team.lists.test>",
    `X-Original-From: Jane <${original}>`,
  ];
}

describe("trust in forwarded mail", () => {
  /**
   * @case The receiving server and the forwarder are both trusted
   * @preconditions Named server reports arc=pass, the only signer is a trusted forwarder that saw partner.test pass DMARC
   * @expectedResult The original sender is verified
   */
  test("verifies the original sender through a trusted forwarder", () => {
    const sender = analyzeHeaders(read(listPost()), TRUSTED);

    expect(sender.address).toBe("jane@partner.test");
    expect(sender.trust).toBe("verified");
    expect(sender.reason).toBe("list-forward-arc-verified");
    expect(sender.authentication.arc).toBe("pass");
  });

  const refused: Array<[string, string[], MailTrusted | undefined]> = [
    ["nothing is trusted", listPost(), undefined],
    ["no server is named", listPost(), { forwarders: ["lists.test"] }],
    [
      "the list of servers is empty",
      listPost(),
      { servers: [], forwarders: ["lists.test"] },
    ],
    ["no forwarder is named", listPost(), { servers: ["mx.receiver.test"] }],
    ["the signer is not listed", listPost({ sealer: "other.test" }), TRUSTED],
    [
      "the signer is under a listed name",
      listPost({ sealer: "sub.lists.test" }),
      TRUSTED,
    ],
    [
      "the results carry another server's name",
      listPost({ results: "mx.other.test; arc=pass" }),
      TRUSTED,
    ],
    ["the results carry no name", listPost({ results: "arc=pass" }), TRUSTED],
    ["there are no results", listPost({ results: null }), TRUSTED],
    [
      "the server did not report on ARC",
      listPost({ results: "mx.receiver.test; dmarc=none" }),
      TRUSTED,
    ],
    [
      "the forwarder saw another domain",
      listPost({ seen: "dmarc=pass header.from=other.test" }),
      TRUSTED,
    ],
    [
      "the forwarder saw a subdomain of the sender's domain",
      listPost({ seen: "dmarc=pass header.from=sub.partner.test" }),
      TRUSTED,
    ],
    [
      "the forwarder saw DMARC fail",
      listPost({ seen: "dmarc=fail header.from=partner.test" }),
      TRUSTED,
    ],
    [
      "the forwarder named no domain",
      listPost({ seen: "dmarc=pass" }),
      TRUSTED,
    ],
    [
      "one of two signers is not listed",
      listPost({
        extra: [
          "ARC-Seal: i=2; cv=pass; d=other.test",
          "ARC-Authentication-Results: i=2; mx.other.test; arc=pass",
        ],
      }),
      TRUSTED,
    ],
    ...["ARC-Seal  :", "ARC-Seal\t \t:", "\u000bARC-Seal:"].map(
      (name): [string, string[], MailTrusted] => [
        `a second signer is not listed, written ${JSON.stringify(name)}`,
        listPost({ extra: [`${name} i=2; cv=pass; d=other.test`] }),
        TRUSTED,
      ],
    ),
    [
      "an instance appears twice",
      listPost({
        extra: [
          "ARC-Authentication-Results: i=1; mx.lists.test; dmarc=pass header.from=partner.test",
        ],
      }),
      TRUSTED,
    ],
    [
      "an instance is missing",
      listPost({
        extra: [
          "ARC-Seal: i=3; cv=pass; d=lists.test",
          "ARC-Authentication-Results: i=3; mx.lists.test; arc=pass",
        ],
      }),
      TRUSTED,
    ],
    [
      "a seal repeats a tag",
      listPost({ sealer: "lists.test; d=other.test" }),
      TRUSTED,
    ],
    [
      "a seal repeats a tag between parentheses",
      listPost({ sealer: "lists.test; z=(; d=other.test; y=)" }),
      TRUSTED,
    ],
    [
      "a seal has text outside its grammar",
      listPost({ sealer: "lists.test; d\u00a0=other.test" }),
      TRUSTED,
    ],
    [
      "a line without a colon follows the seal",
      listPost({ sealer: "lists.test;" }).flatMap((line) =>
        line.startsWith("ARC-Seal") ? [line, "z=1; d=other.test"] : [line],
      ),
      TRUSTED,
    ],
    [
      "the original sender is named twice",
      listPost({ extra: ["X-Original-From: ann@partner.test"] }),
      TRUSTED,
    ],
    [
      "From is still in the domain the forwarder saw",
      listPost().map((line) =>
        line.startsWith("From:") ? "From: ann@partner.test" : line,
      ),
      TRUSTED,
    ],
    [
      "the message has a second From header",
      listPost({ extra: ["From: ann@third.test"] }),
      TRUSTED,
    ],
  ];

  /**
   * @case Every condition for believing a forwarder is required
   * @preconditions The verified case above with one condition taken away
   * @expectedResult The original sender is unverified
   */
  test.each(refused)("does not verify when %s", (_name, lines, trusted) => {
    expect(analyzeHeaders(read(lines), trusted).trust).toBe("unverified");
  });

  /**
   * @case A DMARC failure on arrival is not excused by ARC headers
   * @preconditions Unchanged From, dmarc=fail on arrival, a seal with cv=pass by a signer that is not trusted
   * @expectedResult trust "failed"
   */
  test("fails when DMARC fails and no trusted forwarder vouches", () => {
    const sender = analyzeHeaders(
      read([
        "Authentication-Results: mx.receiver.test; dmarc=fail header.from=partner.test",
        "ARC-Seal: i=1; cv=pass; d=other.test",
        "From: jane@partner.test",
      ]),
    );

    expect(sender.trust).toBe("failed");
    expect(sender.reason).toBe("auto-forward-dmarc-fail");
  });

  /**
   * @case A trusted forwarder outweighs a DMARC failure caused by forwarding
   * @preconditions Unchanged From, dmarc=fail and arc=pass on arrival, the trusted signer saw DMARC pass
   * @expectedResult trust "verified"
   */
  test("verifies a forward whose DMARC broke on the way", () => {
    const sender = analyzeHeaders(
      read([
        "Authentication-Results: mx.receiver.test; arc=pass; dmarc=fail header.from=partner.test",
        "ARC-Seal: i=2; cv=pass; d=lists.test",
        "ARC-Authentication-Results: i=2; mx.lists.test; arc=pass",
        "ARC-Seal: i=1; cv=none; d=lists.test",
        "ARC-Authentication-Results: i=1; mx.lists.test; dmarc=pass header.from=partner.test",
        "From: jane@mail.partner.test",
      ]),
      TRUSTED,
    );

    expect(sender.trust).toBe("verified");
    expect(sender.forwardChain.map((hop) => hop.arcInstance)).toEqual([2, 1]);
  });

  /**
   * @case A broken chain is a failure
   * @preconditions The trusted list post, but the receiving server reports arc=fail
   * @expectedResult trust "failed"
   */
  test("fails when the receiving server reports a broken chain", () => {
    const sender = analyzeHeaders(
      read(listPost({ results: "mx.receiver.test; arc=fail" })),
      TRUSTED,
    );

    expect(sender.trust).toBe("failed");
    expect(sender.reason).toBe("list-forward-arc-fail");
  });
});

describe("the trusted option", () => {
  /**
   * @case The option set on a mail source reaches the analysis
   * @preconditions Options resolved by the client manager with and without `trusted`, and one raw list post fetched with each
   * @expectedResult The sender is verified with it and unverified without it
   */
  test.each([
    [TRUSTED, "verified"],
    [undefined, "unverified"],
  ] as const)("given %j the sender is %s", async (trusted, expected) => {
    const options = new MailClientManager({}).resolveImapOptions(undefined, {
      ...(trusted === undefined ? {} : { trusted }),
    });
    const client = {
      capabilities: new Map(),
      async *fetch() {
        yield {
          uid: 1,
          source: Buffer.from([...listPost(), "", "hello", ""].join("\r\n")),
        };
      },
    } as unknown as Parameters<typeof fetchMessages>[0];

    const [message] = await fetchMessages(client, options, "INBOX");

    expect(message?.sender?.address).toBe("jane@partner.test");
    expect(message?.sender?.trust).toBe(expected);
  });
});

describe("trust in direct mail", () => {
  /**
   * @case A server may write one header per method
   * @preconditions Three headers under the named server: dkim, dmarc=fail, then a lower dmarc=pass
   * @expectedResult Every method is read and the topmost result per method decides
   */
  test("combines the headers of the named server", () => {
    const sender = analyzeHeaders(
      read([
        "Authentication-Results: mx.receiver.test; dkim=pass header.d=partner.test",
        "Authentication-Results: mx.receiver.test; dmarc=fail header.from=partner.test",
        "Authentication-Results: mx.receiver.test; dmarc=pass header.from=partner.test",
        "From: jane@partner.test",
      ]),
      { servers: ["mx.receiver.test"] },
    );

    expect(sender.authentication.dkim).toBe("pass");
    expect(sender.trust).toBe("failed");
  });

  /**
   * @case Without a named server a header verifies nothing and can still fail a message
   * @preconditions Direct mail with dmarc=pass and with dmarc=fail, and a sealed list post that fails DMARC, with no `servers`
   * @expectedResult The pass is unverified and says why, the failures are failed, and the reported verdict is unchanged
   */
  test("verifies nothing until a server is named", () => {
    const direct = (result: string) =>
      analyzeHeaders(
        read([
          `Authentication-Results: mx.receiver.test; ${result} header.from=partner.test`,
          "From: jane@partner.test",
        ]),
      );

    const passed = direct("dmarc=pass");
    expect(passed.trust).toBe("unverified");
    expect(passed.reason).toBe("direct-no-trusted-server");
    expect(passed.authentication.dmarc).toBe("pass");

    expect(direct("dmarc=fail").trust).toBe("failed");
    expect(
      analyzeHeaders(
        read(listPost({ results: "mx.receiver.test; arc=pass; dmarc=fail" })),
        { forwarders: ["lists.test"] },
      ).trust,
    ).toBe("failed");
  });

  /**
   * @case An empty list of servers believes no server
   * @preconditions dmarc=pass on direct mail, `servers` empty or blank
   * @expectedResult trust "unverified"
   */
  test.each([[[]], [[""]]])("believes nobody given %j", (servers) => {
    const sender = analyzeHeaders(
      read([
        "Authentication-Results: mx.receiver.test; dmarc=pass header.from=partner.test",
        "From: jane@partner.test",
      ]),
      { servers },
    );

    expect(sender.trust).toBe("unverified");
  });

  /**
   * @case A DMARC result covers the domain it names and its subdomains
   * @preconditions A subdomain sender, with dmarc=pass for the parent domain and dmarc=pass without header.from
   * @expectedResult Verified for the first, unverified for the second
   */
  test.each([
    ["dmarc=pass header.from=partner.test", "verified"],
    ["dmarc=pass", "unverified"],
  ] as const)("a subdomain sender on %j is %s", (result, expected) => {
    const sender = analyzeHeaders(
      read([
        `Authentication-Results: mx.receiver.test; ${result}`,
        "From: jane@mail.partner.test",
      ]),
      { servers: ["mx.receiver.test"] },
    );

    expect(sender.trust).toBe(expected);
  });

  /**
   * @case A display name with an unclosed quote or bracket still gives the address
   * @preconditions dmarc=pass and such a From
   * @expectedResult The address after the last angle bracket, never verified
   */
  test.each([
    'Acme 5" pipes <jane@partner.test>',
    "Acme (x <jane@partner.test>",
  ])("reads the address of %j without verifying it", (from) => {
    const sender = analyzeHeaders(read([PASS, `From: ${from}`]), TRUSTED);

    expect(sender.address).toBe("jane@partner.test");
    expect(sender.trust).toBe("unverified");
  });

  /**
   * @case With a named server, results under another name are ignored
   * @preconditions Topmost results by another server say dmarc=pass, the named server's say dmarc=fail
   * @expectedResult The named server's verdict decides
   */
  test("reads only the named server's results", () => {
    const sender = analyzeHeaders(
      read([
        "Authentication-Results: mx.other.test; dmarc=pass header.from=partner.test",
        "Authentication-Results: MX.receiver.test 1; dmarc=fail header.from=partner.test",
        "From: jane@partner.test",
      ]),
      { servers: ["mx.receiver.test"] },
    );

    expect(sender.trust).toBe("failed");
  });

  /**
   * @case DMARC vouches for one domain only
   * @preconditions dmarc=pass for a domain other than the From domain
   * @expectedResult trust "unverified"
   */
  test("does not verify a From the DMARC result is not about", () => {
    const sender = analyzeHeaders(
      read([
        "Authentication-Results: mx.receiver.test; dmarc=pass header.from=other.test",
        "From: jane@partner.test",
      ]),
    );

    expect(sender.trust).toBe("unverified");
  });

  /**
   * @case Several authors cannot share one verdict
   * @preconditions dmarc=pass, and either two mailboxes in From, two From headers, or From text that is not a mailbox
   * @expectedResult trust "unverified", reason "direct-ambiguous-author"
   */
  test.each([
    [["From: jane@partner.test, ann@partner.test"]],
    [["From: <jane@partner.test> <ann@partner.test>"]],
    [["From: jane@partner.test", "From: ann@partner.test"]],
    [["From: ann@third.test", "foo <jane@partner.test>"]],
    [["From: ann @third.test, jane@partner.test"]],
    [["From: ann@third.test <>, jane@partner.test"]],
    [["From: jane@partner.test, <ann@third.test"]],
    [["From: <jane@partner.test> ann@third.test"]],
    [["From: ann@third.test <jane@partner.test>"]],
    [["From: ann@[third.test] <jane@partner.test>"]],
    [['From: "ann"@third.test;"jane"@partner.test, jane@partner.test']],
  ])("does not verify %j", (from) => {
    const sender = analyzeHeaders(read([PASS, ...from]), TRUSTED);

    expect(sender.trust).toBe("unverified");
    expect(sender.reason).toBe("direct-ambiguous-author");
  });
});

describe("header parsing", () => {
  /**
   * @case Only a plain name at the start names the server
   * @preconditions A name alone, with a version, with a comment, and spellings RFC 8601 does not give a server name
   * @expectedResult The lowercased name for the first three, none for the rest
   */
  test.each([
    ["MX.receiver.test; spf=pass", "mx.receiver.test"],
    ["\r\n mx.receiver.test 1; spf=pass", "mx.receiver.test"],
    ["mx.receiver.test (filter 2.1); spf=pass", "mx.receiver.test"],
    ["mx.receiver.test (filter) 1; spf=pass", "mx.receiver.test"],
    ["mx.receiver.test", "mx.receiver.test"],
    ["; mx.receiver.test; spf=pass", undefined],
    ['"mx.receiver".test; spf=pass', undefined],
    ["(c) mx.receiver.test; spf=pass", undefined],
    ["mx.receiver.test other; spf=pass", undefined],
    ["mx.receiver.test\u000b; spf=pass", undefined],
    ["\u000cmx.receiver.test; spf=pass", undefined],
    ["mx.receiver.test\u00a0; spf=pass", undefined],
    ["m\u212a.receiver.test; spf=pass", undefined],
    ["spf=pass; dkim=pass", undefined],
  ])("reads the server name of %j", (value, server) => {
    expect(parseAuthResults(value).server).toBe(server);
  });

  /**
   * @case Results stand as their server wrote them
   * @preconditions An empty results header followed by a line without a colon, and results under a name with a control character
   * @expectedResult Neither is read as results
   */
  test("reads results only from a header of exactly that name", () => {
    const sender = analyzeHeaders(
      read([
        "Authentication-Results:",
        "mx.receiver.test; dmarc=pass header.from=partner.test",
        `\u000b${PASS}`,
        PASS.replace(":", " :"),
        `\u000b\r\n ${PASS}`,
        "From: jane@partner.test",
      ]),
      { servers: ["mx.receiver.test"] },
    );

    expect(sender.authentication.dmarc).toBe("none");
    expect(sender.trust).toBe("unverified");
  });

  /**
   * @case A chain is read only from headers of exactly the ARC names
   * @preconditions A list post that would verify, with blanks around the name of every ARC header
   * @expectedResult trust "verified" with the plain names, "unverified" with the others
   */
  test.each<[string, string, "verified" | "unverified"]>([
    ["ARC-", ":", "verified"],
    ["ARC-", "  :", "unverified"],
    ["\u000bARC-", ":", "unverified"],
    ["\u00a0ARC-", ":", "unverified"],
  ])("reads a chain named %j to %j as %s", (start, end, trust) => {
    const lines = listPost().map((line) =>
      line.startsWith("ARC-")
        ? line.replace("ARC-", start).replace(":", end)
        : line,
    );

    expect(analyzeHeaders(read(lines), TRUSTED).trust).toBe(trust);
  });

  /**
   * @case The topmost DMARC result decides, whatever it says
   * @preconditions A first result that is no pass, then dmarc=pass for the From domain, in one header and in two
   * @expectedResult trust "unverified"
   */
  test.each([
    [["dmarc=none; dmarc=pass header.from=partner.test"]],
    [["dmarc=none", "dmarc=pass header.from=partner.test"]],
    [["dmarc=temperror header.from=partner.test; dmarc=pass"]],
    [["dmarc=temperror header.from=partner.test", "dmarc=pass"]],
  ])("does not read past the first DMARC result in %j", (results) => {
    const sender = analyzeHeaders(
      read([
        ...results.map((r) => `Authentication-Results: mx.receiver.test; ${r}`),
        "From: jane@partner.test",
      ]),
      { servers: ["mx.receiver.test"] },
    );

    expect(sender.trust).toBe("unverified");
  });

  /**
   * @case A line without a colon does not take a verdict away
   * @preconditions dmarc=fail by the named server, then such a line
   * @expectedResult trust "failed"
   */
  test("keeps a failure when a line without a colon follows", () => {
    const sender = analyzeHeaders(
      read([
        "Authentication-Results: mx.receiver.test; dmarc=fail",
        "no colon here",
        "From: jane@partner.test",
      ]),
    );

    expect(sender.trust).toBe("failed");
  });

  /**
   * @case Mailboxes are read as RFC 5322 writes them
   * @preconditions Folded values, quoted names holding addresses and commas, comments, a bare address
   * @expectedResult The mailbox's own address and name
   */
  test.each([
    ["Some Body\r\n <a@b.test>", "a@b.test", "Some Body"],
    ['"Some\r\n Body"\r\n\t<A@B.test>', "a@b.test", "Some Body"],
    ['"x <c@d.test>, y" <a@b.test>', "a@b.test", "x <c@d.test>, y"],
    ["Doe, John <a@b.test>", "a@b.test", "Doe, John"],
    ["c@d.test <a@b.test>", "a@b.test", "c@d.test"],
    ["a@b.test (c@d.test)", "a@b.test", undefined],
    ['"john doe"@b.test', '"john doe"@b.test', undefined],
    ["<a@b.test> trailing", "a@b.test", undefined],
  ])("reads %j", (value, address, name) => {
    expect(parseAddress(value)).toEqual({
      address,
      domain: "b.test",
      ...(name === undefined ? {} : { name }),
    });
  });

  /**
   * @case Text that is not one address gives none
   * @preconditions No domain, no local part, two at signs, whitespace inside
   * @expectedResult null
   */
  test.each(["", "nobody", "@b.test", "a@", "a@c@b.test", "a b@c.test"])(
    "reads no address from %j",
    (value) => {
      expect(parseAddress(value)).toBeNull();
    },
  );

  /**
   * @case Text inside quotes or comments never starts a result
   * @preconditions A quoted property value and a comment that both contain `; dmarc=pass`
   * @expectedResult The result the server wrote is the one read
   */
  test("keeps quoted and commented text out of the verdicts", () => {
    const results = parseAuthResults(
      'mx.receiver.test; spf=pass (ok; dmarc=pass) smtp.mailfrom="a; dmarc=pass header.from=x.test"@y.test;\r\n dmarc=fail header.from=z.test; arc=pass',
    );

    expect(results).toEqual({
      server: "mx.receiver.test",
      dkim: "none",
      spf: "pass",
      dmarc: "fail",
      arc: "pass",
      dmarcHeaderFrom: "z.test",
    });
  });

  /**
   * @case Parsing time grows with the length of a header, not its square
   * @preconditions Headers of 200,000 characters or lines that repeat one token
   * @expectedResult Each is analysed well inside a second
   */
  test.each([
    ["angle brackets", ["From: " + "<".repeat(200_000)]],
    ["commas", ["From: " + ",".repeat(200_000)]],
    ["comments", ["From: " + "(".repeat(200_000)]],
    ["quotes", ['From: "' + "a".repeat(200_000) + '"@b.test']],
    ["name spaces", ["From" + " ".repeat(200_000) + "x: a"]],
    ["spaces", ["From: a" + " ".repeat(200_000) + "b"]],
    ["results", ["Authentication-Results: x; " + "dkim=".repeat(40_000)]],
    ["result spaces", ["Authentication-Results: " + "dkim ".repeat(40_000)]],
    [
      "server name spaces",
      ["Authentication-Results: x" + " ".repeat(200_000) + "y"],
    ],
    ["seals", Array<string>(200_000).fill("ARC-Seal: i=1; cv=pass; d=a.test")],
  ])("stays fast on many %s", (_name, lines) => {
    const headers = read(lines);
    const started = performance.now();
    analyzeHeaders(headers, TRUSTED);

    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe("strict verification of forwarded mail", () => {
  afterEach(() => {
    spyOn(dns, "resolve").mockRestore();
  });

  /** Seal a list post for real, publish the key, and verify it. */
  async function verify(
    sealer: string,
    trusted: MailTrusted | undefined,
    seen = "dmarc=pass header.from=partner.test",
    readAs = sealer,
  ): Promise<MailSender> {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 1024,
    });
    const record = `v=DKIM1; k=rsa; p=${publicKey
      .export({ type: "spki", format: "der" })
      .toString("base64")}`;
    spyOn(dns, "resolve").mockImplementation((async (
      name: string,
      rrtype: string,
    ) => {
      if (name === `sel._domainkey.${sealer}` && rrtype === "TXT") {
        return [[record]];
      }
      throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
    }) as unknown as typeof dns.resolve);

    const lines = [
      "From: Jane via Team <team@lists.test>",
      "To: bob@receiver.test",
      "List-Id: <team.lists.test>",
      "X-Original-From: Jane <jane@partner.test>",
      "Subject: hello",
      "Date: Sat, 14 Nov 2026 10:00:00 +0000",
      "Message-ID: <1@partner.test>",
    ];
    const message = Buffer.from([...lines, "", "hello", ""].join("\r\n"));
    const seal = await sealMessage(message, {
      signingDomain: sealer,
      selector: "sel",
      privateKey: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
      authResults: `mx.${sealer}; ${seen}`,
      cv: "none",
    });
    const sealed = seal.toString();
    const headers = read([
      ...sealed
        .replace(/\r\n[ \t]+/g, " ")
        .replaceAll(`d=${sealer}`, `d=${readAs}`)
        .split("\r\n")
        .filter(Boolean),
      ...lines,
    ]);
    const { sender, evidence } = analyzeSender(headers, trusted);
    return verifyStrict(
      Buffer.concat([Buffer.from(sealed), message]),
      sender,
      evidence,
    );
  }

  /**
   * @case A valid chain by a trusted forwarder verifies the original sender
   * @preconditions A real ARC seal by lists.test, which is trusted; no server is named
   * @expectedResult ARC passes and trust is "verified"
   */
  test("verifies through a trusted forwarder", async () => {
    const sender = await verify("lists.test", { forwarders: ["lists.test"] });

    expect(sender.authentication.arc).toBe("pass");
    expect(sender.trust).toBe("verified");
    expect(sender.reason).toBe("mailing-list-arc-crypto-verified");
  });

  /**
   * @case The signers that count are those whose keys were checked
   * @preconditions A real seal by other.test, analysed from headers that read as sealed by the trusted lists.test
   * @expectedResult ARC passes and trust stays "unverified"
   */
  test("takes the signers from the verified chain", async () => {
    const sender = await verify(
      "other.test",
      { forwarders: ["lists.test"] },
      undefined,
      "lists.test",
    );

    expect(sender.authentication.arc).toBe("pass");
    expect(sender.trust).toBe("unverified");
  });

  /**
   * @case A valid chain proves who signed it, not who wrote the message
   * @preconditions A real ARC seal by a domain that is not trusted, by one nobody named, and a trusted one that saw another domain
   * @expectedResult ARC passes and trust stays "unverified"
   */
  test.each([
    ["other.test", { forwarders: ["lists.test"] }, undefined],
    ["lists.test", undefined, undefined],
    [
      "lists.test",
      { forwarders: ["lists.test"] },
      "dmarc=pass header.from=other.test",
    ],
  ] as Array<[string, MailTrusted | undefined, string | undefined]>)(
    "does not verify %s with %j",
    async (sealer, trusted, seen) => {
      const sender = await verify(sealer, trusted, seen);

      expect(sender.authentication.arc).toBe("pass");
      expect(sender.trust).toBe("unverified");
    },
  );
});
