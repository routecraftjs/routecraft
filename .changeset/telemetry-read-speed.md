---
"@routecraft/routecraft": patch
---

Four telemetry reads are faster on a large store. On 500,000 exchanges of which most completed, `TelemetryReader.routes()` (behind `GET /ops/metrics/routes`) drops from about 500 to 50 ms, though it still grows with the store. An unfiltered `exchanges()` page, an exchange's `steps()` and `events({ exchangeId, names })` read through the index they were meant to use, also before SQLite has gathered statistics. The answers are the same.
