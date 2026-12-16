/**
 * The tag every `site()` route carries. The telemetry store leaves routes
 * with it out by default, so one exchange per asset does not bury the rest.
 * Like `OPS_TAG`, it is a plain word: an app route tagged "site" by hand is
 * treated as a site route by those defaults.
 */
export const SITE_TAG = "site";
