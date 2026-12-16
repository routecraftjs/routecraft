---
"@routecraft/routecraft": minor
"@routecraft/ai": minor
---

The ops reads are MCP tools as well as `/ops` paths: `ops: { mcp: true }` serves every read whose tier is a scope on the app's `mcpPlugin()` server, and a list of names serves only those (`ops-routes-list`, `ops-routes-describe`, `ops-health`, `ops-deferrals-list`, `ops-deferrals-get`, `ops-agent-sessions-list`, `ops-agent-sessions-get`). Each read is one route with both doors, so the same scopes apply and one schema validates the query string and the tool's arguments; `tools/list` shows a caller only the reads its scopes admit. The tool door authenticates through the MCP server's validator, not `ops.auth`, and an open tier (`true`) is never served as a tool. A name no ops route offers, or one whose tier is open, fails the start with `RC5053`, and `ops.mcp` with no plugin serving tools with `RC5003`.

`opsRoute()` takes `input` (the body schema, read from the query string and path parameters on a `GET`) and `tool: { name, description }`.

Breaking: the built-in ops reads validate their query. An unknown query parameter, which was ignored, and a bad `limit` or filter, which was `RC5059` with a message, now answer 400 with `RC5065`, `in: "query"` and one issue per parameter. An id an item read does not know answers 404 `{ error: "not found", code: "RC5068", reason }` where it answered `{ error: "not found" }`.

`http()` takes `queryAsBody: true` on a method without a body: the query string and the path parameters become the body, a repeated key as an array and a path parameter over a query key of the same name, so an `.input()` body schema validates them.

New core port `TOOL_SOURCE` (`routecraft.tool-source@1`) serves a route as a tool from core without core importing MCP; `mcpPlugin()` provides it. The `OPS` port adds `offerTool()`.
