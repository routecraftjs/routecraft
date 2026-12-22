---
"@routecraft/routecraft": minor
---

`html()` no longer fails on HTML that holds unpaired surrogates. Every `parse5` release that `cheerio` 1.2.0 accepts throws on two low surrogates in a row (CVE-2026-133245), so one crafted page or mail could fail an exchange. The adapter now reads each unpaired surrogate as U+FFFD before it parses.

The optional peer `fast-xml-parser`, used by `xml()`, now requires `^5.12.1`. Earlier releases take quadratic time to validate crafted attributes. Upgrade with `bun add fast-xml-parser@^5.12.1`; the adapter's behaviour is unchanged.
