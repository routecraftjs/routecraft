import { rcError } from "../../error";
import type {
  OAuthValidatorAuthOptions,
  ValidatorAuthOptions,
} from "../../principal";
import type { ApiKeyAuthOptions } from "../../adapters/http/types";
import {
  apiKeyLocationOf,
  isApiKeyAuth,
  isSessionAuth,
  isValidatorAuth,
} from "./credentials.ts";
import type { SessionAuthOptions } from "./session.ts";

/**
 * Several credentials on one mount. A member decides when its credential is
 * present on the request (an `Authorization` header for a validator, the key
 * for `apiKey`, the cookie for `session`), in the order given; a credential
 * that is present and rejected is the answer, it never falls through to the
 * next member.
 */
export interface AnyOfAuthOptions {
  readonly kind: "anyOf";
  readonly members: readonly AnyOfMember[];
}

/** A credential {@link anyOf} accepts as a member. */
export type AnyOfMember =
  | ValidatorAuthOptions
  | OAuthValidatorAuthOptions
  | ApiKeyAuthOptions
  | SessionAuthOptions;

/**
 * Combine credentials on one mount: `anyOf(access.auth(url), access.session)`.
 *
 * @throws RC5003 for fewer than two members, a nested `anyOf`, two session
 *   members, a session member that is not last, a member of an unknown
 *   shape, or two members that read the same header or query parameter
 */
export function anyOf(...members: readonly AnyOfMember[]): AnyOfAuthOptions {
  assertAnyOfMembers(members);
  return { kind: "anyOf", members: Object.freeze([...members]) };
}

/**
 * The rules {@link anyOf} enforces, run again where the auth is consumed, so
 * an `{ kind: "anyOf" }` object built by hand gets the same checks.
 *
 * @throws RC5003 on the cases {@link anyOf} lists
 * @internal
 */
export function assertAnyOfMembers(members: readonly unknown[]): void {
  if (members.length < 2) {
    throw rcError("RC5003", undefined, {
      message:
        "anyOf() needs at least two credentials; pass the one credential directly.",
    });
  }
  const sessions = members.filter(isSessionAuth);
  if (sessions.length > 1) {
    throw rcError("RC5003", undefined, {
      message: "anyOf() accepts at most one session() member.",
    });
  }
  if (sessions.length === 1 && !isSessionAuth(members.at(-1))) {
    throw rcError("RC5003", undefined, {
      message:
        "anyOf(): the session() member must come last, so a bearer token or API key presented beside a cookie decides.",
    });
  }
  const reads = new Map<string, number>();
  members.forEach((member, index) => {
    const read = readsFrom(member);
    if (read === undefined) {
      throw rcError("RC5003", undefined, {
        message: `anyOf(): member ${index + 1} is not a credential anyOf accepts. Pass jwt(...) / jwks(...) / a { validator }, apiKey({...}) or session({...}); anyOf() does not nest.`,
      });
    }
    const earlier = reads.get(read);
    if (earlier !== undefined) {
      throw rcError("RC5003", undefined, {
        message: `anyOf(): members ${earlier + 1} and ${index + 1} both read ${read}, so the first would always decide and the second could never be reached.`,
      });
    }
    reads.set(read, index);
  });
}

/** Where a member reads its credential, or `undefined` for an unknown shape. */
function readsFrom(member: unknown): string | undefined {
  if (isSessionAuth(member)) return "the cookie header";
  if (isApiKeyAuth(member)) {
    const at = apiKeyLocationOf(member);
    return at.in === "header"
      ? `the ${at.name} header`
      : `the ${at.name} query parameter`;
  }
  return isValidatorAuth(member) ? "the authorization header" : undefined;
}
