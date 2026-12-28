---
"@routecraft/routecraft": patch
---

On Bun, an `http()` route reads a request body in one go when the caller declared its length, instead of chunk by chunk. A body without a declared length is still counted while it arrives and refused at `maxBodySize`.
