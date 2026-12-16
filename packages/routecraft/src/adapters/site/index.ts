import type { Source } from "../../operations/from";
import { factoryArgs, tagAdapter } from "../shared/factory-tag";
import { SiteSourceAdapter } from "./source";
import type { SiteAsset, SiteOptions } from "./types";

/**
 * Serve a built web app from a route. Use with `.from()`; the only source of
 * its route.
 *
 * One route answers every path at and below `path`: files by name, the
 * `index` file for a directory, the `spa` file for a browser's deep link,
 * and a 404 otherwise. The route's chain (`.authorize()`, `.throttle()`,
 * `.error()`, telemetry) runs for every page and asset. The exchange body is
 * a {@link SiteAsset} describing the answer; the bytes are written after the
 * pipeline, from memory (`load: "start"`) or from disk.
 *
 * @example A stand-alone single-page app at the root of the default mount
 * ```ts
 * craft().id("web").from(site({ dir: "./dist" }))
 * ```
 *
 * @example A signed-in app on a plugin's mount
 * ```ts
 * craft()
 *   .id("console-ui")
 *   .authorize({ anyScope: ["ops:introspection", "console:usage:read"] })
 *   .throttle({ rate: 50, per: "second", mode: "reject", key: byPeerAddress })
 *   .from(site({ mount: "console", dir: new URL("../dist/client/", import.meta.url),
 *                cache: { immutable: ["assets/**"] } }))
 * ```
 *
 * @throws RC5003 for invalid options, at the call
 */
export function site(options: SiteOptions): Source<SiteAsset> {
  const adapter = new SiteSourceAdapter(options);
  return tagAdapter(adapter, site, factoryArgs(options));
}

export { SiteSourceAdapter } from "./source";
export type {
  SiteAsset,
  SiteCacheOptions,
  SiteCsp,
  SiteOptions,
} from "./types";
