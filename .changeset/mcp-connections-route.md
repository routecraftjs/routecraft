---
"@routecraft/ai": patch
---

The MCP gateway's `connections` tool is a route the MCP plugin registers (hidden, id `connections`, `.authorize()` for a signed-in caller) rather than a tool hard-coded in the server, so the route chain and telemetry apply to it. Its answer, where it is listed (every mount, for a signed-in caller, whatever the `tools` filter selects) and how an application route or proxied tool of the same name replaces it are unchanged; a replacement now also stands in on client mounts. The route id is the tool name, so any application route with id `connections` replaces it while the context starts, with the plugin-route yield warning; once routes compile, the same clash fails with `RC1002`.
