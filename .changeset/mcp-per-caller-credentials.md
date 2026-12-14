---
"@routecraft/routecraft": minor
"@routecraft/ai": minor
"@routecraft/cli": minor
---

**Per-caller credentials for MCP clients (#954).** A client declared with `auth: connect({ clientId })` now calls its remote with the credential of whoever made the call: each person, and each agent with an account of its own, signs in at the vendor once and the gateway stores and refreshes their token under their identity. A caller with no credential is handed a sign-in link (a URL elicitation where the client supports one, the failed call's text otherwise, `consentUrlOf(error)` in a route) and the call fails with the new `AI2005`; it is never served on another credential, and the inbound token is never forwarded.

Routecraft serves no page for this. A sign-in plugin provides the new port `MCP_BROWSER_IDENTITY` (`routecraft.ai.mcp.browser-identity@1`): it says who is in the browser and owns the confirm, result and connections screens, and the gateway hands it a `McpConnectionSource` to list, connect and disconnect a person's accounts. The only browser address Routecraft answers is the vendor's return address, `{path}/connect/callback`. Without such a plugin a per-caller client is disabled with the reason and the gateway still starts. `fixedBrowserIdentity()` is a stand-in for tests and local demos; it binds only when `NODE_ENV` is `development` or `test`.

**Breaking (canary only):** `connect()` defaults to `owner: 'caller'`. For the previous behaviour, one shared login made with `craft connect`, set `owner: 'client'`. A per-caller client needs `transport: 'http'`, `resource.url`, `pins`, a credential store and a plugin that provides `MCP_BROWSER_IDENTITY`.

- `connect({ owner })`: `'caller'`, `'client'`, or a function from the caller to the identity whose credential to use (the person an agent acts for).
- `connect({ mayConnect })`: who, besides the holder themselves, may sign in at the vendor for a holder, such as an admin for an agent's own account.
- `connect({ account })`: an optional rule a new sign-in's vendor account must pass. There is none by default: any account is kept and its name is stored beside the tokens for the connections screen. `sameEmail()` requires the vendor account's verified email to be the caller's; a function gets the caller and `upstream.claims` / `upstream.json(url)`. `connect({ accountName })` picks the name shown.
- A built-in `connections` tool tells a caller which per-caller clients they are signed in to and where their connections screen is; a route or proxied tool named `connections` takes its place.
- Events `plugin:mcp:grant:required | stored | refused | lost`.
- `craft connect --list` shows who is signed in; `craft disconnect <client> --subject <sub>`, `--subject <sub> --all` and `--all-callers` remove callers' credentials.
- Core exports `callerCredentialOwner` and `parseCallerCredentialOwner`; `CredentialLogin.callers` marks a login with no shared credential.
- The shipped credential stores never issue the same version twice for one owner, also after a delete, so a write that read a removed record cannot pass against its replacement; `CredentialStore` now states this as a rule for a custom store. The SQLite store adds a `retired_versions` table (schema version 2).
