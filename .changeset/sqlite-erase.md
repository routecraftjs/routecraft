---
"@routecraft/routecraft": minor
"@routecraft/ai": minor
---

The SQLite stores overwrite what they delete. A deleted row stayed readable in the freed pages of the file and in its write-ahead log; the session, deferral and telemetry stores now remove it from both, as the credential store did. While another connection reads the file the log cannot be emptied: the store warns once and removes the text as soon as that reader lets go.

Breaking:

- The first start rewrites `sessions.db` and `deferrals.db` once, since they can hold text an earlier version deleted. It takes free disk of up to twice each file and waits up to two minutes for another process that holds it. A rewrite that fails stops the start with `AI1012` or `RC5044` and leaves the file as it was. An earlier build refuses the file afterwards.
- Without `deferral.store`, a default deferral file that cannot be used fails the start with `RC5044`. Falling back to memory is for a missing SQLite driver only.
