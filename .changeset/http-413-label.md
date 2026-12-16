---
"@routecraft/routecraft": patch
"@routecraft/ai": patch
---

An http() source that refuses an oversized body now labels its 413 answer `"content too large"`. It said `"bad request"`, the label of a 400, so a caller reading the body was told the wrong thing. The http plugin's JSON refusals take their `error` word from one status table. The MCP and ACP doors now answer in lower case like every other door: `"forbidden"`, `"not found"` and `"unauthorized"` (they sent `"Forbidden"`, `"Not Found"` and `"Unauthorized"`), and a failing token validator answers `"authentication_unavailable"` as the http door does (it sent `"Authentication unavailable"`). The OpenAPI document describes 413 as "Content too large".
