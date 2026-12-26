---
"@routecraft/routecraft": minor
"@routecraft/ai": minor
---

The SQLite stores overwrite what they delete. A deleted row stayed readable in the freed pages of the file and in its write-ahead log; the session, deferral and telemetry stores now overwrite the row and empty the log, as the credential store did. SQLite can leave a short piece of a row in a page it reorganised earlier, until the file is rewritten; `VACUUM` with the application stopped does that. While another connection reads the file the log cannot be emptied: the store warns once and keeps trying, at most a minute apart, until that reader lets go. `openSqliteStore()` opens a store of your own the same way, with its pragmas, its schema and the erase.

Breaking:

- `sessions.db` and `deferrals.db` are rewritten once, the first time this version opens them, since they can hold text an earlier version deleted. It takes free space of the size of the file beside it and as much again in the temporary directory, and waits up to two minutes for another process that is writing. A rewrite that fails leaves the file as it was and fails the open with `AI1012` or `RC5044`: at the start, or on first use for the default session file. An earlier build refuses the file afterwards.
- Without `deferral.store`, a default deferral file that cannot be used fails the start with `RC5044`. Falling back to memory is for a SQLite driver that is missing or cannot load.
- `migrateSqlite` is no longer exported. Use `openSqliteStore()`, which runs it.
