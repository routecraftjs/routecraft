---
"@routecraft/routecraft": minor
"@routecraft/ai": minor
"@routecraft/cli": minor
---

A parked run can tell its caller what it waits for. Every way to park takes `message`, one sentence, and `url`, a link a person can follow: `.defer()`, `ctx.defer()`, `recovery.defer()`, `info.defer()`, an agent tool's `ctx.defer()` and `DeferError`. Both are on the `Deferred` acknowledgment, so an MCP client, an `http()` caller, a calling agent and `craft` show them. They are not on the deferral record, in events or in logs. A value that is not usable is refused with `RC5003` before anything is stored.

A resume token no longer reaches a calling agent's model when a remote tool parks. The guard missed an acknowledgment inside the 2025 MCP `{ result }` envelope and one sent as JSON text by a tool without `.output()`.

The output schema of MCP tools that can defer changed. A client that pins such a server must approve those tools again. The union is `anyOf` in place of `oneOf`, because a client refused a call that had parked when the tool's own output schema also accepted the acknowledgment. The acknowledgment's schema (`DEFERRED_JSON_SCHEMA`, `deferredSchema`) is open for further properties.

The acknowledgment a `notify` hook receives is frozen.

Upgrade an application that calls others before the application it calls starts to use `message` or `url`: an older caller does not recognise an acknowledgment with a new key and hands it, token included, to its model.
