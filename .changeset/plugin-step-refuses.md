---
"@routecraft/routecraft": minor
---

A plugin step can refuse the caller with a kind. `step(fn, { refuses: true })` turns an `outcome.refuse(reason, { kind })` the callback throws or returns into `RC5068` naming the step's label, exactly as a `.validate()` refusal, so when the step runs on the route a door dispatched, the `http()` source, the MCP server, the ops dispatch door and the ACP mount answer the caller with the kind and the reason instead of a generic failure. Any other error the step throws stays the instance's and `.retry()` still retries it; a refusal is never retried. Without the option a returned or thrown outcome is `RC5032`. Function form only, and it combines with `defers` and `resumes`.
