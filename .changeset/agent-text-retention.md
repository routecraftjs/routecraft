---
"@routecraft/routecraft": minor
"@routecraft/ai": minor
"@routecraft/cli": patch
---

Keep what an agent said for a few days, apart from its events. `telemetry.sqlite.captureSnapshots` also takes `{ modelText, exclude }`: `modelText: true` stores the text and reasoning a model wrote in each request, and `exclude` leaves out the payloads of chosen routes while their runs, events and log lines are still stored. `retention.eventSnapshots` is the age of what events carried, after which the event stays without it. `route:model:called` carries the text in `_snapshot.modelText`, for a subscription made with `{ snapshots: true }`. `reader.eventSnapshots()` and `GET /ops/exchanges/{id}/snapshot/events` (`ops-exchanges-snapshot-events`, scope `ops:snapshots:read` only) read stored payloads back. `captureSnapshots: true` stores what it stored before.
