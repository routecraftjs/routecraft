---
"@routecraft/routecraft": minor
"@routecraft/ai": minor
"@routecraft/testing": patch
---

The deferral and agent session listings are ops routes. `GET /ops/deferrals`, `GET /ops/deferrals/{id}`, `GET /ops/agent-sessions` and `GET /ops/agent-sessions/{session}` keep their paths, filters, paging and bodies, and each now admits a caller carrying its own scope (`ops:deferrals:read`, `ops:agent-sessions:read`) or the introspection tier's. A deferral summary names the deferred exchange (`exchangeId`) and who it ran as (`principal`, subject and issuer only), read from columns the SQLite store fills at create and backfills for existing rows when it migrates the file to schema version 5.

Breaking: contributed ops resources are removed. `registerOpsResource()`, the `OpsResource` type and `OPS.registerResource()` / `hasResource()` are gone; a plugin serves the same collection as an ops route with `opsRoute()`, and pages it with `parsePageQuery`, `takePage` and `decodeCursor` as before. A wrong method on these paths answers 405 with `{ error, allowed }`, a store failure answers the framework's 500 body carrying the code, and the 403 for a missing scope names both accepted scopes with `scope_mode: "any"`. An older build refuses a deferral store file this one migrated.
