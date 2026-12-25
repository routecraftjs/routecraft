---
"@routecraft/routecraft": minor
"@routecraft/ai": minor
---

A server behind a proxy that terminates TLS or rewrites `Host` states where clients reach it: `servers: { public: { port, publicOrigin: "https://app.example" } }`. Its RFC 9728 metadata documents and bearer challenges then name that origin on every surface, where they named an `http` address that an OAuth client has to reject. An MCP mount with `resource.url` keeps naming that URL. Unset, they name the request's own origin as before, and the server warns once when a proxy says it serves https. The value is never read from a forwarding header.

`craft exec` and `craft ops` fetch the metadata path a refusal names from the address you called, so a call through a port forward still reports who issues tokens.

Breaking: `bearerChallenge({ requestUrl })` is `bearerChallenge({ resourceUrl })` and `resourceMetadataUrlFor` takes `{ resourceUrl }`; a custom mount passes the `resourceUrl` on its mount context. Upgrade `@routecraft/routecraft` and `@routecraft/ai` together: an older `@routecraft/ai` still passes the old name, and its ACP endpoint fails instead of answering a 401.
