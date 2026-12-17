---
"@routecraft/ai": minor
---

**A token the application finds for each caller, for MCP clients (#1009).** `auth: callerToken(async (caller) => token ?? { signIn: url })` declares a client that calls with a bearer token the vendor issued to that caller for its MCP server, which the application already holds. The function runs for every call with the caller's principal, and its token travels on that caller's own connection only.

- Answering `{ signIn: url }` fails the call with `AI2005`, and `{ moreAccess: url }` with `AI2006`, each carrying the link as a `connect()` client's does; `consentUrlOf(error)` returns it.
- A call with no admitted caller, or by an agent acting for someone, fails closed with `AI2005` before the function runs. A JWT whose audience is one the caller was admitted under is the caller's own bearer and is refused with `RC5003`, not forwarded. A function that throws, or a vendor that refuses one caller's token, fails that call only.
- The gateway stores nothing (an open connection holds its caller's latest token in memory only): no credential store, sign-in plugin or `resource.url` is needed, and the connections screen shows no row.
- Without `pins` the tools are listed on a caller's token; `craft mcp pin` refuses the client, having no caller.
