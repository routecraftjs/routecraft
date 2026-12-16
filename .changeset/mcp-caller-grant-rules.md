---
"@routecraft/ai": patch
---

A per-caller client's `mayConnect`, `account` and `accountName` rules now count as a refusal once they run longer than 15 seconds, so a rule that never answers no longer holds a confirm screen or a vendor's return open. A sign-in plugin can set `emailVerified` on the person it proves, and a strict `sameEmail()` rule then works for a sign-in begun from the connections screen, including a stored row the person reconnects for an agent acting for them. A call whose grant is lost while it runs no longer asks the client's `owner` function a second time.

**Breaking (canary only):** `McpCallerGrants.ownerFor` returns the grant (`McpCallerGrant`: the owner and its holder) instead of the owner alone, and `lostDuring(serverId, caller, grant)` takes that grant.
