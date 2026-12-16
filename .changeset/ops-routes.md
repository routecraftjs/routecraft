---
"@routecraft/routecraft": minor
---

`/ops` is now an http mount the ops plugin contributes, so a plugin can serve an ops capability as an ordinary route on it with `opsRoute(c, { id, tier, scope, path, prepare }, finish)`, where `prepare` adds route-scope operations such as `.throttle()`. A path must start with a literal segment that is not `/routes` or `/events` (the management API's) nor a contributed resource's name, or it fails with `RC5053`. Each capability names its own scope, `ops:<area>:<verb>` (any other shape is `RC5053`), and admits a caller carrying either that scope or its tier's; an open tier admits anonymous callers and an unset tier registers nothing. When the tier is a scope string, the capability's scope is also listed in the `/ops` discovery document. The management API (route listing, describe, dispatch, the event tail and contributed resources) answers every path no route claims, unchanged.

A route a plugin registered on an http mount is answered as a framework door: a caller-caused refusal keeps the `http()` mapping (a route-scope throttle's 429 with `Retry-After` among them), any other failure is a 500 carrying its RC code, `RC5059` is a 400 carrying its message, and `HEAD` is served from its `GET`. Application routes keep their wire.

Breaking: ops now requires the `HTTP` port and brings the http plugin with `mounts: {}` when the app configures none. The `OPS` port is `routecraft.ops@3`, adding `mount`, `tier()`, `advertiseScope()` and `claimRouteSegment()`, which a custom provider of the port implements. The telemetry store leaves routes tagged `ops` out by default (`OPS_TAG`) until `telemetry.sqlite.exclude.tags` is set; `tags: []` records them again. A wrong method on an ops route's path answers the http dispatcher's 405 body.
