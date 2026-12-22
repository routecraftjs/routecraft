---
"@routecraft/ai": minor
"@routecraft/routecraft": minor
---

Every request to a model emits `route:model:called` with its turn, tokens, duration, outcome and the cost the provider reported (`openrouter` today). Agents emit one per turn and `llm()` steps emit one, failed and cancelled requests included. No prompt or answer text is in it.

`GET /ops/usage` adds `calls` and `cost` (one entry per currency, absent when no provider reported one) and now includes `llm()` calls and runs that failed.

**Breaking for canary users:** the `routecraft.agent.tokens.*` instruments are replaced by `routecraft.model.tokens.*`, so token history under the old names no longer shows in `/ops/usage`. `routecraft.agent.runs` is unchanged.

A step `.timeout()` on `llm()` now cancels the request to the provider.
