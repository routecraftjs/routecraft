---
"@routecraft/routecraft": minor
"@routecraft/ai": minor
"@routecraft/cli": minor
---

**Per-caller credentials for MCP clients (#954).** A client declared with `auth: connect({ clientId })` now calls its remote with the credential of whoever made the call: each person, and each agent with an account of its own, signs in at the vendor once and the gateway stores and refreshes their token under their identity. A caller with no credential is handed a sign-in link (a URL elicitation where the client supports one, the failed call's text otherwise, `consentUrlOf(error)` in a route) and the call fails with the new `AI2005`; it is never served on another credential, and the inbound token is never forwarded. A built-in `connections` tool gives each caller a personal page that lists every per-caller client with a sign-in and sign-out button.

**Breaking (canary only):** `connect()` defaults to `owner: 'caller'`. For the previous behaviour, one shared login made with `craft connect`, set `owner: 'client'`. A per-caller client needs `transport: 'http'`, `resource.url`, `pins` and a credential store.

- `connect({ owner })`: `'caller'`, `'client'`, or a function from the caller to the identity whose credential to use (the person an agent acts for).
- `connect({ account })`: the rule a new sign-in's vendor account must pass. Default `sameEmail()`; `false` accepts any account; a function gets the caller and `upstream.claims` / `upstream.json(url)`.
- Events `plugin:mcp:grant:required | stored | refused | lost`.
- `craft connect --list` shows who is signed in; `craft disconnect <client> --subject <sub>`, `--subject <sub> --all` and `--all-callers` remove callers' credentials.
- Core exports `callerCredentialOwner` and `parseCallerCredentialOwner`; `CredentialLogin.callers` marks a login with no shared credential.
