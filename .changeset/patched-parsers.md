---
"@routecraft/routecraft": minor
"@routecraft/ai": minor
---

`html()` no longer fails on HTML that holds unpaired surrogates. Every `parse5` release that `cheerio` 1.2.0 accepts throws on two low surrogates in a row (CVE-2026-133245), so one crafted page or mail could fail an exchange. The adapter now reads each unpaired surrogate as U+FFFD before it parses.

Five optional peers no longer accept releases with a known advisory that a later release of the same major fixes: `fast-xml-parser` is `^5.12.1`, `papaparse` is `^5.7.1`, `mailparser` is `^3.9.3`, `yaml` is `^2.8.3`, and `nodemailer` 10 starts at `10.1.4`. `nodemailer` 6 is still accepted and has open advisories no 6.x release fixes, so prefer 10. Upgrade the ones a project installs with `bun add <package>@latest`; the adapters behave the same.
