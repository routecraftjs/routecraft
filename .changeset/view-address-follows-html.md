---
"@routecraft/ai": minor
---

A view's `ui://` URI now ends in a version of its content: `ui://<server name>/<tool name>?v=<12 hex digits>`, made from the HTML, `csp` and `prefersBorder`. Hosts cache a view by its URI, so a changed view used to keep showing its old HTML until the host dropped its copy; now `tools/list` and `resources/list` name a new URI and the host loads it. A proxied tool's view gets its version from the URI the vendor lists.

An `html` loader now also runs on every listing, at most one run at a time. A listing waits up to a second for it, and lists the view under the last known URI when it fails or takes longer. `resources/read` ignores the version: an earlier URI, and the URI without one, answer the current HTML.

A client that pins tool definitions sees a changed definition when the view changes, since the URI is part of what it pins.
