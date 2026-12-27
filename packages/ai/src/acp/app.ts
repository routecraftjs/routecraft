/**
 * One connection's half of the mount: the protocol handlers, and the
 * surface the routes reach back through.
 *
 * A connection belongs to one caller. Every session it can address is one
 * the caller owns, and the ownership filter that decides that lives in the
 * session runtime rather than here, so this file cannot widen it.
 *
 * A connection also belongs to one agent, named by the harness the editor
 * launched (`craft acp --agent zoe`) or the mount's default when it named
 * none. Every session opened through it belongs to that agent for its
 * whole life, and a session belonging to another one is not addressable
 * here at all: not listed, not loaded, not prompted. Choosing a different
 * agent is choosing a different harness, which the editor already offers,
 * so nothing in the protocol has to carry the choice and no session ever
 * exists without knowing what answers it.
 *
 * This is why the mount advertises no ACP modes. A mode is a variation
 * within one agent that may change at any time during a session; which
 * agent answers is neither. If Routecraft ever grows a concept that
 * genuinely behaves like a mode, the field is free to carry it.
 */

import { randomUUID } from "node:crypto";
import type {
  AgentApp,
  AgentContext,
  ClientCapabilities,
  ContentBlock,
  InitializeRequest,
  InitializeResponse,
  ListSessionsResponse,
  LoadSessionResponse,
  NewSessionRequest,
  NewSessionResponse,
  PromptRequest,
  PromptResponse,
  ResumeSessionResponse,
  SessionConfigOption,
  SessionInfo,
  SessionUpdate,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
  StopReason,
} from "@agentclientprotocol/sdk";
import {
  settlementOf,
  rcCodeOf,
  type RunSettlement,
  type Principal,
} from "@routecraft/routecraft";
import { version as PACKAGE_VERSION } from "../../package.json";
import type {
  AgentSessionOutcome,
  AgentSessionSummary,
} from "../agent/session/types.ts";
import { registerSurface, SurfaceDisconnected } from "../surface/index.ts";
import type {
  AgentSurfaceConnection,
  AgentSurfaceRef,
  SurfaceSession,
} from "../surface/index.ts";
import {
  configOptionsFor,
  decideConfigOption,
  type ConfigOptionState,
} from "./config-options.ts";
import { replayUpdates } from "./replay.ts";
import { AcpRuntime, ACP_ROUTE_PREFIX } from "./runtime.ts";
import type { AcpPluginOptions } from "./types.ts";

/** JSON-RPC invalid params, which is how this mount refuses a bad request. */
const INVALID_PARAMS = -32602;
/** JSON-RPC internal error: the instance failed, and the log says how. */
const INTERNAL_ERROR = -32603;
/**
 * A refusal of the caller's request that is not a parameter fault: the
 * turn route's own `authorize()`, or a plugin's validate hook. Application
 * range, so a client branches on it without confusing it with a reserved
 * JSON-RPC code; `data` carries the RC code, the kind and the reason.
 */
const REFUSED = -32001;

/**
 * The protocol's resource-not-found code, which is how this mount answers
 * a session the caller cannot see.
 *
 * Its own code rather than invalid params, because a client acts on the
 * difference: `craft acp` drops a conversation from its tracking on this
 * answer and on no other, so a refusal of any other kind keeps the
 * conversation rather than losing it on a false premise. The SDK defines
 * the code; the message stays this mount's, so the answer cannot become
 * an oracle for which ids exist.
 */
const RESOURCE_NOT_FOUND = -32002;

/**
 * The slice of the SDK a connection needs at runtime.
 *
 * Injected rather than imported, because the SDK is an optional peer: the
 * mount loads it once and hands the pieces down, so this module stays
 * importable by anything that only wants the types.
 */
export interface AcpRuntimeSdk {
  readonly RequestError: typeof import("@agentclientprotocol/sdk").RequestError;
}

/**
 * What a client is told when a session is missing, is not theirs, or
 * belongs to an agent this harness does not serve.
 *
 * One message and one code for all three, deliberately. Different answers
 * would make `session/load` an oracle for which session ids exist, and ids
 * are cheap to guess.
 */
const NO_SUCH_SESSION = "No such session.";

/**
 * The refusals this mount raised itself: the only `RequestError`s it
 * answers with as written.
 *
 * Judged by origin rather than by class. A `RequestError` also arrives
 * from the editor, when a turn's write to it is refused, and its code
 * means something on the editor's side. Passed through, an editor's
 * `-32002` would read as "this conversation is gone" and a bridge would
 * drop a conversation that still exists.
 */
const ownRefusals = new WeakSet<object>();

function isOwnRefusal(err: unknown): boolean {
  return typeof err === "object" && err !== null && ownRefusals.has(err);
}

/**
 * One caller's connection.
 *
 * Created when the mount admits an `initialize`, retired when the
 * connection closes. It holds the caller's principal, which is what every
 * session read and every turn runs under.
 */
export class AcpConnection implements AgentSurfaceConnection {
  readonly kind = "acp" as const;
  /** Our own id, which is what a turn's surface header names. */
  readonly id = randomUUID();
  /** Set once the client has initialized. */
  private capabilities: ClientCapabilities | undefined;
  /** What the editor calls itself, from its initialize. */
  private clientName: string | undefined;
  /**
   * The ACP sessions this connection has taken hold of. Membership only:
   * which agent each belongs to is read from the record per operation,
   * because a conversation is named by its id alone and two connections
   * can hold one, and this harness serves exactly one agent, so what the
   * set holds is membership and nothing else.
   */
  private readonly attachedSessions = new Set<string>();
  /**
   * The directory this editor named for each session it took hold of. Kept
   * per connection because two editors can hold one conversation from two
   * directories, and a turn belongs to the one that asked for it.
   */
  private readonly directories = new Map<string, string>();
  private client: AgentContext | undefined;
  private closedHandler: (() => void) | undefined;
  private retire: (() => void) | undefined;

  constructor(
    private readonly runtime: AcpRuntime,
    private readonly options: AcpPluginOptions,
    /** The caller, as the mount's validator resolved them. */
    readonly principal: Principal | undefined,
    private readonly sdk: AcpRuntimeSdk,
    /**
     * The agent this connection asked for, when it named one. Every
     * conversation it opens belongs to that agent; a connection that named
     * nothing gets the mount's own default.
     */
    private readonly requestedAgent: string | undefined,
  ) {}

  /** A refusal the connection layer turns into a JSON-RPC error. */
  private refuse(message: string): Error {
    const refusal = new this.sdk.RequestError(INVALID_PARAMS, message);
    ownRefusals.add(refusal);
    return refusal;
  }

  /** The one answer for a session this connection cannot see. */
  private noSuchSession(): Error {
    const refusal = new this.sdk.RequestError(
      RESOURCE_NOT_FOUND,
      NO_SUCH_SESSION,
    );
    ownRefusals.add(refusal);
    return refusal;
  }

  /** Whose sessions this connection may see. */
  get scope(): ReturnType<typeof AcpRuntime.scopeFor> {
    return AcpRuntime.scopeFor(this.principal);
  }

  // ---------------------------------------------------------------- surface

  supports(method: string): boolean {
    const capabilities = this.capabilities;
    if (capabilities === undefined) return false;
    switch (method) {
      case "fs/read_text_file":
        return capabilities.fs?.readTextFile === true;
      case "fs/write_text_file":
        return capabilities.fs?.writeTextFile === true;
      case "terminal/create":
      case "terminal/output":
      case "terminal/release":
      case "terminal/wait_for_exit":
      case "terminal/kill":
        return capabilities.terminal === true;
      case "elicitation/create":
        return (
          capabilities.elicitation !== undefined &&
          capabilities.elicitation !== null
        );
      // Asking a person to approve a tool call is the one client method
      // every conforming client serves; the protocol gates it behind no
      // capability, so neither do we.
      case "session/request_permission":
        return true;
      default:
        return false;
    }
  }

  capabilityFor(method: string): string {
    if (method.startsWith("fs/read")) return "fs.readTextFile";
    if (method.startsWith("fs/write")) return "fs.writeTextFile";
    if (method.startsWith("terminal/")) return "terminal";
    if (method.startsWith("elicitation/")) return "elicitation";
    return method;
  }

  async request(
    _session: string,
    method: string,
    params: unknown,
    signal: AbortSignal | undefined,
  ): Promise<unknown> {
    const client = this.client;
    if (client === undefined) {
      throw new SurfaceDisconnected(new Error("The connection is not open."));
    }
    try {
      // Cooperative: aborting sends `$/cancel_request` and the promise is
      // still settled by whatever the client eventually answers.
      return await client.request<unknown, unknown>(
        method,
        params,
        signal === undefined ? undefined : { cancellationSignal: signal },
      );
    } catch (cause: unknown) {
      // The SDK answers a refusal as a RequestError carrying the peer's
      // code, and rejects every outstanding request with a plain close
      // reason when the transport goes. The class is what tells the two
      // apart, whichever lands first.
      if (
        this.client === undefined ||
        !(cause instanceof this.sdk.RequestError)
      ) {
        throw new SurfaceDisconnected(cause);
      }
      throw cause;
    }
  }

  async notify(session: string, update: unknown): Promise<void> {
    const client = this.client;
    if (client === undefined) {
      throw new SurfaceDisconnected(new Error("The connection is not open."));
    }
    try {
      await client.notify("session/update", {
        sessionId: session,
        update: update as SessionUpdate,
      });
    } catch (cause: unknown) {
      // The same class test `request` makes, and for the same reason: the
      // transport can reject an outstanding notification before the close
      // handler has cleared the client, and a raw transport error read as
      // a refusal reports AI1016 for what is a disconnect.
      if (
        this.client === undefined ||
        !(cause instanceof this.sdk.RequestError)
      ) {
        throw new SurfaceDisconnected(cause);
      }
      throw cause;
    }
  }

  /**
   * The directory this editor named for the session. A client may prompt a
   * session it never attached on this connection, so what the session was
   * opened with is the fallback, read under this caller's own scope.
   */
  async describe(session: string): Promise<SurfaceSession> {
    const cwd =
      this.directories.get(session) ??
      (await this.runtime.sessions().summary(session, this.scope))?.cwd;
    return cwd === undefined || cwd === "" ? {} : { cwd };
  }

  // ------------------------------------------------------------- lifecycle

  /** Called once the SDK has opened the connection and given us its context. */
  open(client: AgentContext, closed: Promise<void>): void {
    this.client = client;
    this.retire = registerSurface(this.runtime.surfaces, this.id, this);
    this.runtime.plugin.emit("plugin:acp:connection:opened", {
      connectionId: this.id,
      ...(this.principal !== undefined
        ? { subject: this.principal.subject }
        : {}),
      ...(this.clientName !== undefined ? { clientName: this.clientName } : {}),
    });
    // Retire on close however the transport ended, including a fault that
    // rejects rather than resolves: an unhandled rejection here would take
    // down an instance because one editor's socket broke.
    closed
      .then(
        () => this.close(),
        (fault: unknown) => this.close(fault),
      )
      // `close()` calls the mount's own `onClosed` handler, which is not
      // ours; a throw from it would reach the process as an unhandled
      // rejection on a promise nobody awaits.
      .catch(() => undefined);
  }

  /**
   * Retire the surface. A turn still running finds it gone and says so.
   *
   * One event for a clean close and a transport fault, carrying the fault
   * when there was one: an operator reading the stream tells the two
   * apart by that field, and nothing downstream has to handle a second
   * event for what is the same lifecycle moment.
   */
  close(fault?: unknown): void {
    if (this.retire === undefined) return;
    this.retire();
    this.retire = undefined;
    this.client = undefined;
    this.runtime.plugin.emit("plugin:acp:connection:closed", {
      connectionId: this.id,
      ...(fault !== undefined ? { fault: faultMessage(fault) } : {}),
    });
    const closed = this.closedHandler;
    this.closedHandler = undefined;
    closed?.();
  }

  /**
   * Tell the mount when this connection goes.
   *
   * The mount keys its table by the SDK's connection id, which this object
   * does not carry, so the mount hands in the removal rather than deriving
   * it. Without this an editor that is killed rather than closed cleanly
   * leaves a record for the life of the process, and an instance serving
   * editors reconnects all day.
   */
  onClosed(handler: () => void): void {
    this.closedHandler = handler;
  }

  /** Announce a conversation this connection took hold of. */
  private attached(
    sessionId: string,
    agentName: string,
    how: "new" | "load" | "resume",
    cwd: string | undefined,
  ): void {
    this.attachedSessions.add(sessionId);
    if (cwd !== undefined && cwd !== "") this.directories.set(sessionId, cwd);
    this.runtime.plugin.emit("plugin:acp:session:attached", {
      connectionId: this.id,
      sessionId,
      agentName,
      how,
    });
  }

  // -------------------------------------------------------------- boundary

  /**
   * Run one request's handler and decide what of a failure reaches the
   * caller.
   *
   * The mount is a door, and its caller is outside the process. A refusal
   * the mount raised itself is written for that caller and passes as it
   * is. A failure `callerRefusalOf` attributes to the caller's own request
   * on the turn route (its `.input()`, a validate hook, `authorize()`)
   * answers `-32602` for input the route cannot act on and `-32001` for the
   * rest, carrying the code, the kind and the reason the refusal wrote for
   * the caller. A turn a hook dropped answers `-32001` "declined". Anything else (a failed turn, a store outage) answers
   * `-32603` carrying the RC code when there is one and nothing else: the
   * message names hosts, paths and upstream text, and stays in the log.
   * Without this the SDK would put the message in the error's `data`.
   *
   * Parameter validation is unaffected: the SDK checks params before the
   * handler runs and answers `-32602` on its own.
   *
   * @internal
   */
  async answer<T>(
    method: string,
    session: string | undefined,
    run: () => T | Promise<T>,
  ): Promise<T> {
    try {
      return await run();
    } catch (err: unknown) {
      if (isOwnRefusal(err)) throw err;
      const settlement = await this.settlementOf(err);
      const code = rcCodeOf(err);
      switch (settlement?.ending) {
        case "refused": {
          const refused = this.refusalAnswer(settlement);
          if (refused === undefined) break;
          this.runtime.plugin.logger.debug(
            { method, session, connectionId: this.id, code },
            "ACP request refused for the caller's own request",
          );
          throw refused;
        }
        case "dropped":
          this.runtime.plugin.logger.debug(
            { method, session, connectionId: this.id },
            "ACP request declined: the turn was dropped",
          );
          throw this.requestError(
            REFUSED,
            "declined",
            { code },
            settlement.body,
          );
        case "failed":
        case "completed":
        case "deferred":
        case undefined:
          break;
        default:
          settlement satisfies never;
      }
      this.logFailure(method, session, err);
      throw this.requestError(
        INTERNAL_ERROR,
        "Internal error",
        code === undefined ? undefined : { code },
        settlement === undefined || settlement.ending === "deferred"
          ? undefined
          : settlement.body,
      );
    }
  }

  /**
   * The answer a route prescribed takes the place of ours: text as the
   * message, anything else as the data. The code stays, so a prescribed
   * answer never changes which ending the client sees.
   */
  private requestError(
    code: number,
    message: string,
    data: unknown,
    prescribed: unknown,
  ): Error {
    return typeof prescribed === "string"
      ? new this.sdk.RequestError(code, prescribed, data)
      : new this.sdk.RequestError(code, message, prescribed ?? data);
  }

  /**
   * How the turn route ended, or `undefined` when no agent can be named. The
   * turn route is the agent's own; a refusal raised on a route the agent
   * called as a tool never reaches here, because the tool bridge answers it
   * to the model.
   */
  private async settlementOf(err: unknown): Promise<RunSettlement | undefined> {
    let agent: string;
    try {
      agent = this.requestedAgent ?? this.runtime.defaultAgent();
    } catch {
      // No agent to attribute the turn route to: the failure stays the instance's.
      return undefined;
    }
    return settlementOf(Promise.reject(err), {
      routeId: `${ACP_ROUTE_PREFIX}${agent}`,
      principal: this.principal,
      credentialCouldHelp: false,
    });
  }

  /** The JSON-RPC answer for a turn the caller's own request made impossible. */
  private refusalAnswer({
    error,
    refusal,
    body,
  }: Extract<RunSettlement, { ending: "refused" }>): Error {
    const code = rcCodeOf(error);
    if (refusal.kind === "input") {
      return this.requestError(
        INVALID_PARAMS,
        "The request's payload was refused by the route's schema",
        { code, kind: "input", in: refusal.in, issues: refusal.issues },
        body,
      );
    }
    if (refusal.kind === "refused" && refusal.as === "invalid") {
      return this.requestError(
        INVALID_PARAMS,
        refusal.reason,
        { code, kind: refusal.as, reason: refusal.reason },
        body,
      );
    }
    return this.requestError(
      REFUSED,
      refusal.kind === "refused" ? refusal.reason : "The request was refused",
      {
        code,
        kind: refusal.kind === "refused" ? refusal.as : refusal.kind,
        ...(refusal.kind === "refused" ? { reason: refusal.reason } : {}),
      },
      body,
    );
  }

  /**
   * Run one notification's handler. There is no answer to send, so a
   * failure ends at the log rather than at the SDK, which would print it
   * to the console.
   *
   * @internal
   */
  async heed(
    method: string,
    session: string | undefined,
    run: () => void | Promise<void>,
  ): Promise<void> {
    try {
      await run();
    } catch (err: unknown) {
      this.logFailure(method, session, err);
    }
  }

  /**
   * One log line per failed request, carrying everything the caller was
   * not told. A disconnect is debug: the caller it would answer is gone,
   * and nothing on the instance failed.
   */
  private logFailure(
    method: string,
    session: string | undefined,
    err: unknown,
  ): void {
    const bindings = {
      err,
      method,
      connectionId: this.id,
      ...(session !== undefined ? { session } : {}),
    };
    const message =
      err instanceof Error && err.message !== ""
        ? err.message
        : "ACP request failed";
    if (err instanceof SurfaceDisconnected) {
      this.runtime.plugin.logger.debug(bindings, message);
    } else {
      this.runtime.plugin.logger.error(bindings, message);
    }
  }

  // -------------------------------------------------------------- handlers

  initialize(params: InitializeRequest): InitializeResponse {
    this.capabilities = params.clientCapabilities;
    this.clientName = params.clientInfo?.name;
    // An app that sets this is white-labelling, so `title` is never
    // back-filled: "Routecraft" appearing beside somebody's own name
    // because they set two fields of three is the outcome the option
    // exists to avoid. `name` and `version` are required by the protocol
    // and cannot be absent, so those two alone fall back.
    const info = this.options.agentInfo;
    return {
      protocolVersion: 1,
      agentInfo:
        info === undefined
          ? DEFAULT_AGENT_INFO
          : {
              name: info.name ?? DEFAULT_AGENT_INFO.name,
              version: info.version ?? DEFAULT_AGENT_INFO.version,
              ...(info.title !== undefined ? { title: info.title } : {}),
            },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: {
          image: false,
          audio: false,
          embeddedContext: false,
        },
        sessionCapabilities: { list: {}, resume: {}, close: {} },
      },
      // Empty, and that is conforming: the mount refuses an
      // unauthenticated request before the SDK ever sees it, so there is
      // no authentication for the client to perform through the protocol.
      // A token in the profile is what authenticates.
      authMethods: [],
    };
  }

  async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
    const agent = this.agentForNewSession();
    if (params.mcpServers.length > 0) {
      // Logged and ignored: a remote instance must not spawn what an
      // editor names. Recorded as a requirement rather than a refusal.
      this.runtime.plugin.logger.info(
        { count: params.mcpServers.length },
        "ACP client declared MCP servers; this mount does not connect them",
      );
    }
    const sessionId = randomUUID();
    await this.runtime.sessions().open(sessionId, agent, {
      owner: this.principal?.subject ?? null,
      ...(params.cwd !== undefined ? { cwd: params.cwd } : {}),
    });
    this.attached(sessionId, agent, "new", params.cwd);
    const state = await this.stateFor(sessionId, agent);
    return {
      sessionId,
      configOptions: configOptionsFor(state),
    };
  }

  async loadSession(
    sessionId: string,
    cwd?: string,
  ): Promise<LoadSessionResponse> {
    const agent = await this.resolveAgent(sessionId);
    this.attached(sessionId, agent, "load", cwd);
    const record = await this.runtime.sessions().store.load(sessionId);
    // Replayed before the response returns, which is what the SDK's own
    // client documents the reconnect path as expecting.
    for (const update of replayUpdates(record?.messages ?? [])) {
      await this.notify(sessionId, update);
    }
    const state = await this.stateFor(sessionId, agent);
    return { configOptions: configOptionsFor(state) };
  }

  async resumeSession(
    sessionId: string,
    cwd?: string,
  ): Promise<ResumeSessionResponse> {
    const agent = await this.resolveAgent(sessionId);
    this.attached(sessionId, agent, "resume", cwd);
    const state = await this.stateFor(sessionId, agent);
    return { configOptions: configOptionsFor(state) };
  }

  /**
   * Drop the connection's hold on a session. The conversation itself
   * outlives every connection and nothing is deleted.
   */
  closeSession(sessionId: string): void {
    this.attachedSessions.delete(sessionId);
    this.directories.delete(sessionId);
  }

  async listSessions(
    cwd: string | null | undefined,
    cursor: string | null | undefined,
  ): Promise<ListSessionsResponse> {
    // Filtered to this harness's agent, not merely to the caller. Listing
    // a conversation the next click cannot open is worse than not listing
    // it, and `resolveAgent` refuses exactly those.
    const page = await this.runtime.sessions().summaries({
      scope: this.scope,
      agent: this.agentForNewSession(),
      ...(cwd != null ? { cwd } : {}),
      ...(cursor != null ? { after: cursor } : {}),
    });
    return {
      sessions: page.items.map(toSessionInfo),
      ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
    };
  }

  async prompt(params: PromptRequest): Promise<PromptResponse> {
    const agent = await this.resolveAgent(params.sessionId);
    const message = promptText(params.prompt, (reason) => this.refuse(reason));
    const key = params.sessionId;
    const surface: AgentSurfaceRef = {
      kind: "acp",
      session: params.sessionId,
      connection: this.id,
    };
    // The first prompt names the conversation, so a listing has something
    // to show. Later prompts leave the title alone: renaming a session on
    // every message would make the listing unreadable.
    await this.runtime.sessions().open(key, agent, {
      owner: this.principal?.subject ?? null,
      title: titleFrom(message),
    });
    const result = await this.runtime.runTurn(
      key,
      agent,
      message,
      this.principal,
      surface,
      (update) => this.notify(params.sessionId, update),
    );
    return { stopReason: stopReasonFor(result.session?.status) };
  }

  /**
   * Stop whatever the session is doing.
   *
   * A notification, so there is nothing to answer. The in-flight
   * `session/prompt` returns `cancelled`, which the spec requires even
   * when the cancellation itself found nothing to stop.
   */
  async cancel(sessionId: string): Promise<void> {
    if (!this.attachedSessions.has(sessionId)) return;
    // Silent on a session this connection cannot address: a cancel is a
    // notification, so there is nowhere to report a refusal to. Only the
    // refusal is silent, though. A store that failed is not a policy
    // decision, and swallowing it here would drop a running turn's cancel
    // on the floor with nothing said anywhere.
    let agent: string;
    try {
      agent = await this.resolveAgent(sessionId);
    } catch (err: unknown) {
      if (err instanceof this.sdk.RequestError) return;
      throw err;
    }
    this.runtime.sessions().interrupt(sessionId, agent);
  }

  async setConfigOption(
    params: SetSessionConfigOptionRequest,
  ): Promise<SetSessionConfigOptionResponse> {
    const agent = await this.resolveAgent(params.sessionId);
    const sessions = this.runtime.sessions();
    const key = params.sessionId;
    const state = await this.stateFor(params.sessionId, agent);
    const outcome = decideConfigOption(state, params.configId, params.value);

    if (outcome.kind === "unknown") {
      // A list would be a lie here: there is nothing to report the current
      // value of, so this is the one set that is a genuine error. `agent`
      // arrives here, which is the truthful answer to a client asking to
      // change something this mount does not offer.
      throw this.refuse(`No configuration option "${params.configId}".`);
    }
    if (outcome.kind === "refused") {
      this.runtime.plugin.logger.warn(
        {
          agent,
          session: params.sessionId,
          configId: params.configId,
          reason: outcome.reason,
        },
        "ACP config option change refused",
      );
      return { configOptions: configOptionsFor(state) };
    }

    if (!(await sessions.configure(key, agent, outcome.overrides))) {
      throw this.noSuchSession();
    }
    const next = await this.stateFor(params.sessionId, agent);
    const options = configOptionsFor(next);
    await this.notifyConfig(params.sessionId, options);
    return { configOptions: options };
  }

  // --------------------------------------------------------------- helpers

  /**
   * The agent every conversation on this connection belongs to.
   *
   * A connection that named one gets it, and is refused by name when the
   * instance does not hold it: a person who typed `--agent zoe` and
   * silently got somebody else would not find out until the answers read
   * wrong.
   */
  private agentForNewSession(): string {
    const requested = this.requestedAgent;
    if (requested === undefined) return this.runtime.defaultAgent();
    if (!this.runtime.agents().has(requested)) {
      throw this.refuse(
        `This instance has no agent named "${requested}". It has ${[...this.runtime.agents().keys()].map((name) => `"${name}"`).join(", ") || "none"}.`,
      );
    }
    return requested;
  }

  private async notifyConfig(
    sessionId: string,
    configOptions: SessionConfigOption[],
  ): Promise<void> {
    await this.notify(sessionId, {
      sessionUpdate: "config_option_update",
      configOptions,
    });
  }

  /**
   * Which agent a bare session id belongs to.
   *
   * The id is opaque, as the protocol has it, so the agent is resolved by
   * lookup rather than read out of the id. The lookup is bounded by the
   * caller's own sessions and runs per operation rather than once per
   * connection: the record is the only place the agent lives, and this
   * harness serves exactly one of them.
   *
   * @throws AcpRequestError when the session is missing, is not this
   *   caller's, or belongs to an agent this harness does not serve
   */
  private async resolveAgent(sessionId: string): Promise<string> {
    const agent = await this.runtime.sessions().find(sessionId, this.scope);
    if (agent === undefined) throw this.noSuchSession();
    // A session belonging to another agent is not this harness's to
    // answer. It reports as absent rather than as a refusal because it IS
    // absent from this view, not to withhold an identifier: both harnesses
    // authenticate as the same person, who can list their own Zoe
    // conversations by running the Zoe harness. Ownership is the boundary
    // that withholds; this one only says which view you are looking
    // through. The editor reaches a Zoe conversation through the Zoe
    // harness, the same entry it picked to start one.
    const mine = this.agentForNewSession();
    if (agent !== mine) {
      this.runtime.plugin.logger.debug(
        { agent, harnessAgent: mine, session: sessionId },
        "ACP session belongs to another agent than this harness serves",
      );
      throw this.noSuchSession();
    }
    return agent;
  }

  /** What the option builder needs about one session right now. */
  private async stateFor(
    sessionId: string,
    agent: string,
  ): Promise<ConfigOptionState & { cwd?: string }> {
    const summary = await this.runtime
      .sessions()
      .summary(sessionId, this.scope);
    if (summary === undefined) throw this.noSuchSession();
    const record = await this.runtime.sessions().store.load(sessionId);
    return {
      agent,
      agents: this.runtime.agents(),
      overrides: record?.overrides,
      ...(summary.cwd !== undefined ? { cwd: summary.cwd } : {}),
    };
  }
}

/**
 * Wire this connection's handlers onto a fresh app.
 *
 * One app per connection, so nothing is shared between two callers and a
 * handler never has to ask whose request it is holding.
 *
 * @internal
 */
export function buildAcpApp(
  connection: AcpConnection,
  create: () => AgentApp,
): AgentApp {
  const answer = connection.answer.bind(connection);
  return create()
    .onConnect((open) => {
      connection.open(open.client, open.closed);
    })
    .onRequest("initialize", ({ params }) =>
      answer("initialize", undefined, () => connection.initialize(params)),
    )
    .onRequest("session/new", ({ params }) =>
      answer("session/new", undefined, () => connection.newSession(params)),
    )
    .onRequest("session/load", ({ params }) =>
      answer("session/load", params.sessionId, () =>
        connection.loadSession(params.sessionId, params.cwd),
      ),
    )
    .onRequest("session/resume", ({ params }) =>
      answer("session/resume", params.sessionId, () =>
        connection.resumeSession(params.sessionId, params.cwd),
      ),
    )
    .onRequest("session/close", ({ params }) =>
      answer("session/close", params.sessionId, () => {
        connection.closeSession(params.sessionId);
        return {};
      }),
    )
    .onRequest("session/list", ({ params }) =>
      answer("session/list", undefined, () =>
        connection.listSessions(params.cwd, params.cursor),
      ),
    )
    .onRequest("session/prompt", ({ params }) =>
      answer("session/prompt", params.sessionId, () =>
        connection.prompt(params),
      ),
    )
    .onRequest("session/set_config_option", ({ params }) =>
      answer("session/set_config_option", params.sessionId, () =>
        connection.setConfigOption(params),
      ),
    )
    .onNotification("session/cancel", ({ params }) =>
      connection.heed("session/cancel", params.sessionId, () =>
        connection.cancel(params.sessionId),
      ),
    );
}

/**
 * The name the framework carries into an editor when nothing is
 * configured.
 *
 * The version is the real package version rather than a constant: an
 * editor logs and branches on it, and a frozen value would make every
 * Routecraft instance indistinguishable in their telemetry.
 */
const DEFAULT_AGENT_INFO = {
  name: "routecraft",
  title: "Routecraft",
  version: PACKAGE_VERSION,
};

/** A session as `session/list` reports it. */
function toSessionInfo(summary: AgentSessionSummary): SessionInfo {
  return {
    sessionId: summary.session,
    // The protocol requires a directory. A conversation a route opened has
    // none, and the empty string is what says "not bound to one" without
    // inventing a path this instance never saw.
    cwd: summary.cwd ?? "",
    ...(summary.title !== undefined ? { title: summary.title } : {}),
    updatedAt: summary.updatedAt,
  };
}

/**
 * The user's message, from the content blocks the client sent.
 *
 * Text is taken as written. A resource link renders as its name and uri,
 * which is what a model can act on without the file itself. Image and
 * audio are refused: we advertised them false, so a conforming client
 * never sends one, and silently dropping it would answer a question the
 * person did not ask.
 */
function promptText(
  blocks: readonly ContentBlock[],
  refuse: (message: string) => Error,
): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type === "text") {
      parts.push(block.text);
      continue;
    }
    if (block.type === "resource_link") {
      parts.push(`${block.name} (${block.uri})`);
      continue;
    }
    throw refuse(
      `This agent does not accept "${block.type}" content in a prompt.`,
    );
  }
  const text = parts.join("\n\n").trim();
  if (text === "") throw refuse("The prompt carried no text.");
  return text;
}

/**
 * A transport fault as one line for the closed event.
 *
 * A rejection that is not an `Error` but carries a string `message` is
 * read for it, because `String()` on such an object is `[object Object]`
 * and the reason the connection broke is the whole point of the field.
 */
function faultMessage(fault: unknown): string {
  if (fault instanceof Error) return fault.message;
  if (
    typeof fault === "object" &&
    fault !== null &&
    "message" in fault &&
    typeof fault.message === "string"
  ) {
    return fault.message;
  }
  return String(fault);
}

/** A short human-readable name for a conversation, from its first message. */
function titleFrom(message: string): string {
  const line = message.split("\n", 1)[0]!.trim();
  return line.length > 60 ? `${line.slice(0, 59)}…` : line;
}

/**
 * Why the turn stopped.
 *
 * `end_turn` only for a reply: the request was held until the turn that
 * consumed its message ended, so a reply is the ordinary outcome. An
 * interrupted turn is `cancelled`, which is what a person who pressed stop
 * is entitled to see. A message this process could not answer (it queued
 * while the instance was shutting down, or another process consumed it)
 * is `cancelled` too: it is still in the conversation and the next turn
 * answers it, and telling the editor the turn ended would show the
 * message finished with nothing under it.
 */
function stopReasonFor(
  status: AgentSessionOutcome["status"] | undefined,
): StopReason {
  return status === "replied" ? "end_turn" : "cancelled";
}
