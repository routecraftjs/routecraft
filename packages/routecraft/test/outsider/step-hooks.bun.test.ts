import { afterEach, describe, expect, test } from "bun:test";
import {
  craft,
  definePlugin,
  direct,
  factoryArgs,
  MemoryDeferralStore,
  outcome,
  tagAdapter,
  type Destination,
  type Exchange,
  type StepHook,
  type StepView,
} from "@routecraft/routecraft";
import { testContext, type TestContext } from "@routecraft/testing";

const SECRET = "outsider-step-hooks-secret-0123456789abcdef";

/** A destination as a third-party adapter package would ship it. */
function mailbox(address: string, sent: string[]): Destination<unknown> {
  return tagAdapter(
    {
      adapterId: "acme.mailbox",
      send: async () => {
        sent.push(address);
      },
    },
    mailbox,
    factoryArgs(address),
  );
}

/**
 * A content policy written outside the repository: it audits every step,
 * refuses mail to a blocked address, and asks a person before any other
 * mail is sent.
 */
function policy(seen: StepView[]): StepHook[] {
  return [
    {
      id: "audit",
      when: "after",
      phase: "observe",
      runs: ["normal", "resume"],
      run: (_ex, info) => {
        seen.push(info.step);
      },
    },
    {
      id: "gate",
      when: "before",
      phase: "validate",
      mayDefer: true,
      run: (_ex, info) => {
        if (info.step.adapterId !== "acme.mailbox") return undefined;
        if (info.step.args?.[0] === "blocked@example.com") {
          return outcome.refuse("This address may not receive mail");
        }
        if (info.resumed) return undefined;
        return info.defer?.({ ttl: "1h" });
      },
    },
  ];
}

describe("an outsider's step hooks", () => {
  let t: TestContext | undefined;

  afterEach(async () => {
    if (t) await t.stop();
    t = undefined;
  });

  /**
   * @case A third-party plugin observes, refuses and parks around steps with public exports only
   * @preconditions The policy plugin above; one route mailing a blocked address, one mailing an allowed address, and a resume route
   * @expectedResult The blocked send is refused with RC5068 and nothing is sent; the allowed send parks, and after the resume it is sent once and audited with its adapter id and recorded argument
   */
  test("observe, refuse and park", async () => {
    const seen: StepView[] = [];
    const sent: string[] = [];
    t = await testContext()
      .with({
        deferral: { store: new MemoryDeferralStore(), secret: SECRET },
        plugins: [
          definePlugin({ id: "acme.policy", hooks: { step: policy(seen) } }),
        ],
      })
      .routes([
        craft()
          .id("blocked")
          .from(direct())
          .to(mailbox("blocked@example.com", sent)),
        craft()
          .id("allowed")
          .from(direct())
          .to(mailbox("team@example.com", sent)),
        craft()
          .id("answers")
          .from(direct())
          .resume((ex: Exchange) => {
            const body = ex.body as { token: string };
            return { token: body.token, input: {} };
          }),
      ])
      .build();
    await t.startAndWaitReady();

    await expect(t.client.sendDirect("blocked", {})).rejects.toMatchObject({
      rc: "RC5068",
    });

    const parked = (await t.client.sendDirect("allowed", {})) as {
      token: string;
    };
    expect(sent).toEqual([]);

    await t.client.sendDirect("answers", { token: parked.token });
    expect(sent).toEqual(["team@example.com"]);
    expect(seen.filter((view) => view.adapterId === "acme.mailbox")).toEqual([
      {
        operation: "to",
        label: "to",
        adapterId: "acme.mailbox",
        args: ["team@example.com"],
      },
    ]);
  });
});
