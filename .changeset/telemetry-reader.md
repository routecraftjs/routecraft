---
"@routecraft/routecraft": minor
"@routecraft/cli": minor
---

`openTelemetryReader()` reads the telemetry store read-only through a typed API: routes, exchanges, events and snapshots, with filters and cursor pages bound to their filter (`RC5059` otherwise), and no SQL in the interface; a missing store is `RC5014`. The telemetry plugin provides the same queries, without `close`, to code in the application through the new `TELEMETRY` port (`routecraft.telemetry@1`), whose `reader` is undefined while the SQLite sink is off. `craft tui` reads through it and no longer opens the database writable. The new `telemetry.sqlite.exclude` option leaves the exchanges of routes out of the store by visibility, registering plugin or tag.
