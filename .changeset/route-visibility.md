---
"@routecraft/routecraft": minor
"@routecraft/ai": minor
---

**Breaking:** `.visibility("public" | "hidden" | "internal")` says who may find a route, on any source, and replaces `direct({ internal: true })`, which is removed and now throws `RC5003` when passed. `registerInternalEndpoint` and `isInternalEndpoint` are removed with it: an internal route registers no capability, `registerCapability` refuses an internal one with `RC5003`, and an internal route reserves its endpoint so no capability can be registered on it in either order. The `DIRECT` port is `routecraft.direct@3` (`isInternal` removed). A public route is listed by the ops route listing, OpenAPI and the agent catalogue; a hidden one is left out of them while ops dispatch by id and `directTool` still reach it; an internal one is hidden and closed to both. A route the application registers defaults to public and a route a plugin registers to hidden, and the kernel stamps `registeredBy` on every route. An internal route is no longer listed by `GET /ops/routes`.

A plugin route whose id an application route also declares yields to the application route with a warning instead of failing the boot with `RC1002` (after start the clash is still `RC1002`), and on an MCP server a proxied tool of the same name takes a plugin route's place. `route:exchange:started` carries the route's `visibility` and `registeredBy`, and a capability carries its `visibility`. ACP turn routes are declared internal.
