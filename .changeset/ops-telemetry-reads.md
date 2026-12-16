---
"@routecraft/routecraft": minor
---

The telemetry store's reads are ops routes, each also an MCP tool: `GET /ops/exchanges` (`ops-exchanges-list`, filtered by route, status, time, journey, error code, caller or id, with a `total` on the first page), `GET /ops/exchanges/{id}` (`ops-exchanges-get`, with the run's steps), `GET /ops/exchanges/{id}/snapshot` (`ops-exchanges-snapshot`), `GET /ops/events/history` (`ops-events-history`, polled with `afterId`), and `GET /ops/metrics`, `/ops/metrics/routes` and `/ops/metrics/traffic` (`ops-metrics`, `ops-metrics-routes`, `ops-metrics-traffic`). The telemetry plugin registers them under the introspection tier with the scopes `ops:exchanges:read`, `ops:events:read` and `ops:metrics:read`; with the SQLite store off they answer 503 rather than an empty page. The snapshot read opens only to `ops:snapshots:read`, never to the tier's scope.

`opsRoute()` takes `tierGrants: false`, which drops the tier's scope so only the capability's own scope admits, on an open tier too.
