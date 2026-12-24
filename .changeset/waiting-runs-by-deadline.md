---
"@routecraft/routecraft": minor
"@routecraft/testing": minor
---

Parked runs can be listed by deadline: `continuations.listByDeadline({ state, routeId, limit, after })` starts with the run that expires first and puts those without a deadline last. `continuations.pending()` says how many runs wait and since when the oldest one does, without listing them. Both are also on `continuationsOf(exchange)`.

**Breaking for a custom `DeferralStore`:** it implements `listByDeadline(query)`. The store conformance suite covers the order, the page boundary at the runs without a deadline, and both filters. The SQLite store adds two indexes the first time it opens an existing file; an earlier 0.8 canary refuses that file afterwards.
