---
"@routecraft/ai": minor
---

`reasoning` accepts `'xhigh'` on `llm()`, `agent()`, agent files and the client-facing choice of level. It is sent as written to `openai`, `anthropic`, `gemini`, `openrouter` and `lmstudio`, and is `true` for `ollama`; a model that does not take it refuses at the provider.

A `custom` provider cannot map `reasoning`, so the setting was dropped without a word. It now logs one warning per provider that says to use `providerOptions` instead, unless the call already has it.
