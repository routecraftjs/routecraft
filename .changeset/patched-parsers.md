---
"@routecraft/routecraft": minor
"@routecraft/ai": minor
---

`html()` no longer fails on HTML that holds unpaired surrogates. Every `parse5` release that `cheerio` 1.2.0 accepts throws on two low surrogates in a row (CVE-2026-133245), so one crafted page or mail could fail an exchange. The adapter now reads each unpaired surrogate as U+FFFD before it parses.

`html()` reads the text of an element with very many children in linear time. `cheerio` 1.2.0 needs `domutils` 3, whose search is quadratic in the number of nodes it starts from (CVE-2026-145165), so a large flat page could hold the event loop for many seconds. The adapter now starts its search for styles and scripts from one node. A selector that combines a jQuery position with a combinator (`p:even b`) still takes the slow path. Reading a selected `<template>` now leaves out the styles and scripts in it, as it does for every other element.

Four optional peers no longer accept releases with a known advisory that a later release of the same major fixes: `fast-xml-parser` is `^5.12.1`, `papaparse` is `^5.7.1`, `mailparser` is `^3.9.3` and `yaml` is `^2.8.3`. Upgrade the ones a project installs with `bun add <package>@latest`; the adapters behave the same.

**Breaking:** `nodemailer` is `^10.1.4`. Version 6 is no longer accepted, because no 6.x release fixes its open advisories. Run `bun add nodemailer@^10.1.4`; `mail()` behaves the same. npm refuses to install beside a pinned 6, while `bun add` of Routecraft keeps an installed 6 without a word, so check `package.json`.
