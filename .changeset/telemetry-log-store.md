---
"@routecraft/routecraft": minor
---

The telemetry store keeps the application's log lines, and `reader.records()` reads them together with the events. Lines are stored from `info` up whatever level the logger prints (`telemetry.sqlite.logs.level`, `"silent"` to store none), kept for 14 days (`retention.logs`), and redacted before they are stored. `records()` returns log lines and events as one list in the shape of an OpenTelemetry log record, filtered by kind, level, route, exchange, journey and time, with a search over text, fields, comparisons and wildcards. Lines the store could not keep are counted on `routecraft.logs.dropped`.

While lines are stored, `isLevelEnabled("info")` answers `true` on a context logger that prints `warn`, so a guard around an expensive `info` line now builds it. An application that passes a logger of its own repeats that logger's redaction paths in `telemetry.sqlite.logs.redact`, because they cannot be read; telemetry warns at start until the option is set. The `TELEMETRY` reader gains `records()`, so a plugin that provides that port in place of telemetry implements it too.
