---
"@routecraft/routecraft": patch
---

The telemetry store reads and prunes less on a large store. `events()` filtered by `names`, `namePrefix`, `from` or `to` reads about the page it returns, where a filter with few matches walked the whole log; a window of more than 100,000 events that lies away from the end the page starts at reads as before. `exchanges()` filtered by a route and a principal reads an index on both. Retention no longer reads the whole event index every minute, and a backlog is removed in slices of about 20 ms with a pause between them (one statement is not cut, so stepping over many parked runs past the age can take longer), so a large one takes longer to clear but no longer holds the application's thread; opening the store does not wait for it.
