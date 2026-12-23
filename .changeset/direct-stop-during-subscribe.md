---
"@routecraft/routecraft": patch
---

A `direct()` route stopped while its channel was still subscribing no longer leaves its handler on the channel. The unsubscribe could overtake the pending subscribe, which then installed the handler of a stopped route. A subscribe that settles after the stop is now unsubscribed again, so a custom channel's `unsubscribe` can be called twice. A restarted run waits until the stopped run's subscribe and unsubscribe have settled before it subscribes, so neither can replace or remove its handler. The in-memory channel was not affected: its subscribe completes at once.
