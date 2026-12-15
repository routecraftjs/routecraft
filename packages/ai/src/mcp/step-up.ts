import { port, type Principal } from "@routecraft/routecraft";

/**
 * What a caller could be granted beyond the scopes their token carries,
 * as the authorization server that issued it would decide on a fresh
 * consent. Provided by a sign-in plugin; read by the MCP server to drive
 * step-up authorization (MCP authorization, "Scope challenge handling").
 *
 * With a provider, a tool whose route `.authorize()` refuses the caller
 * only for scopes they could be granted is listed, and calling it answers
 * HTTP 403 with `WWW-Authenticate: Bearer error="insufficient_scope"`
 * naming every scope the caller holds plus the ones the tool needs. The
 * client re-authorizes with that set, the person approves the new scopes,
 * and the call is retried with the wider token. Without a provider the
 * server lists and refuses exactly as before.
 *
 * Answer only scopes the person would really be granted. A scope offered
 * here that consent then withholds sends the client round the same
 * challenge again.
 */
export interface McpStepUp {
  /**
   * The scopes the caller may be granted, the ones they hold included or
   * not. A rejection is logged and read as none, so the call falls back to
   * the route's own refusal.
   */
  grantable(
    principal: Principal,
  ): readonly string[] | Promise<readonly string[]>;
}

/** The port a sign-in plugin provides {@link McpStepUp} on. */
export const MCP_STEP_UP = port<McpStepUp>("routecraft.ai.mcp.step-up@1");
