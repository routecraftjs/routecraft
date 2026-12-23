---
"@routecraft/routecraft": patch
---

An inbound request that does not declare its length is refused as soon as it passes `maxBodySize`. It used to be held in memory whole before it was measured. On Node, a keep-alive connection now also survives a 404, 405 or 413 whose body was not read.
