---
"@routecraft/ai": minor
---

`mcp({ visibility })` says who a host offers a route's tool to: its model (`"model"`), MCP Apps views (`"app"`), or both. A tool that only a button in a view should call takes `visibility: ["app"]`, with or without a `ui` of its own. It is listed as `_meta.ui.visibility` and is a hint for the host, not access control: `.authorize()` decides every call. Left out, nothing changes. On an exact proxy it replaces what the remote lists; a star proxy refuses it.

- A proxied tool that lists a `visibility` and no view now keeps it. Before, it was dropped and hosts offered the tool to their model. `ui` on an exact proxy route no longer erases the remote's `visibility`.
- **Behaviour change:** an agent is no longer offered a remote tool that is for views only. `MCP(client)` and the `tools()` catalog leave it out without a word; naming it logs one warning. An exact route with `visibility: ["model", "app"]` offers it again.
- `McpRemoteView.resourceUri` and `McpTool._meta.ui.resourceUri` are optional, as in the specification.
