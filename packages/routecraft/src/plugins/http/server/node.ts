import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { rcError } from "../../../error";
import type { HttpServerRuntime } from "./index.ts";

export interface NodeServerHandle {
  /** Resolved port (useful when `port: 0` is passed to let the OS choose). */
  readonly port: number;
  /** Stop accepting new connections and wait for in-flight requests to complete. */
  gracefulClose(): Promise<void>;
  forceClose(): Promise<void>;
}

export interface NodeServerOptions {
  port: number;
  host: string;
  /** Web-standard fetch handler. */
  fetch: (req: Request, runtime: HttpServerRuntime) => Promise<Response>;
}

/**
 * Bridge Node's `http.createServer` into a Web-standard `(Request) => Response`
 * handler. Used on Node 22+ where `Bun.serve` is not available.
 *
 * The shim covers the surface our dispatcher needs:
 *   - Convert IncomingMessage to a Web Request (headers, method, body stream).
 *   - Convert the Response back (status, headers, body stream).
 *   - Surface bind failures as `RC5019`.
 *
 * Anything outside that scope (HTTP/2, TLS, request timeouts, raw socket
 * access) is deliberately not bridged.
 */
export function startNodeServer(
  opts: NodeServerOptions,
): Promise<NodeServerHandle> {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      void handle(opts.fetch, req, res, opts.host);
    });

    const onError = (err: Error): void => {
      reject(
        rcError("RC5019", err, {
          message: `HTTP server bind failed on ${opts.host}:${opts.port}: ${err.message}`,
        }),
      );
    };
    server.once("error", onError);
    server.listen(opts.port, opts.host, () => {
      server.off("error", onError);
      // Re-attach a softer error handler so runtime errors after bind are
      // logged but do not crash the process.
      server.on("error", () => {
        // Intentionally swallowed; per-request errors land on the request
        // path which converts them to 5xx responses.
      });

      const address = server.address() as AddressInfo | null;
      const resolvedPort = address?.port ?? opts.port;
      // One close() call, shared between both close modes: `forceClose` after
      // a timed-out `gracefulClose` would otherwise call close() a second
      // time and reject with ERR_SERVER_NOT_RUNNING even though the force
      // path did exactly its job.
      let closed: Promise<void> | undefined;
      const requestClose = (): Promise<void> => {
        closed ??= new Promise<void>((res, rej) => {
          server.close((err) =>
            err &&
            (err as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING"
              ? rej(err)
              : res(),
          );
        });
        return closed;
      };
      resolve({
        port: resolvedPort,
        gracefulClose: () => {
          const done = requestClose();
          // Deferred keep-alive sockets hold close() open forever; reap them so
          // the grace window only covers genuinely in-flight requests.
          server.closeIdleConnections();
          return done;
        },
        forceClose: () => {
          server.closeAllConnections();
          return requestClose();
        },
      });
    });
  });
}

async function handle(
  fetchHandler: NodeServerOptions["fetch"],
  nReq: IncomingMessage,
  nRes: ServerResponse,
  fallbackHost: string,
): Promise<void> {
  try {
    const abort = new AbortController();
    const onAborted = () => abort.abort(new Error("Client disconnected"));
    nReq.once("aborted", onAborted);
    nRes.once("close", () => {
      if (!nRes.writableEnded) onAborted();
    });
    const webReq = toWebRequest(nReq, nRes, fallbackHost, abort.signal);
    const runtime: HttpServerRuntime = {
      // Node timeouts do not govern response streaming, so the exemption is inert.
      exemptFromIdleTimeout: () => {},
      peerAddress: () => nReq.socket.remoteAddress,
    };
    const webRes = await fetchHandler(webReq, runtime);
    await writeNodeResponse(nRes, webRes, abort.signal);
  } catch {
    // The dispatcher is responsible for normalising everything to a Response;
    // anything that escapes is a bug we still need to answer for. Emit a 500
    // with a tiny body so the client always gets a closed response.
    if (!nRes.headersSent) {
      nRes.statusCode = 500;
      nRes.setHeader("content-type", "text/plain; charset=utf-8");
    }
    try {
      nRes.end("Internal Server Error");
    } catch {
      nRes.destroy();
    }
  }
}

/**
 * The request body as a stream that can be given up on while the response
 * still has to go out, as a body over the cap is.
 *
 * `Readable.toWeb` destroys the request when it is cancelled, which takes the
 * socket along: the caller would see a dropped connection instead of the 413.
 * Here a cancel discards what still arrives and closes the connection after
 * the response, so a caller that never stops sending is cut off. Nothing is
 * read before it is asked for, so Node itself discards an unread body.
 */
function requestBody(
  req: IncomingMessage,
  res: ServerResponse,
): ReadableStream<Uint8Array> {
  const chunks = req.iterator({ destroyOnReturn: false });
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { done, value } = await chunks.next();
        if (done) controller.close();
        else controller.enqueue(value as Uint8Array);
      },
      cancel() {
        if (!res.headersSent) res.setHeader("connection", "close");
        chunks.return?.().then(
          () => req.resume(),
          () => {},
        );
      },
    },
    { highWaterMark: 0 },
  );
}

function toWebRequest(
  req: IncomingMessage,
  res: ServerResponse,
  fallbackHost: string,
  signal: AbortSignal,
): Request {
  const host = req.headers.host ?? fallbackHost;
  // `req.url` is always a path-and-query when received by an HTTP server.
  const url = new URL(req.url ?? "/", `http://${host}`);

  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const v of value) headers.append(name, v);
    } else {
      headers.set(name, value);
    }
  }

  const method = (req.method ?? "GET").toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD";
  const init: RequestInit = { method, headers, signal };
  if (hasBody) {
    init.body = requestBody(req, res);
    // Node's fetch Request requires `duplex: "half"` when constructed with a
    // stream body. The field is not yet on the standard RequestInit so we
    // attach it via a cast.
    (init as RequestInit & { duplex: "half" }).duplex = "half";
  }
  return new Request(url.toString(), init);
}

async function writeNodeResponse(
  nRes: ServerResponse,
  webRes: Response,
  signal: AbortSignal,
): Promise<void> {
  nRes.statusCode = webRes.status;
  if (webRes.statusText) nRes.statusMessage = webRes.statusText;
  webRes.headers.forEach((value, key) => {
    // Set-Cookie is handled separately below; forEach joins multiple values
    // with ", " which is wrong for cookie headers (cookie values can contain
    // ", " themselves and the Vary semantics differ).
    if (key.toLowerCase() === "set-cookie") return;
    nRes.setHeader(key, value);
  });
  // getSetCookie() returns each cookie as a separate string, preserving the
  // boundary between distinct Set-Cookie fields (Node 20+, Bun 1+).
  const cookies =
    typeof webRes.headers.getSetCookie === "function"
      ? webRes.headers.getSetCookie()
      : [];
  if (cookies.length > 0) {
    nRes.setHeader("Set-Cookie", cookies);
  }

  if (!webRes.body) {
    nRes.end();
    return;
  }

  const reader = webRes.body.getReader();
  const onAbort = () => {
    void reader.cancel(signal.reason);
    nRes.destroy();
  };
  // The client may have disconnected while the fetch handler was still
  // running; a listener added now would never fire, so cancel directly.
  if (signal.aborted) {
    onAbort();
    return;
  }
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        if (!nRes.write(value)) {
          // "drain" never fires on a destroyed response, so a disconnect
          // mid-backpressure must also settle this wait or the request
          // promise defers until force-close.
          const resumed = await new Promise<"drain" | "closed">((resolve) => {
            const onDrain = (): void => {
              cleanup();
              resolve("drain");
            };
            const onClose = (): void => {
              cleanup();
              resolve("closed");
            };
            const cleanup = (): void => {
              nRes.off("drain", onDrain);
              nRes.off("close", onClose);
            };
            nRes.once("drain", onDrain);
            nRes.once("close", onClose);
          });
          if (resumed === "closed") {
            void reader.cancel(new Error("Client disconnected"));
            break;
          }
        }
      }
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    if (!signal.aborted && !nRes.destroyed) nRes.end();
  }
}
