---
"@routecraft/routecraft": minor
"@routecraft/ai": minor
"@routecraft/testing": minor
"@routecraft/os": minor
---

The packages ship ESM only and need Node 22.12 or later (Bun is unchanged). A CommonJS project still loads them with `require()`, which Node runs on an ESM module without a flag from 22.12; TypeScript resolves that only from 5.8 with `module: "nodenext"`. A tool with its own CommonJS loader, such as Jest without its ESM mode, needs that ESM support or a transform. The core package's source maps no longer embed the sources, which with the dropped CommonJS build takes it from 13.6 MB to 3.6 MB unpacked.
