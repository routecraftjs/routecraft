---
"@routecraft/routecraft": minor
"@routecraft/ai": minor
"@routecraft/testing": minor
---

An agent session can be removed. `context.lookup(AGENTS).sessions().remove(id)` deletes the conversation with its stored continuation, denies the approvals its background tools wait for, and announces each on `route:exchange:denied` with the reason `agent session removed`. A turn that is still running answers its caller and writes nothing back; a retry of its step does not send the message again; a later message under the same id opens a new conversation that shares nothing with the old one.

Breaking:

- `SessionStore.remove(key, { ifVersion? })` answers whether it removed a record, and `create` does not always start at version 1: a store never issues a version twice. The SQLite session store migrates itself.
- `DeferralStore.remove(id)` is new and required. It deletes a settled record and refuses a waiting one. `deferralStoreConformance` tests it.
- The continuation a session stores between turns is deleted once its turn has run, and no longer listed among the settled deferrals.
