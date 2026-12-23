---
"@routecraft/routecraft": patch
---

Reading runs by a filter is faster on a large store. On 500,000 exchanges a page of `exchanges({ status, from })` over 30 days drops from about 340 to 18 ms, one status or several. `exchangeCounts()` by status, error code, principal, actor or client no longer reads every match again for each part of the range: failed exchanges per route drop from 88 to about 0.2 s. Pages by route and status, error code, principal, actor or client are faster too. The answers are the same, and counts of the same size by principal now always come in the same order.

The first start on an existing store rebuilds its exchange indexes once, about 2 s for 500,000 exchanges. A reader on a store no application has opened yet keeps the old speed for pages. An older version that opens the same file builds its own indexes beside the new ones, which slows some pages until a newer version starts again.
