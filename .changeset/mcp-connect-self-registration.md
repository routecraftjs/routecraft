---
"@routecraft/ai": minor
"@routecraft/routecraft": minor
"@routecraft/cli": minor
---

**`connect()` no longer needs a `clientId` (#1005).** Left out, the gateway registers itself at the vendor at the first sign-in, so nobody creates an OAuth app by hand. Where the vendor's authorization server takes client ID metadata documents, the gateway names its own, served at `GET {path}/connect/client.json` behind an https `resource.url`. Where it offers dynamic client registration, the gateway registers once as a public client and keeps the result in the credential store. At a vendor that offers neither, the sign-in is refused: `craft connect` fails with an error naming `clientId`, and a per-caller sign-in shows the person the plugin's failed result while the log names `clientId`. A configured `clientId` is always used as before.

Each credential of a self-registered client names the client its tokens were issued to and refreshes with it, so one exported with `craft connect --export` works on the server without the registration record. The vendor shows the plugin's `title`, else its `name`. With no `clientId`, `craft connect` and `craft mcp pin` register dynamically only. A registration endpoint that is not https or loopback is refused. `craft connect --list` shows a stored registration under its client with the command that removes it. `connect({ clientSecret })` without a `clientId` is refused with `RC5003`.

For plugin authors: `CredentialLogin` gains an optional `keeps`, the other store owners a login keeps beside its credential, which `craft connect --list` no longer reports as left behind.

See [Without registering an app by hand](/docs/advanced/call-an-mcp#without-registering-an-app-by-hand).
