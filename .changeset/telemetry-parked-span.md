---
"@routecraft/routecraft": patch
---

An OpenTelemetry exchange span now ends when its run parks, with `routecraft.deferral.id` on it. It used to stay open until the application stopped, and a resume in the same process lost it. A deferral that expires or is denied gets a `deferral:expired` or `deferral:denied` span carrying `routecraft.deferral.outcome` and the denial's reason in `routecraft.deferral.reason`. A run that is resumed and finishes before its park is announced is stored as finished, not as parked.
