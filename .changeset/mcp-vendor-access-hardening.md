---
"@routecraft/ai": minor
"@routecraft/routecraft": minor
---

Per-person vendor access is harder to turn against the gateway.

- Every OAuth request a client makes (discovery, registration, token exchange, refresh) refuses redirects, and refuses a loopback, private or link-local address unless the client itself is on one or sets `allowHttp`. A vendor's MCP server names its own authorization server, so it could otherwise point the gateway, with codes, refresh tokens or a client secret, at an internal service.
- `connect({ clientSecret })` now needs `connect({ authorizationServer })`, so the secret only goes to the server you name.
- An application with per-caller clients refuses to start outside development when the shipped file store would keep everyone's tokens unsealed: set `ROUTECRAFT_CREDENTIALS_KEY`, or configure a store of your own. A file store opened with a key seals the values it held from before the key was set.
- The `mayConnect` example and docs name a holder by issuer and subject: a subject alone can be chosen by anyone at another identity provider.
- A per-caller client without `pins` shows each caller only the tools their own account lists, on the MCP door and to agents alike. One list used to serve every caller, so an account that could name and describe its own tools put its descriptions in front of everyone else's agents. A caller who has not connected sees only `connections`.
