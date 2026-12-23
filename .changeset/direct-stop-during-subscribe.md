---
"@routecraft/routecraft": patch
---

A `direct()` route stopped while its channel was still subscribing no longer leaves its handler on the channel. The unsubscribe could overtake the pending subscribe, which then installed the handler of a stopped route. A subscribe that settles after the stop is now unsubscribed again, unless a restarted run of the route has the channel by then, so a custom channel's `unsubscribe` can be called twice. The in-memory channel was not affected: its subscribe completes at once.
