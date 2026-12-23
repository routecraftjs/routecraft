import { describe, expect, test } from "bun:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

const { createOpsClient } = await import("../src/ops-client");
const { SettingsError } = await import("../src/settings");
import type { ResolvedSettings } from "../src/settings";

/**
 * The client every instance-reaching command is built over. What it refuses
 * before the first request is the contract here: a credential must not
 * leave the machine in clear text because two settings sources agreed on
 * it separately.
 */

function settings(
  url: string,
  token?: string,
  timeout: number | string = 30_000,
): ResolvedSettings {
  return {
    url: { value: url, source: "flag" },
    token:
      token === undefined ? undefined : { value: token, source: "environment" },
    format: { value: "json", source: "default" },
    agent: undefined,
    timeout: { value: timeout, source: "flag" },
    profile: undefined,
    env: undefined,
  };
}

describe("ops client", () => {
  /**
   * @case A bearer token over plain http to a non-loopback host is refused before any request
   * @preconditions Settings whose URL is http://ops.example:8080 and whose token is set
   * @expectedResult createOpsClient throws a SettingsError naming the URL, its source, the token's source and the https or loopback remedy
   */
  test("refuses a token over plain http to a remote host", () => {
    expect(() =>
      createOpsClient(settings("http://ops.example:8080", "t")),
    ).toThrow(SettingsError);
    expect(() =>
      createOpsClient(settings("http://ops.example:8080", "t")),
    ).toThrow(
      /flag.*http:\/\/ops\.example:8080.*environment.*clear text.*https.*loopback/s,
    );
  });

  /**
   * @case The refusal does not reach loopback addresses, https, or a run without a token
   * @preconditions Settings with a token over http://localhost, http://127.0.0.1, http://127.255.0.1, http://[::1]; over https://ops.example; and over http://ops.example without a token
   * @expectedResult Every one builds a client, the token-bearing ones reporting authenticated
   */
  test("allows loopback, https and anonymous http", () => {
    for (const url of [
      "http://localhost:8080",
      "http://127.0.0.1:8080",
      "http://127.255.0.1:8080",
      "http://[::1]:8080",
      "https://ops.example",
    ]) {
      expect(createOpsClient(settings(url, "t")).authenticated).toBe(true);
    }
    expect(createOpsClient(settings("http://ops.example")).authenticated).toBe(
      false,
    );
  });

  /**
   * @case The timeout decides how long an unanswered request waits
   * @preconditions A server that accepts and never answers; the timeout given as a number, a numeric string and a duration string
   * @expectedResult Each ends as the client's timeout error, naming the source of the limit and how to raise it
   */
  test("gives up after the configured timeout and says how to raise it", async () => {
    const silent = createServer(() => {});
    await new Promise<void>((done) => silent.listen(0, "127.0.0.1", done));
    const { port } = silent.address() as AddressInfo;
    try {
      for (const timeout of [50, "50", "50ms"]) {
        const failure = await createOpsClient(
          settings(`http://127.0.0.1:${String(port)}`, undefined, timeout),
        )
          .listRoutes()
          .then(
            () => undefined,
            (error: unknown) => error as Error,
          );
        expect(failure?.message).toMatch(
          /did not answer within 0\.05s.*limit is from the flag.*--timeout 10m/s,
        );
      }
    } finally {
      silent.closeAllConnections();
      silent.close();
    }
  });

  /**
   * @case A timeout that is not a duration is refused before any request
   * @preconditions "soon", "0" and a negative number
   * @expectedResult A SettingsError naming the source and the value
   */
  test("refuses a timeout it cannot read", () => {
    for (const timeout of ["soon", "0", -5]) {
      expect(() =>
        createOpsClient(settings("http://localhost:8080", undefined, timeout)),
      ).toThrow(SettingsError);
    }
    expect(() =>
      createOpsClient(settings("http://localhost:8080", undefined, "soon")),
    ).toThrow(/timeout from the flag.*"soon"/);
  });
});

const { prepare } = await import("../src/prepare");

describe("prepare", () => {
  /**
   * @case A token over plain http to a remote host is a usage answer, not a crash
   * @preconditions Overrides naming http://ops.example with a token, which the client refuses at construction
   * @expectedResult prepare returns ok: false with the refusal's message, the same shape a settings problem gets
   */
  test("turns the client's refusal into the usage result", () => {
    const prepared = prepare({ url: "http://ops.example", token: "t" });
    expect(prepared.ok).toBe(false);
    if (!prepared.ok) expect(prepared.error).toMatch(/clear text/);
  });
});
