# Agent examples index

Pick the row that best matches the user's intent. Then `WebFetch` the doc URL, and the example when its cell is a URL, before writing.

| If the user wants... | Read this doc | Then study this example |
|---|---|---|
| One agent with a model, tools and a system prompt, and the house skills | https://routecraft.dev/raw/docs/introduction/agents-and-skills.md | https://raw.githubusercontent.com/routecraftjs/craft-harness/main/agents/aria.md (a flat agent file) |
| An agent with skills of its own that no other agent carries | https://routecraft.dev/raw/docs/introduction/project-structure.md | https://raw.githubusercontent.com/routecraftjs/craft-harness/main/agents/researcher/AGENT.md (a bundle; its own skills sit in `agents/researcher/skills/`) |
| Skills shared by several agents, from a folder or an installed package | https://routecraft.dev/raw/docs/introduction/project-structure.md | The `skills:` example in that page's Skills section (local refs and `npm:` refs) |
| A rule every dispatch must carry, such as which text counts as an instruction | https://routecraft.dev/raw/docs/introduction/project-structure.md | The `{ ref, mode: inject }` entry in that page's Skills section, and Step 3 of this skill |
| Fields a file cannot carry (a model from the environment, function tools, an output schema) | https://routecraft.dev/raw/docs/reference/plugins/agentplugin.md | Step 4 of this skill |

## How to choose

Filter on **where the skills live** first, **what must always be in the prompt** second:

1. No skills of its own: a flat file. Skills only it uses: a bundle. Skills several agents share: refs from each agent file.
2. A procedure the model looks up when relevant stays progressive. A rule that must hold before the model reads its input is injected.
