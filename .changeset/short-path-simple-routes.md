---
"@routecraft/routecraft": minor
---

A simple route does less work per request. Copying headers, building loggers, parsing a plain URL and describing events nobody listens for are now done only when something needs the result, and a path without parameters is found by lookup after its first request. What a route sees is unchanged, except that a step which returns only a new body now shares the frozen headers object of the exchange before it.
