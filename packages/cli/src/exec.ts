/**
 * `craft exec`: dispatch to a route on a running instance and print what
 * came back.
 *
 * The generic invoke-an-endpoint primitive, scriptable and composable. It
 * reaches an agent only through a route the app wrote, which is what gives
 * that path the app's own guardrails: the full pre-from chain runs, so
 * `.authorize()`, `.input()` and `.throttle()` all apply per message. That
 * is a property worth relying on rather than an accident of the plumbing.
 */

import {
  commandLineInput,
  type OpsDispatchOutcome,
} from "@routecraft/routecraft";
import { OpsClientError, type OpsClient } from "./ops-client.js";
import { renderDispatch, renderRoutes } from "./format.js";
import { prepare } from "./prepare.js";
import {
  describeSource,
  type ResolvedSettings,
  type OutputFormat,
  type SettingsOverrides,
} from "./settings.js";

/**
 * Exit codes, which are the API for anything scripting this.
 *
 * A deferral shares `ok` with a completion because both mean the
 * instance accepted and answered; a deferral is an outcome, not a fault. A
 * refusal is separate from a failure because they need opposite actions:
 * one is about the credential, the other about the route.
 */
export const EXEC_EXIT = {
  ok: 0,
  /** The route failed, or dropped the exchange. */
  failed: 1,
  /** The command was used incorrectly. */
  usage: 2,
  /** No instance could be reached. */
  unreachable: 3,
  /** The door or the route's own `.authorize()` refused: missing, bad or expired credential, missing scope, an identity the route does not permit. */
  refused: 4,
} as const;

/**
 * The printed result and exit code of a dispatch that reached the route,
 * shared with `craft run` so both commands exit alike for one outcome.
 *
 * A drop reached a terminal outcome without producing a result, so it is a
 * non-zero exit alongside a failure while staying visibly a different thing
 * in the output.
 */
export function dispatchResult(
  outcome: OpsDispatchOutcome,
  format: OutputFormat,
): ExecResult {
  const output = renderDispatch(outcome, format);
  return outcome.outcome === "dropped"
    ? { code: EXEC_EXIT.failed, output }
    : { code: EXEC_EXIT.ok, output };
}

export interface ExecResult {
  code: number;
  /** Written to stdout. */
  output?: string;
  /** Written to stderr. */
  error?: string;
}

export interface ExecOptions extends SettingsOverrides {
  /** Body read from a pipe, when stdin was not a terminal. */
  stdin?: string;
}

/**
 * List what this instance can be asked to run.
 *
 * A tier refusal is rendered as the refusal it is rather than swallowed
 * into an empty list: "this instance exposes nothing" and "your credential
 * may not read the inventory" call for different actions, and an empty list
 * posing as an answer would send the reader after the wrong one.
 */
async function introspect(
  client: OpsClient,
  format: OutputFormat,
): Promise<ExecResult> {
  const staticHelp = [
    "Usage: craft exec [options] <route> [--field=value ...]",
    "",
    "Options:",
    "  --url <url>        Instance ops server (default: the settings file, else http://127.0.0.1:8080)",
    "  --token <token>    Bearer credential presented at the management door",
    "  --timeout <time>   How long to wait for the answer, such as 10m (default: 30s)",
    "  --format <format>  pretty (default), json, or raw",
    "",
    "Route input is passed as --field=value pairs after the route name, or as JSON on stdin.",
  ].join("\n");

  try {
    const routes = await client.listRoutes({ dispatchable: true });
    return {
      code: EXEC_EXIT.ok,
      output: `${staticHelp}\n\nDispatchable routes on this instance:\n\n${renderRoutes(routes, format)}`,
    };
  } catch (error: unknown) {
    if (!(error instanceof OpsClientError)) throw error;
    return {
      code: failureCode(error),
      output: staticHelp,
      error: `\nEndpoint introspection was refused, so the list above is missing.\n${introspectionBlame(error)}`,
    };
  }
}

function introspectionBlame(error: OpsClientError): string {
  if (error.kind === "absent") {
    return "The introspection tier is not enabled on this instance. Enable it in craft.config.ts with `ops: { tiers: { introspection: true } }`, or a scope string to gate it.";
  }
  return error.message;
}

/**
 * The codes the dispatch door answers 400 with when the dispatched route
 * refused the caller's own payload as invalid: its `.input()` schema or a
 * validate hook. `craft run` exits 2 for the same refusals.
 */
const PAYLOAD_REFUSAL_CODES = new Set(["RC5065", "RC5068"]);

/**
 * A validate hook's or a refusing step's (`.validate()`, `refuses: true`) refusal. Answered with any
 * status but 400 it refused the caller rather than the payload, which is
 * exit 4 on `craft run` too. Its 409 is told apart from the door's own 409
 * (no dispatch door) by this code.
 */
const VALIDATE_REFUSAL_CODE = "RC5068";

export function failureCode(error: OpsClientError): number {
  if (error.kind === "unreachable") return EXEC_EXIT.unreachable;
  if (error.kind === "refused" || error.kind === "absent") {
    return EXEC_EXIT.refused;
  }
  // A route with no dispatch door is the command naming something that
  // cannot be asked, not a route that ran and failed. Nothing executed, so
  // reporting it as a failure would send a script's error path looking for
  // an exchange that never existed.
  const code = (error.detail as { code?: unknown } | undefined)?.code;
  // The same codes answered with 500 came from a route the dispatched one
  // called, which the caller's payload never reached: a failed route.
  if (error.status !== 500 && typeof code === "string") {
    if (error.status === 400 && PAYLOAD_REFUSAL_CODES.has(code)) {
      return EXEC_EXIT.usage;
    }
    if (code === VALIDATE_REFUSAL_CODE) return EXEC_EXIT.refused;
  }
  if (error.status === 409) return EXEC_EXIT.usage;
  return EXEC_EXIT.failed;
}

/**
 * Run one dispatch.
 *
 * @param route - Route id to dispatch to, or undefined for `--help`
 * @param args - Trailing arguments that become the request body
 * @param options - Flags plus any piped stdin
 */
export async function execCommand(
  route: string | undefined,
  args: readonly string[],
  options: ExecOptions = {},
): Promise<ExecResult> {
  const prepared = prepare(options);
  if (!prepared.ok) return { code: EXEC_EXIT.usage, error: prepared.error };
  const { client, format, settings } = prepared;

  if (route === undefined) return introspect(client, format);

  const input = commandLineInput(args, options.stdin);
  if ("error" in input) return { code: EXEC_EXIT.usage, error: input.error };
  const { body } = input;

  try {
    return dispatchResult(await client.dispatch(route, body), format);
  } catch (error: unknown) {
    if (!(error instanceof OpsClientError)) throw error;
    return {
      code: failureCode(error),
      error: dispatchBlame(error, route, settings),
    };
  }
}

/**
 * Explain a dispatch that never ran.
 *
 * A 404 here is deliberately ambiguous on the wire: a disabled tier and an
 * unknown route answer alike so an unconfigured instance discloses nothing.
 * The client cannot resolve that, so it names every reading rather than
 * picking one and sending the reader down the wrong path.
 */
function dispatchBlame(
  error: OpsClientError,
  route: string,
  settings: ResolvedSettings,
): string {
  const detail = error.detail as
    { code?: string; message?: string } | undefined;
  if (error.kind !== "absent") {
    return withNextStep(error, detail?.code, route, settings);
  }
  if (detail?.code !== undefined) {
    return withNextStep(error, detail.code, route, settings);
  }
  return [
    `The instance at ${settings.url.value} (from the ${describeSource(settings.url)}) did not accept a dispatch to "${route}".`,
    "",
    "One of three things is true, and the instance deliberately does not say which:",
    "  - the dispatch tier is not enabled: set `ops: { tiers: { dispatch: true } }` in craft.config.ts, or a scope string to gate it",
    "  - a credential is needed to see the tier at all: pass --token, set CRAFT_TOKEN, or put one in .routecraft/settings.yaml",
    `  - no route named "${route}" is registered here`,
    "",
    "`craft ops routes` lists what this instance exposes, if introspection is enabled.",
  ].join("\n");
}

/**
 * Add the one line that turns a code into something to do next.
 *
 * The dispatch surface sends a framework error code and withholds the
 * message, deliberately: a route failure is whatever its steps threw, and
 * those messages carry hostnames, file paths and upstream response text.
 * That rule is sound and this does not touch it. What was missing is the
 * other half, because a reader handed `RC5031` and nothing else has no way
 * to know the sentence exists at all, let alone that it is in the
 * instance's log.
 *
 * `RC5065` answered with 400 gets a better answer than "read the log",
 * because the answer is local: the payload failed the route's own `.input()`
 * schema, and `craft ops routes <id>` prints that schema. An RC5065 answered
 * with 500 came from a route the dispatched one called, which the caller's
 * payload never reached, so it reads like any other route failure.
 */
function withNextStep(
  error: OpsClientError,
  code: string | undefined,
  route: string,
  settings: ResolvedSettings,
): string {
  const message = error.message;
  if (code === undefined) return message;
  if (code === "RC5065" && error.status === 400) {
    return [
      message,
      "",
      `The payload did not match what "${route}" accepts. Its input schema:`,
      `  craft ops routes ${route}`,
    ].join("\n");
  }
  return [
    message,
    "",
    `The instance keeps the message in its own log: ${settings.url.value} (from the ${describeSource(settings.url)}).`,
  ].join("\n");
}
