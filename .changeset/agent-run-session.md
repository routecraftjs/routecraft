---
"@routecraft/ai": minor
---

`route:agent:started`, `route:agent:finished`, `route:agent:usage` and `route:agent:error` carry `session`, the conversation the run belongs to, when the agent was dispatched with one. It has the same meaning as on the `route:agent:tool:*` events, so a run that calls no tool can be placed in its conversation too.
