---
"@routecraft/routecraft": minor
"@routecraft/cli": patch
---

`reader.exchanges({ total: false })` leaves the count of every match out of the first page. On a large telemetry store that count is nearly all a first page costs. The terminal UI, which shows no total, uses it. Without the option nothing changes.
