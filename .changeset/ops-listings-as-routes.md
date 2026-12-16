---
"@routecraft/routecraft": minor
"@routecraft/ai": minor
"@routecraft/testing": patch
---

The deferral and agent session listings are ops routes. `GET /ops/deferrals`, `GET /ops/deferrals/{id}`, `GET /ops/agent-sessions` and `GET /ops/agent-sessions/{session}` keep their paths, filters, paging and page envelope, and each now admits a caller carrying its own scope (`ops:deferrals:read`, `ops:agent-sessions:read`) or the introspection tier's. A deferral summary names the deferred exchange (`exchangeId`) and who it ran as (`principal`, subject and issuer only), so anyone who may read the listing now sees the subject and issuer of each user with parked work; on an open introspection tier that is every caller. The SQLite store reads both from the stored exchange inside the listing query, so its file format is unchanged, and `deferralStoreConformance` now expects a custom store's `list` to return them.

Breaking: contributed ops resources are removed. `registerOpsResource()`, the `OpsResource` type and `OPS.registerResource()` / `hasResource()` are gone; a plugin serves the same collection as an ops route with `opsRoute()`, and pages it with `parsePageQuery`, `takePage` and `decodeCursor` as before. On these paths a wrong method answers 405 with `{ error, allowed }` before any credential check, a store failure answers the framework's 500 body carrying the code, the 403 for a missing scope names both accepted scopes with `scope_mode: "any"`, and `HEAD` runs the same read as `GET`.
