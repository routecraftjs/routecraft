---
"@routecraft/ai": patch
---

An agent session no longer loses a background outcome that settles while it is waking up, and it wakes with authority whenever one is in its inbox.

- A second approval, denial or expiry that landed while the first one's turn ran, or while the route's steps after the agent ran, woke nobody until the next message or a restart. The session now runs again as soon as its turn ends.
- An outcome that settled while a turn was running was delivered under the restored principal, so every authorized tool call in that turn was refused. `agentPlugin({ reidentify })` is now asked for every revival whose inbox holds an outcome.
- A turn that fails with a background call still running now stores its continuation, so an outcome that settles later asks `reidentify` and its reply reaches the route. Before, it ran in process on the failed turn's exchange, without asking.
- A session whose revived turn was stopped ahead of the agent step, by a step hook or a failing step, wakes again after its next message. Before, no later outcome could wake it.
- **Behaviour change:** a person's message queued beside an outcome gets a turn of its own when the hook accepts. The outcome is read first, with authority, then the message under the restored principal; a message that interrupted the turn is read first. Before, the boundary of a running turn read both without authority, and an idle session read both with the parked person's, whoever had queued the message.
- **Behaviour change:** without a `reidentify` hook, an outcome that settles while a turn is running no longer starts a turn without authority on a session that carries a principal. It waits in the inbox, and `route:agent:session:revival:refused` says why, as it already did for an idle session. The same holds for a boot that finds an outcome beside a turn cut short. A person's message queued beside an outcome is still answered, without authority.
- **Behaviour change:** a message queued behind a turn that fails is now answered on the route under the restored principal, as one queued behind a turn that succeeds already was. Before, it ran in process on the failed turn's live exchange: authorized tools worked, and the reply never reached the route's later steps.
