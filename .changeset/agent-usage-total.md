---
"@routecraft/ai": patch
---

An agent's token usage now covers the whole run. `AgentResult.usage`, `route:agent:finished` and `route:agent:usage` used to report the last model call of the last attempt only, so a turn that called tools, or a `validate` retry, was under-reported. They now sum every step of the tool loop and every attempt, plus what a resumed run spent before it deferred. `LlmResult` gains `totalUsage`, the AI SDK's sum over the steps of one call, beside `usage`, which stays the last step and so still gives the size of the prompt the model last saw.
