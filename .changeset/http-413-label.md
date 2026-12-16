---
"@routecraft/routecraft": patch
"@routecraft/ai": patch
---

An http() source that refuses an oversized body now labels its 413 answer `"content too large"`. It said `"bad request"`, the label of a 400, so a caller reading the body was told the wrong thing. Every JSON refusal now takes its `error` word from one status table, and the protocol ingress, MCP and ACP doors answer `"forbidden"` and `"not found"` in lower case like every other door (they sent `"Forbidden"` and `"Not Found"`). The OpenAPI document describes 413 as "Content too large".
