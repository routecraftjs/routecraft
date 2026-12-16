---
"@routecraft/routecraft": minor
"@routecraft/cli": minor
---

The ops plugin's `GET /health` and `GET /health/ready` answer in the Spring Actuator shape, `{ view, status, context, indicators }`, with no `routes`: every route still counts toward `status` on `/health` (readiness counts only instance-domain components, so a failed route alone does not take `/health/ready` down), and per-route state moves to the new `GET /health/routes` (`RouteHealthReport`, always 200). On a server that carries ops, `GET /ready` answers the readiness body, the http plugin's built-in `/ready` stands down, and an application `GET` or `HEAD` route at `/ready` there fails the boot with `RC5003`. `craft ops health --routes` reads the route view, and `OpsHttpClient` gains `routesHealth()`.

Breaking: anything parsing `routes` from `/health` or `/health/ready` reads `/health/routes` instead; an application `GET` or `HEAD` route at `/ready` beside ops is refused, and `http.builtins.ready` is ignored on that server. A custom `HealthLedger` implements `routeComponents()`.
