---
"@routecraft/ai": minor
---

Model use can be read per client application. `routecraft.model.client.calls`, `routecraft.model.client.tokens.input`, `.output`, `.cache_read`, `.cache_write` and `routecraft.model.client.cost` count the same requests as `routecraft.model.*`, labelled by `client` (the caller's `clientId`) and `model`, and `currency` on the cost. A request without a client is not counted there. They have a series limit of their own, so an application with many clients does not change the existing numbers.
