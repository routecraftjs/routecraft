---
"@routecraft/routecraft": minor
---

A resumed run that its route refused ends with the status `refused` in its stored outcome, where it read `failed`, and `outcome.error.refusal` carries the refusal's `reason` and `kind`. Only the deferred route's own refusal is recorded, as at the doors; one raised by a route it called is a plain failure.
