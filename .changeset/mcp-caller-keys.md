---
"@routecraft/ai": minor
---

**A key or token each person pastes, for MCP clients (#1006).** `connect({ key })` declares a client whose callers paste their own vendor API key or fine-grained personal token instead of signing in with OAuth: `key: true` sends it as `Authorization: Bearer <key>`, `key: { header }` as that header's value. A caller with no key gets the same `AI2005` and link as for a sign-in; the sign-in plugin's confirm screen asks for the key and hands it to the new `McpConnectionSource.enter(person, ticket, key)`. The key is kept in the credential store under the caller's owner key, and no method, event or log line returns it. `owner`, `mayConnect`, `account` and `accountName` apply as for OAuth, with `upstream.json()` calling the vendor with the pasted key; a key the `account` rule refuses is not stored. When the vendor answers a call with 401, only that person's key is removed and the failing call hands them a link to paste a new one.

- Rows and connect views carry `method`: `"oauth"` for a sign-in to `begin`, `"secret"` for a key to `enter`.
- `McpConnectStatus` gains `invalid`, for a key the vendor refused or no header can carry; `plugin:mcp:grant:refused` gains `reason: "key"` and `plugin:mcp:grant:lost` reports `reason: "key-refused"`.
- `craft mcp pin` refuses a key client: there is no key to list its tools with, so leave `pins` unset.
