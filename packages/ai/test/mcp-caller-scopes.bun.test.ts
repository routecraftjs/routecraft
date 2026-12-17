import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  authorityOf,
  callerCredentialOwner,
  craft,
  credentialsPlugin,
  direct,
  MemoryCredentialStore,
  noop,
  type Principal,
} from "@routecraft/routecraft";
import { testContext, type TestContext } from "@routecraft/testing";
import {
  connect,
  consentUrlOf,
  fixedBrowserIdentity,
  mcpPlugin,
  type McpBrowserPerson,
  type McpConnectionSource,
  type McpOAuthConnectOptions,
  type McpScopeOption,
} from "../src/index.ts";
import { MCP, type McpService } from "../src/mcp/port.ts";
import { dispatchMcpCallRaw } from "../src/mcp/dispatch.ts";
import { lockTools, serializeLockfile } from "../src/mcp/pins.ts";
import { oauthRemote } from "./helpers/oauth-remote.ts";
import { useRealMcpSdk } from "./helpers/real-mcp-sdk.ts";

const URL_ = "https://remote.test/mcp";
const GATEWAY = "https://gw.test/mcp";
const IDP = "https://idp.test";
const ORIGIN = "https://gw.test";
const ALICE: McpBrowserPerson = {
  issuer: IDP,
  subject: "alice",
  email: "alice@acme.test",
};
const SCOPES: readonly (string | McpScopeOption)[] = [
  "read",
  { scope: "write", label: "Change documents", optional: true },
  { scope: "share", optional: true },
];

await useRealMcpSdk();

const scratch = mkdtempSync(join(tmpdir(), "rc-caller-scopes-"));
const LOCKFILE = join(scratch, "mcp.lock");
writeFileSync(
  LOCKFILE,
  serializeLockfile({
    version: 1,
    clients: {
      drive: {
        tools: lockTools(
          [
            {
              name: "echo",
              description: "Echo",
              inputSchema: { type: "object" },
            },
          ],
          undefined,
        ),
      },
    },
  }),
);

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

describe("connect({ scopes }): a person picks the vendor rights", () => {
  let t: TestContext | undefined;
  let server: ReturnType<typeof oauthRemote> | undefined;
  let sources: readonly McpConnectionSource[] = [];
  let events: Array<{ event: string; details: Record<string, unknown> }> = [];

  afterEach(async () => {
    if (t) await t.stop();
    t = undefined;
    server?.restore();
    server = undefined;
    sources = [];
    events = [];
  });

  function source(): McpConnectionSource {
    expect(sources).toHaveLength(1);
    return sources[0]!;
  }

  async function start(
    store = new MemoryCredentialStore(),
    scopes: readonly (string | McpScopeOption)[] = SCOPES,
  ): Promise<{
    service: McpService;
    store: MemoryCredentialStore;
  }> {
    const identity = fixedBrowserIdentity({ person: ALICE, origin: ORIGIN });
    sources = identity.sources;
    t = await testContext()
      .with({
        servers: { default: { host: "127.0.0.1", port: 0 } },
        plugins: [
          identity.plugin,
          credentialsPlugin({ store }),
          mcpPlugin({
            transport: "http",
            resource: { url: GATEWAY },
            lockfile: LOCKFILE,
            clients: {
              drive: {
                url: URL_,
                auth: connect({ clientId: "app-1", scopes }),
                pins: {},
              },
            },
          }),
        ],
      })
      .routes([craft().id("idle").from(direct()).to(noop())])
      .build();
    t.ctx.on("plugin:mcp:grant:required", (payload) => {
      events.push({
        event: "plugin:mcp:grant:required",
        details: payload.details as Record<string, unknown>,
      });
    });
    await t.startAndWaitReady();
    return { service: t.ctx.lookup(MCP)!, store };
  }

  function alice(): Principal {
    return authorityOf(t!.ctx).mint({
      scheme: "test",
      subject: "alice",
      issuer: IDP,
      email: "alice@acme.test",
    });
  }

  function call(service: McpService) {
    return dispatchMcpCallRaw(service, "drive", "echo", {}, undefined, {
      principal: alice(),
      authority: authorityOf(t!.ctx),
    });
  }

  async function refusal(service: McpService): Promise<unknown> {
    return call(service).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
  }

  function ticketOf(error: unknown): string {
    return new URL(consentUrlOf(error)!).searchParams.get("ticket")!;
  }

  /** Confirm with `scopes`, consent at the vendor and come back. */
  async function connectWith(
    service: McpService,
    ticket: string,
    scopes?: readonly string[],
  ): Promise<string | null> {
    const started = await source().begin(
      ALICE,
      ticket,
      scopes === undefined ? undefined : { scopes },
    );
    if (!("location" in started)) return started.status;
    const callback = new URL(
      started.location.searchParams.get("redirect_uri")!,
    );
    callback.search = server!.consent(started.location).toString();
    const done = (await service.grants!.handle(
      new Request(callback, {
        headers: { cookie: started.setCookie.split(";")[0]! },
      }),
    ))!;
    return new URL(done.headers.get("location")!).searchParams.get("status");
  }

  /**
   * @case A declaration that offers optional scopes is refused where it cannot work
   * @preconditions connect() with a malformed entry, a scope named twice, or an optional scope on owner "client"
   * @expectedResult RC5003 each time
   */
  test("connect() refuses scopes no screen or vendor could take", () => {
    const refused: McpOAuthConnectOptions[] = [
      { scopes: ["a b"] },
      { scopes: ["read", { scope: "read" }] },
      { scopes: [{ scope: "write", label: "" }] },
      { owner: "client", scopes: [{ scope: "write", optional: true }] },
    ];
    for (const options of refused) {
      expect(() => connect(options)).toThrow(
        expect.objectContaining({ rc: "RC5003" }),
      );
    }
    expect(() => connect({ scopes: SCOPES })).not.toThrow();
  });

  /**
   * @case The confirm screen offers the declared scopes and the vendor is asked for the chosen ones only
   * @preconditions A client declaring "read" plus optional "write" and "share"; Alice chooses read and write
   * @expectedResult describe lists the three with labels and required flags; the authorization asks "read write"; the row and the stored credential hold that set
   */
  test("the person's choice is what the vendor is asked for and what is kept", async () => {
    server = oauthRemote(URL_);
    const { service, store } = await start();
    const ticket = ticketOf(await refusal(service));
    const view = await source().describe(ALICE, ticket);
    expect(view).toMatchObject({
      scopes: [
        { scope: "read", label: "read", required: true, held: false },
        { scope: "write", label: "Change documents", required: false },
        { scope: "share", label: "share", required: false },
      ],
    });
    const started = await source().begin(ALICE, ticket, {
      scopes: ["write", "read"],
    });
    expect("location" in started).toBe(true);
    const location = (started as { location: URL }).location;
    expect(location.searchParams.get("scope")).toBe("read write");
    const callback = new URL(location.searchParams.get("redirect_uri")!);
    callback.search = server.consent(location).toString();
    await service.grants!.handle(
      new Request(callback, {
        headers: {
          cookie: (started as { setCookie: string }).setCookie.split(";")[0]!,
        },
      }),
    );
    const rows = await source().list(ALICE);
    expect(rows[0]).toMatchObject({
      connected: true,
      scopes: ["read", "write"],
    });
    const stored = await store.get(callerCredentialOwner("mcp:drive", alice()));
    expect(stored?.value).toMatchObject({ scopes: ["read", "write"] });
    await call(service);
  });

  /**
   * @case A choice that drops a required scope or adds an undeclared one
   * @preconditions Alice's ticket for the client above
   * @expectedResult failed each time, and the ticket still works for a valid choice
   */
  test("a choice outside the declaration is refused and the ticket stays", async () => {
    server = oauthRemote(URL_);
    const { service } = await start();
    const ticket = ticketOf(await refusal(service));
    expect(await source().begin(ALICE, ticket, { scopes: ["write"] })).toEqual({
      status: "failed",
    });
    expect(
      await source().begin(ALICE, ticket, { scopes: ["read", "admin"] }),
    ).toEqual({ status: "failed" });
    expect(await connectWith(service, ticket, ["read"])).toBe("connected");
  });

  /**
   * @case A refresh of a narrowed grant
   * @preconditions Alice connected with "read" only; her access token expires
   * @expectedResult The refresh asks for "read" alone, never for the scopes she left out
   */
  test("a refresh asks for the chosen scopes only", async () => {
    server = oauthRemote(URL_);
    const { service } = await start();
    expect(
      await connectWith(service, ticketOf(await refusal(service)), ["read"]),
    ).toBe("connected");
    server.expireAccess();
    await call(service);
    const refresh = server.tokenRequests.find(
      (form) => form.get("grant_type") === "refresh_token",
    );
    expect(refresh?.get("scope")).toBe("read");
  });

  /**
   * @case A call the vendor refuses for a scope the person left out
   * @preconditions Alice connected with "read" only; the vendor wants "write"
   * @expectedResult AI2006 with a link whose ticket offers "write" as needed; the old connection stays until a new grant with "write" replaces it, and the call then works
   */
  test("a missing right answers with a link to grant more", async () => {
    server = oauthRemote(URL_);
    const { service, store } = await start();
    expect(
      await connectWith(service, ticketOf(await refusal(service)), ["read"]),
    ).toBe("connected");
    server.requireScope("write");
    const error = await refusal(service);
    expect(error).toMatchObject({ rc: "AI2006" });
    expect(events.at(-1)?.details).toMatchObject({ reason: "scope" });
    const ticket = ticketOf(error);
    const view = await source().describe(ALICE, ticket);
    expect(view).toMatchObject({
      scopes: [
        { scope: "read", held: true, needed: false },
        { scope: "write", held: false, needed: true },
        { scope: "share", held: false, needed: false },
      ],
    });
    const owner = callerCredentialOwner("mcp:drive", alice());
    expect(await store.get(owner)).toBeDefined();
    expect(await connectWith(service, ticket, ["read", "write"])).toBe(
      "connected",
    );
    await call(service);
  });

  /**
   * @case A person switches off every scope of a client whose scopes are all optional
   * @preconditions A client declaring only optional "write" and "share"; Alice confirms with none
   * @expectedResult failed, so no sign-in without a scope asks the vendor for its defaults; the ticket still works for a real choice
   */
  test("a choice of no scope at all is refused", async () => {
    server = oauthRemote(URL_);
    const { service } = await start(undefined, [
      { scope: "write", optional: true },
      { scope: "share", optional: true },
    ]);
    const ticket = ticketOf(await refusal(service));
    expect(await source().begin(ALICE, ticket, { scopes: [] })).toEqual({
      status: "failed",
    });
    expect(await connectWith(service, ticket, ["share"])).toBe("connected");
  });

  /**
   * @case The vendor refuses a call for a scope no sign-in could grant
   * @preconditions Alice connected with "read"; the vendor wants "write admin", and the client does not declare "admin"
   * @expectedResult No AI2006 and no link, though "write" alone could be granted: the call fails as it did before scope choice, and no grant is asked for
   */
  test("a refusal for an undeclared scope hands out no link", async () => {
    server = oauthRemote(URL_);
    const { service } = await start();
    expect(
      await connectWith(service, ticketOf(await refusal(service)), ["read"]),
    ).toBe("connected");
    events = [];
    server.requireScope("write admin");
    const error = await refusal(service);
    expect(error).toBeDefined();
    expect(error).not.toMatchObject({ rc: "AI2006" });
    expect(consentUrlOf(error)).toBeUndefined();
    expect(events).toHaveLength(0);
  });

  /**
   * @case A refresh of a credential stored with no recorded choice
   * @preconditions Alice's stored credential has no scopes kept beside its tokens, as one stored before scope choice
   * @expectedResult The refresh asks for what the vendor granted, never for the declared scopes she left out
   */
  test("a refresh with no recorded choice asks for what was granted", async () => {
    server = oauthRemote(URL_);
    const { service, store } = await start();
    expect(
      await connectWith(service, ticketOf(await refusal(service)), ["read"]),
    ).toBe("connected");
    const owner = callerCredentialOwner("mcp:drive", alice());
    const stored = (await store.get(owner))!;
    const legacy = { ...(stored.value as Record<string, unknown>) };
    delete legacy["scopes"];
    await store.put(owner, legacy, { ifVersion: stored.version });
    server.expireAccess();
    await call(service);
    const refresh = server.tokenRequests.find(
      (form) => form.get("grant_type") === "refresh_token",
    );
    expect(refresh?.get("scope")).toBe("read");
  });

  /**
   * @case A scope the person granted is later dropped from the declaration
   * @preconditions Alice connected with "read" and "write"; the gateway restarts declaring "read" only
   * @expectedResult The refresh asks for "read" alone
   */
  test("a refresh never asks for a scope the client no longer declares", async () => {
    server = oauthRemote(URL_);
    const first = await start();
    expect(
      await connectWith(first.service, ticketOf(await refusal(first.service)), [
        "read",
        "write",
      ]),
    ).toBe("connected");
    await t!.stop();
    t = undefined;
    const { service } = await start(first.store, ["read"]);
    server.expireAccess();
    await call(service);
    const refresh = server.tokenRequests.find(
      (form) => form.get("grant_type") === "refresh_token",
    );
    expect(refresh?.get("scope")).toBe("read");
  });
});
