---
"@routecraft/routecraft": patch
"@routecraft/ai": patch
"@routecraft/cli": patch
"@routecraft/testing": patch
---

Setting the system clock no longer disturbs event durations or the pacing inside a process. The durations on events come from a monotonic timer, and so do the waits: `timer()` with `fixedRate` keeps ticking after the clock is set back, `.throttle()`, `.sample()` and `.circuitBreaker()` keep their windows, and the MCP client keeps its refresh and idle times. A test that moves only `Date` therefore no longer skips such a window. Expiries and retention stay on the system clock.

Two reports are corrected. A failed or refused `.split()` item reports its own duration, not that of the whole run. A failure in an `exit` hook or in `.output()` is reported on the exchange the run started with, also after a `.split()` without `.aggregate()`, and says how long the run took instead of 0.
