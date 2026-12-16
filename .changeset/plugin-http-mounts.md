---
"@routecraft/routecraft": minor
---

A plugin contributes its own http mount with `c.require(HTTP).contribute({ name, path, ... })` in `bind`, and serves `http({ mount })` routes on it with the full route chain (throttle, authorize, telemetry). A contributed mount can identify callers without walling them (`identify: "optional"`), and advertise its own `scopesSupported`. A path no route on the mount serves answers 404; a route with a `*rest` segment serves every path under it. A name or server path already taken fails the boot with `RC5003`, and so does a contribution after the context started. `http: { mounts: {} }` is now accepted, for an application whose every mount comes from plugins.

Breaking: the `HTTP` port is `routecraft.http@2`, adding `contribute`; an application mount named `ops` fails the boot with `RC5003` beside the ops plugin, which contributes that name; and a custom `HttpMountContext` must carry `peerAddress`.
