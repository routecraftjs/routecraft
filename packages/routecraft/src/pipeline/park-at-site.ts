import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { Exchange } from "../exchange.ts";
import { rcError } from "../error.ts";
import { deferExchange } from "../kernel/continuation/park.ts";
import { checkedNotice } from "../kernel/continuation/notice.ts";
import {
  mintDeferTicket,
  type DeferTicket,
} from "../kernel/continuation/sites.ts";
import type { OutcomeDeferRequest } from "../kernel/outcome.ts";
import { anySignal } from "../shared/abort.ts";
import { parseDuration } from "../shared/duration.ts";
import type { ExecutorDeps } from "./executor.ts";

/**
 * Park an exchange at a resolved error-path site: what an error hook's
 * `outcome.defer()` and a step hook's `info.defer()` share once each has
 * decided where the exchange resumes.
 *
 * The execution signal cancels, not intake, so a route that only stops
 * accepting work still parks. The notify hook is bounded by intake as well
 * as the run, so stopping the route interrupts a notify that never settles.
 *
 * @throws RC5054 when the run was cancelled before the park
 * @internal
 */
export async function parkAtSite(
  deps: ExecutorDeps,
  exchange: Exchange,
  args: {
    readonly site: DeferTicket["site"];
    readonly request: OutcomeDeferRequest;
    readonly errorPath: NonNullable<DeferTicket["errorPath"]>;
    readonly schema?: StandardSchemaV1;
    /** Names the call in a refused option and in the cancellation refusal. */
    readonly caller: string;
  },
): Promise<Exchange> {
  const cancellation = anySignal(deps.route.signal, deps.abortSignal);
  if (cancellation?.aborted) {
    throw rcError("RC5054", cancellation.reason, {
      message: `Route "${deps.routeId}" answered with ${args.caller} after its run was cancelled; nothing was deferred.`,
    });
  }
  const { notify, ttl, meta, callBinding, stepState } = args.request;
  const { schema } = args;
  const notifySignal = anySignal(deps.route.intakeSignal, deps.abortSignal);
  return await deferExchange(
    deps.context,
    exchange,
    mintDeferTicket(
      {
        site: args.site,
        notice: checkedNotice(args.request, `${args.caller}()`),
        ...(notifySignal ? { notifySignal } : {}),
        ...(schema !== undefined ? { schema } : {}),
        ...(meta !== undefined ? { meta } : {}),
        ...(args.request.details !== undefined
          ? { details: args.request.details }
          : {}),
        ...(args.request.headers !== undefined
          ? { headers: args.request.headers }
          : {}),
        ...(callBinding !== undefined ? { callBinding } : {}),
        ...(ttl !== undefined
          ? { expiresInMs: parseDuration(ttl, `${args.caller}({ ttl })`) }
          : {}),
        ...(stepState !== undefined ? { stepState } : {}),
        ...(notify !== undefined ? { notify } : {}),
        errorPath: args.errorPath,
      },
      exchange.id,
    ),
    deps.routeId,
    cancellation,
  );
}
