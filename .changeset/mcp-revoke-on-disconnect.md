---
"@routecraft/ai": minor
"@routecraft/routecraft": minor
"@routecraft/cli": minor
---

A disconnect also ends the grant at the vendor, where the vendor offers that. Disconnecting from the connections screen or with `craft disconnect` removes the credential first and then calls the vendor's RFC 7009 `revocation_endpoint` from its authorization server metadata, for the refresh token or, without one, the access token, presented by the configured client, or else the one the tokens were issued to. The call is best effort with a five second limit: a refusal, timeout or unreachable vendor leaves the credential removed, emits the new `plugin:mcp:grant:unrevoked` event from the screen (with a reason, never a token) and is named in `craft disconnect`'s output. A vendor without the endpoint keeps today's behaviour. `craft disconnect --local` removes only the stored copy, the step after exporting a credential to a server. `takeCredential(store, owner)` removes a credential and answers the value removed. `CredentialLogin` gains an optional `revoke(value)`, with the new `CredentialRevocation` type, which `craft disconnect` calls for each value it removed.
