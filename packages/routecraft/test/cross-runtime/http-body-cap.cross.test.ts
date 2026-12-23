import { connect } from "node:net";
import { afterEach, describe, expect, test } from "vitest";
import { testContext, type TestContext } from "@routecraft/testing";
import {
  craft,
  http,
  noop,
  type CraftConfig,
  type EventName,
} from "@routecraft/routecraft";

/**
 * Cross-runtime contract for the request body cap.
 *
 * A body of undeclared length is given up on while it still arrives. The
 * engines differ in what giving up does to the connection, and the caller has
 * to receive the 413 on both.
 */
describe("http request body cap (cross-runtime contract)", () => {
  let t: TestContext | undefined;
  let port = 0;

  afterEach(async () => {
    if (t) await t.stop();
    t = undefined;
  });

  async function boot(): Promise<void> {
    t = await testContext()
      .on(
        "server:listening" as EventName,
        ((payload: { details: unknown }) => {
          port = (payload.details as { port: number }).port;
        }) as Parameters<ReturnType<typeof testContext>["on"]>[1],
      )
      .routes(
        craft()
          .id("cap")
          .from(http({ path: "/up", method: "POST" }))
          .to(noop()),
      )
      .with({
        servers: { default: { host: "127.0.0.1", port: 0 } },
        http: { server: "default", maxBodySize: 1000 },
      } as CraftConfig)
      .build();
    await t.startAndWaitReady();
  }

  /** The status line of a chunked upload, or what happened instead. */
  function upload(chunks: number, end: boolean): Promise<string> {
    return new Promise((resolve) => {
      const socket = connect(port, "127.0.0.1");
      let answer = "";
      const settle = () => {
        clearTimeout(timer);
        socket.destroy();
        resolve(answer.split("\r\n")[0] || "closed without an answer");
      };
      const timer = setTimeout(settle, 3_000);
      socket.on("data", (data) => {
        answer += data.toString("latin1");
        if (answer.includes("\r\n\r\n")) settle();
      });
      socket.on("error", () => {});
      socket.on("close", settle);
      socket.write(
        "POST /up HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\n\r\n",
      );
      for (let i = 0; i < chunks; i++) {
        socket.write(`1f4\r\n${"a".repeat(500)}\r\n`);
      }
      if (end) socket.write("0\r\n\r\n");
    });
  }

  /**
   * @case A chunked body past the cap is answered, not dropped
   * @preconditions maxBodySize 1000 and 4,000 bytes sent in chunks without a Content-Length: once complete, once from a caller that never finishes
   * @expectedResult 413 both times, and a body under the cap is still accepted afterwards
   */
  test("answers 413 when the length was not declared", async () => {
    await boot();
    expect(await upload(8, true)).toMatch(/^HTTP\/1\.1 413 /);
    expect(await upload(8, false)).toMatch(/^HTTP\/1\.1 413 /);
    expect(await upload(1, true)).toMatch(/^HTTP\/1\.1 2\d\d /);
  });

  /**
   * @case A connection survives a body the server refused unread
   * @preconditions A declared length over the cap, then a second request from the same client
   * @expectedResult 413 for the first and success for the second
   */
  test("serves the next request after a declared length over the cap", async () => {
    await boot();
    const post = (size: number) =>
      fetch(`http://127.0.0.1:${port}/up`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: new Uint8Array(size),
      });
    const refused = await post(200_000);
    expect(refused.status).toBe(413);
    await refused.arrayBuffer();
    expect((await post(500)).ok).toBe(true);
  });
});
