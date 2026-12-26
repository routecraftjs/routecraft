---
"@routecraft/routecraft": minor
---

Everything a context emits and logs has one order, and it no longer depends on the clock. Every subscriber sees events in the order of `seq`: an event emitted inside a handler is delivered after the current one, where it used to overtake it. `records()`, `exchanges()` and `journeys()` list a context's rows in that order, also within one millisecond and after the clock was set back; the times shown and the `from` and `to` filters stay the clock's own.

**Breaking:** a handler no longer sees the effect of its own `emit()` when that call returns, and one burst of nested events ends at 10,000 with an error in the log. A paging cursor from before the upgrade is refused with `RC5059`. A telemetry store gains a `sort_key` column and new indexes when a writer first opens it.
