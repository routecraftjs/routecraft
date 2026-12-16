---
"@routecraft/routecraft": minor
"@routecraft/cli": patch
---

The telemetry store records who ran each exchange and where it stopped. An exchange row carries its `principal` (subject, issuer, and the actor when one acted on the subject's behalf), the `deferralId` a parked run waits on, and a failure's `errorCode`, `errorStep` and `errorAttempt`, with the message kept apart in `error`. `status` adds `refused` (the route's own `authorize()` gate refused the caller, stored as `failed` before), `deferred`, and `resumed`, `expired` and `denied` for how a deferral settled. A store an earlier version wrote gains the columns on open, filled from its stored events where they hold the answer.

The reader filters exchanges by route, status, start time (`from`, `to`), correlation id, error code and principal, and the first page carries `total`; events take `from` and `to`; `steps(exchangeId, contextId?)` reads an exchange's steps in order with operation, adapter, offset, duration, attempt and outcome. The `TELEMETRY` port is `routecraft.telemetry@2`.

Breaking: `telemetry.sqlite.maxExchanges` and `maxEvents` are removed and refused with `RC5003`. Rows are kept by age, `retention: { exchanges, events, snapshots }`, defaulting to 30, 30 and 7 days; an exchange ages from when it ended, and a parked run is kept until it settles; removing an exchange removes its events and snapshot, so neither may be kept longer than exchanges. `craft tui` colours the new statuses.
