---
"@routecraft/routecraft": minor
"@routecraft/ai": patch
"@routecraft/cli": patch
---

A route's own route-scope `.throttle()` in reject mode is now the caller's fault on every door: the `http()` source and the ops dispatch answer `429` with `Retry-After` instead of `500`, an MCP tool call says it was rate limited and when to retry, and `callerRefusalOf` returns `{ kind: "rate_limited", retryAfterMs }`. A step-scope throttle and an adapter's `RC5013` for an upstream limit stay the route's failure.

The caller's address is on the exchange as `routecraft.peer.address`, read with `peerAddressOf(exchange)`, and `key: byPeerAddress` partitions a throttle per address. A server's new `trustedProxies` option says how many reverse proxies stand in front, so `X-Forwarded-For` is read only past them.

Breaking: a client of an `http()` route or the ops dispatch that a route-scope reject-mode throttle refuses now gets `429` with `Retry-After` where it got `500`; a client that retried on 500 retries on 429 instead. `routecraft.peer.address` is engine-owned, so `.header()` refuses it with `RC5003` and a mutate hook writing it fails with `RC1115`.
