import { BlockList, isIP } from "node:net";
import { isLoopbackHostname } from "@routecraft/routecraft";

/** Addresses no public authorization server answers from. */
const internal = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3],
] as const) {
  internal.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  internal.addSubnet(network, prefix, "ipv6");
}

function isInternalAddress(address: string): boolean {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  if (mapped !== null) return internal.check(mapped[1]!, "ipv4");
  return internal.check(address, isIP(address) === 6 ? "ipv6" : "ipv4");
}

/** Whether a host names this machine or an internal network by itself, without a lookup. */
function isInternalHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (isIP(host) !== 0) return isInternalAddress(host);
  return host === "localhost" || host.endsWith(".localhost");
}

/**
 * The fetch every OAuth request of a client goes through: discovery,
 * registration, the token exchange and refresh. The remote MCP server names
 * its authorization server, so it would otherwise choose where the gateway
 * sends codes, refresh tokens and a configured client secret.
 *
 * Redirects are refused. A loopback, private or link-local address, or a
 * `localhost` name, is refused unless the client itself is on one, or the
 * operator set `allowHttp` for a host on a private network. Names are not
 * resolved here: a public name that resolves inward is for egress rules at
 * the network edge to stop.
 *
 * @internal
 */
export function guardedOAuthFetch(
  clientUrl: URL,
  allowPrivate: boolean,
): typeof fetch {
  const inward =
    allowPrivate ||
    isLoopbackHostname(clientUrl.hostname) ||
    isInternalHost(clientUrl.hostname);
  const guarded = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const target = new URL(input instanceof Request ? input.url : input);
    if (target.protocol !== "https:" && target.protocol !== "http:") {
      throw new TypeError(
        `OAuth request to ${target.origin} refused: not http(s).`,
      );
    }
    if (!inward && isInternalHost(target.hostname)) {
      throw new TypeError(
        `OAuth request to ${target.origin} refused: a private, loopback or link-local address.`,
      );
    }
    return fetch(input, { ...init, redirect: "error" });
  };
  return guarded as typeof fetch;
}
