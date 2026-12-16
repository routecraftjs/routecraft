---
"@routecraft/routecraft": minor
---

`GET /ops/usage` (tool `ops-usage`, scope `ops:usage:read` or the introspection tier) answers agent runs and input, output and cache tokens per hour or day bucket, optionally grouped by agent, model, route or caller, read from the meter's rollups so the totals outlive the stored events. The answer echoes the window it read. The reader now sums a counter per `groupBy` value in SQL, so its 100,000 limit counts the points it answers.
