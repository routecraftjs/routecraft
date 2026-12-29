---
"@routecraft/routecraft": minor
"@routecraft/cli": minor
---

The telemetry store has a version, and Routecraft reads only the history that version writes.

**Breaking.** A store from before 0.8.0 starts again: the first start on it logs one warning and deletes its runs, events, snapshots and log lines. The meter's rollups stay, and event ids go on from the last one. Copy the file first if you need the old runs.

- `openTelemetryReader()` and `craft tui` refuse a store of another version with `RC5014`, instead of showing lists that miss its runs.
- A store of a later version, a file that belongs to something else, or an old store that also holds an application's own tables, is left alone: telemetry logs why and stores nothing.
- Do not let 0.7 and 0.8 write to one file.
