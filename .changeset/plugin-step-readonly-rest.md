---
"@routecraft/routecraft": patch
---

A plugin step whose factory takes a readonly rest parameter, such as `(...needs: readonly string[])`, is a method on the project's builder again. It silently vanished from the builder's type, because the step's parameters were inferred as a mutable array; a callback argument with a readonly rest parameter now sees the route's body and facets as the mutable form does.
