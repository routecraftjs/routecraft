---
"@routecraft/routecraft": minor
---

Plugins can add wrapper and route-scope builder methods (#1073).

- **`wrappers`.** Each entry becomes a method that wraps the next step, like `.retry()`. Build it with the new `wrapper(run, { kind, version, options })`; it is a `WrapperStep`, so stacking order, `RC5003` and the continuation digest work as for the core wrappers.
- **`routeOptions`.** Each entry becomes a method before `.from()` that stores a value on the route, under `RouteDefinition.pluginOptions[pluginId][name]`, one value per call. The plugin reads it through `c.routes.get(id)`.
- A name in both is one dual-mode method whose position picks the mode. Name collisions are `RC1116`; a route using an uninstalled plugin's wrapper or route option is `RC1111`.
- **`uses: true` on a hook** applies it only to routes that call one of its plugin's methods.
- `PreFromBuilder` and `PreFromTypedBuilder` are now type aliases that add the installed plugins' route options; the interfaces are `PreFromSurface` and `PreFromTypedSurface`.
