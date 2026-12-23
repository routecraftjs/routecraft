---
"@routecraft/ai": patch
---

A session turn that fails under `.retry()` is answered on the retry, and a turn that starts in process asks who it is for.

- A retried agent step of a resumed session answered an empty reply, because the failed attempt had already taken the messages. The retry now answers them. It continues the failed attempt's transcript, so a tool that had already run is not run again, and an attempt a step `.timeout()` gave up on is settled first.
- `agentPlugin({ reidentify })` is now also asked when an outcome of a background call starts a turn in process, without a stored continuation. A refusal leaves the outcome in the inbox, as it does for a stored one.
- **Behaviour change:** without a `reidentify` hook, or when it refuses, an outcome no longer starts an in-process turn on a session that carries a principal. A person's message queued beside it is still answered, without the outcome.
