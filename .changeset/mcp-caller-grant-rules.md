---
"@routecraft/ai": patch
---

A per-caller client's `mayConnect`, `account` and `accountName` rules now stop being waited on after 15 seconds: `mayConnect` and `account` then count as a refusal, and `accountName` leaves the account unnamed. A rule that never answers no longer holds a confirm screen, the connections screen or a vendor's return open; the connections screen asks `mayConnect` about its rows at once. A sign-in plugin can set `emailVerified` on the person it proves, and a strict `sameEmail()` rule then works for a sign-in begun from the connections screen, including a stored row the person reconnects for an agent acting for them. A call whose grant is lost while it runs no longer asks the client's `owner` function a second time. `McpCallerGrants`, which the MCP plugin uses between its own parts, is now marked `@internal`.
