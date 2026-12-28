---
"@routecraft/routecraft": minor
"@routecraft/cli": minor
---

A run is stored as one row that holds its steps, so recording history costs a fraction of what it did.

**Breaking.** The telemetry store no longer holds the events `route:exchange:started`, `route:exchange:completed`, `route:step:started` and `route:step:completed` of a run. Read them from `reader.exchanges()` and `reader.steps()`. `reader.events()`, `reader.records()`, `GET /ops/events/history` and the Events view of `craft tui` answer the other events only. Handlers, tracing and the live tail still get every event.

- `source`, `visibility`, `registeredBy` and `remoteParent` of `route:exchange:started` are no longer stored; observe the event for them.
- A step from `reader.steps()` has `metadata`, what its adapter reported.
- Steps stay as long as their exchange, also when `retention.events` is shorter.
- A run that an earlier version stored is still read from its events.
