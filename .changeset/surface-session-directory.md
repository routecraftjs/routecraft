---
"@routecraft/ai": minor
---

`surface.session(exchange)` answers the directory the person's editor has open (`{ cwd }`), so a capability can keep a path inside the project without starting a terminal. It is read from the running turn's live connection and never from a header. A custom surface backend offers it with the optional `describe(session)`.
