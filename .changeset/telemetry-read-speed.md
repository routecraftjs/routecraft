---
"@routecraft/routecraft": patch
---

Four telemetry reads no longer walk the whole store. On 500,000 exchanges, `TelemetryReader.routes()` (behind `GET /ops/metrics/routes`) drops from about 500 to 50 ms, and an unfiltered `exchanges()` page, an exchange's `steps()` and `events({ exchangeId, names })` read through the index they were meant to use, also before SQLite has gathered statistics. The answers are the same.
