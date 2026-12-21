---
"@routecraft/routecraft": minor
---

Plugins can add wrapper and route-scope builder methods (#1073).

- **`wrappers`.** Each entry becomes a method that wraps the next step, like `.retry()`. Build it with the new `wrapper(run, { kind, version, options })`; it is a `WrapperStep`, so stacking order, `RC5003` and the continuation digest work as for the core wrappers.
- **`routeOptions`.** Each entry becomes a method before `.from()` that stores a value on the route, under `RouteDefinition.pluginOptions[pluginId][name]`, one value per call. The plugin reads it through `c.routes.get(id)`.
- **`stepOptions`.** Each entry becomes a method after `.from()` that attaches a value to the next step; the plugin's `step` hooks read it as `info.step.options[pluginId][name]`, so a step-scope check can refuse or park. The values enter the continuation digest.
- A wrapper or step option left with no step after it inside a branch is now `RC2001`, as it already was at the end of a route.
- A name in `routeOptions` and in `wrappers` or `stepOptions` is one method whose position picks the mode. Name collisions are `RC1116`; a route using an uninstalled plugin's wrapper, route option or step option is `RC1111`.
- **`uses: true` on a hook** applies it only to routes that call one of its plugin's methods.
- `PreFromBuilder` and `PreFromTypedBuilder` are now type aliases that add the installed plugins' route options; the interfaces are `PreFromSurface` and `PreFromTypedSurface`.
