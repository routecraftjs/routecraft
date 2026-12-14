---
"@routecraft/ai": minor
"@routecraft/routecraft": minor
"@routecraft/cli": minor
---

**`connect()` no longer needs a `clientId` (#1005).** Left out, the gateway registers itself at the vendor at the first sign-in, so nobody creates an OAuth app by hand. Where the vendor's authorization server takes client ID metadata documents, the gateway names its own, served at `GET {path}/connect/client.json` behind an https `resource.url`. Where it offers dynamic client registration, the gateway registers once as a public client and keeps the result in the credential store. A vendor that offers neither refuses the sign-in with an error naming `clientId`. A configured `clientId` is always used as before.

Each stored credential names the client its tokens were issued to and refreshes with it, so a credential exported with `craft connect --export` works on the server on its own. The vendor shows the plugin's `title`, else its `name`. `craft connect` and `craft mcp pin` register dynamically only. `connect({ clientSecret })` without a `clientId` is refused with `RC5003`.

For plugin authors: `CredentialLogin` gains an optional `keeps`, the other store owners a login keeps beside its credential, which `craft connect --list` no longer reports as left behind.

See [Without registering an app by hand](/docs/advanced/call-an-mcp#without-registering-an-app-by-hand).
