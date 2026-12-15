import { rcError } from "../../error.ts";
import { snapshotCapability, type Capability } from "../../capabilities.ts";
import type { Exchange } from "../../exchange.ts";
import type { DirectBaseOptions } from "./types.ts";
import {
  DIRECT,
  type DirectChannel,
  type DirectChannelType,
  type DirectRegistry,
} from "../../kernel/direct.ts";
import { InMemoryDirectChannel } from "./shared.ts";

export { DIRECT, type DirectRegistry };

/**
 * Build an empty registry.
 *
 * @param options - The `CraftConfig.direct` defaults
 * @internal Built by the `routecraft.direct` plugin.
 */
export function createDirectRegistry(
  options: Pick<DirectBaseOptions, "channelType"> = {},
): DirectRegistry {
  const channels = new Map<string, DirectChannel<Exchange>>();
  const capabilities = new Map<string, Capability>();
  // A token per registration rather than a set of names, so a stale
  // disposer from a route that already stopped finds a stranger and leaves
  // the live marker alone.
  const internal = new Map<string, symbol>();

  const channel = (
    key: string,
    channelType?: DirectChannelType<DirectChannel>,
  ): DirectChannel<Exchange> => {
    let held = channels.get(key);
    if (!held) {
      const Ctor = channelType ?? options.channelType;
      held = Ctor
        ? (new Ctor(key) as DirectChannel<Exchange>)
        : new InMemoryDirectChannel<Exchange>();
      channels.set(key, held);
    }
    return held;
  };

  return {
    channelType: options.channelType,
    existing: (key) => channels.get(key),
    channel,
    send(endpoint, exchange) {
      const key = encodeURIComponent(endpoint);
      // Resolved, never created: a channel nothing subscribes on would sit in
      // the registry for good and hide the endpoint from every later caller's
      // "does anyone listen" check.
      const held = channels.get(key);
      if (!held) {
        return Promise.reject(
          rcError("RC5004", undefined, {
            message: `No direct channel for endpoint "${endpoint}". Is the context started and does a route subscribe to this endpoint?`,
          }),
        );
      }
      return held.send(key, exchange);
    },
    capability: (endpoint) => {
      const held = capabilities.get(endpoint);
      return held && snapshotCapability(held);
    },
    *capabilities() {
      for (const held of capabilities.values()) yield snapshotCapability(held);
    },
    registerCapability(capability) {
      if (capability.visibility === "internal") {
        throw rcError("RC5003", undefined, {
          message: `Capability "${capability.endpoint}" is declared internal; an internal route registers no capability.`,
        });
      }
      if (internal.has(capability.endpoint)) {
        throw rcError("RC5003", undefined, {
          message: `Endpoint "${capability.endpoint}" is served by an internal route and cannot also register as a capability.`,
        });
      }
      const entry = snapshotCapability(capability);
      capabilities.set(capability.endpoint, entry);
      return () => {
        if (capabilities.get(capability.endpoint) === entry) {
          capabilities.delete(capability.endpoint);
        }
      };
    },
    registerInternal(endpoint) {
      if (capabilities.has(endpoint)) {
        throw rcError("RC5003", undefined, {
          message: `Endpoint "${endpoint}" is already registered as a capability and cannot also be served by an internal route.`,
        });
      }
      const token = Symbol(endpoint);
      internal.set(endpoint, token);
      return () => {
        if (internal.get(endpoint) === token) internal.delete(endpoint);
      };
    },
  };
}
