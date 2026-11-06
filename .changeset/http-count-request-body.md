---
"@routecraft/routecraft": patch
---

An inbound request that does not declare its length is refused as soon as it passes `maxBodySize`. It used to be held in memory whole before it was measured.
