---
"@routecraft/routecraft": minor
---

The mail adapter's optional `mailauth` peer now requires `^8.2.1`, the first release that pins fixed versions of both `joi` (CVE-2026-118772) and `fast-xml-parser`, each with a denial-of-service advisory. A project using `verify: 'strict'` upgrades with `bun add mailauth@^8.2.1`; the adapter's behaviour is unchanged.
