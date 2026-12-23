/**
 * The contract a surface backend implements, and the method map the first
 * one serves.
 *
 * The backend registers a connection; `surface()` finds it and calls it.
 * Nothing here knows how the connection is transported, which is what lets
 * a second backend arrive without the routes changing.
 */

import type {
  ClientRequestParamsByMethod,
  ClientRequestResponsesByMethod,
  SessionUpdate,
} from "@agentclientprotocol/sdk";
import type { AgentSurfaceKind, AgentSurfaceRef } from "./header.ts";

/**
 * The client-side methods a surface may be asked for, keyed by name, with
 * the params a route supplies for each.
 *
 * Taken from the Agent Client Protocol's own generated types rather than
 * restated here: the wire shapes are the SDK's to define, and a hand-copied
 * map would drift the first time the protocol adds a field. `import type`
 * only, so the optional peer is never loaded to satisfy a type.
 *
 * Without `sessionId`, which the protocol declares on every method and the
 * adapter fills in from the running turn. A route may never address
 * another person's editor, so the turn's session is the only one it can
 * mean, and a field the route must not choose is not asked of it.
 */
export type SurfaceRequestParams = {
  [M in keyof ClientRequestParamsByMethod]: WithoutSession<
    ClientRequestParamsByMethod[M]
  >;
};

/**
 * `sessionId` removed from each arm of a union, not from their
 * intersection.
 *
 * `Omit` is not distributive: over a union it keeps only the keys every
 * arm shares, so a method whose params are a union (`elicitation/create`
 * is `form | url`) would lose every arm-specific field and no callback
 * for it could typecheck without a cast. The conditional distributes.
 */
type WithoutSession<T> = T extends unknown
  ? Omit<T, "sessionId"> & {
      /** Never supplied: the running turn's session is filled in. */
      readonly sessionId?: never;
    }
  : never;

/** The response each surface method answers with. See {@link SurfaceRequestParams}. */
export type SurfaceRequestResponses = ClientRequestResponsesByMethod;

/** A method name a route may call on the person's surface. */
export type SurfaceMethod = keyof SurfaceRequestParams & string;

/**
 * One call a route asks the framework to make for it, with the params the
 * method takes. The shape {@link surface.onCancel} registers.
 */
export type SurfaceRequest = {
  [M in SurfaceMethod]: {
    readonly method: M;
    readonly params: SurfaceRequestParams[M];
  };
}[SurfaceMethod];

/** One update pushed at a surface rather than asked of it. */
export type SurfaceUpdate = SessionUpdate;

/**
 * The params as sent: the turn's session, never the route's to choose.
 *
 * A route that could name another session could address another person's
 * surface, so the framework fills the field in on every path that reaches
 * a backend rather than trusting each of them to remember.
 *
 * @internal
 */
export function withSession(params: unknown, ref: AgentSurfaceRef): object {
  return { ...(params as object), sessionId: ref.session };
}

/** What a surface knows about the conversation a turn belongs to. */
export interface SurfaceSession {
  /**
   * The directory the client has open for this conversation, as the client
   * wrote it. It is a path on the client's machine. Absent when the client
   * named none.
   */
  readonly cwd?: string;
}

/**
 * A live connection to one person's surface, registered by the backend
 * that holds it open for as long as it is connected.
 *
 * Every method takes the session, because one connection can carry several
 * conversations and an update belongs to exactly one of them.
 */
export interface AgentSurfaceConnection {
  readonly kind: AgentSurfaceKind;
  /**
   * Whether the client advertised the capability this method needs.
   *
   * Asked before the call rather than discovered from its failure: a
   * client that never offered a method may answer anything at all, or
   * nothing, and a route deserves to be told it is a configuration
   * mismatch rather than left waiting.
   */
  supports(method: string): boolean;
  /** The capability name a method needs, for the message when it is missing. */
  capabilityFor(method: string): string;
  /** Ask the surface, and wait for the person's answer. */
  request(
    session: string,
    method: string,
    params: unknown,
    signal: AbortSignal | undefined,
  ): Promise<unknown>;
  /** Tell the surface something. No answer, and no waiting. */
  notify(session: string, update: unknown): Promise<void>;
  /**
   * What the client said about the conversation when it opened it. A
   * backend with nothing to say leaves this out.
   */
  describe?(session: string): Promise<SurfaceSession>;
}
