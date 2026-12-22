---
"@routecraft/routecraft": minor
"@routecraft/cli": patch
---

The telemetry reader lists journeys and counts exchanges. `reader.journeys()` returns one row for all exchanges that share a correlation id, with its root, status, counts, times and routes; `reader.journey(correlationId)` returns one with its exchanges. `reader.exchangeCounts(filter, by)` counts exchanges by route, status, error code, principal, actor or client. `reader.exchanges()` also filters by `actor`, `clientId`, `tag` and a list of statuses.

An exchange row carries the caller's `clientId`, filled in for stored rows, and the tags `.tag()` added to it. The events `route:exchange:completed`, `failed`, `dropped` and `deferred` carry the exchange's `tags`.

The `TELEMETRY` reader gains these methods and its rows these fields, so a plugin that provides that port in place of telemetry implements them too.
