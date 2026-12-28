---
"@routecraft/routecraft": minor
---

Telemetry writes exchanges, snapshots and events to SQLite in groups instead of one transaction per row, so an instance with telemetry on serves several times as many requests. A group is written at 500 rows (`sqlite.eventBatchSize`, which was 50 and covered events and log lines), at a megabyte of text, and at least every second (`sqlite.eventFlushInterval`). A process that crashes now loses the exchange rows it still held, as it already did with events; a normal stop writes them. A run that parks at `.defer()`, and how the park settled, is still written at once, and the `TELEMETRY` reader inside the application stores what is held before it reads. Another process that reads the file sees an exchange up to one interval later than before.
