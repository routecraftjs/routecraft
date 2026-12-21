---
"@routecraft/routecraft": minor
---

`.tag()` after `.from()` tags the exchange from that point on (#1074).

- **Two meanings by position, like `.cache()`.** Before `.from()`, or right after `.id()`, `.tag()` tags the route as before. After `.from()` it adds tags to the exchange for every step after it.
- **Exchange tags only accumulate.** They live in the engine-owned header `routecraft.tags`, which `.header()` cannot set (`RC5003`). A step that returns headers without them gets them back. They survive a park and resume, split children and multicast paths inherit them, `.aggregate()` joins the tags of the children it combines, and a `direct()` callee or `forward()` target inherits them.
- **Reading them.** `exchangeTagsOf(exchange)` returns them, and plugin hooks in every slot receive them as `info.exchangeTags` (empty when none) next to the route's `info.tags`.
- **Breaking.** A `.tag(x)` written after a route's steps and before the next `.id()` used to tag the next route. It now tags the exchange of the route it sits in. Move it after the `.id()`: `.id("b").tag(x)` still tags route `b`.
