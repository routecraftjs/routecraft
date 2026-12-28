---
"@routecraft/routecraft": minor
"@routecraft/cli": patch
---

The ids Routecraft makes for exchanges and journeys go up with time (UUID version 7), so telemetry adds them at the end of its indexes. They stay UUIDs, but tell when they were made: show the end of an id, not its start, to tell two runs apart. The terminal interface does so now.
