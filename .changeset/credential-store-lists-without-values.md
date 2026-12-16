---
"@routecraft/routecraft": minor
"@routecraft/testing": minor
"@routecraft/ai": patch
---

**Breaking (canary only):** the credential store port is now `routecraft.credentials@2`. `CredentialStore.list()` returns each owner with its version and times and never its value (`CredentialRecord`), and takes an optional `prefix`; read a value with `get`. `callerCredentialPrefix(base, holder?)` builds the prefix that lists one client's callers, or one holder's grants. A store no longer remembers removed owners: the shipped stores draw every version from one counter per store, so a version is still never issued twice for one owner, and the SQLite store's upgrade drops the table that kept each removed caller's issuer and subject. The connections screen of the MCP gateway now reads only the asking person's records, and a client's other holders only when the client has a `mayConnect` rule; it unseals a value only for a row it shows. `credentialStoreConformance` in `@routecraft/testing` is the suite a store of your own runs against itself.
