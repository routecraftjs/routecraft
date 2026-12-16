---
"@routecraft/routecraft": patch
---

An `http()` mount now removes the API key from the exchange based on the auth it actually verifies with, including one inherited from `servers.<name>.auth`, instead of only the mount's own `auth` option. `servers.*.auth` is typed for bearer validators, so this only changes behaviour for an untyped config that passes an `apiKey()` there.
