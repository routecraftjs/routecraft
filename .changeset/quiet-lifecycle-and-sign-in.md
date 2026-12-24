---
"@routecraft/routecraft": minor
---

An instance with many routes, or one that is polled, writes fewer lines that say nothing.

- "Starting route" and "Stopping route" are logged at `debug`. At `info` one line counts the routes that started and names the ones that failed or wait, and "Stopping Routecraft context" carries the same `routeCount` as the line at the start.
- `auth:success` and `auth:rejected` carry `routeId`, the HTTP route the request asked for. The telemetry store leaves out the `auth:success` of a route its `exclude` leaves out, which covers routes tagged `ops` or `site` by default, and so does the live event tail. An `auth:rejected` is always kept.
- A monitor that polls a health or readiness endpoint with a credential raises no `auth:success`. A refused credential there still raises `auth:rejected`.
