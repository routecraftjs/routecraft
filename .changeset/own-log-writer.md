---
"@routecraft/routecraft": minor
---

Routecraft writes its own log lines and no longer depends on pino. `createLogger`, `defaultLogger`, their options, the `LOG_*` variables, the redaction paths and the line are what they were, and a pino logger still plugs in with `defineProject({ logger: pino() })`. The core bundle is 17 kB smaller (brotli) and an install 12 packages and 2.6 MB lighter. A line that carries headers costs about a fifth of what it did; a small one about a fifth less.

What is different on a line: a key that is bound and given again is written once, with the later value; an error that repeats its cause's message says it once at every depth; and an object with redacted keys that prints through `toJSON`, such as Bun's `Headers`, is readable, with its credentials hidden, where it was not printed at all. A level method also works when it is passed around without its logger, and a `level` that is none fails with `RC5003`.

Breaking: `%s` in a message, `logger.level`, options on `child()` and `flush()` were pino's and are gone from the default logger. A project that imports `pino` without listing it has to add it to its own `package.json`.
