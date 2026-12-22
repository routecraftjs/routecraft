---
"@routecraft/routecraft": minor
"@routecraft/ai": minor
---

Telemetry has a meter. The telemetry plugin provides `METER`, a counter and histogram API, and adds every measurement to rollups (per minute, hour and day) as it is taken, kept apart from the raw exchanges and events so a total outlives their retention. `retention.rollups` sets how long day rollups are kept (default 400 days); minute rollups are kept for 2 days and hour rollups for 35. The reader gains `rollups()` to read one instrument per label set and bucket, with percentiles for a histogram; a read never spans more than its resolution is kept. An instrument keeps at most 2,000 label sets per process, the rest counted under `{ overflow: true }`.

First instruments: `routecraft.exchanges` and `routecraft.exchange.duration` by route and status, `routecraft.agent.runs`, and `routecraft.model.calls` and `routecraft.model.tokens.input`, `.output`, `.cache_read` and `.cache_write` by agent, model, route and caller (input without the cached tokens, so the four sum to the total), `routecraft.model.cost` by the same and currency, `routecraft.mcp.remote.calls` and `routecraft.mcp.remote.duration` by server, tool and outcome, and `routecraft.mcp.pins`. `route:agent:usage` now carries the run's `principal`. A bad instrument declaration is `RC5074`.
