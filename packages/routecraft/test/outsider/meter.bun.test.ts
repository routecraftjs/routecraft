/* eslint-disable no-restricted-globals -- an outsider suite imports only @routecraft packages and bun:test, so the runtime removes the store file it wrote */
import { afterEach, describe, expect, test } from "bun:test";
import {
  craft,
  definePlugin,
  direct,
  METER,
  noop,
  telemetryPlugin,
  TELEMETRY,
  type TelemetryQueries,
} from "@routecraft/routecraft";
import { testContext, waitFor, type TestContext } from "@routecraft/testing";

describe("outsider: a plugin measures through METER", () => {
  let t: TestContext | undefined;
  let dbPath: string | undefined;

  afterEach(async () => {
    await t?.stop();
    t = undefined;
    for (const suffix of ["", "-wal", "-shm"]) {
      const file = Bun.file(`${dbPath}${suffix}`);
      if (await file.exists()) await file.delete();
    }
    dbPath = undefined;
  });

  /**
   * @case A third-party plugin declares a counter and a histogram on the meter and reads them back
   * @preconditions Only published names imported; the telemetry plugin with a SQLite store; the plugin declares optional METER and requires TELEMETRY
   * @expectedResult The counter's total and the histogram's count and percentile come back from the reader by label
   */
  test("declares instruments in bind and reads the rollups", async () => {
    dbPath = `${Bun.env["TMPDIR"] ?? "/tmp"}/routecraft-outsider-meter-${crypto.randomUUID()}.db`;
    const seen: { store?: TelemetryQueries | undefined } = {};
    let measure: (() => void) | undefined;
    t = await testContext()
      .with({
        plugins: [
          telemetryPlugin({
            sqlite: {
              dbPath,
              eventFlushInterval: 20,
            },
          }),
          definePlugin({
            id: "acme.invoices",
            optional: [METER],
            requires: [TELEMETRY],
            bind(c) {
              const meter = c.lookup(METER);
              const sent = meter?.counter("acme.invoices.sent");
              const took = meter?.histogram("acme.invoices.took", {
                bounds: [10, 100],
              });
              seen.store = c.require(TELEMETRY).reader;
              measure = () => {
                sent?.add(2, { channel: "mail" });
                took?.record(42, { channel: "mail" });
              };
            },
          }),
        ],
      })
      .routes(craft().id("send-invoice").from(direct()).to(noop()))
      .build();
    await t.startAndWaitReady();
    measure!();

    const read = (instrument: string) =>
      seen.store!.rollups({ instrument, groupBy: ["channel"] });
    await waitFor(() => read("acme.invoices.sent").series.length === 1);
    expect(read("acme.invoices.sent").series[0]).toMatchObject({
      labels: { channel: "mail" },
      total: { sum: 2 },
    });
    expect(read("acme.invoices.took")).toMatchObject({
      kind: "histogram",
      bounds: [10, 100],
      series: [{ total: { count: 1, p50: 42 } }],
    });
  });
});
