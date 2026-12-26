import type { CraftContext } from "./context.ts";
import type { Exchange, ExchangeHeaders } from "./exchange.ts";
import { DefaultExchange } from "./exchange.ts";
import { rcError } from "./error.ts";
import { DIRECT, sanitizeEndpoint } from "./kernel/direct.ts";
import { resultOfCall } from "./pipeline/settlement.ts";

/**
 * Programmatic client for dispatching messages into running routes.
 *
 * Use this to call routes from external code (CLI frameworks, HTTP servers,
 * application logic) without coupling to the CraftContext internals.
 *
 * Returned alongside the context from `ContextBuilder.build()`.
 *
 * @example
 * ```typescript
 * const { context, client } = await new ContextBuilder()
 *   .routes(capabilities)
 *   .build();
 *
 * await context.start();
 *
 * // Dispatch from Commander action
 * program.command('greet').action(async (name) => {
 *   const result = await client.sendDirect('greet', { name });
 *   console.log(result);
 * });
 * ```
 */
export class CraftClient {
  constructor(private readonly ctx: CraftContext) {}

  /**
   * Send a message to a direct endpoint and return the result. The name
   * carries the transport: future transports (e.g. HTTP dispatch) get
   * their own verbs instead of overloading one `send`.
   *
   * The context must be started and the target route must be subscribed
   * before calling sendDirect.
   *
   * @param endpoint - Direct endpoint name (must match the endpoint string passed to `direct(endpoint, options)`)
   * @param body - Request body
   * @param headers - Optional exchange headers
   * @returns The response body from the route. `R` defaults to `unknown`:
   *   the route's output type is not derivable from the request type, so
   *   callers narrow explicitly.
   * @throws {RoutecraftError} RC5004 if no direct channel exists for the endpoint
   * @throws {RoutecraftError} RC5031 if the route dropped the exchange
   * @throws The route's own refusal or failure; read a refusal with `refusedBy`
   */
  async sendDirect<T = unknown, R = unknown>(
    endpoint: string,
    body: T,
    headers?: ExchangeHeaders,
  ): Promise<R> {
    const sanitized = sanitizeEndpoint(endpoint);
    const channel = this.ctx.lookup(DIRECT)?.existing(sanitized);
    if (!channel) {
      throw rcError("RC5004", undefined, {
        message: `No direct channel for endpoint "${endpoint}". Is the context started and does a route subscribe to this endpoint?`,
      });
    }
    const exchange = new DefaultExchange(this.ctx, {
      body,
      ...(headers !== undefined && { headers }),
    });
    const result = (await channel.send(sanitized, exchange)) as Exchange;
    return resultOfCall(result, `Direct endpoint "${endpoint}"`) as R;
  }
}
