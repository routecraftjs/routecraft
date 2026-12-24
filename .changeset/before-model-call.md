---
"@routecraft/ai": minor
---

`llmPlugin({ beforeModelCall })` runs before every request `llm()` and `agent()` make to a model: each turn, each `validate` retry, each request the SDK repeats, and the turns after a resume. It is told who asks (route, agent, session, caller, provider and model), the turn, and the tokens the run used so far, never a prompt or an answer. Return nothing to let the request go, or `{ stop: "<reason>" }` to end the run before it.

A stopped run fails with the new `AI1021`, whose cause is a `ModelCallStopCause` with the reason and the request that was not made. A hook that throws, or answers with anything else, fails the run with the new `AI1022`, so a limit that cannot be checked does not let the call go. Neither code is retryable.
