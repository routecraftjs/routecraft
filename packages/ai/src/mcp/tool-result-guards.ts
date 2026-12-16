import {
  isDropped,
  isDeferred,
  rcError,
  deferredSchema,
  validateAgainst,
  wasOutputValidated,
  type Exchange,
  type OutputValidationFailure,
} from "@routecraft/routecraft";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { McpLocalToolEntry } from "./types.ts";
// Registers the AI error codes thrown here. Imported at the throw site rather
// than relying on the package index, so a caller reaching this module
// directly gets AI2001 / AI2002 instead of an unknown-code RC9901.
import "../errors.ts";

/**
 * The schema arms a conforming result may satisfy, and the single source of
 * what a tool's output contract is. `tools/list` advertises these arms and
 * {@link enforceAdvertisedOutput} accepts a body matching any of them, so the
 * promise and its enforcement cannot drift apart.
 *
 * A route that can defer (a static `.defer()` site, or a defer-capable
 * agent step) answers execution one with the framework's `Deferred`
 * acknowledgment rather than its declared output, so its contract is the
 * union: `tools/list` publishes `oneOf: [Output, Deferred]` and the
 * enforcement accepts either arm. The author still declares only
 * `.output(Output)`; the second arm is derived.
 *
 * Empty when the route declares no `.output({ body })`: nothing is advertised,
 * so nothing is enforced, deferrable or not (advertising a Deferred-only
 * schema would oblige every ordinary run of that tool to carry
 * structuredContent it does not have).
 */
export function advertisedOutputArms(
  entry: McpLocalToolEntry,
): StandardSchemaV1[] {
  if (!entry.output?.body) return [];
  return entry.deferrable
    ? [entry.output.body, deferredSchema]
    : [entry.output.body];
}

/**
 * Refuse to answer with a result the route never produced.
 *
 * A dropped exchange resolves with the body it came in with, so returning it
 * hands the caller its own request back as if the tool had answered.
 * `CraftClient.sendDirect` and the route-scope `forward` raise RC5031 on this;
 * MCP declines with AI2002, the same contract in the protocol's vocabulary.
 * Applies whether or not the tool declares an output: an echoed request is not
 * a result under any schema.
 *
 * @returns The decline error when the exchange was dropped, otherwise undefined
 */
export function declinedError(
  entry: McpLocalToolEntry,
  exchange: Exchange,
): Error | undefined {
  if (!isDropped(exchange)) return undefined;

  return rcError("AI2002", undefined, {
    message: `MCP tool "${entry.endpoint}" declined the request and produced no result`,
  });
}

/**
 * Enforce the tool's advertised output schema against the body about to be
 * published, throwing AI2001 when no advertised arm accepts it, and returning
 * the body to publish. The error's cause carries every arm's issues as an
 * `OutputValidationFailure`, the same detail a route's own `.output()` check
 * attaches, so the server reports both the same way.
 *
 * A client is entitled to parse `structuredContent` against the schema
 * `tools/list` advertised, so publishing an unchecked body is a protocol
 * violation rather than a cosmetic mismatch.
 *
 * Returns the schema's output rather than the value handed in, because
 * validating a transforming schema and then publishing its input would
 * advertise one shape and send another, the very mismatch this enforces
 * against. The route pipeline does the same on the path it owns.
 *
 * Skipped for a body the route already validated against this same schema,
 * identified rather than assumed: re-running it would not merely duplicate
 * work, because validation has already replaced the body with the schema's
 * output and a transforming schema rejects the value it just produced. What
 * reaches the check is therefore a result the pipeline never vouched for: a
 * directly registered tool entry, or a future deferral.
 */
export async function enforceAdvertisedOutput(
  entry: McpLocalToolEntry,
  exchange: Exchange,
): Promise<unknown> {
  const arms = advertisedOutputArms(entry);
  if (arms.length === 0) return exchange.body;
  if (arms.some((arm) => wasOutputValidated(exchange, arm))) {
    return exchange.body;
  }
  // A run that deferred at a `.defer()` answers with the framework's
  // acknowledgment, which is deliberately not the route's declared output
  // and which the pipeline therefore does not validate either. Rejecting it
  // would fail every deferral of a tool that declares one.
  if (isDeferred(exchange.body)) return exchange.body;

  const failures: string[] = [];
  const issues: StandardSchemaV1.Issue[] = [];
  for (const arm of arms) {
    const result = await validateAgainst(arm, exchange.body);
    if (result.ok) return result.value;
    failures.push(result.message);
    issues.push(...result.issues);
  }

  const failure = new Error(failures.join("; "));
  // No issues means a malformed schema, not a result breaking the contract.
  const cause =
    issues.length === 0
      ? failure
      : (Object.assign(failure, {
          invalidOutput: {
            in: "body" as const,
            issues,
            routeId: entry.routeId ?? entry.endpoint,
          },
        }) satisfies OutputValidationFailure);
  throw rcError("AI2001", cause, {
    message: `MCP tool "${entry.endpoint}" returned a body that does not match its declared output schema`,
  });
}
