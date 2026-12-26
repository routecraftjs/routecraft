---
"@routecraft/routecraft": minor
"@routecraft/ai": minor
"@routecraft/cli": minor
"@routecraft/testing": minor
---

One way for a route to say how a run ends, at every place and for every caller (#1133).

An `.error()` handler follows one rule before and after `.from()`: return a value to go on, return an outcome to end the run, return nothing or throw to pass the error on. `outcome.value`, `drop`, `defer`, `refuse` and `fail` replace `recovery` and `refuse()`. `refuse`, `drop` and `fail` take a `body` and `headers`, `defer` takes `headers` and `details`, and `httpResponse({ status, headers })` writes the headers `http()` reads, so a handler or a `.header()` step picks the status without knowing the header names. Every door (HTTP, MCP, the ops dispatch, an editor over ACP, the command line, mail, `direct()`) gives one answer per ending.

`refusedBy(error)` reads a refusal, `settlementOf(run)` tells an adapter how a run ended, and a step in events and traces shows the name of the function it was given.

Breaking:

- `recovery.*` and `refuse()` are gone. `recovery.rethrow()` is `throw error`.
- An `.error()` handler that returns nothing passes the error on. It used to count as handled.
- A dropped HTTP request answers 204. It answered 200 with the caller's own input.
- A value from a route's `.error()` or from an error hook no longer opens a gate that refused (`.authorize()`, `.input()`, the route's `.throttle()`): the caller gets 401, 403, 400 or 429.
- A run its route refused ends as `route:exchange:refused`, not `route:exchange:failed`, and fires neither `route:error` nor `context:error`. `TERMINAL_EXCHANGE_EVENTS` lists every ending. In tests it is in `t.refusals`, not in `t.errors`. A route's own refusal does not reach its `.error()`.
- `continuation.status` on a resume acknowledgment, and a stored outcome, read `refused` for a run that ended so.
- An agent whose tool is a route reads the words that route wrote for its caller.
- `.filter()` takes `outcome.drop(reason)` in place of `{ reason }`.
- `http({ respond })` receives `settled` in place of `finished`. It never rejects, so a responder reads `ending`.
- An outcome from a step that may not give one is `RC5032`, where it travelled on as the body.
- A throwing aggregator fails the parent, and a refused split child fails the join.
- `.error()`, `.retry()` and other wrappers directly before `.choice()` are refused at build, where they covered none of its branches.
- A mail message whose run refused it is done, unless the kind is `rate_limited` or `unavailable`.
- A waiting HTTP answer no longer carries `Retry-After`.

The migration guide has each change with what to do.
