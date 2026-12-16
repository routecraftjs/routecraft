import { SITE_TAG } from "../../adapters/site/tag.ts";

/**
 * The tag every ops route carries. The telemetry sink leaves routes with it
 * out of the store by default, so reading the store does not fill the store.
 */
export const OPS_TAG = "ops";

/**
 * Tags whose routes are the framework's own traffic: left out of the
 * telemetry store and the event tail unless asked for, so an operator's
 * views do not fill with the console that renders them.
 */
export const QUIET_TAGS: readonly string[] = [OPS_TAG, SITE_TAG];
