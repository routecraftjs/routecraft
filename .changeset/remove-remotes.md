---
"@routecraft/routecraft": minor
"@routecraft/ai": minor
"@routecraft/cli": minor
---

**Breaking:** `remotes` is removed. One instance reaches another over MCP instead: the instance that shares serves its capabilities as tools (a route with an `mcp()` source), and the one that calls registers it under `mcp.clients` and proxies its tools with `.from(mcp({ proxy: 'team:*' })).to(mcp('team:*'))`. Proxied tools appear in the tool list of an MCP client connected to the calling instance, which imported routes never did, and `auth: connect()` lets each caller use their own account, where a remote accepted one shared service token.

Gone with it: `defineProject({ remotes })`, `remotesPlugin`, the `REMOTES` port and its types, the `Remote(<name>)` agent tool reference with its `remote__<name>__<id>` wire names, `source.remote` in the agent tool policy, `Capability.remote`, the `remote` field and `?source=remote` filter of the ops route listing, `contributeRemoteRoutes` on the `OPS` port (now `routecraft.ops@2`), the direct registry's `install` and `uninstall` (`DIRECT` is now `routecraft.direct@2`), and the error codes `RC5062`, `RC5063` and `RC5064`, which are retired and will not be reissued. `standardSchemaFromJsonSchema` stays exported. A route served over MCP without `.output()` answers with JSON text, so declare `.output()` where the caller needs an object. The migration guide's section 26 maps each use to its replacement.
