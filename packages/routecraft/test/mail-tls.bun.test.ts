import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type AddressInfo, type Server } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { testContext, type TestContext } from "@routecraft/testing";
import {
  craft,
  mail,
  noop,
  simple,
  type MailContextConfig,
} from "../src/index.ts";

const AUTH = { user: "me@test.local", pass: "not-a-secret" };

/** A server in clear text that keeps every line a client sends it. */
async function plainServer(
  greeting: string,
  answer: (line: string) => string,
): Promise<{ server: Server; port: number; lines: string[] }> {
  const lines: string[] = [];
  const server = createServer((socket) => {
    let pending = "";
    socket.write(greeting);
    socket.on("error", () => undefined);
    socket.on("data", (chunk) => {
      pending += chunk.toString("latin1");
      for (;;) {
        const end = pending.indexOf("\r\n");
        if (end < 0) return;
        const line = pending.slice(0, end);
        pending = pending.slice(end + 2);
        lines.push(line);
        socket.write(answer(line));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: (server.address() as AddressInfo).port, lines };
}

const imapServer = (refusal = "AUTHENTICATIONFAILED") =>
  plainServer(
    "* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN SASL-IR] ready\r\n",
    (line) => {
      const [tag, command] = line.split(" ");
      if (command === "CAPABILITY") {
        return `* CAPABILITY IMAP4rev1 AUTH=PLAIN SASL-IR\r\n${tag} OK done\r\n`;
      }
      return /^(LOGIN|AUTHENTICATE)$/.test(command ?? "")
        ? `${tag} NO [${refusal}] refused\r\n`
        : `${tag} OK done\r\n`;
    },
  );

const smtpServer = () =>
  plainServer("220 mail.test ESMTP\r\n", (line) => {
    if (/^EHLO/i.test(line)) return "250-mail.test\r\n250 AUTH PLAIN\r\n";
    if (/^STARTTLS/i.test(line)) return "502 not supported\r\n";
    if (/^AUTH/i.test(line)) return "535 wrong\r\n";
    return "250 ok\r\n";
  });

describe("mail over a connection without TLS", () => {
  let t: TestContext | undefined;
  let server: Server | undefined;

  afterEach(async () => {
    if (t) await t.stop();
    server?.close();
    t = undefined;
    server = undefined;
  });

  /** Run one mail step against the server and return the error it failed with. */
  async function failure(
    step: Parameters<ReturnType<typeof testContext>["routes"]>[0],
    config?: MailContextConfig,
  ): Promise<{ rc?: string; message: string }> {
    const builder = testContext();
    if (config) builder.with({ mail: config });
    t = await builder.routes(step).build();
    await t.test();
    expect(t.errors).toHaveLength(1);
    return t.errors[0] as unknown as { rc?: string; message: string };
  }

  const readStep = (options: object) =>
    craft()
      .id("read")
      .from(simple("go"))
      .enrich(mail({ folder: "INBOX", ...options }))
      .to(noop());

  const sendStep = (options: object) =>
    craft()
      .id("send")
      .from(simple({ to: "you@test.local", subject: "Hi", text: "Body" }))
      .to(mail(options));

  /**
   * @case Reading mail never sends the password over a connection that is not encrypted
   * @preconditions An IMAP server that does not offer STARTTLS, reached with secure: false, from inline options and from an account
   * @expectedResult Both fail with RC5010 naming requireTLS, and the server never sees a login
   */
  test("refuses IMAP without STARTTLS", async () => {
    const imap = await imapServer();
    server = imap.server;
    const connection = {
      host: "127.0.0.1",
      port: imap.port,
      secure: false,
      auth: AUTH,
    };

    const inline = await failure(readStep(connection));
    await t?.stop();
    const account = await failure(readStep({}), {
      accounts: { default: { imap: connection } },
    });

    for (const error of [inline, account]) {
      expect(error.rc).toBe("RC5010");
      expect(error.message).toContain("requireTLS: false");
    }
    expect(imap.lines.join("\n")).not.toMatch(/LOGIN|AUTHENTICATE/);
  });

  /**
   * @case A server that greets a client as logged in cannot keep the connection in clear text
   * @preconditions An IMAP server whose greeting is PREAUTH, reached with secure: false
   * @expectedResult RC5010, a connection failure, and not RC5012, a wrong password
   */
  test("refuses an IMAP PREAUTH greeting", async () => {
    const imap = await plainServer(
      "* PREAUTH [CAPABILITY IMAP4rev1] hello\r\n",
      (line) => `${line.split(" ")[0]} OK done\r\n`,
    );
    server = imap.server;

    const error = await failure(
      readStep({
        host: "127.0.0.1",
        port: imap.port,
        secure: false,
        auth: AUTH,
      }),
    );

    expect(error.rc).toBe("RC5010");
    expect(imap.lines.join("\n")).not.toContain("SELECT");
  });

  /**
   * @case Sending mail never sends the password over a connection that is not encrypted
   * @preconditions An SMTP server that does not support STARTTLS, reached with secure: false, from inline options and from an account
   * @expectedResult Both ask for STARTTLS and fail with RC5010 naming requireTLS, and the server never sees a login
   */
  test("refuses SMTP without STARTTLS", async () => {
    const smtp = await smtpServer();
    server = smtp.server;
    const connection = {
      host: "127.0.0.1",
      port: smtp.port,
      secure: false,
      auth: AUTH,
    };

    const inline = await failure(sendStep(connection));
    await t?.stop();
    const account = await failure(sendStep({}), {
      accounts: { default: { smtp: connection } },
    });

    for (const error of [inline, account]) {
      expect(error.rc).toBe("RC5010");
      expect(error.message).toContain("requireTLS: false");
    }
    expect(smtp.lines.filter((line) => line === "STARTTLS")).toHaveLength(2);
    expect(smtp.lines.join("\n")).not.toContain("AUTH");
  });

  /**
   * @case requireTLS: false allows a local test server without TLS
   * @preconditions The same servers, with requireTLS: false; both refuse the password so the test ends at the login
   * @expectedResult Each server sees the login, and each step fails with RC5012 for the refused password
   */
  test("logs in without encryption when requireTLS is false", async () => {
    const imap = await imapServer();
    const smtp = await smtpServer();
    const local = {
      host: "127.0.0.1",
      secure: false,
      requireTLS: false,
      auth: AUTH,
    };
    try {
      const read = await failure(readStep({ ...local, port: imap.port }));
      await t?.stop();
      const sent = await failure(sendStep({ ...local, port: smtp.port }));

      expect(read.rc).toBe("RC5012");
      expect(sent.rc).toBe("RC5012");
      expect(imap.lines.join("\n")).toMatch(/LOGIN|AUTHENTICATE/);
      expect(smtp.lines.join("\n")).toContain("AUTH");
    } finally {
      imap.server.close();
      smtp.server.close();
    }
  });

  /**
   * @case An inline requireTLS overrides the account's instead of being ignored
   * @preconditions An account with requireTLS: false; a read that sets requireTLS: true
   * @expectedResult The read fails with RC5010 and the server never sees a login
   */
  test("takes requireTLS from the call before the account", async () => {
    const imap = await imapServer();
    server = imap.server;

    const error = await failure(readStep({ requireTLS: true }), {
      accounts: {
        default: {
          imap: {
            host: "127.0.0.1",
            port: imap.port,
            secure: false,
            requireTLS: false,
            auth: AUTH,
          },
        },
      },
    });

    expect(error.rc).toBe("RC5010");
    expect(imap.lines.join("\n")).not.toMatch(/LOGIN|AUTHENTICATE/);
  });

  /**
   * @case A server that is too busy for a login is not taken for a wrong password
   * @preconditions An IMAP server that refuses the login with [UNAVAILABLE]
   * @expectedResult RC5010, which a source retries, and not RC5012, which stops it
   */
  test("tells a busy server from a refused password", async () => {
    const imap = await imapServer("UNAVAILABLE");
    server = imap.server;

    const error = await failure(
      readStep({
        host: "127.0.0.1",
        port: imap.port,
        secure: false,
        requireTLS: false,
        auth: AUTH,
      }),
    );

    expect(error.rc).toBe("RC5010");
  });

  /**
   * @case An operation on an account reports a refused password the way a read does
   * @preconditions An account whose IMAP server refuses the login; a move on it
   * @expectedResult RC5012, not an uncoded failure from the connection pool
   */
  test("codes a refused password on a pooled operation", async () => {
    const imap = await imapServer();
    server = imap.server;

    const error = await failure(
      craft()
        .id("move")
        .from(simple("go"))
        .to(
          mail({
            action: "move",
            folder: "Done",
            target: () => ({ uids: [1], folder: "INBOX" }),
          }),
        ),
      {
        accounts: {
          default: {
            imap: {
              host: "127.0.0.1",
              port: imap.port,
              secure: false,
              requireTLS: false,
              auth: AUTH,
            },
          },
        },
      },
    );

    expect(error.rc).toBe("RC5012");
  });

  /**
   * @case A source gives up on a password the server refused instead of trying it again
   * @preconditions A source with fast reconnects; one server refuses with [AUTHENTICATIONFAILED], one with [UNAVAILABLE]
   * @expectedResult One login on the first server; more than one on the busy one
   */
  test("stops a source on a refused password and retries a busy server", async () => {
    const logins = async (refusal: string, enough: number) => {
      const imap = await imapServer(refusal);
      const count = () =>
        imap.lines.filter((line) => / (LOGIN|AUTHENTICATE) /.test(line)).length;
      const context = await testContext()
        .routes(
          craft()
            .id("inbox")
            .from(
              mail("INBOX", {
                host: "127.0.0.1",
                port: imap.port,
                secure: false,
                requireTLS: false,
                auth: AUTH,
                reconnect: { maxAttempts: 3, baseDelay: 1, maxDelay: 1 },
              }),
            )
            .to(noop()),
        )
        .build();
      const running = context.ctx.start().catch(() => undefined);
      const until = Date.now() + 1_500;
      while (count() < enough && Date.now() < until) await sleep(5);
      await context.stop();
      await running;
      imap.server.close();
      return count();
    };

    expect(await logins("AUTHENTICATIONFAILED", 2)).toBe(1);
    expect(await logins("UNAVAILABLE", 2)).toBeGreaterThan(1);
  });
});
