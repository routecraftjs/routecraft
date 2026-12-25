/**
 * A real instance with the ACP mount on it, and a real client on the other
 * end of a real socket.
 *
 * The transport is the load-bearing part of this block, so the tests drive
 * it through the SDK's own HTTP client rather than calling handlers
 * directly. Nothing here stubs the protocol.
 */

import {
  client,
  type ClientContext,
  type InitializeResponse,
} from "@agentclientprotocol/sdk";
import { createHttpStream } from "@agentclientprotocol/sdk/experimental/http-client";
import {
  MemoryDeferralStore,
  type AnyRouteBuilder,
  type Plugin,
  type Principal,
} from "@routecraft/routecraft";
import { testContext, type TestContext } from "@routecraft/testing";
import {
  ACP_AGENT_HEADER,
  acpPlugin,
  agentPlugin,
  llmPlugin,
} from "../../src/index.ts";
import type { AcpPluginOptions } from "../../src/acp/types.ts";
import type { AgentRegisteredOptions } from "../../src/agent/types.ts";
import {
  MemorySessionStore,
  type SessionStore,
} from "../../src/agent/session/index.ts";

/** An instance serving ACP, and where to reach it. */
export interface AcpHarness {
  readonly t: TestContext;
  readonly url: string;
  /**
   * Open a client connection, initialize it, and run `op`.
   *
   * The initialize response is handed to `op` rather than made again,
   * because the protocol allows exactly one per connection.
   */
  connect<T>(
    op: (agent: ClientContext, initialized: InitializeResponse) => Promise<T>,
    options?: ConnectOptions,
  ): Promise<T>;
  /** Every `session/update` the client saw, in arrival order, with its time. */
  readonly seen: SeenUpdate[];
}

/** One `session/update` as the client saw it. */
export interface SeenUpdate {
  readonly at: number;
  /** Which `connect()` call's client saw it: 1 for the first, counting up. */
  readonly connection: number;
  readonly sessionId: string;
  readonly update: unknown;
}

/** Each update as `chunk:<text>` for the agent's own words, else `<kind>:<status>`. */
export function describeUpdates(entries: readonly SeenUpdate[]): string[] {
  return entries.map((entry) => {
    const update = entry.update as {
      sessionUpdate: string;
      content?: { text?: string };
      status?: string;
    };
    return update.sessionUpdate === "agent_message_chunk"
      ? `chunk:${update.content?.text}`
      : `${update.sessionUpdate}:${update.status ?? ""}`;
  });
}

/** The text of every agent message chunk, with its arrival time, in order. */
export function messageChunks(
  entries: readonly SeenUpdate[],
): Array<{ text: string; at: number }> {
  return entries.flatMap((entry) => {
    const update = entry.update as {
      sessionUpdate: string;
      content?: { text?: string };
    };
    return update.sessionUpdate === "agent_message_chunk"
      ? [{ text: update.content?.text ?? "", at: entry.at }]
      : [];
  });
}

/** What the test client says it can do. */
export interface ClientOptions {
  readonly fs?: { readTextFile?: boolean; writeTextFile?: boolean };
  readonly terminal?: boolean;
}

/** How one client connection presents itself. */
export interface ConnectOptions {
  readonly token?: string;
  readonly capabilities?: ClientOptions;
  /**
   * The agent this connection's harness serves, as `craft acp --agent`
   * sends it. Absent means the mount's own default, which is what a
   * harness that named none gets.
   */
  readonly agent?: string;
  /**
   * The client to connect with, for a caller that attached handlers to it;
   * a bare one by default. Whichever is passed, the handshake advertises
   * `test-editor`, the one name the mount's tests assert on.
   */
  readonly app?: ReturnType<typeof client>;
}

/**
 * Connect the SDK's HTTP client to a mount at `url`, initialize, and run
 * `op` on the open connection. The one place the protocol's handshake is
 * written for tests, whichever way the instance was booted.
 */
export function connectAcp<T>(
  url: string,
  op: (agent: ClientContext, initialized: InitializeResponse) => Promise<T>,
  options?: ConnectOptions,
): Promise<T> {
  const app = options?.app ?? client({ name: "test-editor" });
  const stream = createHttpStream(url, {
    headers: {
      ...(options?.token === undefined
        ? {}
        : { Authorization: `Bearer ${options.token}` }),
      ...(options?.agent === undefined
        ? {}
        : { [ACP_AGENT_HEADER]: options.agent }),
    },
  });
  return app.connectWith(stream, async (agent) => {
    const initialized: InitializeResponse = await agent.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        ...(options?.capabilities?.fs !== undefined
          ? { fs: options.capabilities.fs }
          : {}),
        ...(options?.capabilities?.terminal !== undefined
          ? { terminal: options.capabilities.terminal }
          : {}),
      },
      clientInfo: { name: "test-editor", version: "0.0.0" },
    });
    return op(agent, initialized);
  });
}

export interface AcpHarnessOptions {
  readonly agents: Record<string, AgentRegisteredOptions>;
  readonly acp?: AcpPluginOptions;
  /** A bearer validator on the server, for the walled cases. */
  readonly validator?: (token: string) => Principal;
  /** The origin the server says clients reach it at. */
  readonly publicOrigin?: string;
  /** Extra plugins, applied before the ACP mount. */
  readonly plugins?: Plugin[];
  /** The session store, for a test that needs one that fails or stalls. */
  readonly sessionStore?: SessionStore;
  /** Routes the app brings, beside the ones the mount builds. */
  readonly routes?: AnyRouteBuilder[];
  /** Handlers the client answers agent-side calls with. */
  readonly handlers?: (app: ReturnType<typeof client>) => void;
}

/** Boot an instance with the ACP mount and return a client for it. */
export async function acpHarness(
  options: AcpHarnessOptions,
): Promise<AcpHarness> {
  let port = 0;
  const deferral = new MemoryDeferralStore();
  const t = await testContext()
    .on("server:listening", ({ details }) => {
      port = details.port;
    })
    .with({
      servers: {
        default: {
          host: "127.0.0.1",
          port: 0,
          ...(options.validator !== undefined
            ? { auth: { validator: options.validator } }
            : {}),
          ...(options.publicOrigin !== undefined
            ? { publicOrigin: options.publicOrigin }
            : {}),
        },
      },
      deferral: { store: deferral },
      sessions: { store: options.sessionStore ?? new MemorySessionStore() },
      shutdown: { timeout: 500 },
      plugins: [
        llmPlugin({ providers: { anthropic: { apiKey: "sk-test" } } }),
        agentPlugin({ agents: options.agents }),
        ...(options.plugins ?? []),
        acpPlugin(options.acp ?? {}),
      ],
    })
    .routes(options.routes ?? [])
    .build();
  await t.startAndWaitReady();

  const seen: SeenUpdate[] = [];
  const url = `http://127.0.0.1:${port}${options.acp?.path ?? "/acp"}`;
  let connections = 0;

  return {
    t,
    url,
    seen,
    async connect(op, connectOptions) {
      const connection = ++connections;
      const app = client({ name: "test-editor" }).onNotification(
        "session/update",
        ({ params }) => {
          seen.push({
            at: Date.now(),
            connection,
            sessionId: params.sessionId,
            update: params.update,
          });
        },
      );
      options.handlers?.(app);
      return connectAcp(url, op, { ...connectOptions, app });
    },
  };
}
