---
"@routecraft/routecraft": patch
"@routecraft/cli": minor
---

Four additions to `craft`:

- `craft exec` and `craft ops` take `--timeout <duration>` (also `CRAFT_TIMEOUT` and `timeout` in the settings file). The default stays 30 seconds. A dispatch may now wait longer than five minutes, where Bun's own limit used to cut it.
- `craft start --once <routeId>` waits for the first exchange of that route. A bare `--once` still settles on any route.
- `craft info [dir]` shows what `craft start` would load from a project, and starts nothing.
- `craft ops exchanges [id]` lists what an instance ran, or shows one run with its steps. `OpsHttpClient` in `@routecraft/routecraft` gains `listExchanges()` and `describeExchange()` for the same reads.

Inside a project, `craft start --once <word>` now reads the word as a route id; write a nested project directory as a path (`./word`), or before the flag.

`OpsHttpClient.listRoutes()` stops with an error when an instance repeats a page cursor, where it used to loop for ever.

Breaking for a plugin that adds its own commands under the namespace `info`, or a command named `exchanges` under `ops`: `craft` now owns both words and refuses the plugin with `RC1117`.
