/**
 * The CLI's view of a running instance's ops server.
 *
 * The client itself lives in core (`createOpsHttpClient`), beside the
 * server it speaks to, so the wire is spoken in one place. What stays here is what only the CLI
 * knows: where the address and the token came from, and the remedies a
 * person at a terminal can act on.
 */

import {
  createOpsHttpClient,
  isLoopbackHostname,
  parseDuration,
  type Duration,
  type OpsHttpClient,
} from "@routecraft/routecraft";
import {
  describeSource,
  SettingsError,
  type ResolvedSettings,
} from "./settings.js";

export {
  OpsClientError,
  type OpsFailureKind,
  type OpsHttpClient as OpsClient,
} from "@routecraft/routecraft";

/**
 * A bearer token over plain `http:` is readable by every hop between the
 * terminal and the instance, and the settings ladder makes it easy to pin
 * an `http://` address in a file and add a token from the environment
 * later without seeing the two together. Loopback is the exception: the
 * bytes never leave the machine, and it is the address `craft` defaults
 * to for an instance running here.
 */
export function refuseClearTextBearer(settings: ResolvedSettings): void {
  const url = new URL(settings.url.value);
  if (url.protocol !== "http:" || isLoopbackHostname(url.hostname)) return;
  throw new SettingsError(
    `The instance URL from the ${describeSource(settings.url)} is ${settings.url.value}, which is plain http, and the token from the ${describeSource(settings.token!)} would travel over it as clear text. ` +
      `Use an https URL, or a loopback address (localhost, 127.0.0.1, ::1) for an instance on this machine.`,
  );
}

/**
 * A duration as a flag, a variable or a settings file spells it: a bare
 * number is milliseconds, anything else is the framework's grammar (`30s`).
 *
 * @throws RC5003 when it is neither, or below 1ms
 */
export function parseTimeout(value: number | string, field: string): number {
  const text = String(value).trim();
  return parseDuration(
    /^\d+(\.\d+)?$/.test(text) ? Number(text) : (text as Duration),
    field,
  );
}

function timeoutOf({ timeout }: ResolvedSettings): number {
  try {
    return parseTimeout(timeout.value, "timeout");
  } catch {
    throw new SettingsError(
      `The timeout from the ${describeSource(timeout)} must be a number of milliseconds (at least 1) or a duration string like "10m"; received "${String(timeout.value)}".`,
    );
  }
}

export function createOpsClient(settings: ResolvedSettings): OpsHttpClient {
  const token = settings.token?.value;
  if (token !== undefined) refuseClearTextBearer(settings);
  const base = settings.url.value.replace(/\/+$/, "");
  return createOpsHttpClient({
    url: settings.url.value,
    ...(token !== undefined ? { token } : {}),
    timeout: timeoutOf(settings),
    describeAddress: () => `${base} (from the ${describeSource(settings.url)})`,
    advice: {
      missingCredential:
        "Put a token in .routecraft/settings.yaml, set CRAFT_TOKEN, or pass --token.",
      unreachable:
        "Start one with 'craft start', or point at another instance with --url.",
      timeout: `That limit is from the ${describeSource(settings.timeout)}. Work that needs longer: --timeout 10m (before the route name for craft exec, after the command for craft ops), CRAFT_TIMEOUT, or timeout in .routecraft/settings.yaml.`,
    },
  });
}
