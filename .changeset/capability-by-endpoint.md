---
"@routecraft/routecraft": patch
"@routecraft/ai": patch
---

`context.capability(endpoint)` and, for a plugin, `c.execution.capability(endpoint)` read one capability without copying the whole list. `directTool()` uses it, so resolving an agent's direct tools no longer copies every capability once per tool.
