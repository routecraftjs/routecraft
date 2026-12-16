---
"@routecraft/routecraft": patch
"@routecraft/ai": patch
---

`authorize()` with no `clockToleranceSec` of its own now applies the clock tolerance of the verifier that admitted the principal at the door (`jwt()`, `jwks()`, `oauth()` behind an http, MCP or ACP mount), instead of `0`. A token the door accepted within skew was refused with 401 `expired` by every route that declared `.authorize()`, ops routes included. An explicit `authorize({ clockToleranceSec })` still wins. A copy of the same identity keeps the tolerance (a handler snapshot, the principal an agent hands a tool, a delegation whose expiry is still the subject's), while a principal no door admitted (minted, restored) keeps `0`.
