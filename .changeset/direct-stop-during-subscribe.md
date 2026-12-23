---
"@routecraft/routecraft": patch
---

A `direct()` route stopped while its channel was still subscribing no longer leaves its handler on the channel. The unsubscribe could overtake the pending subscribe, which then installed the handler of a stopped route. The unsubscribe now waits for the subscribe to settle. The in-memory channel was not affected: its subscribe completes at once.
