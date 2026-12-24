import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type AddressInfo, type Server } from "node:net";
import { testContext, type TestContext } from "@routecraft/testing";
import { craft, mail, simple } from "../src/index.ts";

/** A mail server that accepts one message and keeps what it was sent. */
async function mailServer(): Promise<{
  server: Server;
  port: number;
  recipients: string[];
  message: () => string;
}> {
  const recipients: string[] = [];
  let message = "";
  const server = createServer((socket) => {
    let inData = false;
    let pending = "";
    socket.write("220 mail.test ESMTP\r\n");
    socket.on("error", () => undefined);
    socket.on("data", (chunk) => {
      pending += chunk.toString("latin1");
      for (;;) {
        const end = pending.indexOf(inData ? "\r\n.\r\n" : "\r\n");
        if (end < 0) return;
        const text = pending.slice(0, end);
        pending = pending.slice(end + (inData ? 5 : 2));
        if (inData) {
          message = text;
          inData = false;
          socket.write("250 queued\r\n");
        } else if (/^EHLO/i.test(text)) {
          socket.write("250-mail.test\r\n250 AUTH PLAIN\r\n");
        } else if (/^AUTH/i.test(text)) {
          socket.write("235 ok\r\n");
        } else if (/^DATA/i.test(text)) {
          inData = true;
          socket.write("354 go on\r\n");
        } else {
          const to = /^RCPT TO:<([^>]+)>/i.exec(text)?.[1];
          if (to !== undefined) recipients.push(to);
          socket.write("250 ok\r\n");
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, port, recipients, message: () => message };
}

describe("mail send over SMTP", () => {
  let t: TestContext | undefined;
  let server: Server | undefined;

  afterEach(async () => {
    if (t) await t.stop();
    server?.close();
    t = undefined;
    server = undefined;
  });

  /**
   * @case A sent message reaches its Bcc recipient without naming them
   * @preconditions A route sends a message with a bcc to a local mail server through the real nodemailer
   * @expectedResult The server is given both recipients; the message it receives has a To header and no Bcc header or address
   */
  test("delivers to Bcc and strips the header", async () => {
    const received = await mailServer();
    server = received.server;
    t = await testContext()
      .with({
        mail: {
          accounts: {
            default: {
              smtp: {
                host: "127.0.0.1",
                port: received.port,
                secure: false,
                requireTLS: false,
                auth: { user: "sender@test.local", pass: "not-a-secret" },
              },
            },
          },
        },
      })
      .routes(
        craft()
          .id("send-with-bcc")
          .from(
            simple({
              to: "visible@test.local",
              bcc: "hidden@test.local",
              subject: "Hello",
              text: "Body",
            }),
          )
          .to(mail()),
      )
      .build();
    await t.test();

    expect(received.recipients).toEqual([
      "visible@test.local",
      "hidden@test.local",
    ]);
    expect(received.message()).toMatch(/^To: visible@test\.local$/m);
    expect(received.message()).not.toMatch(/^bcc:/im);
    expect(received.message()).not.toContain("hidden@");
  });
});
