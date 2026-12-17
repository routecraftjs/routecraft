import {
  isRoutecraftError,
  parseCallerCredentialOwner,
  rcError,
  type Authority,
  type CredentialStore,
  type EventDetailsMap,
  type Logger,
  type Principal,
} from "@routecraft/routecraft";
import type { McpGrantEvent } from "../errors.ts";
import type { McpBrowserPerson } from "./browser-identity.ts";
import type { McpConnectAuth } from "./connect.ts";
import type { McpClientHttpConfig } from "./types.ts";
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

/** The grant events the sign-in emits. */
export type GrantEvent =
  | "plugin:mcp:grant:required"
  | "plugin:mcp:grant:stored"
  | "plugin:mcp:grant:refused"
  | "plugin:mcp:grant:lost"
  | "plugin:mcp:grant:unrevoked";

/** What the grants need from the plugin that owns them. */
export interface CallerGrantsHost {
  readonly logger: Pick<Logger, "info" | "warn">;
  /** Brands the person a sign-in plugin proved, for the application's own rules. */
  readonly authority: Authority;
  emit<K extends GrantEvent>(event: K, details: EventDetailsMap[K]): void;
  /** The credential store, or `undefined` when none is installed. */
  store(): CredentialStore | undefined;
  /** A configured HTTP client declared with `connect()`, by id. */
  client(serverId: string): CallerClient | undefined;
  /** The name a vendor shows a person signing in to a client the gateway registered for itself. */
  readonly clientName: string;
  /** The ids of the clients that call as their caller, in declaration order. */
  callerClients(): readonly string[];
  /** Drop the connection a caller's grant is open on, so the next call reads the store again. */
  evict(owner: string): void;
}

/** A configured HTTP client declared with `connect()`. */
export type CallerClient = McpClientHttpConfig & { auth: McpConnectAuth };

/**
 * The credential store the grants of `serverId` live in.
 *
 * @throws RC5003 when no credential store is installed
 */
export function requireStore(
  host: Pick<CallerGrantsHost, "store">,
  serverId: string,
): CredentialStore {
  const store = host.store();
  if (store === undefined) {
    throw rcError("RC5003", undefined, {
      message: `MCP client "${serverId}" keeps each caller's credential in the credential store, and none is installed.`,
    });
  }
  return store;
}

/** The person as the principal the application's own rules read. */
export function principalOf(
  host: Pick<CallerGrantsHost, "authority">,
  person: McpBrowserPerson,
): Principal {
  return host.authority.brand({
    kind: "custom",
    scheme: "browser",
    issuer: person.issuer,
    subject: person.subject,
    ...(person.email !== undefined ? { email: person.email } : {}),
    ...(person.emailVerified !== undefined
      ? { claims: { email_verified: person.emailVerified } }
      : {}),
    ...(person.name !== undefined ? { name: person.name } : {}),
    ...(person.roles !== undefined ? { roles: [...person.roles] } : {}),
  });
}

/**
 * Whether `person` connects for `holder`: always for a holder whose own
 * subject they are, and for another only by the client's `mayConnect`.
 */
export async function mayConnect(
  host: Pick<CallerGrantsHost, "authority" | "logger">,
  person: McpBrowserPerson,
  holder: Principal,
  auth: McpConnectAuth,
): Promise<boolean> {
  if (holder.issuer === person.issuer && holder.subject === person.subject) {
    return true;
  }
  const rule = auth.options.mayConnect;
  if (rule === undefined) return false;
  try {
    return (
      (await withinRuleTime(
        rule(principalOf(host, person), holder),
        "connect({ mayConnect })",
      )) === true
    );
  } catch (error) {
    host.logger.warn({ err: error, phase: "may-connect" }, reasonOf(error));
    return false;
  }
}
