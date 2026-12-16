---
"@routecraft/routecraft": patch
---

Route matching splits the request path once per request instead of once per route, at the server and again in the HTTP plugin. The saving grows with the number of routes: about 18 percent less CPU per request in our k6 runs with 23 routes, a few microseconds with three. Answers are unchanged.
