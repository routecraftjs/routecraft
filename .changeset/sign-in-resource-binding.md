---
"@routecraft/routecraft": minor
"@routecraft/ai": minor
---

A sign-in plugin can now run its own authorization server on the shared listener, and `jwt()`/`jwks()` can bind each token to the mount it was issued for. A custom validator receives the addressed resource and enforces it itself.

- `servers.<name>.resource` declares the public origin (HTTPS outside development). The RFC 9728 metadata and the `401` hint name it, so a forged `Host` cannot rename the resource.
- `jwt()` and `jwks()` accept `audience: "resource"`, which compares `aud` with the resource the request addressed: the configured origin joined with the mount path. A token for one mount is refused on a sibling. Outside development, without `servers.<name>.resource`, no `Host`-derived origin is handed to the verifier, so the binding refuses instead of trusting the caller.
- `jwt()` and `jwks()` accept `typ` (RFC 9068), so an ID token (`typ: JWT`) is refused where `at+jwt` is due. The refusal carries `claim: "typ"`.
- A custom validator receives `TokenVerifyContext` (`{ resource }`) as its second argument, and `{ validator, issuer }` advertises its issuer in the metadata.
- `HTTP.addMount(name, definition, pluginId)` lets a plugin offer a mount from `bind` and returns where it landed (`added`, `replaced` with the effective path, or `declined`). `http.mounts.<name>` replaces an offer and `false` declines it; a `false` nothing offered is `RC5003`.

Breaking: `bearerChallenge({ requestUrl })` is now `bearerChallenge({ resource })` and names the mount's resource, and the `resource_metadata` hint on a `401` from an http mount names the mount (`/.well-known/oauth-protected-resource/orders`) instead of the request path.
