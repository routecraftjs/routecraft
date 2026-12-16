---
"@routecraft/ai": minor
---

A per-caller MCP client (`connect()` with each caller's own credential) no longer needs `pins`. Without them its tools are listed live on the credential of a caller who holds one, when that caller lists tools, and listed again after `toolRefreshInterval`. With `pins` the lockfile still decides, as before.
