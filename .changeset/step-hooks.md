---
"@routecraft/routecraft": minor
---

Plugins can hook every step of a route (#1072).

- **New `step` slot.** A hook declares `when: "before" | "after"` and runs around every step the route's author wrote, branches included. `before` sees the exchange about to enter the step: a `validate` refusal (`RC5068`) means the step never runs. `after` sees what the step produced: a refusal keeps it from the rest of the route. `info.step` names the step (`operation`, `label`, `adapterId`, and `args`, the arguments the adapter's factory recorded). Adapters do not change.
- **Park in front of a step.** A `before` `validate` hook declaring `mayDefer` (and optionally `input`) parks the exchange with `info.defer(request)`. The resume re-runs the step and the hook that parked decides it, with `info.resumed.input`. Parking hooks ahead of it are not asked again, so a chain of approvals finishes, and a resume whose parking hook no longer applies to the route or its source is refused with `RC5048`.
- **`exit` takes `validate`.** A plugin can refuse a reply before the caller receives it. It runs after the route's `.output()` schema, over the reply the caller would receive.
- `hasDeferringHook()` also reports a step hook that may park.
- `routes.hooksOf(id)` names `when` for a step hook and lists `before` hooks ahead of `after` hooks, in the order they run.
