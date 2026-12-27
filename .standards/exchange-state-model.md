# Exchange State Model

Where state of kind X lives on an `Exchange<T>`, and why.

## The model

Two layers per exchange.

| Layer | What it holds | Examples | Persistence |
|---|---|---|---|
| **State (stored fields)** | `body: T`, `headers: ExchangeHeaders` | the payload, every piece of metadata about the exchange (id, route, correlation, split hierarchy, source-emitted facts, cross-cutting concerns like principal/span/tenant) | serialized verbatim; rehydrated verbatim |
| **Derivations (getters on `DefaultExchange`, and plugin facets)** | `id`, `logger`, and `ex.<namespace>` for each installed plugin that declares a facet (`ex.auth`, `ex.deferral`) | `get id()` reads `headers["routecraft.id"]`; `get logger()` builds a child logger from the framework's base logger and the exchange's id; a facet is the plugin's `facet(exchange)` run on every read: `ex.auth.principal` reads `headers["routecraft.auth.principal"]`, and `ex.deferral` reads the `routecraft.deferral.*` keys and returns the affordance, where reading `.token` mints a resume token from the signer `CONTINUATIONS` provides. Library code that holds a plain `Exchange` reads the same through `principalOf(ex)` and `deferralOf(ex)` | not serialized; reconstructed by instantiating `DefaultExchange` around the rehydrated state |

Application-wide singletons are orthogonal to the exchange and outlive it. What a plugin offers other plugins or adapters is a port (`context.require(PORT)`); an adapter's own per-context state (clients, schedulers) lives in `context.store`.

## The rules

> **State (must persist):** `body` is the operand the route is processing. `headers` is everything the framework needs to know about the exchange (metadata).
>
> **Derivations (must NOT be stored, must be reconstructible):** anything that's a view over state (id, principal lookup, future span lookup) or depends on runtime services (logger). Exposed as getters so call sites read like properties.
>
> **Singletons (out-of-band):** application-wide things a plugin offers go behind a port; an adapter's own state goes in `context.store`.

A contributor adding new state asks:

1. Is it the payload the route is operating on? --> `body`.
2. Does the same instance need to outlive the exchange and be shared across routes? --> a port, when a plugin offers it to others; `context.store` (typed via `StoreRegistry`) when it is one adapter's own state.
3. Anything else per-exchange that must survive the exchange? --> `headers` (typed via `RoutecraftHeaders` declaration merging).
4. Want ergonomic dotted access (`ex.foo`)? --> for a core concern, a getter on `DefaultExchange` that reads from `headers`; for a plugin's concern, a declared `facet`, which the kernel installs as `ex.<namespace>` and checks for collisions (`RC1114`). Library code reads the same through an exported helper (`principalOf(ex)`, `deferralOf(ex)`).

That's it. No primitive/structured split. No second per-exchange bag. No stored-field "special cases" for cross-cutting concerns. One Principal --> one header key + one getter. One Span (future) --> one header key (and external helper if warranted).

## Engine-owned headers at a route boundary

`DefaultRoute.buildExchange` is the single route-ingress constructor: every source-driven ingress and every `forward()` funnels through it, and a `direct()` destination hands its target the caller's headers. It decides what an inherited header bag keeps; the one other place that shapes the bag is the `direct()` source's `withCause`, which, for a caller that is a live exchange, sets `routecraft.causation_id` to the caller and drops `routecraft.trace.parent` before ingress.

Everything is inherited by reference, including the principal (see `.standards/security.md` § 3), except the engine-owned keys declared in `engine-headers.ts`:

| Key | At ingress | Why |
|---|---|---|
| `routecraft.id` | minted fresh | Ingress is always a new exchange. Inheriting the caller's id collides in every store keyed by it: telemetry spans (`${exchangeId}:${contextId}`), the `exchanges` / `exchange_snapshots` tables, and deferral ids (`${exchangeId}~${sequence}`). |
| `routecraft.correlation_id` | preserved, else minted; a supplied value that is not a well-formed id (1 to 128 of `[A-Za-z0-9._~:-]`) is refused with `RC5003` | This, not the exchange id, is what links a hop into one logical request. Engine-owned for writes: `.header()` and mutate hooks are refused, and `.correlate()` re-stamps it together with the logger, the lineage index and a `route:exchange:correlated` event. |
| `routecraft.causation_id` | preserved, else absent; validated like the correlation id | The id of the exchange that caused this one. Every hand-off that passes another exchange's headers sets it to that exchange's id before ingress (the `direct()` source does it for a live caller, `forward()` sends the caller itself), so an inherited value is always the caller, never the caller's cause. Absent marks a chain root. |
| `routecraft.trace.parent` | kept as supplied, except from a live exchange through `direct()` | A remote `traceparent` a door adopted. It belongs to the exchange the door built: a callee's parent span is its caller's, so the `direct()` source drops it for a live caller, and only a route's ingress offers it to the lineage index (and from there to `route:exchange:started` as `remoteParent`), so a continuation is a root of its own trace. Its presence also tells the lineage index the cause was adopted, so the cause is never walked as an in-process parent. |
| `routecraft.journey.joined` | inherited | The exchange joined its journey rather than being called into it (`"door"`, `"correlate"`, `"event"`). Read by `isJoinedJourney`, which a reader resolving a person by correlation id must check (`.standards/security.md` § 3b). |
| `routecraft.source` | stamped with the admitting source's `adapterId`, or `inline`, over any supplied value | Which door the exchange came through, read by `sourceOf()` and a hook's `sources` selector. Stamped in `Subscription.emit`, so an adapter cannot claim another's id and a hop through `direct()` is a new admission; a revived exchange never passes `emit` and keeps its first value. A selector, never authentication. |
| `routecraft.route`, `routecraft.operation` | stamped for the receiving route | They describe where the exchange is now, not where it came from. |
| `routecraft.tags` | inherited | Exchange tags classify the data the exchange carries, not the route that set them, and that data is what a `direct()` callee or `forward()` target receives. Dropping them would let a hop shed a classification; a callee adds its own on top and cannot remove one. Like `routecraft.source`, a selector for classification, never authentication. |
| `routecraft.split_hierarchy` | dropped | A split group only joins within the executor run that created it, so an inherited hierarchy is unjoinable. Worse, `.aggregate()` resolves the trailing group id against the context-wide split-parent store, so it would claim the caller's parent exchange and delete that entry on completion. |

Adding an engine-owned header means deciding its route-boundary behaviour here as well as registering it in `engine-headers.ts`. The default for anything else is inheritance: the framework has one bag, and it does not distinguish user headers from adapter headers (see "Why one bag named `headers`").

## Halt / continue contract

Persisting an exchange = serializing `{ body, headers }`. Resuming an exchange = `new DefaultExchange(context, { body, headers })` on the resuming process, where `context` is a fresh `CraftContext`.

Durable defer and resume is the first live consumer of this contract: `.defer()` persists exactly these two slots, and `.resume()` rebuilds a `DefaultExchange` around them on whichever process holds the answer. The deferral's own state follows the same rule rather than earning a bag of its own: the deferral counter, the validated result, and the resume receipt are `routecraft.deferral.*` headers, and `ex.deferral` is the derivation over them.

The getters and facets (`id`, `logger`, `ex.auth`, `ex.deferral`) work immediately because they derive lazily. The `EXCHANGE_INTERNALS` WeakMap (route binding, parse hook, validation hook, split child timer, dropped flag, resume step state) is NOT serialized -- it's runtime context, rehydrated by re-attaching the route via `headers["routecraft.route"]` on the new context.

One documented exception to "the serialized exchange is the complete continuation": a step that declares `DEFERS` with `"this-step"` revival (the agent step is the shipped case) IS closure state mid-execution -- a messages thread and an outstanding tool-call id that live nowhere on the exchange. That state rides the deferral record's opaque `stepState` slot, not `body` or `headers`: it is step-owned, not exchange state, and it must never be re-serialized into a second deferral. On revival it is handed back as `ctx.defer.revived.stepState`: the step reads without consuming, and the executor clears the slot when the step settles with any committed outcome (success, drop, or a fresh deferral, which mints its own new `stepState`). A thrown attempt leaves it in place, and the route-scope retry segment re-seeds it per attempt, so a retried resume still re-enters with the deferred thread while a later deferring step in the same continuation starts clean.

The serialization surface is exactly two slots (`body`, `headers`), by construction. A future halt/continue PR does not need to enumerate which fields to serialize; the model dictates it.

"Verbatim" admits two kinds of value JSON cannot carry, each through a tagged envelope the serializer owns (`kernel/continuation/serialize.ts`): a `Date`, and raw bytes as a `Buffer` or a plain `Uint8Array`, revived as the constructor that went in. Everything else that is not plain JSON data is refused at the defer with `RC5042`, never downgraded; the only silent drops are the JSON ones, an `undefined` property and a string-keyed property hung on a byte array. The same rule covers the free-form slots `meta` and `stepState`, which cross the store through the same encoder. A terminal continuation body is the one slot that is not refused: the run has already happened when it is encoded, so a value the encoder refuses drops the whole body from the acknowledgment and the cached result, with one warning at the resume boundary, rather than failing a run whose effects stand.

## Three exchange forms (by design)

The codebase distinguishes three views of an exchange. They are intentionally separate.

1. **External `Exchange<T>` type** (`packages/routecraft/src/exchange.ts`) -- the public API surface. Type-level only, no implementation. What user code (route steps, plugin authors) sees. Stable.
2. **Internal `DefaultExchange<T>` class** (`packages/routecraft/src/exchange.ts`) -- the implementation. Stored fields are `body` and `headers`. Getters expose `id`/`logger` and the installed plugins' facets. Internal-only state (route binding, parse hook, dropped flag, split child timer) lives in the `EXCHANGE_INTERNALS` WeakMap, hidden from the external type by design.
3. **Logger projection via `childBindings(ex)`** (`packages/routecraft/src/logger.ts`) -- a flat record (`{ contextId, route, correlationId, causationId?, exchangeId, auth.subject, auth.issuer }`) built for log bindings. Different shape from the exchange itself; a deliberately denormalized view for log output.

Halt/continue serializes only the implementation class's stored fields. The log projection is rebuilt on demand on the resuming process.

## Worked examples

### Adding a tracing plugin

Where does the active span go?

```ts
// In the tracing plugin package
declare module "@routecraft/routecraft" {
  interface RoutecraftHeaders {
    "routecraft.tracing.span"?: TraceSpan;
  }
}

// Setting:
const next = { ...ex, headers: { ...ex.headers, "routecraft.tracing.span": span } };

// Reading (via an external helper exported from the plugin):
export function getSpan(ex: Exchange): TraceSpan | undefined {
  return ex.headers["routecraft.tracing.span"];
}
```

To make it readable as `ex.tracing.span` in route callables, the plugin declares a facet: `facet: (ex) => ({ span: getSpan(ex) })`. The kernel defines the getter, named by the plugin's namespace, and computes it on every read, so the facet is a derivation and never stored; a facet named after a field every exchange has is `RC1114`. The helper stays exported for library code that holds a plain `Exchange`.

### Adding a tenancy plugin

Same pattern.

```ts
declare module "@routecraft/routecraft" {
  interface RoutecraftHeaders {
    "routecraft.tenancy.tenant"?: TenantContext;
  }
}

export function getTenant(ex: Exchange): TenantContext | undefined {
  return ex.headers["routecraft.tenancy.tenant"];
}
```

### Building an HTTP source adapter

Where do inbound HTTP headers go? Translate at the adapter boundary into namespaced exchange-header keys.

```ts
const exchangeHeaders = {
  "http.request.method": req.method,
  "http.request.url": req.url,
  ...Object.fromEntries(
    Object.entries(req.headers).map(([k, v]) => [`http.request.${k}`, v]),
  ),
};
```

Don't introduce a "wire-mapped header bag" parallel to `headers`. The framework has one bag.

### Building an HTTP destination adapter

Outbound headers come from the adapter's own config (e.g. `http({ headers: { authorization: "..." } })`), not from `ex.headers`. The exchange's headers are in-process metadata, not a transport envelope. (Same as today; this didn't change with the model.)

## Adapter convention: payload on `body`, envelope on `headers`

When a source adapter ingests a protocol message that has both a payload *and* an envelope of metadata around it (HTTP request, mail, gRPC call, AMQP message, MQTT topic + payload), the standard split is:

- **`body`** = the payload (what the route's transforms operate on).
- **`headers`** = everything else under the adapter's namespace (`routecraft.<adapter>.*`).

This is the rule that makes `.transform(parseInvoice)`, `.filter(predicate)`, and pipeline composition feel natural across adapters: the same operator works whether the payload arrived over HTTP, mail, or a queue, because `body` always means the operand.

### Promote the parsed envelope, map the remainder

Within the `headers` bag, a source decides where each piece of envelope goes by *what kind of thing it is*, not by whether it happens to be a wire header:

- **Promote to its own typed key** (`routecraft.<adapter>.<field>`) the protocol's pre-parsed, privileged envelope: the small, known, structured set the protocol hands you already parsed. A promoted key's value may be a scalar, a map, or a structured object:

  | Value shape | Examples |
  | --- | --- |
  | scalar | `http.method`, `http.path`, `mail.subject`, `mail.uid`, `http.response.status` |
  | map (a collection parsed out of one transport slot) | `http.params`, `http.query`, `http.cookies` |
  | structured object / array (a derived concept) | `mail.sender`, `http.response.cookies` |

- **Map the remainder.** The open-ended, homogeneous, stringly-typed wire headers the adapter just passes through go into one map under a single `routecraft.<adapter>.rawHeaders` key. There is no privileged subset and the names are arbitrary, so a map is the right structure: you cannot type N arbitrary keys (you would fall back to an index signature, which is a map with worse ergonomics), and you want `Object.entries` over the whole set.

The litmus for promotion is "did the protocol already parse this into a privileged, typed thing?" HTTP's parsed envelope is the request line (`method`, `path`, `query`, `params`); mail's is the IMAP `ENVELOPE` (`from`, `to`, `subject`, `date`, ...). That those happen to be wire headers in mail and not in HTTP is incidental to the protocols, not a difference in the rule.

A field can legitimately appear in both a promoted key and the raw map (mail `subject` is at `routecraft.mail.subject` and, when raw capture is on, also in `rawHeaders["subject"]`). That is the raw-plus-parsed-view pattern, the same way `routecraft.http.url` contains the query string that `routecraft.http.query` also exposes parsed. Raw form for completeness, parsed view for ergonomics.

**Capture the raw map by default, but size it per protocol.** HTTP request header sets are small and already in memory, so `routecraft.http.rawHeaders` is always populated. A full MIME header block (every `Received` / DKIM / ARC line) is large and per-message, so mail's `routecraft.mail.rawHeaders` is opt-in via `includeHeaders`. That is a payload-size default, not a model difference.

The HTTP source applies this directly:

```ts
// Promoted parsed envelope:
ex.headers["routecraft.http.method"]              // scalar
ex.headers["routecraft.http.params"]              // map
ex.headers["routecraft.http.query"]               // map
// Open-ended pass-through remainder:
ex.headers["routecraft.http.rawHeaders"]          // map, lower-cased

// Response hints, read by the dispatcher when building the Response:
ex.headers["routecraft.http.response.status"]
ex.headers["routecraft.http.response.contentType"]
ex.headers["routecraft.http.response.headers"]
```

Request metadata and response hints mirror each other deliberately -- both are envelope around the same `body` payload.

### What stays on `body`

Content the route is meant to transform stays on `body` even when it could plausibly be called "metadata":

- HTTP request body bytes / parsed value -> `body`.
- HTTP multipart `File` attachments -> `body` (Web `FormData`).
- Mail attachments -> `body` (when the body is the content of the message).

The rule of thumb: would a route ever `.transform(body => newBody)` it? If yes, it's payload. If it's just identification, routing identity, or signal-to-the-adapter on the way out (`Content-Type`, status code, response headers), it's envelope.

### Mail follows the convention too

The mail **source** (`.from(mail(...))`) splits each message the same way: payload (`text`, `html`, `attachments`) on `body` (a `MailBody`), envelope (`from`, `to`, `cc`, `bcc`, `subject`, `date`, `messageId`, `replyTo`, `flags`, `sender`, `rawHeaders`) plus IMAP routing identity (`uid`, `folder`) on `routecraft.mail.*` headers.

```ts
ex.body.text                              // payload
ex.headers["routecraft.mail.from"]
ex.headers["routecraft.mail.subject"]
ex.headers["routecraft.mail.uid"]         // routing identity
```

Attachments stay on `body` because they are message content (the same call the "What stays on `body`" section above makes for HTTP multipart files).

The mail enricher (`.enrich(mail(...))`) is the one place the whole `MailMessage` (envelope + payload in one object) still appears: a batch fetch returns many messages and single-valued headers cannot hold N envelopes, so each element keeps its envelope inline. That is a result collection, not a per-message exchange, so the convention does not apply.

Send receipts follow the same state rule: a destination's `send` is void, and receipt values (the SMTP `messageId`, a CardDAV `etag`/`url`) land on `routecraft.<adapter>.*` headers via the `SendContext` sink, never as a body replacement.

### Worked example: cookies

Cookies show the rule handling a value that is *both* a wire header and a structured concept, and that direction matters:

- **Inbound (`Cookie` request header).** A collection (`sid=abc; theme=dark`) encoded inside one transport slot, the same animal as the query string inside the URL. It earns a promoted *map* key, `routecraft.http.cookies: Record<string, string>`, exactly like `routecraft.http.query`. The raw form stays in `routecraft.http.rawHeaders["cookie"]`, less a session cookie its mount reads.
- **Outbound (`Set-Cookie`).** Multi-valued, attribute-bearing (`Path` / `Domain` / `Max-Age` / `HttpOnly` / `Secure` / `SameSite`), and an instruction the adapter must serialise. It is a response hint, `routecraft.http.response.cookies: CookieSpec[]`, alongside `response.status` / `response.contentType`. It needs its own structured slot precisely because the flat `response.headers` map cannot express "two cookies, each with attributes."

Neither is ever `body`: you never `.transform(body => newBody)` a cookie. The HTTP source parses inbound cookies into `routecraft.http.cookies` (names and values trimmed, values kept as sent, neither percent-decoded nor unquoted). On a mount whose auth reads a session cookie, that cookie is left out of both `routecraft.http.cookies` and `routecraft.http.rawHeaders["cookie"]` ([security.md](security.md) section 6b). `routecraft.http.response.cookies` is not built yet; it is the worked design for outbound cookies.

### Why the asymmetry across adapters is OK

Adapters that don't have an envelope don't need this split. `simple()`, `timer()`, `cron()`, `direct()`, `noop()` etc. emit `body` and the framework's own metadata (`routecraft.id`, `routecraft.route`, etc.). No adapter-specific envelope to put on headers, no rule violated.

The rule only kicks in when an adapter *does* carry envelope-around-payload.

## Non-rules (deliberately)

- **No PII enforcement at the framework type level.** PII is a logging-policy concern, not a framework-type concern. log4j doesn't ban strings to prevent PII leaks; the log statement and the aggregator filter handle that.
- **No second bag for "structured" data.** No surveyed framework splits on primitive-vs-structured; frameworks that split (Camel, Koa, Hono) split on wire-vs-app. Routecraft has no wire-mapped bag and won't grow one (wire concerns translate at adapter boundaries).
- **No ambient-context API yet.** AsyncLocalStorage breaks across queue / split / aggregate / retry boundaries; the source of truth must be on the exchange. A `currentExchange()` helper inside a single operation is a possible future ergonomic on top, not a replacement.
- **Plugins never patch `DefaultExchange`'s prototype themselves.** The facet socket is the only way on: the kernel installs `ex.<namespace>` for a declared `facet`, one namespace per plugin, refusing a name the exchange already has (`RC1114`). Ad-hoc getters would race and collide.
- **No deep-clone of structured header values in tap snapshots.** Headers are shallow-frozen (and the constructor shallow-freezes structured values like `Principal`). Mutating nested fields of any structured header value (`ex.auth.principal.claims.foo = ...`) is an anti-pattern the framework does not prevent and does not isolate against. Tap is for observation, not mutation.

## Why one bag named `headers`

A survey of Camel, Spring Integration, NestJS, Express/Koa/Hono/Fastify, gRPC, Apollo, OpenTelemetry, Temporal, and middy was the basis for this model.

- **Spring Integration is the direct precedent.** `MessageHeaders implements Map<String, Object>`. Typed by constants. Holds correlation ids, source-emitted facts, AND auth tokens. The JVM elephant for this exact problem space, and nobody confuses it with HTTP headers.
- **Wire-vs-app is the only load-bearing split** in frameworks that split, but Routecraft does NOT wire-map a bag (sources/destinations translate at adapter boundaries), so the split would buy nothing here.
- **Cross-cutting concerns work badly via ambient context** in message-passing systems because async chains break at queue / split / aggregate / retry boundaries. Source of truth must live on the exchange.

The "HTTP headers go on the wire" connotation is real but mild and addressable via docs. Spring Integration runs on this naming for over a decade without confusion.

## Implementation references

- `packages/routecraft/src/exchange.ts` -- `RoutecraftHeaders`, `HeadersKeys`, `ExchangeHeaders`, `DefaultExchange`, `DefaultExchange.rewrap`
- `packages/routecraft/src/principal.ts` -- module augmentation for `routecraft.auth.principal`
- `packages/routecraft/src/logger.ts` -- `childBindings` (the third / log-projection form)
- `packages/routecraft/test/exchange-state-model.bun.test.ts` -- end-to-end smoke test for the halt/continue contract
