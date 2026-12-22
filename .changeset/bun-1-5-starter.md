---
"create-routecraft": patch
"@routecraft/cli": patch
---

New projects pin Bun 1.5.0, in `packageManager` and in the Dockerfile. Its distroless image carries the glibc fix for CVE-2026-136270. The `craft` terminal UI moves to React 19.3.
