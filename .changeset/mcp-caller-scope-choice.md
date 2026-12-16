---
"@routecraft/ai": minor
---

**A person picks which rights a vendor connection gets (#1007).** A `connect({ scopes })` entry can now be `{ scope, label?, optional? }` besides a plain string. A plain scope is always asked for; an `optional` one is switched on or off by each person on the sign-in plugin's confirm screen, which reads the choices, labels and which ones the current connection holds from `McpConnectView.scopes` and passes the chosen set to `McpConnectionSource.begin(person, ticket, { scopes })`. The vendor is asked for exactly that set, a refresh never asks for more, and `McpConnectionRow.scopes` lists what the vendor granted. A tool call the vendor refuses with `403 insufficient_scope` fails with the new `AI2006` and a link to the confirm screen with the missing scopes switched on; the current connection keeps working until the new sign-in is stored. Clients with only plain scopes behave as before. Optional scopes need a per-caller `owner`.
