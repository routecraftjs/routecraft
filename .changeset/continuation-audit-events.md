---
"@routecraft/routecraft": minor
---

The two acts a plugin can do to a parked exchange are announced. `continuation:token:minted` fires for each `context.continuations.mintToken()` with the deferral id and the call binding, never the token. `continuation:state:rewritten` fires when `rewriteStepState()` wins, with the parked exchange's ids.
