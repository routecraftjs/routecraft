---
"@routecraft/routecraft": minor
---

A mount that a plugin contributes can set its own `maxBodySize`, as a configured mount already can. A plugin that takes uploads raises the cap on that one path and leaves every other mount at the plugin's cap.
