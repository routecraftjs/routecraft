import {
  isRoutecraftError,
  parseCallerCredentialOwner,
} from "@routecraft/routecraft";
import type { McpGrantEvent } from "../errors.ts";
import { ACCOUNT_LOOKUP_TIMEOUT_MS } from "./upstream-account.ts";

/**
 * How long an application rule (`mayConnect`, `account`, `accountName`)
 * may run before it counts as a refusal: longer than the account lookup it
 * may make, so a slow vendor fails that lookup first.
 */
const RULE_TIMEOUT_MS = ACCOUNT_LOOKUP_TIMEOUT_MS + 5_000;

/** Whose grant an event is about, from its store owner key. */
export function grantOf(serverId: string, owner: string): McpGrantEvent {
  return { serverId, holder: parseCallerCredentialOwner(owner)?.chain ?? [] };
}

/** What went wrong, as the boundary's log line. */
export function reasonOf(error: unknown): string {
  if (isRoutecraftError(error)) return error.meta.message;
  return error instanceof Error ? error.message : String(error);
}

/**
 * `result` of an application rule, or a rejection once it has run longer
 * than {@link RULE_TIMEOUT_MS}: a rule that never settles must not hold a
 * screen or a vendor's return open. The rule itself is not stopped.
 */
export async function withinRuleTime<T>(
  result: T | Promise<T>,
  rule: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      result,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `${rule} did not answer within ${RULE_TIMEOUT_MS / 1000}s.`,
              ),
            ),
          RULE_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
