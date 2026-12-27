import { describe, expect, test } from "bun:test";
import { Linter } from "eslint";
import noWallClockDuration from "../../../.eslint-rules/no-wall-clock-duration.mjs";

describe("the no-wall-clock-duration lint rule", () => {
  /**
   * @case What the rule reports and what it leaves alone
   * @preconditions Durations taken directly, through a const, from a Date and from a deadline; and cutoffs, expiries and monotonic readings
   * @expectedResult Every duration is reported once; nothing else is
   */
  test("reports a duration and allows a cutoff or an expiry", () => {
    const reports = (code: string): number =>
      new Linter().verify(code, {
        plugins: {
          custom: { rules: { "no-wall-clock-duration": noWallClockDuration } },
        },
        rules: { "custom/no-wall-clock-duration": "error" },
      } as Linter.Config).length;

    for (const code of [
      "const start = Date.now(); f(Date.now() - start)",
      "const start = Date.now(); const now = Date.now(); f(now - start)",
      "f(Date.now() - record.startedAt)",
      "const start = new Date(); f(new Date().getTime() - start)",
      "const a = new Date(); const b = new Date(); f(b.getTime() - a.getTime())",
      "const now = new Date(); f(now.getTime() - record.startedAt)",
      "const end = Date.now() + wait; g(() => end - Date.now())",
    ]) {
      expect([code, reports(code)]).toEqual([code, 1]);
    }
    for (const code of [
      "f(Date.now() - RETENTION_MS)",
      "f(Date.now() - seconds * 1000)",
      "f(record.expiresAt - Date.now())",
      "f(Date.now() + ttl)",
      "const start = performance.now(); f(performance.now() - start)",
      "let last = 0; f(index - last)",
      "const now = now.getTime(); f(now - start)",
      "const a = b, b = a; f(a - start)",
    ]) {
      expect([code, reports(code)]).toEqual([code, 0]);
    }
  });
});
