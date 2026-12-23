# Agent Tools

How to author something an agent can call. [Adapter Architecture](./adapter-architecture.md) covers connections to systems, and none of its rules (roles, `adapterId`, the `*Adapter` suffix) apply here: a tool has a description, an input schema, a handler, tags and possibly a guard.

---

## 1. Route first, fn second

An agent reaches three kinds of tool:

| Kind | Where it is written | Reached as |
|---|---|---|
| Route | A route from `direct()` | `Direct(<routeId>)`, or a fn registered as `directTool(<routeId>)` |
| Fn | An entry in `agentPlugin({ functions })` | Its id |
| Remote MCP tool | Another server | `MCP(<server>:<tool>)` |

**Write a route unless the tool is a pure or in-process computation.** A route has an exchange, so it brings its own `.authorize()`, throttle, cache, retry, events and telemetry, and it can be reached from another door. A fn has none of that: whatever it needs, its handler builds by hand.

It should be a route when any of these is true:

- It calls a system outside the process.
- It needs a permission check that must hold whoever calls it. A guard belongs to one agent's binding; `.authorize()` belongs to the capability.
- It needs a resilience wrapper, or somebody will ask how often it ran and why it failed.
- Anything other than an agent may want it: an MCP client, a schedule, another route.

A clock, a UUID, a unit conversion or a lookup in memory is a fn.

**The framework ships no tools.** `directTool` is the only builder it exports. `WebFetch`, `WebSearch` and `Bash` are names from Claude Code that the agent loader tolerates; a project provides them as routes. [Package Boundaries section 6](./package-boundaries.md#6-ai-and-the-mcp-client-routecraftai) has the reasoning. A pull request that adds a built-in tool is reviewed against that section, not this one.

## 2. The `FnOptions` contract

```ts
agentPlugin({
  functions: {
    convertCurrency: fn({
      description:
        "Convert an amount between two currencies at today's reference rate. Returns the converted amount and the rate used.",
      input: z.object({
        amount: z.number().positive(),
        from: z.string().length(3).describe("ISO 4217 code, for example EUR"),
        to: z.string().length(3).describe("ISO 4217 code"),
      }),
      handler: ({ amount, from, to }) => convert(amount, from, to),
      tags: ["read-only", "idempotent"],
    }),
  },
});
```

| Field | What it is for | Rules |
|---|---|---|
| `description` | The model's only basis for picking the tool | Say what it does, what it returns and when to use it. It is prompt text: no implementation notes |
| `input` | The boundary with an untrusted caller, the model | A Standard Schema, validated before guard and handler. Constrain it (enums, lengths, ranges) and describe fields whose format is not obvious. A rejected call goes back to the model to correct |
| `handler` | The work | Receives the schema's output type. Honour `ctx.abortSignal` in anything that takes time, and log through `ctx.logger`, never the input or the output |
| `tags` | Facts for selection and policy | Section 4 |

Wrap an entry in `fn()` whenever its handler reads the input. The `functions` record holds unrelated shapes and erases each handler's input type, so a bare literal's handler is not checked against its schema.

`FnHandlerContext` withholds the `CraftContext` on purpose: context stores can hold credentials, and a handler acts on input a model wrote. A handler that needs the context is a route. Do not widen the interface to avoid writing one.

**What a handler returns and throws reaches the model.** Return the smallest value that answers the question. A thrown error's message is fed back as a tool error, so it names what the model can change and carries no secret, stack or internal host.

## 3. Naming

- A fn's id is its name on the wire, unchanged. It matches `/^[A-Za-z0-9_-]{1,64}$/`, checked when the plugin registers.
- A route reached by reference is `direct__<routeId>`, a remote tool `mcp__<server>__<tool>`. `__` is the only structural separator, so do not use it inside a fn id.
- A route id outside the charset, such as `memory:get`, is registered under an alias: `memoryGet: directTool("memory:get")`.
- **PascalCase marks a name that is a convention rather than your own.** The names agent files share across tools are PascalCase (`WebFetch`, `WebSearch`, `Bash`), and the reference grammar is too (`Direct(...)`, `MCP(...)`). A fn that stands in for one of them takes the exact name, so an agent file written elsewhere works unchanged. So does a stand-in for a well-known primitive in our own examples, such as `CurrentTime`. A project's own tools are camelCase verbs (`fetchOrder`, `sendSlack`).

## 4. Tags

Tags describe a tool; they do not enforce anything. `KnownTag` holds the four the framework knows, which match the MCP annotation hints:

| Tag | Claim |
|---|---|
| `read-only` | Changes nothing outside the process |
| `destructive` | Can delete or overwrite something |
| `idempotent` | Calling it twice with the same input has the effect of calling it once |
| `open-world` | Reaches systems outside the ones the project controls |

Any other string is a project's own tag. They are read by the builder form of `tools()`, by a `toolPolicy` predicate and, on a route served by `mcp()`, as the annotation hints every MCP client sees. Leave a tag off when it is not certainly true, because all three treat a tag as a fact: an agent restricted to `read-only` tools gets whatever is labelled that way, and a client may skip its confirmation.

A route's `.tag()` values pass through `directTool` unchanged.

## 5. Guards

A guard is `(input, ctx) => void | Promise<void>` on one binding: `{ name: "sendSlack", guard }`. It runs after validation and before the handler; throwing refuses the call and the model reads the message.

- **Repeated references compose.** When one agent's list names the same tool twice, the first entry's handler and description stay and the guards run in order. All must pass, so a second reference can only narrow the grant, never drop a guard an earlier line set.
- **On a whole MCP server** (`{ name: "MCP(github)", guard }`), the guard is attached to every tool the reference expands to.
- **On a remote MCP tool the input is not validated locally**, because the remote validates at its own door. Check the structure before dereferencing.
- **A guard decides from `ctx.principal`**, never from an identity in the input: the model wrote the input.
- A guard is one agent's rule. A rule that must hold for every caller is `.authorize()` on the route.

## 6. Testing

- Unit-test a fn with `testFn(spec, input)` from `@routecraft/testing`: a good input, an input the schema refuses (`RC5002`), and each error the handler throws on purpose.
- Call a guard directly, once per outcome. The composition above is the framework's and is already tested.
- Test a route tool as a route, with `testContext()`. That an agent can also call it needs no test of its own.
- Whether a model picks the right tool is an evaluation, not a unit test. Do not assert on it in CI against a live model.

## Checklist

- [ ] It cannot be a route, or it is one
- [ ] `description` says what it returns and when to use it
- [ ] `input` constrains what the handler relies on
- [ ] The handler honours `ctx.abortSignal`, and its errors are fit for the model to read
- [ ] Every tag is certainly true
- [ ] Permission checks that must always hold are on the route
- [ ] Tests cover a refused input and each deliberate error

## References

- Types: `packages/ai/src/fn/types.ts`
- Selection and guard composition: `packages/ai/src/agent/tools/selection.ts`
- Tool name rule: `packages/ai/src/tool-name.ts`
- Public reference: `apps/routecraft.dev/app/content/docs/reference/plugins/agentplugin/index.mdx`
- [Security](./security.md) for identity in agents and the MCP boundary
