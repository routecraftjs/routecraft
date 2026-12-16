---
"@routecraft/routecraft": patch
---

An http() source that refuses an oversized body now labels its 413 answer `"content too large"`. It said `"bad request"`, the label of a 400, so a caller reading the body was told the wrong thing.
