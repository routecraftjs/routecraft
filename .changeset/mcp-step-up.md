---
"@routecraft/ai": minor
---

MCP step-up authorization. A sign-in plugin that provides the new `MCP_STEP_UP` port says which scopes a caller could be granted on a fresh consent. With it, `tools/list` also shows a tool whose route `.authorize()` refuses the caller only for such scopes, and `tools/call` to that tool answers HTTP 403 with `WWW-Authenticate: Bearer error="insufficient_scope"`, naming every scope the token carries plus the ones the tool needs. A connected client then re-authorizes for the wider set and retries, so a new scope reaches it without the person removing and adding the connector again. Under the shipped enforcement, a refusal no scope can fix (a role, an actor, a scope the caller may not be granted) is hidden and refused as before, and without a provider nothing changes. Only bearer principals are challenged, and the challenge answers before the route runs, so the route's `.error()` does not recover it.
