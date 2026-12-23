---
"@routecraft/ai": minor
---

`tools([...])` checks fn ids at compile time once `FnRegistry` is populated, and an agent asks a vendor for tools only when it uses that vendor.

- **Behaviour change:** in a project that declares `FnRegistry`, a name in the array form must be a declared fn id or a `Direct(...)`, `MCP(...)` or `mcp__...` reference. A project that does not declare it sees no change, and the builder form still takes any string. `ToolName` is the new type.
- An agent's dispatch lists the tools of the per-caller MCP clients its own tools name, instead of every client the caller holds a credential for. A builder selection still reads them all.
