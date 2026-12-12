---
"@routecraft/routecraft": minor
"@routecraft/ai": patch
---

`ValidatorAuthOptions` gains an optional `issuer`, so a custom validator (an authorization-server plugin's in-process verifier) declares the issuer the RFC 9728 protected-resource metadata advertises as `authorization_servers`, as `jwt()` and `jwks()` already do. The server read the field by duck typing before; it is now typed, so a refactor cannot silently drop sign-in discovery.
