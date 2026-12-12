---
"@routecraft/routecraft": minor
"@routecraft/ai": patch
---

Add `servers.<name>.resource`, the server's public origin. The RFC 9728 protected-resource document and every bearer refusal's `resource_metadata` hint are named from it instead of the request URL, so a server behind a TLS-terminating proxy advertises its public HTTPS address rather than the internal `http://` one, which MCP clients refuse. It must be a bare origin, and HTTPS outside development and test. Mounts receive the request URL on that origin as `HttpMountContext.publicUrl`.

`ValidatorAuthOptions` gains an optional `issuer`, so a custom validator (an authorization-server plugin's in-process verifier) declares the issuer the metadata advertises as `authorization_servers`, as `jwt()` and `jwks()` already do.
