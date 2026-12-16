import type { StandardSchemaV1 } from "@standard-schema/spec";
import { rcCodeOf } from "../brand.ts";
import { formatIssuePath } from "../error.ts";
import {
  insufficientAuthorityOf,
  isAuthorizationRefusal,
} from "../authorization-refusal.ts";
import type { Principal } from "../principal.ts";
import { raisedHookRefusalOf, type RefusalKind } from "../kernel/hooks.ts";
import { MAX_WIRE_ISSUES, raisedInputValidationOf } from "./validation.ts";
import { clipText } from "../shared/text.ts";
import { raisedRateLimitOf } from "./rate-limit-refusal.ts";

/** One schema issue as a door shows it to a caller: where, and what. */
export interface WireIssue {
  /** Dot-joined issue path, absent for an issue about the whole value. */
  path?: string;
  message: string;
}

/**
 * Schema issues bounded for the wire: the first {@link MAX_WIRE_ISSUES}, and
 * how many more there were.
 */
export interface WireIssues {
  issues: WireIssue[];
  /** Issues left out of `issues`; `0` when all of them fit. */
  omitted: number;
}

export { MAX_WIRE_ISSUES } from "./validation.ts";

/**
 * The longest path or message a wire issue carries. A path echoes the
 * caller's own keys, so a record key of a megabyte repeated across every
 * issue would make the answer many times the size of the request.
 */
const MAX_WIRE_ISSUE_TEXT = 256;

function clip(text: string): string {
  return clipText(text, MAX_WIRE_ISSUE_TEXT);
}

/**
 * Reduce Standard Schema issues to what a door may put on the wire: each
 * issue's path and message, at most {@link MAX_WIRE_ISSUES} of them, each
 * clipped to {@link MAX_WIRE_ISSUE_TEXT} characters.
 *
 * The message is the schema's own text, so a schema author's custom message
 * reaches the caller verbatim. A non-string message becomes `"invalid"`.
 *
 * @param issues - The issues a schema returned
 * @returns The first issues as path and message, and the count left out
 */
export function wireIssues(
  issues: readonly StandardSchemaV1.Issue[],
): WireIssues {
  return {
    issues: issues.slice(0, MAX_WIRE_ISSUES).map((issue) => {
      const path = formatIssuePath(issue.path);
      return {
        ...(path !== undefined ? { path: clip(path) } : {}),
        message:
          typeof issue.message === "string" ? clip(issue.message) : "invalid",
      };
    }),
    omitted: Math.max(0, issues.length - MAX_WIRE_ISSUES),
  };
}

/**
 * A route failure the caller caused, classified by what the caller can do
 * about it. Each door renders it in its own protocol: an http status and
 * body, an MCP tool error, and so on.
 *
 * - `input`: the route's `.input()` schema refused what the caller sent.
 *   Carries the part and the issues, never the error message, which names
 *   the route.
 * - `unauthenticated`: the route needs an identity and the caller presented
 *   none.
 * - `expired`: the caller's credential expired while the route ran.
 * - `insufficient_permissions`: the identity is not permitted, as itself or
 *   through the delegation it arrived by. One class for four codes, because
 *   the caller's remedy is the same and naming the check that failed would
 *   tell a prober which part of the policy it tripped.
 * - `insufficient_scope`: the credential lacks a scope. `scopes` lists the
 *   missing ones, or with `anyOf` the whole accepted set, of which one
 *   suffices.
 * - `refused`: a plugin's validate hook, the route's own `.validate()`
 *   step, or a plugin step declared `refuses: true`, refused the exchange
 *   on the dispatched route with `refuse()`.
 *   `as` is the refuser's own say over the answer and `reason` its words
 *   for the caller, clipped like a schema issue. The hook or step and the
 *   slot stay in the log: naming them would tell a prober which check it
 *   tripped.
 * - `rate_limited`: the dispatched route's own `.throttle()` gate, in
 *   `reject` mode, refused the exchange. `retryAfterMs` is how long until
 *   the gate would admit it.
 */
export type CallerRefusal =
  | ({ kind: "input"; in: "body" | "headers" } & WireIssues)
  | { kind: "unauthenticated" }
  | { kind: "expired" }
  | { kind: "insufficient_permissions" }
  | { kind: "insufficient_scope"; scopes: string[]; anyOf: boolean }
  | { kind: "refused"; as: RefusalKind; reason: string }
  | { kind: "rate_limited"; retryAfterMs: number };

/** What a door knows about the call whose route failed. */
export interface CallerRefusalOrigin {
  /**
   * The route the door dispatched. A failure raised by any other route
   * reached this one through a `direct()` call, and what that route refused
   * was this route's doing rather than the caller's.
   */
  routeId: string;
  /**
   * The principal the door put on the exchange, by reference, or `undefined`
   * when it put none. A refusal maps only when it is this exact principal
   * that `authorize()` refused.
   */
  principal: Principal | undefined;
  /**
   * Whether presenting a credential could have changed the outcome: the
   * door consulted a validator and the call went without a principal.
   *
   * Decides whether a missing principal (`RC5012`) is the caller's to fix.
   * When it is not, the door never reads a credential for this route, so
   * telling the caller to present one would send it after something that
   * changes nothing, and the failure stays the route's.
   */
  credentialCouldHelp?: boolean;
}

/**
 * Classify a route failure the caller caused, or return `undefined` for one
 * the instance owns.
 *
 * One classification for every door that runs a route on a caller's behalf
 * (the `http()` source, the ops dispatch route, the MCP server), so the same
 * refusal cannot be the caller's on one door and the instance's on another.
 * A door answers everything this returns `undefined` for with the error
 * code alone: an error message routinely interpolates the cause, and the
 * cause of a route failure is whatever its steps threw, hostnames, file
 * paths and upstream response text included.
 *
 * Attribution is by origin, never by code, and the origin is read from a
 * snapshot the raising site bound to the error, never from the error's
 * public `cause`. A handler between the raising site and the door can
 * replace `cause`, replace the nested detail or mutate a schema issue, and
 * none of it moves the refusal onto another route or changes what reaches
 * the caller; a detail copied under a new error carries no binding, so that
 * error maps as nothing at all:
 *
 * - `RC5065` and `RC5049` map only when a framework validator (`.input()`,
 *   the resume door) raised them and bound an input snapshot naming the
 *   dispatched route. One without a snapshot was thrown by something else,
 *   one a step built by hand is that step's failure whatever shape it gave
 *   it, and one naming another route came up through `direct()`, so none of
 *   them is the caller's. The issues the door sends are the snapshot's.
 * - `RC5068` maps only when the kernel raised it for a validate hook, the
 *   `.validate()` step raised it for a `refuse()` its validator answered,
 *   or a `step()` declared `refuses: true` raised it for a `refuse()` its
 *   callback threw or returned, each binding a snapshot naming the dispatched route, for the
 *   same reasons.
 *   A refusal as `unauthenticated` on a door that reads no credential
 *   is answered as `forbidden`: a challenge would send the caller after a
 *   credential the door never reads.
 * - The authorization codes map only when {@link isAuthorizationRefusal}
 *   says `authorize()` raised them on the dispatched route about the
 *   principal the door admitted. The same codes come out of adapters for an
 *   upstream login refused, and a check of an identity the pipeline swapped
 *   in (`.authenticate()`, a delegation) refused the instance; both stay the
 *   instance's, which also keeps an internal identity's requirements off the
 *   wire. `RC5012` additionally needs `credentialCouldHelp`. `RC5023` (a
 *   self-asserted principal) and `RC5043` (one restored from a deferral) are
 *   never mapped: a door brands every principal it verifies, so either one
 *   was put there by the route.
 * - `RC5013` maps only when the dispatched route's route-scope throttle
 *   gate raised it. A step-scope gate paces an upstream the route calls,
 *   and an adapter raises the same code for an upstream's own limit; both
 *   are the route's failure.
 *
 * @param error - What the route threw
 * @param origin - The dispatched route and the principal the door admitted
 * @returns The refusal to render, or `undefined` when the failure is the instance's
 */
export function callerRefusalOf(
  error: unknown,
  origin: CallerRefusalOrigin,
): CallerRefusal | undefined {
  const code = rcCodeOf(error);
  if (code === "RC5065" || code === "RC5049") {
    const invalid = raisedInputValidationOf(error);
    if (invalid === undefined || invalid.routeId !== origin.routeId) {
      return undefined;
    }
    const wire = wireIssues(invalid.issues);
    return {
      kind: "input",
      in: invalid.in,
      issues: wire.issues,
      omitted: wire.omitted + invalid.omitted,
    };
  }
  if (code === "RC5013") {
    const limited = raisedRateLimitOf(error);
    if (limited === undefined || limited.routeId !== origin.routeId) {
      return undefined;
    }
    return { kind: "rate_limited", retryAfterMs: limited.retryAfterMs };
  }
  if (code === "RC5068") {
    const refused = raisedHookRefusalOf(error);
    if (refused === undefined || refused.routeId !== origin.routeId) {
      return undefined;
    }
    const as =
      refused.kind === "unauthenticated" && origin.credentialCouldHelp !== true
        ? "forbidden"
        : refused.kind;
    return { kind: "refused", as, reason: clip(refused.reason) };
  }
  if (
    !isAuthorizationRefusal(error, {
      routeId: origin.routeId,
      principal: origin.principal,
    })
  ) {
    return undefined;
  }
  switch (code) {
    case "RC5012":
      return origin.credentialCouldHelp === true
        ? { kind: "unauthenticated" }
        : undefined;
    case "RC5020":
      return { kind: "expired" };
    case "RC5015":
    case "RC5034":
    case "RC5035":
    case "RC5036":
      return { kind: "insufficient_permissions" };
    case "RC5038": {
      const missing = insufficientAuthorityOf(error);
      return {
        kind: "insufficient_scope",
        scopes: [...(missing?.scopes ?? [])],
        anyOf: missing?.mode === "any",
      };
    }
    default:
      return undefined;
  }
}
