import type { Exchange } from "../../exchange";
import type { Source } from "../../operations/from";
import type { Enricher } from "../../operations/enrich.ts";
import type {
  RegisteredDirectEndpoint,
  DirectEndpointRegistry,
  ResolveBody,
} from "../../registry";
import { DirectSourceAdapter } from "./source";
import { DirectEnricherAdapter } from "./enricher";
import type { DirectEndpoint, DirectServerOptions } from "./types";
import { tagAdapter, factoryArgs } from "../shared/factory-tag";
import { rcError } from "../../error";

/**
 * Creates a direct adapter for synchronous, in-process inter-route messaging.
 *
 * - **Source (for `.from()`):** Call with channel options (`channelType`)
 *   or with no arguments. The endpoint is always the route id;
 *   discoverable metadata (title, description, input, output) lives on the
 *   route via `.title()`, `.description()`, `.input()`, `.output()`.
 *   A route declared `.visibility("internal")` keeps the in-process
 *   endpoint and closes the external doors: not dispatchable through ops,
 *   not resolvable as an agent `directTool`; only composable from another
 *   route.
 *   `direct<T>()` types the body without a schema. It is compile-time only:
 *   nothing validates the inbound body against `T`. A `.input({ body })`
 *   schema staged before `.from()` wins over it (the engine validates that
 *   one), and an explicit `.from<C>()` wins over both.
 * - **Enricher (for `.to()` / `.enrich()` / `.tap()`):** Call with a string
 *   or function naming the target route: `direct("fetch-order")` or
 *   `direct((exchange) => exchange.headers["x-endpoint"] as string)`. The
 *   call is a pull-in: the target route's response body replaces the body in
 *   `.to()` / bare `.enrich()`, feeds the aggregator in `.enrich(x, agg)`,
 *   and is discarded by `.tap()`.
 * - **Enricher with explicit input/output types:** Supply two type
 *   arguments to express a route whose response body shape differs from
 *   the caller's input shape, e.g. `direct<ChatInput, AgentResult>("agent")`.
 *   Works with both string and function endpoints. When
 *   `DirectEndpointRegistry` is populated, the endpoint string is still
 *   constrained to registered keys.
 *
 * Semantics: single consumer per endpoint (last subscriber wins), blocking
 * send (sender waits for response).
 *
 * @example
 * ```ts
 * // Source route (endpoint = route id)
 * craft()
 *   .id("ingest")
 *   .title("Ingest API")
 *   .description("Accept ingest payloads")
 *   .input({ body: mySchema })
 *   .from(direct())
 *
 * // Source typed without a schema (no validation; a type claim only)
 * craft()
 *   .id("greet")
 *   .from(direct<{ name: string }>())
 *   .transform((body) => `hello ${body.name}`)
 *
 * // Agent-only source (no id -> UUID endpoint, not callable from code)
 * craft()
 *   .description("Internal knowledge base lookup")
 *   .input({ body: querySchema })
 *   .from(direct())
 *
 * // Destination
 * .to(direct("ingest"))
 * .to(direct((ex) => ex.headers["x-endpoint"] as string))
 *
 * // Destination with input != output (e.g. in-process agent call)
 * .transform((b) => ({ name: b.agent, query: b.text }))
 * .enrich(direct<{ name: string; query: string }, AgentResult>("agent"))
 * ```
 */
export function direct<T = unknown>(options?: DirectServerOptions): Source<T>;
export function direct<K extends RegisteredDirectEndpoint>(
  endpoint: K,
): Enricher<ResolveBody<DirectEndpointRegistry, K>, unknown>;
export function direct<T = unknown>(
  endpoint: DirectEndpoint<T>,
): Enricher<T, T>;
/**
 * Enricher with explicit input and output body types. Use when the
 * target route's response body shape differs from the caller's input
 * shape (e.g. an in-process agent or RPC-style call). Accepts a string
 * endpoint (constrained to registered keys when `DirectEndpointRegistry`
 * is populated) or a function endpoint resolved from the exchange.
 *
 *   actually returns a value matching `TOut`. The caller asserts the
 *   output shape. A future release may require a matching
 *   `.output({ body: schema })` on the callee and validate the response
 *   automatically; until then, treat `TOut` as a caller-side assertion
 *   rather than a framework-enforced contract.
 */
export function direct<TIn, TOut>(
  endpoint: RegisteredDirectEndpoint | ((exchange: Exchange<TIn>) => string),
): Enricher<TIn, TOut>;
export function direct<TIn = unknown, TOut = TIn>(
  arg?: DirectEndpoint<TIn> | DirectServerOptions,
): Source<TIn> | Enricher<TIn, TOut> {
  // String or function first-arg -> Enricher (names a target route).
  if (typeof arg === "string" || typeof arg === "function") {
    return tagAdapter(
      new DirectEnricherAdapter<TIn, TOut>(arg),
      direct,
      factoryArgs(arg),
    );
  }
  // A 0.7 project that still passes it would otherwise get a public route.
  if (typeof arg === "object" && arg !== null && "internal" in arg) {
    throw rcError("RC5003", undefined, {
      message:
        'direct({ internal }) was removed in 0.8. Declare the route .visibility("internal") instead.',
    });
  }
  return tagAdapter(
    new DirectSourceAdapter<TIn>(arg ?? {}),
    direct,
    factoryArgs(arg),
  );
}

// Re-export types for public API
export type {
  DirectChannel,
  DirectChannelType,
  DirectEndpoint,
  DirectBaseOptions,
  DirectServerOptions,
  DirectClientOptions,
  DirectOptions,
} from "./types";

export { getDirectChannel, sanitizeEndpoint } from "./shared";
export { DIRECT, type DirectRegistry } from "./registry";
