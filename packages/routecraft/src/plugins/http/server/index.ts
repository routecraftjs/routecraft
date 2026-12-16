import { rcError } from "../../../error";
import { startNodeServer, type NodeServerHandle } from "./node";

/**
 * Common handle returned by {@link startServer}. Implementations on Bun and
 * Node both satisfy this; callers do not need to know which runtime is
 * powering the listener.
 */
export interface HttpServerHandle {
  readonly port: number;
  gracefulClose(): Promise<void>;
  forceClose(): Promise<void>;
}

/**
 * Per-request capabilities the runtime listener hands the dispatcher.
 * `exemptFromIdleTimeout` lifts the listener's idle timeout for one request
 * so a long-lived stream (MCP streamable HTTP, SSE) can stay quiet
 * indefinitely while ordinary connections keep being reaped. A no-op on
 * Node, whose timeouts do not govern response streaming.
 */
export interface HttpServerRuntime {
  exemptFromIdleTimeout(req: Request): void;
  /** The socket peer's address, or `undefined` when the runtime cannot tell. */
  peerAddress(req: Request): string | undefined;
}

export interface StartServerOptions {
  port: number;
  host: string;
  /** Idle reap window in milliseconds. Bun's ceiling (255s) is enforced by the caller. */
  idleTimeoutMs?: number;
  fetch: (req: Request, runtime: HttpServerRuntime) => Promise<Response>;
  /** Receives startup warnings (e.g. a Bun too old for per-request timeout exemptions). */
  logger?: {
    warn(details: Record<string, unknown>, message: string): void;
  };
}

interface BunServeHandle {
  readonly port: number;
  stop(closeActiveConnections?: boolean): Promise<void> | void;
  /** Per-request idle timeout override; 0 disables it for that request. */
  timeout?(req: Request, seconds: number): void;
  requestIP?(req: Request): { address: string } | null;
}

interface BunLike {
  serve(opts: {
    port: number;
    hostname: string;
    idleTimeout: number;
    fetch: (
      req: Request,
      server: BunServeHandle,
    ) => Promise<Response> | Response;
  }): BunServeHandle;
}

function getBun(): BunLike | undefined {
  const candidate = (globalThis as { Bun?: BunLike }).Bun;
  if (candidate && typeof candidate.serve === "function") {
    return candidate;
  }
  return undefined;
}

/**
 * Bind a Web-standard fetch handler to a port. Picks the Bun-native path
 * when `globalThis.Bun.serve` exists, else falls back to the `node:http`
 * shim. Throws `RC5019` if the port cannot be bound.
 */
export async function startServer(
  opts: StartServerOptions,
): Promise<HttpServerHandle> {
  const bun = getBun();
  if (bun) {
    try {
      const server = bun.serve({
        port: opts.port,
        hostname: opts.host,
        // Seconds on Bun's side, and 0 is its "never reap" sentinel, which
        // would let idle sockets accumulate to the fd limit and hold
        // graceful close open. Hence the floor: a sub-second configured
        // value rounds to 0. Long-lived quiet streams survive via the
        // per-request exemption below, not by widening this.
        idleTimeout: Math.max(
          1,
          Math.round((opts.idleTimeoutMs ?? 255_000) / 1000),
        ),
        fetch: (req, bunServer) =>
          opts.fetch(req, {
            // Lift the idle timeout for one request only: mounts that
            // declare long-lived streams (MCP, SSE) opt their requests out
            // while every other connection keeps being reaped.
            exemptFromIdleTimeout: (r) => bunServer.timeout?.(r, 0),
            peerAddress: (r) => bunServer.requestIP?.(r)?.address,
          }),
      });
      // Bun before 1.1.27 has no per-request timeout override, so quiet
      // long-lived streams get reaped at the listener default with no
      // exemption possible. Say so at bind instead of failing silently.
      if (typeof server.timeout !== "function") {
        opts.logger?.warn(
          { host: opts.host, port: server.port },
          "This Bun version lacks per-request timeout overrides (added in 1.1.27); long-lived streams (MCP, SSE) will be cut at the idle timeout. Upgrade Bun to exempt them.",
        );
      }
      return {
        port: server.port,
        gracefulClose: async () => {
          await server.stop(false);
        },
        forceClose: async () => {
          await server.stop(true);
        },
      };
    } catch (err) {
      throw rcError("RC5019", err, {
        message: `HTTP server bind failed on ${opts.host}:${opts.port}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  const handle: NodeServerHandle = await startNodeServer(opts);
  return handle;
}
