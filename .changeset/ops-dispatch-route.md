---
"@routecraft/routecraft": minor
---

`POST /ops/routes/{id}/exchanges` is an ops route now, like the listing and describe. It admits `ops:routes:dispatch` beside the dispatch tier, so a token can dispatch without holding the tier's scope, and the capability scope grants nothing else. The wire is unchanged apart from what every ops route already answers: a missing scope gets a 403 whose body names both the capability scope and the tier's with `scope_mode: "any"`, a wrong method a 405 with `{ error, allowed }`, and the discovery document lists the new scope. The dispatched route's own refusals (`.authorize()`, `.input()`, validate hooks and steps) answer exactly as before, and a scope refusal there emits `auth:rejected`. A plugin hook that runs on every route now also runs on the dispatch route's own exchange, before the dispatched route's (refs #1023).
