---
"@routecraft/ai": minor
---

**A token the application finds for each caller, for MCP clients (#1009).** `auth: callerToken(async (caller) => token ?? { signIn: url })` declares a client that calls with a bearer token of the caller's own, such as the access token of their sign-in when the application's sign-in provider is also the vendor's API provider. The function runs for every call with the caller's principal, and its token travels on that caller's own connection only.

- Answering `{ signIn: url }` fails the call with `AI2005`, and `{ moreAccess: url }` with `AI2006`, each carrying the link as a `connect()` client's does; `consentUrlOf(error)` returns it.
- A call with no admitted caller fails closed with `AI2005` before the function runs; a function that throws, or a vendor that refuses one caller's token, fails that call only.
- The gateway stores nothing (an open connection holds its caller's latest token in memory only): no credential store, sign-in plugin or `resource.url` is needed, and the connections screen shows no row.
- Without `pins` the tools are listed on a caller's token; `craft mcp pin` refuses the client, having no caller.
