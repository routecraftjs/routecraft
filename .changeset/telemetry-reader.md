---
"@routecraft/routecraft": minor
"@routecraft/cli": minor
---

`openTelemetryReader()` reads the telemetry store read-only through a typed API: routes, exchanges, events and snapshots, with filters and cursor pages, and no SQL in the interface. The telemetry plugin provides the same reader to code in the application through the new `TELEMETRY` port (`routecraft.telemetry@1`), whose `reader` is undefined while the SQLite sink is off. `craft tui` reads through it and no longer opens the database writable: the indexes, the snapshot table and the `events.exchange_id` and `events.correlation_id` columns of an older store are added by the telemetry plugin when the application starts. The new `telemetry.sqlite.exclude` option leaves the exchanges of routes out of the store by visibility, registering plugin or tag.
