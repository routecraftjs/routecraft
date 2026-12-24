---
"@routecraft/routecraft": minor
---

**Breaking: mail is verified through servers you name.** `mail()` takes `trusted: { servers, forwarders }`: the name your receiving server writes `Authentication-Results` under, and the ARC signing domains believed about the original sender. With `verify: "headers"`, the default, no message is `verified` until `servers` is set: its reason is then `*-no-trusted-server`, and the source logs it at start. Without `forwarders` a forwarded message is `verified` only when its sender is its `From:` address and passes DMARC on arrival. A Google Workspace mailbox that receives Google Groups mail sets `trusted: { servers: ["mx.google.com"], forwarders: ["google.com"] }`; `verify: "strict"` needs `forwarders` only.

With `servers` set, results written under any other name are ignored for direct mail too. `dmarc=pass` counts for the domain it reports in `header.from` and its subdomains, not when it reports none, and only for a message with one `From:` address, and forwarded mail that fails DMARC is `failed` unless a trusted forwarder vouches for it.

`authentication.arc` with `verify: "headers"` is what the receiving server reported, or `fail` when the newest seal reports a broken chain. `parseAuthResults()` also returns `server` and `arc`, and `analyzeHeaders()` takes the trusted servers as a second argument. The type is exported as `MailTrusted`.

Address headers are read as RFC 5322 writes them, in one pass: a value folded over several lines gives the address alone, and an address inside a quoted name or a comment is not taken for the sender.
