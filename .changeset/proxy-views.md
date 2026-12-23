---
"@routecraft/ai": minor
---

A proxied tool keeps its vendor's MCP Apps view, and an exact proxy route can give it ours. A star or exact proxy now lists a remote tool's `_meta.ui` view under a `ui://` URI of this server and serves it through `resources/read`, read from the client on the caller's credential and behind the route's `.authorize()`; before, the view was dropped and the vendor's tool reached hosts as raw JSON. `mcp({ proxy: "server:tool", ui })` replaces the remote's view for that tool, or adds one, without an `.output()`; a star proxy still refuses `ui`. Every outbound MCP connection now declares MCP Apps support, so vendors that gate views on it send them. A pinned client's tool definition now includes its view (`ui`), so a tool that lists a view or a `visibility` is held for review once after upgrading, until the lockfile is regenerated. `McpStdioToolCaller` gains an optional `readResource`.
