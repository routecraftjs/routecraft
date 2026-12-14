---
"@routecraft/ai": minor
---

An agent's frontmatter `skills:` entry may be a `{ ref, mode }` mapping, so a skill that holds rules rather than a procedure can sit in the system prompt from the first token without a code override. `mode: inject` loads every skill under that ref with its whole body in the prompt; `mode` omitted, or a plain string entry, stays progressive as before. An unknown `mode`, a mapping without `ref`, or an unknown key fails the boot with `RC5003` naming the agent file and the entry, and the startup log marks an injected ref with `(inject)`. A later progressive copy of a skill an agent asked to inject (such as one in the bundle's own `skills/` folder) fails the boot with `RC5003` instead of silently turning the rule into a loader tool. Before this, injecting one skill meant setting `blocks.skills` in code, which also stopped discovery from loading the agent's other frontmatter refs.

```yaml
skills:
  - npm:@acme/engineering-skills                  # progressive, as today
  - { ref: ../skills/trust-rules, mode: inject }  # body always in the prompt
```
