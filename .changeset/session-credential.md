---
"@routecraft/routecraft": minor
"@routecraft/ai": patch
---

feat(http): `session()` admits a browser's sign-in cookie on an http mount or `ops.auth`, and `anyOf()` accepts it beside a bearer token or API key on the same mount. A cross-site rule bound to the credential runs before the provider resolves the cookie, a page load of a `site()` route without a live session is redirected to the provider's sign-in when `signIn` is configured, a provider's revoke closes open streams and ops tails, and the session cookie is left off the exchange on mounts that read it (the provider's handle is on `routecraft.http.session`). `servers.<name>.auth`, `mcp.auth` and `acp.auth` refuse both with RC5003. `auth:rejected` gains the reasons `missing_session`, `invalid_session` and `cross_site_request`.
