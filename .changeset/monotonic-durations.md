---
"@routecraft/routecraft": minor
"@routecraft/ai": minor
"@routecraft/cli": patch
---

Setting the system clock no longer disturbs a running application. The durations on events come from a monotonic timer, and so do the waits inside a process: `timer()` with `fixedRate` keeps ticking after the clock is set back, `.throttle()`, `.sample()` and `.circuitBreaker()` keep their windows, and the MCP client keeps its refresh and idle times. A run that fails in an `exit` hook reports how long it took instead of 0.
