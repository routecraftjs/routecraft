# @routecraft/routecraft

## 0.8.0

### Minor Changes

- [#1112](https://github.com/routecraftjs/routecraft/pull/1112) [`30bd70e`](https://github.com/routecraftjs/routecraft/commit/30bd70e680cbed662620821b01def1ef46551178) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Keep what an agent said for a few days, apart from its events. `telemetry.sqlite.captureSnapshots` also takes `{ modelText, exclude }`: `modelText: true` stores the text and reasoning a model wrote in each request, and `exclude` leaves out the payloads of chosen routes while their runs, events and log lines are still stored. `retention.eventSnapshots` is the age of what events carried, after which the event stays without it. `route:model:called` carries the text in `_snapshot.modelText`, for a subscription made with `{ snapshots: true }`. `reader.eventSnapshots()` and `GET /ops/exchanges/{id}/snapshot/events` (`ops-exchanges-snapshot-events`, scope `ops:snapshots:read` only) read stored payloads back. `captureSnapshots: true` stores what it stored before.

- [#937](https://github.com/routecraftjs/routecraft/pull/937) [`eab603c`](https://github.com/routecraftjs/routecraft/commit/eab603cd0fe2ce62ee1fa994bcd9f8847c5833fd) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `argv()` turns the command line of `craft run <file>` into one exchange. The `--field=value` arguments after the file become the body through the same parser `craft exec` uses, or JSON on stdin does when there are none (never both), the exchange carries no principal (a route with `.authorize()` fails with `RC5012` and exit code 1 unless a plugin supplies one), and the CLI prints the result with the `craft exec` renderer and exits with its codes: 0 completed or deferred, 1 failed or dropped, 2 usage or `.input()` failure, 4 refused by a validate hook or `.validate()` step. `--help` and `--format` (`pretty`, `json` or `raw`) after the file are read by the CLI and never reach the route, so a route cannot declare input fields with those names. A file can hold several `argv()` routes: `craft run <file> <route> --field=value` names the one to run, and the name is optional when there is only one. `--help` prints the chosen route's `.input()` fields, or lists the routes when there are several and none is named. The CLI stops the context after the one exchange, so a route can declare `argv()` beside `direct()` and `mcp()`; under `craft start` it is inert.

  Breaking: the `RUNNER_ARGV` store key, which nothing read, is replaced by `RUNNER_INVOCATION`. `craft run` now logs to stderr, because its stdout carries the route's result; set `LOG_STREAM=stdout` (or `CRAFT_LOG_STREAM`), which the logger now reads, to keep the old stream.

- [#975](https://github.com/routecraftjs/routecraft/pull/975) [`275e310`](https://github.com/routecraftjs/routecraft/commit/275e3101b0b0748bebb33a1b193019fd8f096538) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `auth:rejected` says why a token was refused. A bad signature, a wrong issuer and a wrong audience all arrived as `reason: "invalid_token"` with nothing to tell them apart, in the event and in the log alike, because the verifier's error was dropped before either was written. A rejection whose verifier error came from `jose` (what `jwks()` uses) now carries `code`, the library's error code such as `ERR_JWS_SIGNATURE_VERIFICATION_FAILED`, and `claim`, the name of the claim that failed (`aud`, `iss`), and the ingress logs it at `debug` with the code under `err`. The error's own message is never logged. The MCP and ACP mounts add `code` and `claim` to their own rejection log line. `reason` keeps its closed vocabulary. Both fields come from closed lists, so a custom validator's message or code never reaches an event or a log binding, and no claim value is ever emitted. `diagnoseRejection` is exported for a mount that reports rejections itself.

- [#890](https://github.com/routecraftjs/routecraft/pull/890) [`17916af`](https://github.com/routecraftjs/routecraft/commit/17916af7a25382bb6fc77f0840dcb789c02dace9) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `HeadersKeys.CACHE_DISCRIMINATOR` (`routecraft.cache.discriminator`) is folded into the default cache key beside the body when a source sets it, for a source that delivers several operations into one route. The default key changes shape for every route, so each default-key entry misses once after the upgrade. `standardSchemaFromJsonSchema`, a pass-through Standard Schema over a JSON Schema rendered elsewhere (a proxied MCP tool's), is exported.

- [#890](https://github.com/routecraftjs/routecraft/pull/890) [`17916af`](https://github.com/routecraftjs/routecraft/commit/17916af7a25382bb6fc77f0840dcb789c02dace9) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `.cache({ when })`: a per-exchange condition beside `key`.

  `when` runs before the key is derived, at route scope and at step scope alike. When it returns `false` the exchange skips both the read and the write, emits `route:cache:bypassed` in place of a hit or a miss, and runs as if no cache were declared. It is for the cases a key cannot express: an operation that is only sometimes safe to cache (a lookup, but not with `force: true`; the read-only tools of a proxied remote server, but not the writing ones under the same route), or a caller who must always see a fresh answer. `when` decides synchronously, from what the exchange already carries; the header a source sets as `HeadersKeys.CACHE_DISCRIMINATOR` (`routecraft.cache.discriminator`) is folded into the default key for a source that delivers several operations into one route. A `when` that throws, or returns a promise, fails the exchange with the new `RC5069` and reports `phase: "when"` on `route:cache:failed`; a `RoutecraftError` it throws on purpose keeps its own code, as one a `key` throws does.

- [#902](https://github.com/routecraftjs/routecraft/pull/902) [`1f0b13a`](https://github.com/routecraftjs/routecraft/commit/1f0b13a21cb4e6593c05de9a20cf82676c86057d) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Every exchange records the exchange that caused it, and a journey crosses the framework's doors as W3C trace context.

  **Breaking for route authors:** `.header()` refuses `routecraft.correlation_id` and `routecraft.causation_id` (`RC5003`), a supplied correlation id must match `[A-Za-z0-9._~:-]{1,128}`, `event()` deliveries share the causing exchange's correlation id instead of starting a new one, and the `http()` source and the ops mount adopt an authenticated caller's correlation id. The 0.7 to 0.8 migration guide (section 10) lists each change and what to do about it.

  - **`routecraft.causation_id`** (`HeadersKeys.CAUSATION_ID`): the `routecraft.id` of the exchange that caused this one, absent on a chain root. The engine sets it at every hand-off: a `direct()` call or `forward()`, an agent's tool call, a `.tap()`, `.multicast()` or `.dispatch()` clone, a `.split()` child, a `.debounce()` release, and an `event()` delivery. Every `route:exchange:*` event carries it as `causationId`, `route:exchange:resumed` adds `resumerExchangeId` (the resume ingress, or the exchange a plugin names in the new `RevivalOptions.exchangeId`), and the exchange's logger binds it.
  - **`event()` continues the causing journey.** A delivery carries the correlation id of the exchange that caused the event and names it as the cause, where it started a new chain before. The guard that keeps a route from feeding on its own events walks which in-flight exchange started which, never a cause adopted from a caller or re-stamped by `.correlate()`, so the rest of the causing journey's events are still delivered while the watcher runs.
  - **Claimed journeys are marked.** An exchange that joined its journey rather than being called into it (a door adopted its correlation id, `.correlate()` re-stamped it, an `event()` delivery continued it) is marked, and `isJoinedJourney(exchange)` reads the mark, so code that reaches a particular person by correlation id can refuse a claimed one.
  - **`.correlate(fn)`** joins an exchange to another journey for a channel that carries no trace context (a webhook back from GitHub, a reply by mail): it re-stamps the correlation and causation ids, rebinds the logger and emits `route:exchange:correlated` with the ids before and after.
  - **The journey ids are engine-owned.** `.header()` refuses `routecraft.correlation_id` and `routecraft.causation_id` with `RC5003` and a mutate hook writing either is refused with `RC1115`, each pointing at `.correlate()`. A source adapter still supplies both on `emit`. A supplied id must be 1 to 128 characters from `[A-Za-z0-9._~:-]`; another value is refused with `RC5003`.
  - **Trace context on the doors.** The `http()` client and the MCP client send `traceparent` and a `tracestate` member `rc=c:<correlation>;x:<exchange>` by default (`traceContext: false` opts out, and the config's `traceContext: { outbound: false }` turns the default off for every client, MCP included, while a call's own setting still wins). The `http()` source and the ops dispatch mount adopt a caller's context only from a caller they authenticated, unless `traceContext: "always"` (or `"never"`) is set on `httpPlugin`, a mount, or `opsPlugin`.
  - **Telemetry.** An exchange span is a child of the span of the exchange that caused it while that span is live, or of the remote span a door adopted (`route:exchange:started` carries it as `remoteParent`); spans carry `routecraft.causation.id`; an outbound `traceparent` names the live span, which the plugin offers through the new `TRACE_SPANS` port, so a replacement OpenTelemetry plugin can provide it too; and the SQLite sink records `causation_id` on `exchanges` and `events`, adding the column in place to an existing database.

- [#981](https://github.com/routecraftjs/routecraft/pull/981) [`0d04ace`](https://github.com/routecraftjs/routecraft/commit/0d04acec3f5e8cfd03650537729aac8ce5e8cfab) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Two kinds of failure that were bare errors carry a code.

  **Breaking: an invalid `mcpPlugin()` or `llmPlugin()` option is `RC5003`.** The option validators threw `TypeError`, and in three places a plain `Error`, from the plugin factory, where nothing wraps a throw. They throw `RC5003` with the same message and a suggestion. Code that caught `TypeError` around either factory tests `isRoutecraftError(err) && err.rc === "RC5003"`; `instanceof Error` still matches.

  **Breaking: a missing or unreadable path is `RC5014` or `RC5015`.** `file()`, `jsonl()`, `csv()` and `directory()` threw a plain `Error` for `ENOENT`, `ENOTDIR` and `EACCES`, so a route that wanted "a missing file means empty" had to match the message. The message is unchanged, the error is a `RoutecraftError`, and the errno error is its `cause`. A path below a regular file counts as missing. Any other read failure stays a plain error and now carries the errno error as `cause`.

  The same holds on the write side: `.to(file())`, `.to(jsonl())` and `.to(csv())` throw `RC5014` for a write below a directory that does not exist and `RC5015` for a write or delete the process may not perform (`EACCES`, `EPERM`). An error raised through `csv()` or `jsonl()` names that adapter where it said `file adapter`.

- [#1135](https://github.com/routecraftjs/routecraft/pull/1135) [`c3a8338`](https://github.com/routecraftjs/routecraft/commit/c3a8338fba910fa52e5a8f687a57d86bed622e45) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Everything a context emits and logs has one order, and it no longer depends on the clock. Every subscriber sees events in the order of `seq`: an event emitted inside a handler is delivered after the current one, where it used to overtake it. `records()`, `exchanges()` and `journeys()` list a context's rows in that order, also within one millisecond and after the clock was set back; the times shown and the `from` and `to` filters stay the clock's own.

  **Breaking:** a handler no longer sees the effect of its own `emit()` when that call returns, and one burst of nested events ends at 10,000 with an error in the log. A paging cursor from before the upgrade is refused with `RC5059`.

- [#1110](https://github.com/routecraftjs/routecraft/pull/1110) [`42104a6`](https://github.com/routecraftjs/routecraft/commit/42104a6474f04a4ef514601658088a408eaa6812) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The two acts a plugin can do to a parked exchange are announced. `continuation:token:minted` fires for each `context.continuations.mintToken()` with the deferral id, never the token. `continuation:state:rewritten` fires when `rewriteStepState()` wins, with the parked exchange's ids.

- [#977](https://github.com/routecraftjs/routecraft/pull/977) [`7c6425e`](https://github.com/routecraftjs/routecraft/commit/7c6425eacf4572b559145630a68af141994f7509) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Three gaps in the defer contract are closed.

  **Breaking: a deferral record carries its format.** `Deferral.format` is an integer the kernel writes, and a resume refuses a record in any other format, older or newer, with `RC5048` ("record format changed") and re-asks through the deferred route's `.error()`. A custom `DeferralStore` persists the field as given; the shipped SQLite store moves to schema version 4 on open, and a row written before the column reads as format `0`. The store conformance suite checks the round trip.

  **A deferral parks the exchange it was raised for, once.** The signal `ctx.defer()` rejects with could be kept by a step and thrown on a later exchange, parking that exchange at a site it never reached. It is now `RC5032`.

  **Only `.log()` is left out of the step digest.** The exemption was a registered symbol any step could carry, which let a step change what runs after an approval without the digest moving. It is now held by the kernel and set by the route builder alone.

  `restrict-continuation-minting` also flags `lookupOf(exchange, CONTINUATIONS).signer.mint()`.

- [#1129](https://github.com/routecraftjs/routecraft/pull/1129) [`abcbe4c`](https://github.com/routecraftjs/routecraft/commit/abcbe4c8ac03c585ecd6286bafc33af1fe9215db) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A mount that a plugin contributes can set its own `maxBodySize`, as a configured mount already can. A plugin that takes uploads raises the cap on that one path and leaves every other mount at the plugin's cap.

- [#978](https://github.com/routecraftjs/routecraft/pull/978) [`68259f5`](https://github.com/routecraftjs/routecraft/commit/68259f5fb0433591d9c280a29a49169cfa8f4fa6) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Credentials stop reaching three places they had no business in, and the built-in JWT verifier says why it refused.

  **Breaking: an API key the HTTP mount verified is not on the exchange.** With `auth: apiKey(...)` the key is left out of `routecraft.http.rawHeaders`, or out of `routecraft.http.query` and `routecraft.http.url` for `in: "query"`. It was copied into event snapshots, and into the telemetry store under `captureSnapshots`, under a header name no list could know. A route that read it returns the caller from `apiKey({ verify })` as the principal.

  **Breaking: a parked exchange is stored without its credential headers.** `Authorization`, `Cookie`, `Set-Cookie`, `Proxy-Authorization`, `X-Api-Key` and every plugin's `secretHeaders` are left out of the record a deferral writes, at every depth, as they are left out of a snapshot. A bearer token no longer sits in the deferral store for as long as an approval takes.

  **`X-Api-Key` joins the credential headers**, so snapshots and the default log redaction leave it out too.

  **Default log redaction covers how headers are actually logged**: title case (`Authorization`), one level of nesting (`exchange.headers`, `req.headers`, `request.headers`), the HTTP door's `routecraft.http.rawHeaders`, and its parsed cookies. It stays by exact path; `redact` names anything else.

  **`auth:rejected` carries `code` and `claim` for `jwt()` too.** The built-in verifier threw plain errors, so only `jwks()` rejections were diagnosed. It now reports a wrong issuer and a wrong audience separately, a bad signature, a disallowed algorithm, a missing `exp`, a future `nbf` and a malformed token.

- [#1049](https://github.com/routecraftjs/routecraft/pull/1049) [`924822d`](https://github.com/routecraftjs/routecraft/commit/924822d29f5f24c8b8f2b1d90f7ace841d56e92b) Thanks [@ex0b1t](https://github.com/ex0b1t)! - **Breaking (canary only):** the credential store port is now `routecraft.credentials@2`. `CredentialStore.list()` returns each owner with its version and times and never its value (`CredentialRecord`), and takes an optional `prefix`; read a value with `get`. `callerCredentialPrefix(base, holder?)` builds the prefix that lists one client's callers, or one holder's grants. A store no longer remembers removed owners: the shipped stores draw every version from one counter per store, so a version is still never issued twice for one owner, and the SQLite store's upgrade drops the table that kept each removed caller's issuer and subject. The connections screen of the MCP gateway now reads only the asking person's records, and a client's other holders only when the client has a `mayConnect` rule; it unseals a value only for a row it shows. `credentialStoreConformance` in `@routecraft/testing` is the suite a store of your own runs against itself.

- [#966](https://github.com/routecraftjs/routecraft/pull/966) [`f3e510c`](https://github.com/routecraftjs/routecraft/commit/f3e510c0d9081593d7fa685869fe271ee4fcbab8) Thanks [@ex0b1t](https://github.com/ex0b1t)! - One defer contract: a resume payload is `input` everywhere, a step declares that it defers or resumes and the kernel hands it the handle, and a third party can build what the shipped `.defer()`, `.resume()` and agent step are built on ([#809](https://github.com/routecraftjs/routecraft/issues/809), [#817](https://github.com/routecraftjs/routecraft/issues/817)).

  **Breaking: the payload is `input`.** `.defer({ schema })` is `.defer({ input })`, a resume request (the mapper's return value and the unmapped `.resume()` body) is `{ token, input }` in place of `{ token, result }`, `ex.deferral.result` is `ex.deferral.input`, and the header `routecraft.deferral.result` is `routecraft.deferral.input`. Whatever builds an approval link or form sends `input`.

  **Breaking: deferring is declared.** `DeferSignal`, `markDeferCapable`, `peekResumeStepState`, `deferAside`, `reviveDeferral`, `deferralScope`, `decodePersistable` and `decodeOutcome` leave the entry. In their place:

  - A step declares `step(fn, { defers: { revival: "next-step" | "this-step" } })`, or `[DEFERS]()` on a raw step or an adapter, and is handed `ctx.defer`, with `ctx.defer.revived`, `ctx.defer.refused` and `ctx.defer.aside()`.
  - A resume door declares `step(fn, { resumes: true })`, or `[RESUMES]()`, and is handed `ctx.resume`. The kernel records the principal the route verified; a request naming `resumedBy` is `RC5003`, from a `.resume()` mapper too. `step()` types `ctx.defer` by the revival the step declares (`DeferHandleFor`), and a step that calls `ctx.defer()` and then returns is `RC5032`.
  - A step result naming a deferral that the kernel did not issue is refused with `RC5032`.
  - A plugin reads and drives parked exchanges through `c.continuations` (`get`, `list`, `verifyToken`, `resume`, `sweep`, `mintToken`, `rewriteStepState`), which replaces `c.execution.resume` and `c.execution.sweep`. An adapter reaches the read-only half with `continuationsOf(exchange)`.

  **Breaking: an adapter does not read the context off an exchange.** `getExchangeContext` and `getExchangeRoute` leave the entry. What a plugin provides through a port is read with `lookupOf(exchange, PORT)`, state private to one module is an `applicationState<T>()` holder (`set(c.application, value)` in `bind`, `of(exchange)` in an adapter, `get(context.application)` in a source), the logger is `exchange.logger`, trace headers are decided by `sendsTraceContextFor(exchange)`, and background work is `c.execution.trackTask(task, { route })` or `context.trackTask(task, { route })`. `deferredPrincipal` and `reidentificationDeviation` leave the entry: they are members of `c.continuations`. The `llm()` and `embedding()` adapters no longer expose `mergedOptions(context)`.

  **Breaking: the `CONTINUATIONS` port is `routecraft.continuations@2`.** The kernel encodes `stepState`, `meta` and the settled outcome before the store sees them, so a custom `DeferralStore` persists them as the JSON they arrive as. `deferralStoreConformance(name, open, runner)` in `@routecraft/testing` is the suite the shipped stores pass; run it against your own. The signer is typed `ResumeTokenSigning`.

  **A parked exchange finds its defer site by what follows it.** A step added or removed ahead of a defer point no longer refuses the exchanges parked there. The digest binds which kind of site parked, so a step that parked itself on a 0.8 canary is refused once with `RC5048`, as a record from 0.7 is. Two sites of one kind followed by identical steps that both moved are refused with `RC5048` as ambiguous. The `RC5032` and `RC5048` messages say what to change.

  A `schema` left where a resume payload is now declared as `input` is refused (`RC5003`, or `RC1115` on an error hook) rather than dropped. `context.stop()` waits for tasks tracked with no route, as `drain()` does.

  **New lint rule `restrict-continuation-minting`**, an error in both presets: `continuations.mintToken()`, `resume()`, `rewriteStepState()`, `deferral.tokenFor()` and the continuations signer's `mint()` run no door policy, so each call site is sanctioned with a scoped disable comment or a per-file override.

  Also off the entry, none of which a route needs: `ResolvedSampleOptions`, `ResolvedDedupeOptions`, `ResolvedThrottleOptions`, `ResolvedCircuitBreakerOptions`, `RouteEnablement` and `hashExchangeBody`.

  See section 18 of the 0.7 to 0.8 migration guide.

- [#1101](https://github.com/routecraftjs/routecraft/pull/1101) [`56633fa`](https://github.com/routecraftjs/routecraft/commit/56633fa1d269b9441ad4f93e3cd74ba7c676b71b) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A parked run can tell its caller what it waits for. Every way to park takes `message`, one sentence, and `url`, a link a person can follow: `.defer()`, `ctx.defer()`, `outcome.defer()`, `info.defer()`, an agent tool's `ctx.defer()` and `DeferError`. Both are on the `Deferred` acknowledgment, so an MCP client, an `http()` caller, a calling agent and `craft` show them. The parked run writes them to no record, event or log. A value that is not usable is refused with `RC5003` before anything is stored.

  A resume token no longer reaches a calling agent's model when a remote tool parks. The guard missed an acknowledgment inside the 2025 MCP `{ result }` envelope and one sent as JSON text by a tool without `.output()`.

  The output schema of MCP tools that can defer changed. A client that pins such a server must approve those tools again. The union is `anyOf` in place of `oneOf`, because a client refused a call that had parked when the tool's own output schema also accepted the acknowledgment. The acknowledgment's schema (`DEFERRED_JSON_SCHEMA`, `deferredSchema`) is open for further properties.

  The acknowledgment a `notify` hook receives is frozen.

  Upgrade an application that calls others before the application it calls starts to use `message` or `url`: an older caller does not recognise an acknowledgment with a new key and hands it, token included, to its model.

- [#895](https://github.com/routecraftjs/routecraft/pull/895) [`26446c1`](https://github.com/routecraftjs/routecraft/commit/26446c16a553ad0fc923dcef5a49c4ab943f674a) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Raw bytes on a deferred exchange are persisted and revived. A `Buffer` or a plain `Uint8Array` in the body or headers (a mail attachment's `content`, an HTTP binary body, an agent's file part) travels through the deferral store as a tagged base64 envelope, the way a `Date` already does, and comes back as the same kind of value holding the same bytes. Until now the store refused it with `RC5042`, so a mail exchange with attachments and an agent prompted with a binary part could not defer, and a deferred agent thread holding one could not be compacted with `replaceDeferredThread`. A subclass, a typed array of another element type, a byte array carrying a symbol-keyed property, and a body that forges an envelope key are still refused at defer time; a stored envelope that is not base64 is refused at resume rather than revived truncated.

- [#872](https://github.com/routecraftjs/routecraft/pull/872) [`9257d63`](https://github.com/routecraftjs/routecraft/commit/9257d630c2363e910e18d8c0bd4e47e312b15e5d) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A delivery claim on a deferral is renewed while the re-ask runs and carries an identity that fences every write made under it ([#636](https://github.com/routecraftjs/routecraft/issues/636)).

  The sweeper claims an expiring record and drives the re-ask through the route's error channel; when the re-ask outlived the 60 minute `expiryLease`, the claim lapsed, the next pass reclaimed the record, and the recipient heard the re-ask twice. The kernel now renews the claim on a heartbeat (three per lease) while the `.error()` handler runs, so only a process that dies mid-delivery spends the lease, and `expiryLease` no longer needs to be longer than the slowest handler.

  **Breaking for a custom `DeferralStore`.** Renewal alone leaves an ABA window: a claimant that outlived its lease comes back to a record that is waiting and claimed exactly as it left it, under somebody else's claim. The contract therefore gives every claim an identity and fences renewal and both terminal transitions on it:

  - `Deferral.claimedAt` is `Deferral.claim: { id, at, renewedAt }`. `id` is a `DeferralClaimId` (a branded string) minted by the store and distinct for every claim ever taken on a record; `at` never moves; `renewedAt` is what `releaseClaims(before)` compares.
  - `claimExpiry(id, at)` returns a `DeferralClaimResult`, which carries the `claim` the caller holds when it won. `claimResultOf(result)` builds one from the plain compare-and-swap result, as both shipped backends do.
  - `renewClaim(id, claimId, at)` is new: it moves `renewedAt` and wins only while `claimId` names the live claim on a waiting record.
  - `markExpired(id, claimId)` and `markDenied(id, claimId, reason?)` take the claim's id and lose when it is not the live one, so a stale holder can neither settle nor extend the delivery that replaced it.
  - The fence compares the identity alone, never the whole claim: a holder's copy of the claim is stale after its first renewal. `claimedBy(record, claimId)` is exported beside `resumable` and `claimed` as the compare the fenced methods make.
  - A configured store missing any member of this contract (`renewClaim` on a 0.7 store, typically) is refused when the deferral plugin binds, with `RC5066` naming the member. `list` stays optional: only `GET /ops/deferrals` reads it.

  `expiryLease` is refused with `RC5003` above about 74.5 days, where a third of the lease no longer fits a timer and the heartbeat would fire every millisecond. Renewal and release compare wall clocks across processes, so processes sharing a store must agree on the time to well within a third of the lease.

  The shipped SQLite backend migrates to schema version 3 on open, giving any claim a 0.7 build left outstanding an identity so the lease releases it as before. A claim a 0.7 process writes into a file already migrated (one still holding it open through a rolling deploy) reads back with an identity no holder can present and is released by the lease from its claim time. Running 0.7 and 0.8 against one SQLite file is still unsupported, because 0.7 does not honour the fence.

  `@routecraft/ai` settles a session's released deferral with the id of the claim it won; no public change.

- [#872](https://github.com/routecraftjs/routecraft/pull/872) [`9257d63`](https://github.com/routecraftjs/routecraft/commit/9257d630c2363e910e18d8c0bd4e47e312b15e5d) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A denied deferral is announced, and a parking error hook counts only for the routes it selects.

  - **`route:exchange:denied`** fires at most once, from the process that wrote it, when a deferral is settled as denied: a resume refused because the route changed under the parked exchange (`RC5048`), a run cancelled around its store write (`RC5054`), or a park whose `notify` hook failed (`RC5067`). The payload is `{ routeId, exchangeId, correlationId, deferralId, reason }`, scoped to the deferred exchange as `route:exchange:expired` is.
  - **`routeCanDefer` and `PluginRoutes.canDefer` follow a `mayDefer` hook's selectors.** An error hook declared with `mayDefer: true` makes deferrable only the routes its `routes` and `tags` select, as at dispatch; one hook aimed at one route no longer makes every route in the application read as deferrable. The start-time `RC5052` check names the route such a hook can park.
  - **`RC5056` says what refused.** A plugin-driven revival whose re-identified principal is not the parked identity is logged and answered as a refused re-identification, not as a `.resume()` hook; the code, and the rule that the cause never leaves the log, are unchanged.

- [#969](https://github.com/routecraftjs/routecraft/pull/969) [`4a4e717`](https://github.com/routecraftjs/routecraft/commit/4a4e71769642de1be50227d36c19e72da98a9aab) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The command line reads a project and nothing else, and a plugin declares its commands and logins on its descriptor.

  Breaking: `defineConfig` is removed. `craft.config.ts` default-exports `defineProject({ ... })`, which takes the same keys; a plain default-exported object and the named `craftConfig` export are refused with the new `RC1120`, whose message says how to rewrite the shape it found. `defineProject` checks keys at the top level and inside each config block, not at every depth as `defineConfig` did.

  Breaking: `craft run <file>` no longer reads a `craftConfig` export. It runs the routes in, first match wins: `--config <path>`, the file's own `export const project`, the `craft.config` beside the nearest `package.json` when it installs every plugin the routes were built with (`--no-config` skips it), the project the routes were built with, and otherwise the defaults. A capability no longer re-exports the config.

  Breaking: `telemetry()` is `telemetryPlugin()`, a plugin descriptor like the others; the `telemetry` config key is unchanged. `SqliteConnection`, the SQLite span processor and event writer, `ATTR` and `SPAN_KIND` leave the entry.

  New: `tooling: { commands, logins }` on a plugin descriptor. `craft <namespace> <command>` runs a plugin's command and `craft connect` runs its logins, both read from the project's resolved plugin list without starting it. A command is handed the project root, the logger and the credential store narrowed to the owners its own plugin's logins declare (new `RC5072` for any other). `pluginTooling(config)` and `scopedCredentialStore()` are exported for other tools, with `projectOf(route)` and `installedPluginIds(config)`. The process-wide registries (`registerProjectCommand`, `projectCommand`, `registerCredentialLogins`, `collectCredentialLogins`), which never shipped in a stable release, are gone.

  `craft` keeps `run`, `start`, `exec`, `connect`, `disconnect`, `tui` and `help`; a plugin declaring commands under one of them, or a command named like a subcommand `craft` ships under `ops`, is refused with `RC1117`.

  The `RC1111` raised for reading `ex.deferral` without the deferral runtime names the fix (`deferral: {}`), and `servers` and `telemetry` refuse their own renamed options instead of the context doing it for them.

  `restrict-principal-minting` also flags `.authenticate()` on a route built with a project's `craft()`.

- [#919](https://github.com/routecraftjs/routecraft/pull/919) [`d6e0ab5`](https://github.com/routecraftjs/routecraft/commit/d6e0ab56e5e0fb586687a814d44a0a0eb812b97b) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Disabled is not down: agent tool references and health indicators follow enablement instead of failing.

  - An agent's `Direct(<id>)` reference, in code or in `.md` frontmatter, and a `directTool(<id>)` fn over a route held back by `.enabled()` are left out of the agent's tools with one warning naming the reference, the route and the reason, and return once the route is enabled. A `directTool` fn over a disabled route no longer fails `context.start()`. An id no route declares still throws `RC5003`.
  - `mcpPlugin({ clients })` entries accept `enabled` (`true`, a reason string, `false`, or a function returning one), evaluated once at bind. A disabled client is never connected; a proxy route over it serves nothing; a call to it is refused with the reason.
  - An `MCP(<client>)` or `MCP(<client>:<tool>)` reference to a disabled client, to a configured client that has listed no tools yet, or to a tool a live client does not list is left out with one warning per registry version instead of throwing `RC5003`. A client id matching no configuration still throws. Code that relied on the throw to fail a turn now reads the warning.
  - An indicator bound to a route with `route` follows the route's enablement: while the route is disabled it reports `inactive` with the route's reason and never goes stale. `defineIndicator` accepts `enabled` with the same shape; a disabled indicator ignores `up()` and `down()`. Coming back on restarts its staleness window.
  - New export `evaluateEnablementOnce` and type `EnablementDeclaration` for one-shot enablement declarations.

- [#869](https://github.com/routecraftjs/routecraft/pull/869) [`70410b3`](https://github.com/routecraftjs/routecraft/commit/70410b33f162da8bacaa9517d2ba4dc6195752fe) Thanks [@ex0b1t](https://github.com/ex0b1t)! - An error can become a deferral, and the error ring extends past the route ([#810](https://github.com/routecraftjs/routecraft/issues/810)).

  - **`outcome.defer(request)`** is one of the outcomes an `.error()` handler may answer with. The failing exchange parks durably instead of ending. The handler names no position: the framework parks re-entrantly at the step that failed, or at position 0 as an admission when the failure came from the pre-from chain, and refuses a position a deferral could never be revived from with `RC5051`. A refusal, a missing deferral runtime (`RC5052`) and a failed store write all stay inside the failure path, so the exchange still reports exactly one terminal event.
  - **`notify`** rides the directive and is awaited AFTER the record is written, the opposite ordering to `deferAside`'s `announce`, and BEFORE `route:exchange:deferred` fires. After the write, so a park the framework refuses sends nothing external and nobody is handed a token for a record that will never exist. Before the event, so a notification that fails does not announce a park it then denies: the hook is bounded by the deferring route's own abort signal, and a throw or an abort denies the record claim-first (`RC5067`), so no live resume link survives a notification that did not go out and the exchange still reports exactly one terminal event.
  - **An error slot outside the route.** A plugin hook in the chain's `error` slot (`hooks: { error: [...] }`) can decide a failure is recoverable without any route knowing. Hooks run in plugin-list order (`hooks.order` overrides it), the first decision wins, a hook that throws is reported while the slot continues, and observe-phase hooks hear every failure that reaches the slot without deciding. A route that answers its own failure is never overridden, and no hook hears it: the slot runs only when the route has no `.error()` handler or that handler passed the error on, and the slot is not consulted inside a resilience position: a failure under `.retry()`, `.timeout()`, `.circuitBreaker()` or `.concurrency()` surfaces to the position first, so the slot gets its turn once the attempts are exhausted. A hook's `routes` / `tags` selector scopes it, and its info carries `routeId`, `kind` and `execution` (`1` on the first run, `2` on a resumed continuation), so a hook that parks does not park the continuation again and ask the same human twice.
  - **`.resume(mapper, { elevate })`** re-mints the parked principal so a continuation may carry more authority than the exchange parked with, which is what makes a generic step-up possible: refused for a missing scope, park, a human lends the scope, resume, succeed, with no route knowing. `elevate` runs after `authorize` and before the claim, and its result is applied only once the claim succeeds. The principal must be live-branded, it must be the same two parties (everything but `scopes` is compared structurally), and a lend is capped per ring by the scopes the refusal recorded. Anything else is `RC5056`, non-destructive.
  - **`InsufficientAuthority.missing` carries `effective`**, whether the gate that refused read the effective ring, so a consent flow can decline to ask a human for a scope that could never open that door. `insufficientAuthorityOf(error)` is exported for reading the refusal off a thrown `RC5038`.
  - **Breaking**: `context:error` and `route:exchange:failed` now fire only when nothing decided, so a failure an error-slot hook resolves reaches neither. A subscriber counting `context:error` as "every failure" under-counts once a handler starts deciding.
  - **`@routecraft/ai`**: a tool whose own route parks resolves with a `Deferred` acknowledgment carrying a live resume token, which under the default bearer door would let a model resume its own parked act. The bridge records the neutral `DEFERRED_TOOL_PLACEHOLDER` instead, so the token reaches neither the model's context, the session thread nor the telemetry snapshot. The agent's own run does not park on a downstream park.
  - **`@routecraft/ai`**: every `agent:*` and `route:agent:*` entry moves out of core's `EventDetailsMap` into this package through declaration merging, the shape the MCP events already used. No event name, payload or emit site changes.

- [#1053](https://github.com/routecraftjs/routecraft/pull/1053) [`22d9c73`](https://github.com/routecraftjs/routecraft/commit/22d9c735cf4ccfd7b7eb1fdfa1217f4aa6303cc7) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The packages ship ESM only and need Node 22.12 or later (Bun is unchanged). A CommonJS project still loads them with `require()`, which Node runs on an ESM module without a flag from 22.12; TypeScript resolves that only from 5.8 with `module: "nodenext"`. A tool with its own CommonJS loader, such as Jest without its ESM mode, needs that ESM support or a transform. The core package's source maps no longer embed the sources, which with the dropped CommonJS build takes it from 13.6 MB to 3.6 MB unpacked.

- [#970](https://github.com/routecraftjs/routecraft/pull/970) [`d279701`](https://github.com/routecraftjs/routecraft/commit/d279701dde5cebb8170212bab7cd6b221af2019d) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Events carry ids, and bodies only on request.

  **Breaking.** No event hands a subscriber an exchange. `details.exchange` is removed from `route:exchange:completed`, `:failed`, `:dropped`, `context:error`, `route:error`, `route:error:caught`, `route:step:error`, `route:stopping` and `route:stopped`; the error events carry `exchangeId` and `correlationId` in its place, and the stop events, which never set it, carry nothing. The `_snapshot` envelope, on these and on the agent tool, agent block and `plugin:mcp:tool:called` events, reaches only a subscription made with `{ snapshots: true }`, so its type is optional.

  - `ctx.on`, `ctx.once`, `ContextBuilder.on` / `.once`, `testContext().on` / `.once` and a plugin's `c.observe` take `{ snapshots: true }` as a third argument; the `on` and `once` config keys take `{ handler, snapshots: true }`.
  - `_snapshot.exchange` is a frozen copy `{ id, headers, body }`, built once per emit and only when an opted-in subscription reads it. `Authorization`, `Cookie`, `Set-Cookie`, `Proxy-Authorization` and every header a plugin lists in the new `secretHeaders` descriptor member are left out, in any letter case and at every depth of a header, so the wire headers under `routecraft.http.rawHeaders` lose theirs; the HTTP plugin lists `routecraft.http.cookies`. The principal header is reduced to its reference, and a value branded a `Secret` is withheld. A value that cannot be cloned is `{ unserializable: true }`.
  - The opt-in holds for the subscription it was made with: the same handler subscribed to another event without it receives no envelope there.
  - `route:exchange:started`, `:completed`, `:failed` and `:dropped` carry `principal`, a `PrincipalRef`.
  - `emit(event, details, exchange?)` on the context and on a plugin's context: the exchange given beside the details is what the snapshot is copied from.
  - The telemetry plugin subscribes with snapshots only when `captureSnapshots` is on, and its event table holds no exchange copy: the exchange is stored once, in `exchange_snapshots`. The ACP mount and the agent session runtime subscribe with snapshots.
  - The application logs at start who subscribed with snapshots: each plugin by id, and `application` for the rest.
  - An `event()` route reacting to an error event continues the failed exchange's journey, from the `correlationId` those events now carry.
  - New exports: `ExchangeSnapshot`, `ExchangeSnapshotEnvelope`, `SubscribeOptions`.

  See section 20 of the 0.7 to 0.8 migration guide.

- [#982](https://github.com/routecraftjs/routecraft/pull/982) [`3d226d5`](https://github.com/routecraftjs/routecraft/commit/3d226d536161931be8638f761162e051076c2feb) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Every exchange records the source that admitted it. `sourceOf(exchange)` returns that source's `adapterId` (`routecraft.adapter.argv`, `routecraft.adapter.direct`, ...; `inline` for a source without one), read from the new engine-owned `routecraft.source` header, and `route:exchange:started` carries it as `source`. The engine stamps it at every ingress over any value the adapter supplied, so a hop through `direct()` is a new admission; a resumed exchange and `.split()` children keep theirs, and a step that returns its own headers (`.process()`, an `.enrich()` or `.aggregate()` aggregator) cannot change it.

  A plugin hook takes `sources: [...]` and then runs only for exchanges those sources admitted, as well as matching `routes` / `tags`. A `beforeAuth` hook with `sources: ["routecraft.adapter.argv"]` supplies a principal for `craft run` while a `direct()` call to the same route with no principal is still refused. An empty list, or `sources` on a `perAttempt` wrapper, is `RC1115`. The selector names a door and is not authentication.

  `routecraft.source` joins the engine-owned headers: `.header()` on it is `RC5003` and a mutate hook writing it is `RC1115`.

- [#1075](https://github.com/routecraftjs/routecraft/pull/1075) [`1785533`](https://github.com/routecraftjs/routecraft/commit/1785533966db31e6bd5362ffa6fa5160adfad9b6) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `.tag()` after `.from()` tags the exchange from that point on ([#1074](https://github.com/routecraftjs/routecraft/issues/1074)).

  - **Two meanings by position, like `.cache()`.** Before `.from()`, or right after `.id()`, `.tag()` tags the route as before. After `.from()` it adds tags to the exchange for every step after it.
  - **Exchange tags only accumulate.** They live in the engine-owned header `routecraft.tags`, which `.header()` cannot set (`RC5003`). A step that returns headers without them gets them back. They survive a park and resume, split children and multicast paths inherit them, `.aggregate()` joins the tags of the children it combines, and a `direct()` callee or `forward()` target inherits them.
  - **Reading them.** `exchangeTagsOf(exchange)` returns them, and plugin hooks in every slot receive them as `info.exchangeTags` (empty when none) next to the route's `info.tags`.
  - **Breaking.** A `.tag(x)` written after a route's steps and before the next `.id()` used to tag the next route. It now tags the exchange of the route it sits in. Move it after the `.id()`: `.id("b").tag(x)` still tags route `b`.

- [#1121](https://github.com/routecraftjs/routecraft/pull/1121) [`8f5837e`](https://github.com/routecraftjs/routecraft/commit/8f5837edc19f13161778729df27dd00d3e1dcca3) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `reader.exchanges({ total: false })` leaves the count of every match out of the first page. On a large telemetry store that count is nearly all a first page costs. The terminal UI, which shows no total, uses it. Without the option nothing changes.

- [#1110](https://github.com/routecraftjs/routecraft/pull/1110) [`42104a6`](https://github.com/routecraftjs/routecraft/commit/42104a6474f04a4ef514601658088a408eaa6812) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A resumed run that its route refused ends with the status `refused` in its stored outcome, where it read `failed`, and `outcome.error.refusal` carries the refusal's `reason` and `kind`. Only the deferred route's own refusal is recorded, as at the doors; one raised by a route it called is a plain failure.

- [#904](https://github.com/routecraftjs/routecraft/pull/904) [`62e893a`](https://github.com/routecraftjs/routecraft/commit/62e893a88fb62b7b40e2ad538c49dc48807ca107) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `http()` reads request cookies by name and sends several `Set-Cookie` fields in one response.

  - **Reading.** `routecraft.http.cookies` carries the request's cookies by name, parsed from its `Cookie` header: each pair split on its first `=`, names and values trimmed, values exactly as sent, the first of a repeated name kept. A name the request did not send reads as `undefined`. A responder sees the same map as `request.cookies`.
  - **Writing.** `routecraft.http.response.headers`, and a responder descriptor's `headers`, take `string | readonly string[]` per name (the new `HttpResponseHeaders` type). An array sends one field per entry, so a response can set one cookie and clear another; for any other name the entries are combined into one comma-separated field. Two spellings of `set-cookie` in one override now both arrive, where the last used to win alone. A single string behaves as before, on the buffered and the streaming response, under Bun and Node, and two spellings of any other name keep the last, as before. An empty array removes the header. Code that reads these values as `string` (`HttpResponseHint.headers`, the header itself) now sees `string | readonly string[]`.

- [#1106](https://github.com/routecraftjs/routecraft/pull/1106) [`3fcaf1c`](https://github.com/routecraftjs/routecraft/commit/3fcaf1cf945e3058e7a17851719ca7b6494b09a8) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A mount can set its own request body cap. `http: { mounts: { uploads: { path, maxBodySize } } }` replaces the plugin's `maxBodySize` for that mount alone, so an upload path can take 25 MB while every other mount, the public ones included, stays at the plugin's cap. It is validated like the plugin's: a positive integer, never zero or `Infinity`.

- [#963](https://github.com/routecraftjs/routecraft/pull/963) [`2727333`](https://github.com/routecraftjs/routecraft/commit/272733320f2e46c50284f2009481a29c23140660) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The names only the `@routecraft/*` packages use have moved off the main entry to `@routecraft/routecraft/internal`, a subpath with no compatibility promise that a third party must not import.

  Breaking: `@routecraft/routecraft` no longer exports `RC_ADAPTER_OVERRIDES`, `SOURCE_FIXTURE`, `AdapterOverride`, `AdapterSendCall`, `AdapterSourceCall`, `SendOverrideHandler`, `SourceFixture`, `SourceOverrideBehavior`, `clipText`, `rejectStaleOptions`, `isDevelopmentRuntime`, `parseRuntimeVersion`, `compareRuntimeVersion`, `RuntimeVersion`, `isSourceFixture` or `SourceMessage`. All were tagged `@internal`. To override an adapter in a test, use `mockAdapter()` and `testContext().override()` from `@routecraft/testing`, which are unchanged.

- [#965](https://github.com/routecraftjs/routecraft/pull/965) [`91c22d9`](https://github.com/routecraftjs/routecraft/commit/91c22d952c72833265b7a81cfad11f7c1db372d3) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Logging has one contract. `Logger` is a structural interface (`trace` to `fatal`, `child`, `isLevelEnabled`, optional `flush`) that names no pino type, so a pino instance, a winston wrapper or an object of your own with those members all satisfy it. Hand one to the application with `defineProject({ logger })` or `CraftConfig.logger`; every context, route, exchange and plugin logger is a child of it. With none configured the framework builds `defaultLogger()` on first use, from `LOG_LEVEL`, `LOG_FILE`, `LOG_STREAM`, `LOG_REDACT` and `craft.log.js` as before. `createLogger(options)` builds the same logger from options alone and reads no environment.

  `.log(level, message, bindings?)` is the one way to write a line from inside a route. The level is `trace`, `debug`, `info` or `warn`, or a function of the exchange that returns one; the message is a fixed string; the bindings are a function of the exchange that returns the fields. Both functions get a read-only view of the exchange. A fixed level that is off skips the bindings function; a level function always runs, since it is what chooses the level, and the bindings function runs only when the level it chose is on. A line that cannot be built (the function throws, writes to the exchange, or returns a level that is not a step level) costs one `warn` and never the exchange. Editing, adding or removing a `.log()` does not change a route's continuation digest.

  The default logger redacts `authorization`, `proxy-authorization`, `cookie`, `set-cookie` and `x-api-key` headers on every line, and a configured `redact` adds to that list; `DEFAULT_REDACT` exports it for a logger of your own. Its destinations are synchronous, and `context.stop()` awaits the root logger's `flush()` when it has one, so the last lines of a run are on disk before the process exits. `pretty: true` and `LOG_PRETTY=1` lay lines out for a person instead of writing NDJSON, with no package to install; on a terminal in development that is the default.

  `testContext()` gives each context its own spy logger through `CraftConfig.logger`, so two test contexts in one process no longer share one. `SpyLogger` gains `isLevelEnabled`.

  Breaking:

  - `PINO_PRETTY` is `LOG_PRETTY` (or `CRAFT_LOG_PRETTY`), and `pino-pretty` is no longer an optional peer. Readable lines are the default only on a terminal: a pipe or a container log gets JSON when `NODE_ENV` is unset too.
  - A redaction path that cannot be read fails with `RC5003`.
  - The `logger` singleton export is gone. Use `context.logger`, `exchange.logger`, or `defaultLogger()` outside a context.
  - The `log()` and `debug()` adapters and `LogOptions` are gone, and so is the `.debug()` step. `.to(log())`, `.tap(log())` and `.debug()` become `.log("info", "Message", (ex) => ({ ... }))`; a destination that only ended a route becomes `.to(noop())`.
  - `.log()` no longer takes a formatter and options. It takes a level, a message and a bindings function.
  - `PluginLogger` is gone; plugins type against `Logger`.
  - An invalid `LOG_LEVEL` is reported on stderr and ignored, where it used to throw.
  - Step events of a log line carry `operation: "log"` and the new `OperationType.OBSERVE`.

- [#1106](https://github.com/routecraftjs/routecraft/pull/1106) [`3fcaf1c`](https://github.com/routecraftjs/routecraft/commit/3fcaf1cf945e3058e7a17851719ca7b6494b09a8) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Three additions to the mail adapter, for named accounts and inline options alike:

  - `auth: { user, accessToken }` logs in to IMAP and SMTP with an OAuth 2.0 access token instead of a password. `accessToken` is a string, or a function that is called for every new connection. Credentials with both `pass` and `accessToken`, or neither, are refused with `RC5003`. The `auth` options are typed `MailCredentials`, which is `MailAuth` (unchanged) or the new `MailTokenAuth`.
  - `requireTLS` on IMAP and SMTP decides what a `secure: false` connection does when the server does not offer STARTTLS. See the entry on encrypted mail connections.
  - `readOnly: true` on a read opens the folder with IMAP `EXAMINE`, so the server refuses any change on that connection.

  A mail source with a configuration fault, such as a missing host, now stops at once instead of retrying it as a dropped connection.

- [#1120](https://github.com/routecraftjs/routecraft/pull/1120) [`b95621e`](https://github.com/routecraftjs/routecraft/commit/b95621eba5884ab7cc5ad0f8f96c26a4daa17784) Thanks [@ex0b1t](https://github.com/ex0b1t)! - **Breaking: mail connections are encrypted before the password is sent.** With `secure: false`, `mail()` refuses to log in, for IMAP and SMTP, unless the connection was upgraded with STARTTLS: it fails with `RC5010` and sends nothing. Before, it went on in clear text when the server did not offer the upgrade. `requireTLS: false`, on an account or inline, allows that for a local test server such as Mailpit. `secure: true`, the default, is unchanged.

  An IMAP server that refuses the password with a standard response code is now reported as `RC5012`, so a mail source stops at once instead of retrying it as a dropped connection.

- [#894](https://github.com/routecraftjs/routecraft/pull/894) [`9ba1160`](https://github.com/routecraftjs/routecraft/commit/9ba1160db330ba48f489988162f418f154963436) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A message from the mail source can be deferred: `MailMessage.flags` is `string[]` and the `routecraft.mail.flags` header is `readonly string[]`, instead of the `Set<string>` and `ReadonlySet<string>` the deferral store refused with `RC5042`. A consumer that called `.has()` on the flags calls `.includes()`.

- [#932](https://github.com/routecraftjs/routecraft/pull/932) [`60f2818`](https://github.com/routecraftjs/routecraft/commit/60f281814d52ec942956b4711fd9b20a6b2408ab) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `mail()` takes `gmailSearch`, a Gmail search query sent as the `X-GM-RAW` IMAP extension and ANDed with the other filters. Gmail answers it from its own index, so `mail({ folder: "[Gmail]/All Mail", unseen: false, gmailSearch: "rfc822msgid:<id>" })` finds one message at once, read or not, where a `header: { "Message-ID": id }` search scans the folder and on a large mailbox runs past any route timeout. The query searches the selected folder only, and `unseen` still applies. Gmail only: a server without `X-GM-EXT-1` fails the fetch. An empty query is refused with `RC5003`. The optional `imapflow` peer range rises to `^1.0.77`, the first release that compiles `X-GM-RAW`; an older one silently ignored the key.

- [#1115](https://github.com/routecraftjs/routecraft/pull/1115) [`6fb4097`](https://github.com/routecraftjs/routecraft/commit/6fb4097b16d9b16fdb50791c79f876aabb066e54) Thanks [@ex0b1t](https://github.com/ex0b1t)! - **Breaking: mail is verified through servers you name.** `mail()` takes `trusted: { servers, forwarders }`: the name your receiving server writes `Authentication-Results` under, and the ARC signing domains believed about the original sender. With `verify: "headers"`, the default, no message is `verified` until `servers` is set: its reason is then `*-no-trusted-server`, and the source logs it at start. Without `forwarders` a forwarded message is `verified` only when its sender is its `From:` address and passes DMARC on arrival. A Google Workspace mailbox that receives Google Groups mail sets `trusted: { servers: ["mx.google.com"], forwarders: ["google.com"] }`; `verify: "strict"` needs `forwarders` only.

  With `servers` set, results written under any other name are ignored for direct mail too. `dmarc=pass` counts for the domain it reports in `header.from` and its subdomains, not when it reports none, and only for a message with one `From:` address, and forwarded mail that fails DMARC is `failed` unless a trusted forwarder vouches for it.

  `authentication.arc` with `verify: "headers"` is what the receiving server reported, or `fail` when the newest seal reports a broken chain. `parseAuthResults()` also returns `server` and `arc`, and `analyzeHeaders()` takes the trusted servers as a second argument. The type is exported as `MailTrusted`.

  Address headers are read as RFC 5322 writes them, in one pass: a value folded over several lines gives the address alone, and an address inside a quoted name or a comment is not taken for the sender.

- [#937](https://github.com/routecraftjs/routecraft/pull/937) [`1d418ad`](https://github.com/routecraftjs/routecraft/commit/1d418ad8296d88327ee5b622f0b8fe39978e8780) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The mail adapter's optional `mailauth` peer now requires `^8.2.1`, the first release that pins fixed versions of both `joi` (CVE-2026-118772) and `fast-xml-parser`, each with a denial-of-service advisory. A project using `verify: 'strict'` upgrades with `bun add mailauth@^8.2.1`; the adapter's behaviour is unchanged.

- [#933](https://github.com/routecraftjs/routecraft/pull/933) [`c1cdf9b`](https://github.com/routecraftjs/routecraft/commit/c1cdf9b4087ae14803ccc9480f1f82633789a1a8) Thanks [@ex0b1t](https://github.com/ex0b1t)! - MCP clients behind an OAuth login. `auth: connect({ clientId, scopes })` on a client under `mcp.clients` declares that it logs in with the authorization code flow and PKCE; `craft connect <client>` runs the login through the browser and a loopback redirect, and stores the credential. The application refreshes the access token on a 401 and writes the rotated refresh token back with a compare-and-swap on the record's version, so an instance holding an older credential never writes it over a newer one. A client with no stored credential, or whose refresh is refused, is disabled with the reason `run craft connect <client>`; the rest of the application runs.

  Core adds the credential store behind the `CREDENTIALS` port: a SQLite file (mode 0600) at `.routecraft/credentials.db` by default, configurable with `credentials: { store }` or `ROUTECRAFT_CREDENTIALS_STORE`, sealed with AES-256-GCM when `ROUTECRAFT_CREDENTIALS_KEY` (at least 32 random characters) is set. `craft connect --export` prints a seed sealed under that key, which a server imports on boot from `ROUTECRAFT_CREDENTIALS_SEED` when its store holds nothing newer. `craft connect --list`, `--all` and `craft disconnect <client>` complete the set. New error code `RC5070` for a credential store failure.

- [#1013](https://github.com/routecraftjs/routecraft/pull/1013) [`6e4e26a`](https://github.com/routecraftjs/routecraft/commit/6e4e26aecc8a7cb61ce29e680d18f7ae2b3c284c) Thanks [@ex0b1t](https://github.com/ex0b1t)! - **`connect()` no longer needs a `clientId` ([#1005](https://github.com/routecraftjs/routecraft/issues/1005)).** Left out, the gateway registers itself at the vendor at the first sign-in, so nobody creates an OAuth app by hand. Where the vendor's authorization server takes client ID metadata documents, the gateway names its own, served at `GET {path}/connect/client.json` behind an https `resource.url`. Where it offers dynamic client registration, the gateway registers once as a public client and keeps the result in the credential store. At a vendor that offers neither, the sign-in is refused: `craft connect` fails with an error naming `clientId`, and a per-caller sign-in shows the person the plugin's failed result while the log names `clientId`. A configured `clientId` is always used as before.

  Each credential of a self-registered client names the client its tokens were issued to and refreshes with it, so one exported with `craft connect --export` works on the server without the registration record. The vendor shows the plugin's `title`, else its `name`. With no `clientId`, `craft connect` and `craft mcp pin` register dynamically only. A registration endpoint that is not https or loopback is refused. `craft connect --list` shows a stored registration under its client with the command that removes it. `connect({ clientSecret })` without a `clientId` is refused with `RC5003`.

  For plugin authors: `CredentialLogin` gains an optional `keeps`, the other store owners a login keeps beside its credential, which `craft connect --list` no longer reports as left behind.

  See [Without registering an app by hand](/docs/advanced/call-an-mcp#without-registering-an-app-by-hand).

- [#921](https://github.com/routecraftjs/routecraft/pull/921) [`9687d17`](https://github.com/routecraftjs/routecraft/commit/9687d174286dd1e10dec97e5b8846640d46be57c) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `tools/list` shows each caller only the tools whose route `.authorize()` admits them, and `resources/list` and `resources/read` apply the same rule to MCP Apps views.

  On the root and on every mount, a tool is listed to a caller only when every `.authorize()` on the route that serves it admits the caller's principal; for a proxied tool that is the covering route, exact over star. With the shipped enforcement, a caller with no principal is shown no tool whose route has `.authorize()`. `tools/call` is unchanged: the gate still runs on every call. Routes without `.authorize()`, and the `tools` filter, behave as before.

  The decision is shared with the gate: `authorize()` and the new `authorizeAdmits(options, principal, authority)` make one decision, and `EnforcementPositions` gains an optional `admits`. A plugin replacing `ENFORCEMENT` decides the listing through its own `admits`; without one it keeps today's unfiltered listing. `McpServer.getAvailableTools(mount, { principal })` lists for a caller; without the second argument it is the operator's unfiltered view.

- [#998](https://github.com/routecraftjs/routecraft/pull/998) [`5f930c4`](https://github.com/routecraftjs/routecraft/commit/5f930c4eddec04ec551613de09b654e2a9d429c0) Thanks [@ex0b1t](https://github.com/ex0b1t)! - **Per-caller credentials for MCP clients ([#954](https://github.com/routecraftjs/routecraft/issues/954)).** A client declared with `auth: connect({ clientId })` now calls its remote with the credential of whoever made the call: each person, and each agent with an account of its own, signs in at the vendor once and the gateway stores and refreshes their token under their identity. A caller with no credential is handed a sign-in link (a URL elicitation where the client supports one, the failed call's text otherwise, `consentUrlOf(error)` in a route) and the call fails with the new `AI2005`; it is never served on another credential, and the inbound token is never forwarded.

  Routecraft serves no page for this. A sign-in plugin provides the new port `MCP_BROWSER_IDENTITY` (`routecraft.ai.mcp.browser-identity@1`): it says who is in the browser and owns the confirm, result and connections screens, and the gateway hands it a `McpConnectionSource` to list, connect and disconnect a person's accounts. The only browser address Routecraft answers is the vendor's return address, `{path}/connect/callback`. Without such a plugin a per-caller client is disabled with the reason and the gateway still starts. `fixedBrowserIdentity()` is a stand-in for tests and local demos; it binds only when `NODE_ENV` is `development` or `test`.

  **Breaking (canary only):** `connect()` defaults to `owner: 'caller'`. For the previous behaviour, one shared login made with `craft connect`, set `owner: 'client'`. A per-caller client needs `transport: 'http'`, `resource.url`, a credential store and a plugin that provides `MCP_BROWSER_IDENTITY`.

  - `connect({ owner })`: `'caller'`, `'client'`, or a function from the caller to the identity whose credential to use (the person an agent acts for).
  - `connect({ mayConnect })`: who, besides the holder themselves, may sign in at the vendor for a holder, such as an admin for an agent's own account.
  - `connect({ account })`: an optional rule a new sign-in's vendor account must pass. There is none by default: any account is kept and its name is stored beside the tokens for the connections screen. `sameEmail()` requires the vendor account's verified email to be the caller's; a function gets the caller and `upstream.claims` / `upstream.json(url)`. `connect({ accountName })` picks the name shown.
  - A built-in `connections` tool tells a caller which per-caller clients they are signed in to and where their connections screen is; a route or proxied tool named `connections` takes its place.
  - Events `plugin:mcp:grant:required | stored | refused | lost`.
  - `craft connect --list` shows who is signed in; `craft disconnect <client> --subject <sub>`, `--subject <sub> --all` and `--all-callers` remove callers' credentials.
  - Core exports `callerCredentialOwner` and `parseCallerCredentialOwner`; `CredentialLogin.callers` marks a login with no shared credential.
  - The shipped credential stores never issue the same version twice for one owner, also after a delete, so a write that read a removed record cannot pass against its replacement; `CredentialStore` now states this as a rule for a custom store.

- [#953](https://github.com/routecraftjs/routecraft/pull/953) [`7b20fd6`](https://github.com/routecraftjs/routecraft/commit/7b20fd69f1e75a5f713d63b8065c22d4023730da) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Pin a remote MCP server's tools to definitions you reviewed.

  - `pins: { added, changed }` on a client under `mcpPlugin({ clients })` holds it to `mcp.lock`. A tool the lockfile has never seen, or one whose definition changed, is withheld (`'hold'`, the default) or served (`'serve'`, and `'warn'` for a changed one). A withheld tool is absent from the server's listing and from an agent's tools, an MCP caller is told it is unknown, and a call to it from a route's hop or an agent fails with the new `AI2004`. With `pins` set and no readable lockfile the application does not start. The new `lockfile` plugin option moves the file.
  - `craft mcp pin [client]` writes the lockfile from what the clients list now. Committing it is the approval.
  - Each tool carries a `class` (`read`, `write`, `destructive`) from the lockfile: on the exchange of a proxy route as `McpHeadersKeys.CLASS`, on `McpToolRegistryEntry.class`, and on the tool a star route's `schemas` and `exclude` functions are handed. It is `destructive` for anything served without approval, and for a pinned client the tool's tags come from it instead of the server's annotations.
  - `plugin:mcp:pin:held`, `plugin:mcp:pin:changed` and `plugin:mcp:pin:removed` report a tool leaving its approved state.
  - A star proxy's `exclude` also takes `(tool) => boolean`.
  - `mcp({ proxy })` types its options by the form of the ref: `exclude` and `schemas` beside an exact ref, or `name` and `annotations` beside a star ref, are now type errors as well as the start-time `RC5003` they already were. A ref typed as `string` is checked when `mcp()` is called, as before.
  - `craft mcp pin` is a command the MCP plugin declares in its descriptor's `tooling.commands`, the way its logins are declared in `tooling.logins`.
  - The lockfile and pin types (`McpPins`, `McpToolClass`, `McpLockfile`, `McpLockedTool`, `McpPinnedDefinition`, `McpPinRules`, `McpPinTransition`, `McpHeldTool`) and the proxy option types (`McpProxyExclude`, `McpProxyOptionsFor`, `McpStarProxyOptions`, `McpExactProxyOptions`, `McpToolSourceOptions`) are exported from `@routecraft/ai`.

- [#922](https://github.com/routecraftjs/routecraft/pull/922) [`eb6ce91`](https://github.com/routecraftjs/routecraft/commit/eb6ce911d8af510eeb8bdc7ea356735786a4ffa1) Thanks [@ex0b1t](https://github.com/ex0b1t)! - An exact MCP proxy route whose remote tool its client does not list says so instead of falling silent.

  At start, and at every change to the clients' tools or to the proxy registrations, the MCP server checks each exact `mcp({ proxy: "client:tool" })` route against the tools its client lists. A route whose tool is missing (renamed or removed by the vendor, or a client that has listed no tools) is logged once at warn with the tools the client does list, and put on standby with the new core event `route:standby:changed` (`{ routeId, standby, reason? }`). Ops reports a route on standby as `inactive` with lifecycle `standby` and `details.reason`, excluded from the aggregate; it returns to `running`, with an info line, when a listing carries the tool again. Calls stay fail-closed, unchanged. `McpToolRegistry.onChange(listener)` runs a listener on every change to the registered tools.

- [#1067](https://github.com/routecraftjs/routecraft/pull/1067) [`3a35ae6`](https://github.com/routecraftjs/routecraft/commit/3a35ae61a8d8f39b0cfd65d62497b062fcd2b909) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A disconnect also ends the grant at the vendor, where the vendor offers that. Disconnecting from the connections screen or with `craft disconnect` removes the credential first and then calls the vendor's RFC 7009 `revocation_endpoint` from its authorization server metadata, for the refresh token or, without one, the access token, presented by the configured client where the tokens were issued to it by the authorization server it names, or else the one the tokens were issued to. The endpoint must be on the authorization server's own origin. A grant whose vendor account another stored credential of the client still holds is left alone, since many vendors end every token of an account and client together, and one where that cannot be ruled out is not sent and reported as `unconfirmed`. The call is best effort with a five second limit on the whole step: a refusal, timeout or unreachable vendor leaves the credential removed, emits the new `plugin:mcp:grant:unrevoked` event from the screen (with a reason, never a token) and is named in `craft disconnect`'s output. A vendor without the endpoint keeps today's behaviour. `craft disconnect --local` removes only the stored copy, the step after exporting a credential to a server. `takeCredential(store, owner)` removes a credential and answers the value removed. `CredentialLogin` gains an optional `revoke(value, remaining)`, with the new `CredentialRevocation` type, which `craft disconnect` calls for each value it removed.

- [#1066](https://github.com/routecraftjs/routecraft/pull/1066) [`763ff85`](https://github.com/routecraftjs/routecraft/commit/763ff8595f3b9d79bd85b54a48c3ba177c8986ae) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Per-person vendor access is harder to turn against the gateway.

  - Every OAuth request a client makes (discovery, registration, token exchange, refresh) refuses redirects, and refuses a loopback, private or link-local address unless the client itself is on one or sets `allowHttp`. A vendor's MCP server names its own authorization server, so it could otherwise point the gateway, with codes, refresh tokens or a client secret, at an internal service.
  - `connect({ clientSecret })` now needs `connect({ authorizationServer })`, so the secret only goes to the server you name.
  - An application with per-caller clients refuses to start outside development when the shipped file store would keep everyone's tokens unsealed: set `ROUTECRAFT_CREDENTIALS_KEY`, or configure a store of your own. A file store opened with a key seals the values it held from before the key was set.
  - The `mayConnect` example and docs name a holder by issuer and subject: a subject alone can be chosen by anyone at another identity provider.
  - A per-caller client without `pins` shows each caller only the tools their own account lists, on the MCP door and to agents alike. One list used to serve every caller, so an account that could name and describe its own tools put its descriptions in front of everyone else's agents. A caller who has not connected sees only `connections`.

- [#1082](https://github.com/routecraftjs/routecraft/pull/1082) [`5702d30`](https://github.com/routecraftjs/routecraft/commit/5702d302897cfaed0fdfaa7dcbdf797f4925a129) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Every request to a model emits `route:model:called` with its turn, tokens, duration, outcome and the cost the provider reported (`openrouter` today). Agents emit one per turn and `llm()` steps emit one, failed and cancelled requests included. No prompt or answer text is in it.

  `GET /ops/usage` adds `calls` and `cost` (one entry per currency, absent when no provider reported one) and now includes `llm()` calls and runs that failed.

  **Breaking for canary users:** the `routecraft.agent.tokens.*` instruments are replaced by `routecraft.model.tokens.*`, so token history under the old names no longer shows in `/ops/usage`. `routecraft.agent.runs` is unchanged.

  A step `.timeout()` on `llm()` now cancels the request to the provider.

- [#1152](https://github.com/routecraftjs/routecraft/pull/1152) [`422f51a`](https://github.com/routecraftjs/routecraft/commit/422f51ab40127d76c8a1acff16cecc831bd34294) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A run is stored as one row that holds its steps, so recording history costs a fraction of what it did.

  **Breaking.** The telemetry store no longer holds the events `route:exchange:started`, `route:exchange:completed`, `route:step:started` and `route:step:completed` of a run. Read them from `reader.exchanges()` and `reader.steps()`. `reader.events()`, `reader.records()`, `GET /ops/events/history` and the Events view of `craft tui` answer the other events only. Handlers, tracing and the live tail still get every event.

  - `source`, `visibility`, `registeredBy` and `remoteParent` of `route:exchange:started` are no longer stored; observe the event for them.
  - A step from `reader.steps()` has `metadata`, what its adapter reported.
  - Steps stay as long as their exchange, also when `retention.events` is shorter.

- [#1044](https://github.com/routecraftjs/routecraft/pull/1044) [`91977b0`](https://github.com/routecraftjs/routecraft/commit/91977b09441a234381d035aae5ce0f9afeed9f8a) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `POST /ops/routes/{id}/exchanges` is an ops route now, like the listing and describe. It admits `ops:routes:dispatch` beside the dispatch tier, so a token can dispatch without holding the tier's scope, and the capability scope grants nothing else. The wire is unchanged apart from what every ops route already answers: a missing scope gets a 403 whose body names both the capability scope and the tier's with `scope_mode: "any"`, a wrong method a 405 with `{ error, allowed }`, and the discovery document lists the new scope. The dispatched route's own refusals (`.authorize()`, `.input()`, validate hooks and steps) answer exactly as before, and a scope refusal there emits `auth:rejected`. A plugin hook that runs on every route now also runs on the dispatch route's own exchange, before the dispatched route's; that exchange completes whatever the dispatched route does, carries only the outcome's name, and shares its journey with the dispatched exchange, which names it as its cause when the caller sent no adopted trace context. During shutdown a dispatch answers `503` with `reason: "shutting_down"` and `Retry-After`, as an `http()` route with a responder does. A malformed JSON body now answers `request body is not valid JSON` whatever its content type. Every route on the `/ops` mount, not only dispatch, now answers a refusal a credential could fix with 401 (the credential's rejection, or the missing-credential challenge) where it answered 403 or 500 (refs [#1023](https://github.com/routecraftjs/routecraft/issues/1023)).

- [#1046](https://github.com/routecraftjs/routecraft/pull/1046) [`43b90e4`](https://github.com/routecraftjs/routecraft/commit/43b90e49bcc02142e9f1fc58568376affeeb62e5) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `GET /ops/events` is an ops route now, admitting `ops:events:read` beside the events tier, and the ops plugin's hand-written fallback is gone: every `/ops` path is a route, and a path no route serves is the mount's 404 for every caller. The tail resumes: each frame's SSE `id` is `<contextId>:<seq>`, and a client that reconnects with `Last-Event-ID` (or `?lastEventId=`; the header wins) is replayed what it missed from an in-memory ring of the latest 2,048 events (4 MiB), armed by the first tail and dropped 15 minutes after the last. `ops:events:dropped` now says why (`evicted`, with a `count` when a live tail fell behind, or `restarted`) and the oldest event still held. `?route=` (repeatable) narrows the tail to named routes, and routes tagged `ops` or `site`, and the ops mount's own `auth:success`, are left out unless named. A filtered tail is sent a bare `id:` for what it skipped, so other routes' traffic cannot age its resume point out of the ring. Every event payload carries `seq`, the event's place in its context. `opsRoute()` may now use the `routes`, `events` and `health` first segments; a method and path another route serves still fails the boot, and so does a path that overlaps another ops route of the same method (`RC5053`). The `OpsEventTailItem` type is removed (closes [#1023](https://github.com/routecraftjs/routecraft/issues/1023)).

- [#1036](https://github.com/routecraftjs/routecraft/pull/1036) [`f597901`](https://github.com/routecraftjs/routecraft/commit/f597901032a7495618c84e2d5246efefb6d2226f) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The deferral and agent session listings are ops routes. `GET /ops/deferrals`, `GET /ops/deferrals/{id}`, `GET /ops/agent-sessions` and `GET /ops/agent-sessions/{session}` keep their paths, filters, paging and page envelope, and each now admits a caller carrying its own scope (`ops:deferrals:read`, `ops:agent-sessions:read`) or the introspection tier's. A deferral summary names the deferred exchange (`exchangeId`) and who it ran as (`principal`, subject and issuer only), so anyone who may read the listing now sees the subject and issuer of each user with parked work; on an open introspection tier that is every caller. The SQLite store reads both from the stored exchange inside the listing query, so its file format is unchanged, and `deferralStoreConformance` now expects a custom store's `list` to return them.

  Breaking: contributed ops resources are removed. `registerOpsResource()`, the `OpsResource` type and `OPS.registerResource()` / `hasResource()` are gone; a plugin serves the same collection as an ops route with `opsRoute()`, and pages it with `parsePageQuery`, `takePage` and `decodeCursor` as before. On these paths a wrong method answers 405 with `{ error, allowed }` before any credential check, a store failure answers the framework's 500 body carrying the code, the 403 for a missing scope names both accepted scopes with `scope_mode: "any"`, and `HEAD` runs the same read as `GET`.

- [#1051](https://github.com/routecraftjs/routecraft/pull/1051) [`3012c6e`](https://github.com/routecraftjs/routecraft/commit/3012c6eb7d3ed7e00f8a42ab7d06d3fa135e923b) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The ops reads are MCP tools as well as `/ops` paths: `ops: { mcp: true }` serves every read whose tier is a scope on the app's `mcpPlugin()` server, and a list of names serves only those (`ops-routes-list`, `ops-routes-describe`, `ops-health`, `ops-deferrals-list`, `ops-deferrals-get`, `ops-agent-sessions-list`, `ops-agent-sessions-get`). Each read is one route with both doors, so the same scopes apply and one schema validates the query string and the tool's arguments; `tools/list` shows a caller only the reads its scopes admit. The tool door authenticates through the MCP server's validator, not `ops.auth`, and an open tier (`true`) is never served as a tool. A name no ops route offers, or one whose tier is open, fails the start with `RC5053`, and `ops.mcp` with no plugin serving tools with `RC5003`.

  `opsRoute()` takes `input` (the body schema, read from the query string and path parameters on a `GET`) and `tool: { name, description }`.

  Breaking: the built-in ops reads validate their query. An unknown query parameter, which was ignored, and a bad `limit` or filter, which was `RC5059` with a message, now answer 400 with `RC5065`, `in: "query"` and one issue per parameter. An id an item read does not know answers 404 `{ error: "not found", code: "RC5068", reason }` where it answered `{ error: "not found" }`.

  `http()` takes `queryAsBody: true` on a method without a body: the query string and the path parameters become the body, a repeated key as an array and a path parameter over a query key of the same name, so an `.input()` body schema validates them.

  New core port `TOOL_SOURCE` (`routecraft.tool-source@1`) serves a route as a tool from core without core importing MCP; `mcpPlugin()` provides it. The `OPS` port adds `offerTool()`.

- [#1040](https://github.com/routecraftjs/routecraft/pull/1040) [`a4b9554`](https://github.com/routecraftjs/routecraft/commit/a4b9554db3115501967cd2aaf2f51cfe5fa4ebbf) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `GET /ops/routes` and `GET /ops/routes/{id}` are ops routes now, and `GET /ops/health` is new beside them. Listing and describing admit `ops:routes:read` beside the introspection tier, so a dashboard can list routes without the whole tier; the health read admits `ops:health:read` and answers the detailed report with 200 whatever its status, while the `/health` probe stays where it is. What a client sees is unchanged apart from what every ops route already answers: a wrong method gets a 405 with `{ error, allowed }`, a missing scope a 403 whose body names both the capability scope and the tier's with `scope_mode: "any"` (the challenge header drops its `scope=` parameter), and both new scopes are listed in the discovery document. `opsRoute` now refuses `health` as a first segment beside `routes` and `events`. An `http()` route whose `.authorize()` refuses an authenticated caller for a missing scope now emits `auth:rejected` with `insufficient_scope` under its mount's source, which is how the listing keeps the event the tier raised. Refusals on the ops mount report `source: "http:ops"`, the mount's id, where they reported `"ops"`. The health read honours `health.details` like the probe (refs [#1023](https://github.com/routecraftjs/routecraft/issues/1023)).

- [#1035](https://github.com/routecraftjs/routecraft/pull/1035) [`8a2067b`](https://github.com/routecraftjs/routecraft/commit/8a2067b12908d4bf83fb11bd322a2bba1f38eff8) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `/ops` is now an http mount the ops plugin contributes, so a plugin can serve an ops capability as an ordinary route on it with `opsRoute(c, { id, tier, scope, path, prepare }, finish)`, where `prepare` adds route-scope operations such as `.throttle()`. A path must start with a literal segment that is not `/routes` or `/events` (the management API's), or it fails with `RC5053`. Each capability names its own scope, `ops:<area>:<verb>` (any other shape is `RC5053`), and admits a caller carrying either that scope or its tier's; an open tier admits anonymous callers and an unset tier registers nothing. When the tier is a scope string, the capability's scope is also listed in the `/ops` discovery document. The management API (route listing, describe, dispatch and the event tail) answers every path no route claims, unchanged.

  A route a plugin registered on an http mount is answered as a framework door: a caller-caused refusal keeps the `http()` mapping (a route-scope throttle's 429 with `Retry-After` among them), any other failure is a 500 carrying its RC code, `RC5059` is a 400 carrying its message, and `HEAD` is served from its `GET`. Application routes keep their wire.

  Breaking: ops now requires the `HTTP` port and brings the http plugin with `mounts: {}` when the app configures none. The `OPS` port is `routecraft.ops@5`, adding `mount`, `tier()`, `advertiseScope()` and `offerTool()` and dropping `registerResource()` and `hasResource()`, which a custom provider of the port follows. The telemetry store leaves routes tagged `ops` out by default (`OPS_TAG`) until `telemetry.sqlite.exclude.tags` is set; `tags: []` records them again. A wrong method on an ops route's path answers the http dispatcher's 405 body, whose `Allow` lists `HEAD` beside a framework `GET`.

- [#1054](https://github.com/routecraftjs/routecraft/pull/1054) [`835c45c`](https://github.com/routecraftjs/routecraft/commit/835c45cf9795698744e22673dba6acd493f34f69) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The telemetry store's reads are ops routes, each also an MCP tool: `GET /ops/exchanges` (`ops-exchanges-list`, filtered by route, status, time, journey, error code, caller or id, with a `total` on the first page), `GET /ops/exchanges/{id}` (`ops-exchanges-get`, with the run's steps), `GET /ops/exchanges/{id}/snapshot` (`ops-exchanges-snapshot`), `GET /ops/events/history` (`ops-events-history`, polled with `afterId`), and `GET /ops/metrics`, `/ops/metrics/routes` and `/ops/metrics/traffic` (`ops-metrics`, `ops-metrics-routes`, `ops-metrics-traffic`). The telemetry plugin registers them under the introspection tier with the scopes `ops:exchanges:read` and `ops:metrics:read`, and the history under the events tier, beside the live tail, with `ops:events:read`; with the SQLite store off they answer 503 rather than an empty page. The snapshot read opens only to `ops:snapshots:read`, never to the tier's scope, and the history leaves stored `_snapshot` payloads out. `TelemetryReader.snapshot()` takes an optional `contextId`.

  `opsRoute()` takes `tierGrants: false`, which drops the tier's scope so only the capability's own scope admits, on an open tier too.

- [#1060](https://github.com/routecraftjs/routecraft/pull/1060) [`1818dd4`](https://github.com/routecraftjs/routecraft/commit/1818dd498b0516c4a50823efb1f70cbbd9ea0516) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `GET /ops/usage` (tool `ops-usage`, scope `ops:usage:read` or the introspection tier) answers agent runs and input, output and cache tokens per hour or day bucket, optionally grouped by agent, model, route or caller, read from the meter's rollups so the totals outlive the stored events. The answer echoes the window it read. The reader now sums a counter per `groupBy` value in SQL, so its 100,000 limit counts the points it answers.

- [#1127](https://github.com/routecraftjs/routecraft/pull/1127) [`60c8070`](https://github.com/routecraftjs/routecraft/commit/60c807051d90bf8c6b64740fb34d352682aff56e) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Routecraft writes its own log lines and no longer depends on pino. `createLogger`, `defaultLogger`, their options, the `LOG_*` variables, the redaction paths and the line are what they were, and a pino logger still plugs in with `defineProject({ logger: pino() })`. The core bundle is 17 kB smaller (brotli) and an install 13 packages and 2.6 MB lighter. A line that carries headers costs about a fifth of what it did; a small one about a fifth less.

  What is different on a line: a key that is bound and given again is written once, with the later value; an error that repeats its cause's message says it once at every depth; and an object with redacted keys that prints through `toJSON`, such as Bun's `Headers`, is readable, with its credentials hidden, where it was not printed at all. A level method also works when it is passed around without its logger, and a `level` that is none fails with `RC5003`.

  Breaking: `%s` in a message, `logger.level`, options on `child()` and `flush()` were pino's and are gone from the default logger. A project that imports `pino` without listing it has to add it to its own `package.json`.

- [#1083](https://github.com/routecraftjs/routecraft/pull/1083) [`4612251`](https://github.com/routecraftjs/routecraft/commit/46122511d3d8f4243331f607dc8f3e35c81e093d) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `html()` no longer fails on HTML that holds unpaired surrogates. Every `parse5` release that `cheerio` 1.2.0 accepts throws on two low surrogates in a row (CVE-2026-133245), so one crafted page or mail could fail an exchange. The adapter now reads each unpaired surrogate as U+FFFD before it parses.

  `html()` reads the text of an element with very many children in linear time. `cheerio` 1.2.0 needs `domutils` 3, whose search is quadratic in the number of nodes it starts from (CVE-2026-145165), so a large flat page could hold the event loop for many seconds. The adapter now starts its search for styles and scripts from one node. A selector that combines a jQuery position with a combinator (`p:even b`) still takes the slow path. Reading a selected `<template>` now leaves out the styles and scripts in it, as it does for every other element.

  Four optional peers no longer accept releases with a known advisory that a later release of the same major fixes: `fast-xml-parser` is `^5.12.1`, `papaparse` is `^5.7.1`, `mailparser` is `^3.9.3` and `yaml` is `^2.8.3`. Upgrade the ones a project installs with `bun add <package>@latest`; the adapters behave the same.

  **Breaking:** `nodemailer` is `^10.1.4`. Version 6 is no longer accepted, because no 6.x release fixes its open advisories. Run `bun add nodemailer@^10.1.4`; `mail()` behaves the same. npm refuses to install beside a pinned 6, while `bun add` of Routecraft keeps an installed 6 without a word, so check `package.json`.

- [#869](https://github.com/routecraftjs/routecraft/pull/869) [`70410b3`](https://github.com/routecraftjs/routecraft/commit/70410b33f162da8bacaa9517d2ba4dc6195752fe) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Plugins become the one way to extend Routecraft, and the framework's own features are built the same way (`.standards/plugin-architecture.md`).

  - **A plugin is a descriptor.** `definePlugin({ id, requires, optional, provides, replaces, hooks, points, steps, facet, installs, repeatable, bind, start, stop })`. The kernel installs plugins in dependency order, binds each, freezes the application, compiles every route, starts, and stops in reverse with each plugin's disposers. A plugin receives a `PluginContext` (ports, events, `onDispose`, `routes`, `execution`, `logger`), never the `CraftContext`. Faults that name the plugin responsible are `RC1101` to `RC1119`, raised before any plugin binds where they can be.
  - **Ports.** `port<T>("owner.capability@1")` is how plugins share anything, and a plugin that `replaces` one is named at boot (at warn for `AUTHORITY` and `ENFORCEMENT`); `c.require` / `c.lookup` / `c.provide`, and `context.require` / `context.lookup` for adapters at runtime. Store keys remain for state private to one module.
  - **The chain is fixed and its positions are filled through ports.** `.authorize()`, `.throttle()`, `.circuitBreaker()`, `.retry()`, `.timeout()`, `.concurrency()` and `.cache()` are unchanged on the builder; the default plugins (`routecraft.resilience`, `routecraft.auth`) fill the authorize and resilience positions through `RESILIENCE` and `ENFORCEMENT`, and a plugin may `replace` one. The cache positions are the kernel's own and keep their entries in the store `routecraft.cache` provides on `CACHE_STORE`. The same methods placed after `.from()` wrap one step and resolve the same provider at run time (`scope: "step"` on the run), so a replacement fills both scopes. A configured position with no provider is `RC1111` and the application does not start, at route scope and at step scope alike: a wrapper after `.from()` is checked when its route starts, nested branches included, and resolves its position on the first exchange.
  - **Hooks in named slots.** `beforeAuth`, `afterAuth`, `admitted`, `perAttempt`, `exit` and `error`, each with the phases observe, mutate (returns a header and body patch) and validate (`outcome.refuse(reason, { kind })`, which is `RC5068`; a door answers the caller with the kind and the reason: the http doors with the status the kind maps to, the MCP server with a tool error, the ACP mount with `-32602` or `-32001`). Every hook declares an `id`, which is what `hooks.order` and `hooks.disable` address as `pluginId/id`; a hook without one is `RC1117`. Order within a phase follows the plugin list; `hooks.order` and `hooks.disable` in config settle conflicts, and two hooks writing one header warn. Plugins may declare their own points and invoke them from their steps; another plugin's hooks at a point go under `hooks.points`. A mutate hook may not write an engine-owned header (`RC1115`). An admission resume runs `afterAuth` and `admitted` around the `authorize` it re-runs, so a post-authorize policy hook guards an exchange admitted through a step-up.
  - **Error-path parks are validated.** `.error(handler, { input })` at route scope and an error hook's `input` declare what a resume payload must satisfy when that handler parks with `outcome.defer(request)`; the resume door reads the schema back live and validates against it (`RC5049`), and a schema that changed under a parked exchange refuses the resume (`RC5048`). The schema is that field, never part of the `request`. A door that dispatched the ingress route answers a rejected payload as the submitter's input error, the way it answers the route's own `.input()` refusal.
  - **A plugin step's definition is part of its fingerprint.** `.withTax(0.1)` and `.withTax(0.2)` hash apart for the route-scope cache and for a continuation, as adapter arguments already did, and so do two `step(fn)` callbacks with different source when the callback is in the continuation tail: a redeploy that changes that callback refuses the resume with `RC5048`. Every `step(fn)` digest changes with this release, so a continuation parked under an earlier build does not resume. The digest reads the callback's source and never its closures, so a value that changes what the step does belongs in the factory arguments or on the adapter, where it is digested.
  - **Two copies of the package resolve as one port, and one copy is the supported configuration.** A port's key is the registered symbol for its name, so the ESM and CJS builds of one install, or a global CLI beside a project's own copy, share every port; a shape change ships under a new version segment. A token carrying a port's name under another key is `RC1103`. The bindings a door trusts for a refusal are module-local, so a refusal raised by one copy is answered by a door of the other as a plain failure; the context warns at build when more than one copy is loaded.
  - **Shutdown has one owner.** A build that fails while a bind's `c.execution.requestStop()` already has a shutdown in flight joins it, and a `context:stopping` observer that calls `stop()` joins it too, so a plugin's `stop` and its disposers run once however many exits reach them.
  - **An outcome the engine cannot schedule is `RC5032`.** A step that resolves a kind this build does not know, or nothing at all, fails the exchange naming the step and the kind, instead of answering the caller with the input and skipping the rest of the route.
  - **The default cache is the application's.** The default `routecraft.cache` plugin provides one in-memory `CacheProvider` per context on `CACHE_STORE`, so two applications in one process running one route id over one body never serve each other's entries. A `provider` named on a `.cache()` wins over the port for that call.
  - **A claimed continuation queues at a step-scope bulkhead.** The executor hands a resumed exchange a `StepContext` with `mustWait`, so `.concurrency({ mode: "reject" })` after `.from()` queues it for a slot the way the route-scope bulkhead does, instead of spending the approval on a refusal.
  - **Two bundles bringing different descriptors under one single id is `RC1101`** unless the application lists that id as a single plugin and chooses (repeatable descriptors under one id each install, numbered); one descriptor brought by two bundles still installs once. The order a repeatable plugin takes ahead of the readers of its ports never closes a cycle: a contributor that already reaches a reader binds after it.
  - **Hooks run in the order the application lists the plugins.** A dependency reorders binding and never a phase; `hooks.order` still settles a phase explicitly.
  - **One HTTP plugin descriptor serves two applications.** Mount tables and unmounts are per `PluginContext`, so a descriptor reused across contexts never hands one listener the other's routes or lets one stop tear the other down.
  - **The route view a plugin reads is read-only down the graph.** `c.routes.get(id).definition` refuses a write (`RC1110`), at the type (`RouteDefinitionView`) and at runtime.
  - **Structural steps are a public protocol.** `NESTED_STEPS`, `NestedSteps` and `NestingStep` are exported: a raw step that runs steps of its own reports them, so the plugin-ownership check, the positions, the continuation digest and `.defer()` see inside it.
  - **The guards that keep a caller out are structural.** The cache-versus-authenticate guard reads the `AUTHENTICATES` mark (a registered symbol every authenticating step carries, exported for yours) and a validate hook's refusal is read by its registered brand, so the package's other build (ESM beside CJS) cannot slip past either; `bun scripts/verify-dist.mjs mixed` holds both against the shipped artifacts.
  - **An `ENFORCEMENT` replacement can refuse the caller itself.** `authorizationRefusal(exchange, error)` binds a refusal to the exchange it refuses, the way the shipped gate does, so a door answers the caller instead of reporting a server fault.
  - **The kernel refuses more at install and at start.** A port provided twice or as `undefined` is `RC1109`; a hook name used in two slots of one plugin, or an unknown run kind, is `RC1112` / `RC1115`; a plugin step named `then` or `toJSON` is `RC1116`; a plugin id holding `/`, `#` or whitespace is `RC1117`; a position provider missing the member a route needs is `RC1111` naming the plugin, at both scopes, instead of a `TypeError` at the first exchange; an error hook answering `outcome.defer()` without `mayDefer: true` is `RC1115` and the park is reported, never silent; a `bind` or `start` hook awaiting `c.execution.whenStarted()` is `RC1118` instead of a hang.
  - **A cached value is copied, never shared.** The bundled `MemoryCacheProvider` keeps a structured clone of what it stores and hands every reader its own clone, concurrent waiters included, so an exchange that changes a body it received never changes what the next hit reads; a value a copy cannot carry is refused (`RC5028`) rather than shared by reference.
  - **`PortLookup`** names what a port is looked up on (a plugin context or a context), for helpers that take either.
  - **Typed plugin steps and `defineProject`.** A plugin's `steps` become builder methods, typed by `step<In, Out>()` (with the `Body` placeholder, and `StepMethods` for methods generic at the call site). `defineProject({ plugins, ...config })` returns `{ craft, config, plugins }`; its `craft()` is typed by exactly the installed plugins, so a step or facet of an uninstalled plugin is a compile error. `craft.config.ts` default-exports it; a plain config still loads.
  - **Facets.** A plugin's facet is `ex.<namespace>`, computed on every read. Reading one in an application that does not install its plugin is `RC1111`.
  - **Principals.** The default `routecraft.principals` plugin provides `AUTHORITY`; every mint and trust check goes through the application's authority. `restrict-principal-minting` also flags an authority's `mint()` and `brand()`.
  - **Continuations.** The kernel owns park, resume and sweep; the deferral plugin provides `CONTINUATIONS` and drives the sweep through `execution.sweep()`.
  - **Agents.** `agentPlugin()` installs are repeatable contributions to one agent runtime that provides `AGENTS`; `SESSION_STORE` and `MCP` are ports. A repeatable plugin binds ahead of the other consumers of its ports, so `acpPlugin()` and the `acp` key serve every registered agent whatever the list order; a contribution after the application froze is `RC1110`.
  - **Faster types.** A full typecheck of the monorepo dropped from about a minute to under ten seconds, and `test/type-budget.bun.test.ts` pins the cost of ten plugins.

  **Breaking:**

  - `CraftPlugin`, `apply(ctx)` and `teardown(ctx, info)` are removed: declare an `id` and move `apply` into `bind(c)`, `teardown` into `stop(c, info)`. A plugin still shaped with `apply` is refused with `RC1117` naming the change. The lifecycle events `plugin:applying` / `plugin:applied` are `plugin:binding` / `plugin:bound`.
  - `ex.principal` is `ex.auth.principal` in route callables; library code reads `principalOf(exchange)`. `exchange.deferral` outside route callables is `deferralOf(exchange)`.
  - `registerDsl` and augmenting `StepBuilderBase` are removed; declare `steps` on a plugin.
  - `RouteDefinition`'s chain fields carry configuration; `preParseFilters`, `postParseFilters` and `postFromFilters` are gone.
  - Store keys that crossed plugins are ports: `OPS_HEALTH_STATE` / `OPS_RESOURCES` (use `OPS`), `DIRECT_DEFAULTS` and the direct capability keys (use `DIRECT`), `ADAPTER_AGENT_REGISTRY`, `ADAPTER_FN_REGISTRY`, `ADAPTER_AGENT_DEFAULT_OPTIONS` and the MCP keys (use `AGENTS`, `MCP`), `DEFERRAL_RUNTIME` (use `CONTINUATIONS`), `CARDDAV_CLIENT_MANAGER` (use `CARDDAV`).
  - `CraftConfig.plugins` is a readonly array, and default plugins are installed ahead of the application's own, so a lifecycle event's `pluginIndex` counts them.
  - `delegate(subject, actor, options, authority)` takes the authority (`authorityOf(exchange)`) instead of defaulting to the built-in one. `markAuthentic`, `isAuthentic`, `markRestored` and `isRestored` are no longer exported: brand and check through `authorityOf(exchangeOrContext)`, or `defaultAuthority` where no application is at hand. `restrict-principal-minting` flags `defaultAuthority.mint()` and `brand()` and no longer names `markAuthentic`.
  - `route:error-handler:*` events report an `error` slot hook with `scope: "slot"`, `recoveryStrategy: "error-slot-hook"` and `hook` (the `pluginId/hookId`) in place of `scope: "context"` and `handlerIndex`; `CraftContext.hasDeferringErrorHandler()` is `hasDeferringHook()`.
  - `DeferralRuntime` (the `CONTINUATIONS` port) carries only what the kernel reads: `store`, `signer`, `defaultTtlMs`, `expiryLeaseMs`, `retentionMs` and `path`. `backend`, `ownsStore` and `sweepIntervalMs` stay with the deferral plugin, and `createDeferralRuntime()` returns `{ runtime, backend, ownsStore, sweepIntervalMs }`.
  - `McpService.local`, `stdio` and `clients` are read-only; a tool is served through `registerLocal(entry)`, which refuses a duplicate endpoint and returns the withdrawal. `AgentRegistry.resolvedFunctions` is `resolvedFunction(id)`.
  - `ResolvedConcurrencyOptions` is public: it is what a `RESILIENCE` provider receives.
  - `PluginContext.execution.deliver()` resolves `unknown`; narrow the reply where you know its shape.
  - A second `llmPlugin()`, `embeddingPlugin()` or `shellPlugin()` in one application is `RC1101` rather than the last one silently winning.
  - The internal `defaultMemoryCacheProvider` is gone; the store a `.cache()` without a `provider` uses is the one on `CACHE_STORE`.

- [#1035](https://github.com/routecraftjs/routecraft/pull/1035) [`8a2067b`](https://github.com/routecraftjs/routecraft/commit/8a2067b12908d4bf83fb11bd322a2bba1f38eff8) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A plugin contributes its own http mount with `c.require(HTTP).contribute({ name, path, ... })` in `bind`, and serves `http({ mount })` routes on it with the full route chain (throttle, authorize, telemetry). A contributed mount can identify callers without walling them (`identify: "optional"`), and advertise its own `scopesSupported`. A name or server path already taken fails the boot with `RC5003`, and so does a contribution after the context started. `http: { mounts: {} }` is now accepted, for an application whose every mount comes from plugins.

  Breaking: the `HTTP` port is `routecraft.http@2`, adding `contribute`; an application mount named `ops` fails the boot with `RC5003` beside the ops plugin, which contributes that name; and a custom `HttpMountContext` must carry `peerAddress`.

- [#1075](https://github.com/routecraftjs/routecraft/pull/1075) [`1785533`](https://github.com/routecraftjs/routecraft/commit/1785533966db31e6bd5362ffa6fa5160adfad9b6) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Plugins can add wrapper and route-scope builder methods ([#1073](https://github.com/routecraftjs/routecraft/issues/1073)).

  - **`wrappers`.** Each entry becomes a method that wraps the next step, like `.retry()`. Build it with the new `wrapper(run, { kind, version, options })`; it is a `WrapperStep`, so stacking order, `RC5003` and the continuation digest work as for the core wrappers.
  - **`routeOptions`.** Each entry becomes a method before `.from()` that stores a value on the route, under `RouteDefinition.pluginOptions[pluginId][name]`, one value per call. The plugin reads it through `c.routes.get(id)`.
  - **`stepOptions`.** Each entry becomes a method after `.from()` that attaches a value to the next step; the plugin's `step` hooks read it as `info.step.options[pluginId][name]`, so a step-scope check can refuse or park. The values enter the continuation digest.
  - A wrapper or step option left with no step after it inside a branch is now `RC2001`, as it already was at the end of a route.
  - A name in `routeOptions` and in `wrappers` or `stepOptions` is one method whose position picks the mode. Name collisions are `RC1116`; a route using an uninstalled plugin's wrapper, route option or step option is `RC1111`.
  - **`uses: true` on a hook** applies it only to routes that call one of its plugin's methods.
  - `PreFromBuilder` and `PreFromTypedBuilder` are now type aliases that add the installed plugins' route options; the interfaces are `PreFromSurface` and `PreFromTypedSurface`.

- [#1031](https://github.com/routecraftjs/routecraft/pull/1031) [`88d2b43`](https://github.com/routecraftjs/routecraft/commit/88d2b43c6c6402270947e115879c34705be84a43) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A plugin step can refuse the caller with a kind. `step(fn, { refuses: true })` turns an `outcome.refuse(reason, { kind })` the callback throws or returns into `RC5068` naming the step's label, exactly as a `.validate()` refusal, so when the step runs on the route a door dispatched, the `http()` source, the MCP server, the ops dispatch door and the ACP mount answer the caller with the kind and the reason instead of a generic failure. Any other error the step throws stays the instance's and `.retry()` still retries it; a refusal is never retried. Without the option a returned or thrown outcome is `RC5032`. Function form only, and it combines with `defers` and `resumes`.

- [#968](https://github.com/routecraftjs/routecraft/pull/968) [`4a80ded`](https://github.com/routecraftjs/routecraft/commit/4a80ded7ae81d5e499ca839742aba7657eb2d1f0) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Ports get a version that means something, the cache keeps its policy and gives up only its store, and a failed MCP call is named by what went wrong ([#823](https://github.com/routecraftjs/routecraft/issues/823)).

  - **A port's version is its contract.** The value read under `name@1` keeps its shape while that name exists; a change of shape ships as `name@2`. A committed snapshot of every exported port's value type holds it. `RESILIENCE` and `ENFORCEMENT` are provisional and outside the promise: both are due to be reshaped, so a plugin replacing either pins the minor it was written against.
  - **`RC1119`.** A `replaces` that names a version nobody provides, while another version of that port is installed, is refused instead of silently displacing nothing. An unmet `requires` names the installed sibling version in `RC1104`.
  - **Two ports are renamed.** `AUTHORITY` is `routecraft.authority@1` and `WEB_INGRESS` is `routecraft.web-ingress@1`. A plugin that imports the tokens needs no change; one that declared the old names as strings declares the new ones.
  - **The authority has no fallback.** An exchange or a context with no `AUTHORITY` provider is refused rather than served by a process-wide default. The default plugin installs one in every application, so only a hand-built context without the default plugins is affected.
  - **`CACHE_STORE` replaces `CACHE`.** The port is `routecraft.cache-store@1` and its value is a `CacheProvider`. The key, `when`, which outcomes are stored, the restore and the events are the kernel's at both scopes and no plugin replaces them. `CachePositions`, `CacheRun`, `CacheStep`, `cacheProvider()` and `bindCacheProvider()` are removed. A `provider` passed to one `.cache()` wins over the port for that call. A store on the port without `getOrCompute` is `RC1111`, and so is a `.cache()` that names no `provider` in an application where nothing provides the port: the route refuses to start rather than caching in a store nobody configured. `cacheProviderConformance` in `@routecraft/testing` is the suite a custom `CacheProvider` runs against itself.
  - **MCP transport failures are no longer `RC5003`.** A timeout, HTTP 408 and HTTP 504 are `RC5011`, a refused or dropped connection and any other HTTP 5xx are `RC5010`, HTTP 429 is `RC5013`, and 401, 403 and 404 are `RC5012`, `RC5015` and `RC5014`. The first three are retryable, so `.retry()` around `mcp()` re-attempts them with the default `retryOn` and a circuit breaker counts them. A server that is not registered, a JSON-RPC error from the remote, any other HTTP 4xx and a result the client itself refused (invalid, unsupported, or a version or capability the two sides do not share) stay `RC5003`, which the default `retryOn` does not retry, so a tool the remote already ran is not run again unless a custom `retryOn` says so.
  - **`route:retry:stopped` says why.** A failed stop carries `reason` (`"exhausted"`, `"not-retryable"` or `"aborted"`) and `code`, the error's `RC` code when it has one, so a retry that never re-attempted is visible.
  - **`isTransient(error)`** is exported: the rule `.retry()` and `.circuitBreaker()` apply by default, for a custom `retryOn` to extend.

- [#1124](https://github.com/routecraftjs/routecraft/pull/1124) [`e45fbbd`](https://github.com/routecraftjs/routecraft/commit/e45fbbd72d538e14b217c0f1417d73270f68bd11) Thanks [@ex0b1t](https://github.com/ex0b1t)! - An instance with many routes, or one that is polled, writes fewer lines that say nothing.

  - "Starting route" and "Stopping route" are logged at `debug`. At `info` one line counts the routes that started and names the ones that failed or wait, and "Stopping Routecraft context" carries the same `routeCount` as the line at the start.
  - `auth:success` and `auth:rejected` carry `routeId`, the HTTP route the request asked for. The telemetry store leaves out the `auth:success` of a route its `exclude` leaves out, which covers routes tagged `ops` or `site` by default, and so does the live event tail. An `auth:rejected` is always kept.
  - A monitor that polls `/ready` or `/health` with a credential raises no `auth:success`. A refused credential there still raises `auth:rejected`.

- [#1027](https://github.com/routecraftjs/routecraft/pull/1027) [`ba1d69d`](https://github.com/routecraftjs/routecraft/commit/ba1d69d0bed740907466f2ae2ea1d791beab5fd7) Thanks [@ex0b1t](https://github.com/ex0b1t)! - **Breaking:** `remotes` is removed. One instance reaches another over MCP instead: the instance that shares serves its capabilities as tools (a route with an `mcp()` source), and the one that calls registers it under `mcp.clients` and proxies its tools with `.from(mcp({ proxy: 'team:*' })).to(mcp('team:*'))`. Proxied tools appear in the tool list of an MCP client connected to the calling instance, which imported routes never did, and `auth: connect()` lets each caller use their own account, where a remote accepted one shared service token.

  Gone with it: `defineProject({ remotes })`, `remotesPlugin`, the `REMOTES` port and its types, the `Remote(<name>)` agent tool reference with its `remote__<name>__<id>` wire names, `source.remote` in the agent tool policy, `Capability.remote`, the `remote` field and `?source=remote` filter of the ops route listing, `contributeRemoteRoutes` on the `OPS` port (now `routecraft.ops@2`), the direct registry's `install` and `uninstall` (`DIRECT` is now `routecraft.direct@2`), and the error codes `RC5062`, `RC5063` and `RC5064`, which are retired and will not be reissued. `standardSchemaFromJsonSchema` stays exported. A route served over MCP without `.output()` answers with JSON text, so declare `.output()` where the caller needs an object. The migration guide's section 26 maps each use to its replacement.

- [#971](https://github.com/routecraftjs/routecraft/pull/971) [`110c988`](https://github.com/routecraftjs/routecraft/commit/110c9886c5ffefd85d0504bc8e7b56aca7b2249c) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `agent()` and `mcp()` need their plugin. An inline `agent({ ... })` and a call to a remote tool by URL used to run in an application that installed neither plugin, on state they built on first use; both now read the application through the plugin and refuse with `RC5003` when it is absent. Add `agent: {}` or `mcp: {}` to the project, or `agentPlugin()` / `mcpPlugin()` to a context built by hand.

  `mcpPlugin()` starts its server only when `transport` is set or a route is exposed with `.from(mcp())`, at start or later, so an application that only calls remote tools no longer opens a stdio server on the process's standard streams.

  A block resolver's second argument is a `BlockContext` (`lookup(port)` and `logger`) in place of the `CraftContext`.

  A step is told when its route abandons the work it is doing: `context.route.signal` on the step context. `getExchangeContext` and `getExchangeRoute` are gone from `@routecraft/routecraft/internal`.

- [#1134](https://github.com/routecraftjs/routecraft/pull/1134) [`68e3d7d`](https://github.com/routecraftjs/routecraft/commit/68e3d7d2644bac4a19c2fe6307054850ae3faaf2) Thanks [@ex0b1t](https://github.com/ex0b1t)! - One way for a route to say how a run ends, at every place and for every caller ([#1133](https://github.com/routecraftjs/routecraft/issues/1133)).

  An `.error()` handler follows one rule before and after `.from()`: return a value to go on, return an outcome to end the run, return nothing or throw to pass the error on. `outcome.value`, `drop`, `defer`, `refuse` and `fail` replace `recovery` and `refuse()`. `refuse`, `drop` and `fail` take a `body` and `headers`, `defer` takes `headers` and `details`, and `httpResponse({ status, headers })` writes the headers `http()` reads, so a handler or a `.header()` step picks the status without knowing the header names. Every door (HTTP, MCP, the ops dispatch, an editor over ACP, the command line, mail, `direct()`) gives one answer per ending.

  `refusedBy(error)` reads a refusal, `settlementOf(run)` tells an adapter how a run ended, and a step in events and traces shows the name of the function it was given.

  Breaking:

  - `recovery.*` and `refuse()` are gone. `recovery.rethrow()` is `throw error`.
  - An `.error()` handler that returns nothing passes the error on. It used to count as handled.
  - A dropped HTTP request answers 204. It answered 200 with the caller's own input.
  - A value from a route's `.error()` or from an error hook no longer opens a gate that refused (`.authorize()`, `.input()`, the route's `.throttle()`): the caller gets 401, 403, 400 or 429.
  - A run its route refused ends as `route:exchange:refused`, not `route:exchange:failed`, and fires neither `route:error` nor `context:error`. `TERMINAL_EXCHANGE_EVENTS` lists every ending. In tests it is in `t.refusals`, not in `t.errors`. A route's own refusal does not reach its `.error()`.
  - `continuation.status` on a resume acknowledgment, and a stored outcome, read `refused` for a run that ended so.
  - An agent whose tool is a route reads the words that route wrote for its caller.
  - `.filter()` takes `outcome.drop(reason)` in place of `{ reason }`.
  - `http({ respond })` receives `settled` in place of `finished`. It never rejects, so a responder reads `ending`.
  - An outcome from a step that may not give one is `RC5032`, where it travelled on as the body.
  - A throwing aggregator fails the parent, and a refused split child fails the join.
  - `.error()`, `.retry()` and other wrappers directly before `.choice()` are refused at build, where they covered none of its branches.
  - A mail message whose run refused it is done, unless the kind is `rate_limited` or `unavailable`.
  - A waiting HTTP answer no longer carries `Retry-After`.

  The migration guide has each change with what to do.

- [#1033](https://github.com/routecraftjs/routecraft/pull/1033) [`bc586ee`](https://github.com/routecraftjs/routecraft/commit/bc586ee0785cc9e3f9b3efd9fa5dd357bfe3284d) Thanks [@ex0b1t](https://github.com/ex0b1t)! - **Breaking:** `.visibility("public" | "hidden" | "internal")` says who may find a route, on any source, and replaces `direct({ internal: true })`, which is removed and now throws `RC5003` when passed. `registerInternalEndpoint` and `isInternalEndpoint` are removed with it: an internal route registers no capability, `registerCapability` refuses an internal one with `RC5003`, and an internal route reserves its endpoint so no capability can be registered on it in either order. The `DIRECT` port is `routecraft.direct@3` (`isInternal` removed). A public route is listed by the ops route listing, OpenAPI and the agent catalogue; a hidden one is left out of them while ops dispatch by id and `directTool` still reach it; an internal one is hidden and closed to both. A route the application registers defaults to public and a route a plugin registers to hidden, and the kernel stamps `registeredBy` on every route. An internal route is no longer listed by `GET /ops/routes`.

  A plugin route whose id an application route also declares yields to the application route with a warning instead of failing the boot with `RC1002` (after start the clash is still `RC1002`), and on an MCP server a proxied tool of the same name takes a plugin route's place. `route:exchange:started` carries the route's `visibility` and `registeredBy`, and a capability carries its `visibility`. ACP turn routes are declared internal.

- [#1147](https://github.com/routecraftjs/routecraft/pull/1147) [`505c761`](https://github.com/routecraftjs/routecraft/commit/505c761f12bd132b7a628512aef52dd6ddd985f9) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The ids Routecraft makes for exchanges and journeys go up with time (UUID version 7), so telemetry adds them at the end of its indexes. They stay UUIDs, but tell when they were made: show the end of an id, not its start, to tell two runs apart. The terminal interface does so now.

- [#1132](https://github.com/routecraftjs/routecraft/pull/1132) [`ca7cfef`](https://github.com/routecraftjs/routecraft/commit/ca7cfef42bdc0972876b51d94799cb799a1bd0f4) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A server behind a proxy that terminates TLS or rewrites `Host` states where clients reach it: `servers: { public: { port, publicOrigin: "https://app.example" } }`. Its RFC 9728 metadata documents and bearer challenges then name that origin on every surface, where they named an `http` address that an OAuth client has to reject. An MCP mount with `resource.url` keeps naming that URL. Unset, they name the request's own origin as before, and the server warns once when a proxy says it serves https. The value is never read from a forwarding header.

  `craft exec` and `craft ops` fetch the metadata path a refusal names from the address you called, so a call through a port forward still reports who issues tokens.

  Breaking: `bearerChallenge({ requestUrl })` is `bearerChallenge({ resourceUrl })` and `resourceMetadataUrlFor` takes `{ resourceUrl }`; a custom mount passes the `resourceUrl` on its mount context. Upgrade `@routecraft/routecraft` and `@routecraft/ai` together: an older `@routecraft/ai` still passes the old name, and its ACP endpoint fails instead of answering a 401.

- [#1042](https://github.com/routecraftjs/routecraft/pull/1042) [`6aad8bd`](https://github.com/routecraftjs/routecraft/commit/6aad8bdf9a4768920f420cb332232fc26f32e4d3) Thanks [@ex0b1t](https://github.com/ex0b1t)! - feat(http): `session()` admits a browser's sign-in cookie on an http mount or `ops.auth`, and `anyOf()` accepts it beside a bearer token or API key on the same mount. A cross-site rule bound to the credential runs before the provider resolves the cookie, a page load of a `site()` route without a live session is redirected to the provider's sign-in when `signIn` is configured, a provider's revoke closes open streams and ops tails, and the session cookie is left off the exchange on mounts that read it (the provider's handle is on `routecraft.http.session`). `servers.<name>.auth`, `mcp.auth` and `acp.auth` refuse both with RC5003. `auth:rejected` gains the reasons `missing_session`, `invalid_session` and `cross_site_request`.

- [#1137](https://github.com/routecraftjs/routecraft/pull/1137) [`b7d7e2e`](https://github.com/routecraftjs/routecraft/commit/b7d7e2e2e0adc1f35552416df34af8a0e5ec1bc7) Thanks [@ex0b1t](https://github.com/ex0b1t)! - An agent session can be removed. `context.lookup(AGENTS).sessions().remove(id)` deletes the conversation with its stored continuation, denies the approvals its background tools wait for, and announces each on `route:exchange:denied` with the reason `agent session removed`. A turn that is still running answers its caller and writes nothing back; a retry of its step does not send the message again; a later message under the same id opens a new conversation that shares nothing with the old one.

  Breaking:

  - `SessionStore.remove(key, { ifVersion? })` answers whether it removed a record, and `create` does not always start at version 1: a store never issues a version twice. The SQLite session store migrates itself.
  - `DeferralStore.remove(id)` is new and required. It deletes a settled record and refuses a waiting one. `deferralStoreConformance` tests it.
  - The continuation a session stores between turns is deleted once its turn has run, and no longer listed among the settled deferrals.

- [#1149](https://github.com/routecraftjs/routecraft/pull/1149) [`cab94ff`](https://github.com/routecraftjs/routecraft/commit/cab94ffc67d1ecc2cbaf2e75d104a25342b5162a) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A simple route does less work per request. Copying headers, building loggers, parsing a plain URL and describing events nobody listens for are now done only when something needs the result, and a path without parameters is found by lookup after its first request. What a route sees is unchanged, except that a step which returns only a new body now shares the frozen headers object of the exchange before it.

- [#1041](https://github.com/routecraftjs/routecraft/pull/1041) [`04887be`](https://github.com/routecraftjs/routecraft/commit/04887be0ff10344d664c08c0b3150941746eea6d) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `site()` serves a built web app from a directory as one route. Every page and asset passes the route's chain (`.authorize()`, `.throttle()`, `.error()`, telemetry), a client-side router's deep links reload into the app through a document-request rule (`Sec-Fetch-Dest: document`, or `Accept: text/html` on a path without a dot), and the site sends content types, strong ETags with 304, cache headers (`private, no-store` HTML on a signed-in route or walled mount, `immutable` for globs you name), precompressed `.br`/`.gz` siblings, and a strict Content-Security-Policy with `referrer-policy`, `x-frame-options` and `cross-origin-opener-policy` on HTML. Files are read once at start and served from memory (`load: "request"` reads per request for a watch build). A start failure is the new `RC5073`. A site route is tagged `site`, left out of the telemetry SQLite store by default beside `ops`, skipped by `/openapi.json`, and must be the only source of its `.from()`; route-scope `.cache()` on it is refused with `RC2001`. A refused document request, on any http route marked as a document, answers in plain text instead of JSON.

  `http({ path })` gains a `*name` rest segment as the last segment, matching zero or more segments, read on `routecraft.http.params.rest`. Paths whose only matches end in a rest segment are offered to `/health`, `/ready` and `/openapi.json` first, and a rest route claims its static prefix on the server, so longer mount prefixes still win.

  Breaking: overlapping `http()` routes on one mount match by specificity (literal beats `:param` beats `*rest`) instead of registration order, so `/orders/new` wins over `/orders/:id` whichever registered first; two same-method routes with the same shape (`/orders/:id` beside `/orders/:orderId`) are refused at start with `RC5003`; a malformed path pattern is `RC5003` where it was a plain `Error`. `HEAD` is answered from `GET` for the most specific matching GET route, not the first registered.

- [#1035](https://github.com/routecraftjs/routecraft/pull/1035) [`8a2067b`](https://github.com/routecraftjs/routecraft/commit/8a2067b12908d4bf83fb11bd322a2bba1f38eff8) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The ops plugin's `GET /health` and `GET /health/ready` answer in the Spring Actuator shape, `{ view, status, context, indicators }`, with no `routes`: every route still counts toward `status` on `/health` (readiness counts only instance-domain components, so a failed route alone does not take `/health/ready` down), and per-route state moves to the new `GET /health/routes` (`RouteHealthReport`, always 200). On a server that carries ops, `GET /ready` answers the readiness body, the http plugin's built-in `/ready` stands down, and an application `GET` or `HEAD` route at `/ready` there fails the boot with `RC5003`. `craft ops health --routes` reads the route view, and `OpsHttpClient` gains `routesHealth()`.

  Breaking: anything parsing `routes` from `/health` or `/health/ready` reads `/health/routes` instead; an application `GET` or `HEAD` route at `/ready` beside ops is refused, and `http.builtins.ready` is ignored on that server. A custom `HealthLedger` implements `routeComponents()`.

- [#973](https://github.com/routecraftjs/routecraft/pull/973) [`e5fe4d2`](https://github.com/routecraftjs/routecraft/commit/e5fe4d2e16ea4528a5d100506ede5e31c8b5dd9f) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A split child that fails with nothing handling it now fails the aggregate that joins it. The parent exchange fails with `RC5001`, the first child's error as its cause and the failed children's ids as `failedChildren` on `route:exchange:failed`, so the route's `.error()` handler and the caller see the failure. Before, the aggregate joined the survivors and the route succeeded with a shorter result. A child dropped by `.filter()` is still left out, and so is a child whose failure a handler recovered. `failedChildrenOf(error)` tells an `.error()` handler that it is looking at this failure, and the parent's error is retryable only when every failed child's is.

  A child recovered by the route's `.error()` handler no longer ends up in the aggregate when it was not the first child to run.

- [#1136](https://github.com/routecraftjs/routecraft/pull/1136) [`07c49f2`](https://github.com/routecraftjs/routecraft/commit/07c49f21470bbb0d1db48dc0a66f578fe0b4d863) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The SQLite stores overwrite what they delete. A deleted row stayed readable in the freed pages of the file and in its write-ahead log; the session, deferral and telemetry stores now overwrite the row and empty the log, as the credential store did. SQLite can leave a short piece of a row in a page it reorganised earlier, until the file is rewritten; `VACUUM` with the application stopped does that. While another connection reads the file the log cannot be emptied: the store warns once and keeps trying, at most a minute apart, until that reader lets go. `openSqliteStore()` opens a store of your own the same way, with its pragmas, its schema and the erase.

  Breaking:

  - `sessions.db` and `deferrals.db` are rewritten once, the first time this version opens them, since they can hold text an earlier version deleted. It takes free space of the size of the file beside it and as much again in the temporary directory, and waits up to two minutes for another process that is writing. A rewrite that fails leaves the file as it was and fails the open with `AI1012` or `RC5044`: at the start, or on first use for the default session file. An earlier build refuses the file afterwards.
  - Without `deferral.store`, a default deferral file that cannot be used fails the start with `RC5044`. Falling back to memory is for a SQLite driver that is missing or cannot load.
  - `migrateSqlite` is no longer exported. Use `openSqliteStore()`, which runs it.

- [#1075](https://github.com/routecraftjs/routecraft/pull/1075) [`1785533`](https://github.com/routecraftjs/routecraft/commit/1785533966db31e6bd5362ffa6fa5160adfad9b6) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Plugins can hook every step of a route ([#1072](https://github.com/routecraftjs/routecraft/issues/1072)).

  - **New `step` slot.** A hook declares `when: "before" | "after"` and runs around every step the route's author wrote, branches included. `before` sees the exchange about to enter the step: a `validate` refusal (`RC5068`) means the step never runs. `after` sees what the step produced: a refusal keeps it from the rest of the route. `info.step` names the step (`operation`, `label`, `adapterId`, and `args`, the arguments the adapter's factory recorded). Adapters do not change.
  - **Park in front of a step.** A `before` `validate` hook declaring `mayDefer` (and optionally `input`) parks the exchange with `info.defer(request)`. The resume re-runs the step and the hook that parked decides it, with `info.resumed.input`. Parking hooks ahead of it are not asked again, so a chain of approvals finishes, and a resume whose parking hook no longer applies to the route or its source is refused with `RC5048`.
  - **`exit` takes `validate`.** A plugin can refuse a reply before the caller receives it. It runs after the route's `.output()` schema, over the reply the caller would receive.
  - `hasDeferringHook()` also reports a step hook that may park.
  - `routes.hooksOf(id)` names `when` for a step hook and lists `before` hooks ahead of `after` hooks, in the order they run.

- [#964](https://github.com/routecraftjs/routecraft/pull/964) [`f24061c`](https://github.com/routecraftjs/routecraft/commit/f24061c4129fa37357639e66d2397044ca557e6e) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Steps state their identity, and the continuation digest and the cache read it from one walk.

  The digest that refuses a resume after a route changed (`RC5048`) used to miss an edit inside a `.choice()` branch or a `.multicast()` path, a `.dispatch()` strategy or weight, a wrapper such as `.retry()` and its options, a header's literal value, a schema in the tail, and the options of any helper that returns a closure (`authorize({ roles })` read the same whatever roles it was given). It also digested Routecraft's own source text, so an upgrade could move it. Both are fixed: every core step, wrapper and helper states `{ kind, version?, options? }`, options are encoded canonically, and a user's function is digested by its source. The refusal now names the first step that differs.

  New public API: the `IDENTITY` symbol protocol for a raw step or adapter, `secret(value)` (digests as a constant, so rotating a credential re-asks nothing), `versioned(value, id)`, `identified(target, identity)` for a helper that returns a function, `step(impl, { identity: { version, options } })` for a plugin's catalogue step (`options` replaces the recorded arguments), the `Identity`, `IdentifiedStep` and `IdentifiedAdapter` types, and `describeIdentity(steps)` in `@routecraft/testing`. A route logs the new `RC5071` warning once at start for each value the digest cannot see into, in what a resume would run and in what a default cache key stands for. `.log()` and `.debug()` are left out of the digest. In `@routecraft/ai`, `tools()` and `fromFile()` are identified by their arguments.

  **Breaking**

  - Every deferral parked by an earlier release is refused once with `RC5048` on its first resume, into the deferred route's `.error()`, because its stored digest cannot be compared with the new format. Default `.cache()` keys change too, which costs one cold cache.
  - A custom `WrapperStep` implements `protected readonly wrapperKind` and `protected identityOptions()` in place of `describeOptions()`.
  - `NestedSteps.predicate` is `NestedSteps.selector`.

- [#1037](https://github.com/routecraftjs/routecraft/pull/1037) [`57eee26`](https://github.com/routecraftjs/routecraft/commit/57eee26674831c8d23dbbb24cab52be38279afbf) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The telemetry store records who ran each exchange and where it stopped. An exchange row carries its `principal` (subject, issuer, and the actor when one acted on the subject's behalf), the `deferralId` a parked run waits on, and a failure's `errorCode`, `errorStep` and `errorAttempt`, with the message kept apart in `error`. `status` adds `refused` (the route's own `authorize()` gate refused the caller, stored as `failed` before), `deferred`, and `resumed`, `expired` and `denied` for how a deferral settled.

  The reader filters exchanges by route, status, start time (`from`, `to`), correlation id, error code and principal, and the first page carries `total`; events take `from` and `to`; `steps(exchangeId, contextId?)` reads an exchange's steps in order with operation, adapter, offset, duration, attempt and outcome. The `TELEMETRY` port is `routecraft.telemetry@2`.

  Breaking: `telemetry.sqlite.maxExchanges` and `maxEvents` are removed and refused with `RC5003`. Rows are kept by age, `retention: { exchanges, events, snapshots }`, defaulting to 30, 30 and 7 days; an exchange ages from when it ended, and a parked run is kept until it settles; removing an exchange removes its events and snapshot, so neither may be kept longer than exchanges. `craft tui` colours the new statuses.

- [#1081](https://github.com/routecraftjs/routecraft/pull/1081) [`0fca571`](https://github.com/routecraftjs/routecraft/commit/0fca5719acd800d89c17fb4499c6d089097cd913) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The telemetry reader lists journeys and counts exchanges. `reader.journeys()` returns one row for all exchanges that share a correlation id, with its root, status, counts, times and routes; `reader.journey(correlationId)` returns one with its exchanges. `reader.exchangeCounts(filter, by)` counts exchanges by route, status, error code, principal, actor or client. `reader.exchanges()` also filters by `actor`, `clientId`, `tag` and a list of statuses.

  An exchange row carries the caller's `clientId` and the tags `.tag()` added to it. The events `route:exchange:completed`, `failed`, `dropped` and `deferred` carry the exchange's `tags`.

  The `TELEMETRY` reader gains these methods and its rows these fields, so a plugin that provides that port in place of telemetry implements them too.

- [#1080](https://github.com/routecraftjs/routecraft/pull/1080) [`77f73d4`](https://github.com/routecraftjs/routecraft/commit/77f73d46efc494d034e1e8a8680ec765e65763d0) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The telemetry store keeps the application's log lines, and `reader.records()` reads them together with the events. Lines are stored from `info` up whatever level the logger prints (`telemetry.sqlite.logs.level`, `"silent"` to store none), kept for 14 days (`retention.logs`), and redacted before they are stored. `records()` returns log lines and events as one list in the shape of an OpenTelemetry log record, filtered by kind, level, route, exchange, journey and time, with a search over text, fields, comparisons and wildcards. Lines the store could not keep are counted on `routecraft.logs.dropped`.

  While lines are stored, `isLevelEnabled("info")` answers `true` on a context logger that prints `warn`, so a guard around an expensive `info` line now builds it. An application that passes a logger of its own repeats that logger's redaction paths in `telemetry.sqlite.logs.redact`, because they cannot be read; telemetry warns at start until the option is set. The `TELEMETRY` reader gains `records()`, so a plugin that provides that port in place of telemetry implements it too.

- [#1059](https://github.com/routecraftjs/routecraft/pull/1059) [`603f460`](https://github.com/routecraftjs/routecraft/commit/603f460b0f3c28debf972c72adf06ec9adba7f2d) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Telemetry has a meter. The telemetry plugin provides `METER`, a counter and histogram API, and adds every measurement to rollups (per minute, hour and day) as it is taken, kept apart from the raw exchanges and events so a total outlives their retention. `retention.rollups` sets how long day rollups are kept (default 400 days); minute rollups are kept for 2 days and hour rollups for 35. The reader gains `rollups()` to read one instrument per label set and bucket, with percentiles for a histogram; a read never spans more than its resolution is kept. An instrument keeps at most 2,000 label sets per process, the rest counted under `{ overflow: true }`.

  First instruments: `routecraft.exchanges` and `routecraft.exchange.duration` by route and status, `routecraft.agent.runs`, and `routecraft.model.calls` and `routecraft.model.tokens.input`, `.output`, `.cache_read` and `.cache_write` by agent, model, route and caller (input without the cached tokens, so the four sum to the total), `routecraft.model.cost` by the same and currency, `routecraft.mcp.remote.calls` and `routecraft.mcp.remote.duration` by server, tool and outcome, and `routecraft.mcp.pins`. `route:agent:usage` now carries the run's `principal`. A bad instrument declaration is `RC5074`.

- [#1033](https://github.com/routecraftjs/routecraft/pull/1033) [`bc586ee`](https://github.com/routecraftjs/routecraft/commit/bc586ee0785cc9e3f9b3efd9fa5dd357bfe3284d) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `openTelemetryReader()` reads the telemetry store read-only through a typed API: routes, exchanges, events and snapshots, with filters and cursor pages bound to their filter (`RC5059` otherwise), and no SQL in the interface; a missing store is `RC5014`. The telemetry plugin provides the same queries, without `close`, to code in the application through the new `TELEMETRY` port (`routecraft.telemetry@1`), whose `reader` is undefined while the SQLite sink is off. `craft tui` reads through it and no longer opens the database writable. The new `telemetry.sqlite.exclude` option leaves the exchanges of routes out of the store by visibility, registering plugin or tag.

- [#1154](https://github.com/routecraftjs/routecraft/pull/1154) [`de6c7d3`](https://github.com/routecraftjs/routecraft/commit/de6c7d3e2ff254cd36dcedf2d645e7e0e4f52621) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The telemetry store has a version, and Routecraft reads only the history that version writes.

  **Breaking.** A store from before 0.8.0 starts again: the first start on it logs one warning and deletes its runs, events, snapshots and log lines. The meter's rollups stay, and event ids go on from the last one. Copy the file first if you need the old runs.

  - `openTelemetryReader()` and `craft tui` refuse a store of another version with `RC5014`, instead of showing lists that miss its runs.
  - A store of a later version, a file that belongs to something else, or an old store that also holds an application's own tables, is left alone: telemetry logs why and stores nothing.
  - Do not let 0.7 and 0.8 write to one file.

- [#1145](https://github.com/routecraftjs/routecraft/pull/1145) [`6a046e5`](https://github.com/routecraftjs/routecraft/commit/6a046e5f85df23960252ea816c8bfe029d7c6324) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Telemetry writes exchanges, snapshots and events to SQLite in groups instead of one transaction per row, so an instance with telemetry on serves several times as many requests. A group is written at 500 rows (`sqlite.eventBatchSize`, which was 50 and covered events and log lines), at a megabyte of text, and at least every second (`sqlite.eventFlushInterval`). A process that crashes now loses the exchange rows it still held, as it already did with events; a normal stop writes them. A run that parks at `.defer()`, and how the park settled, is still written at once, and the `TELEMETRY` reader inside the application stores what is held before it reads. Another process that reads the file sees an exchange up to one interval later than before.

- [#1035](https://github.com/routecraftjs/routecraft/pull/1035) [`8a2067b`](https://github.com/routecraftjs/routecraft/commit/8a2067b12908d4bf83fb11bd322a2bba1f38eff8) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A route's own route-scope `.throttle()` in reject mode is now the caller's fault on every door: the `http()` source and the ops dispatch answer `429` with `Retry-After` instead of `500`, an MCP tool call says it was rate limited and when to retry, and `callerRefusalOf` returns `{ kind: "rate_limited", retryAfterMs }`. A step-scope throttle and an adapter's `RC5013` for an upstream limit stay the route's failure.

  The caller's address is on the exchange as `routecraft.peer.address`, read with `peerAddressOf(exchange)`, and `key: byPeerAddress` partitions a throttle per address. A server's new `trustedProxies` option says how many reverse proxies stand in front, so `X-Forwarded-For` is read only past them.

  Breaking: a client of an `http()` route or the ops dispatch that a route-scope reject-mode throttle refuses now gets `429` with `Retry-After` where it got `500`; a client that retried on 500 retries on 429 instead. `routecraft.peer.address` is engine-owned, so `.header()` refuses it with `RC5003` and a mutate hook writing it fails with `RC1115`.

- [#897](https://github.com/routecraftjs/routecraft/pull/897) [`a2ab525`](https://github.com/routecraftjs/routecraft/commit/a2ab52550b7e5e1dd1a94515ae5c08871cbaab69) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A route's own `.validate()` step can refuse the caller with a reason. A validator that returns or throws `outcome.refuse(reason, { kind })` fails the run with `RC5068` bound to the route, exactly as a plugin's validate hook does, so a door that dispatched the route (the `http()` source, the ops dispatch mount, an MCP tool call, the ACP mount) answers with the kind and the reason instead of a bare code or a 500. Until now a returned refusal was handed on as the body and the route carried on, and a thrown one was the instance's failure. A plain throw keeps meaning the instance failed, and a refusal raised inside a nested `direct()` call stays that call's. The validator types admit the outcome beside the body, so a refusal does not widen the body type after `.validate()`.

- [#1000](https://github.com/routecraftjs/routecraft/pull/1000) [`467af98`](https://github.com/routecraftjs/routecraft/commit/467af98f073ee374d39664aa9cdb33932eae3f57) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `ValidatorAuthOptions` gains an optional `issuer`, so a custom validator (an authorization-server plugin's in-process verifier) declares the issuer the RFC 9728 protected-resource metadata advertises as `authorization_servers`, as `jwt()` and `jwks()` already do. The server read the field by duck typing before; it is now typed, so a refactor cannot silently drop sign-in discovery.

- [#1121](https://github.com/routecraftjs/routecraft/pull/1121) [`8f5837e`](https://github.com/routecraftjs/routecraft/commit/8f5837edc19f13161778729df27dd00d3e1dcca3) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Parked runs can be listed by deadline: `continuations.listByDeadline({ state, routeId, limit, after })` starts with the run that expires first and puts those without a deadline last. `continuations.pending()` says how many runs wait and since when the oldest one does, without listing them. Both are also on `continuationsOf(exchange)`.

  **Breaking for a custom `DeferralStore`:** it implements `listByDeadline(query)`. The store conformance suite covers the order, the page boundary at the runs without a deadline, and both filters. The SQLite store adds two indexes the first time it opens an existing file; an earlier 0.8 canary refuses that file afterwards.

### Patch Changes

- [#1047](https://github.com/routecraftjs/routecraft/pull/1047) [`1751c95`](https://github.com/routecraftjs/routecraft/commit/1751c9519d02a7e2004a3c05bce7a22be7d16efa) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `authorize()` with no `clockToleranceSec` of its own now applies the clock tolerance of the verifier that admitted the principal at the door (`jwt()`, `jwks()`, `oauth()` behind an http, MCP or ACP mount), instead of `0`. A token the door accepted within skew was refused with 401 `expired` by every route that declared `.authorize()`, ops routes included. An explicit `authorize({ clockToleranceSec })` still wins. A copy of the same identity keeps the tolerance (a handler snapshot, the principal an agent hands a tool, a delegation whose expiry is still the subject's), while a principal no door admitted (minted, restored) keeps `0`.

- [#872](https://github.com/routecraftjs/routecraft/pull/872) [`9257d63`](https://github.com/routecraftjs/routecraft/commit/9257d630c2363e910e18d8c0bd4e47e312b15e5d) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A background tool over a route that parks settles from execution two, and the tool's shape follows the route's shape ([#813](https://github.com/routecraftjs/routecraft/issues/813)).

  - **The handle stays open through the park.** A `directTool` dispatch that resolves with a `Deferred` acknowledgment no longer settles the handle as failed with `AI1006`: the call stays in `background` on the session record with the park's `deferralId` recorded beside the handle, and the model keeps holding a `running` handle. The handle and the session ride the dispatched exchange's headers (`AgentHeadersKeys.BACKGROUND_HANDLE`, the new `AgentHeadersKeys.BACKGROUND_SESSION`), survive the park with it, and the agent runtime settles the handle from execution two's terminal event: the continuation's body on `route:exchange:completed`, a failure carrying the error code on `:failed` or the drop reason on `:dropped`, `RC5047` on `route:exchange:expired`, and `RC5050` with the stored reason on a denial, the last two read off the deferral record's stored headers. A restart loses nothing: at boot, and at the first turn on a session a restart cut short, every parked call is reconciled against its deferral record, kept while it waits, settled from the outcome a resume, an expiry or a denial recorded, and reported lost only when execution two died without recording one or the record is gone. `AI1006` remains for a route that answers with another route's acknowledgment without parking itself.
  - **The tool's shape follows the route's shape.** A direct tool over a route that can park (`routeCanDefer`) is background without being declared so, in `functions: { ask: directTool(id) }` and `tools(["Direct(id)"])` alike; `directTool(id, { background: false })` on such a route fails `context.start()` with `RC5003` naming the route, and a `tools([{ name: "Direct(id)", background: false }])` binding is refused with the same `RC5003` at its first dispatch, where the binding resolves. `tools([...])` accepts `{ name, background }` on a `Direct(<routeId>)` reference, and the tool keeps its `direct__<routeId>` name; `ToolsItem` types `background` on that form only, so setting it on any other name is a compile error. A route that does not park is synchronous unless declared background, as before.
  - **`agentPlugin({ reidentify })`** re-verifies, from live state, the identity a parked session exchange carried before its continuation revives on a background settlement. The framework refuses the revival unless the answer is live-branded and the same identity as the parked principal, compared on the set `.resume({ elevate })` compares with `scopes` added on the subject and on every actor; with no hook, a revival over a principal-bearing exchange is refused rather than run restored, the settlement is still written to the inbox, and `route:agent:session:revival:refused` records the reason. An anonymously dispatched agent revives as before. The hook takes a second argument, `{ signal }`, and is bounded: one that has not settled within 30 seconds, or by the time the runtime stops, refuses the revival, and `signal` aborts at either point for the hook to pass to its own I/O.
  - **Behaviour change** for every background tool, parking or not: when a settlement wakes an idle session whose stored continuation carries a principal, `reidentify` is now required. With no hook the settlement lands in the inbox and the session waits for its next wake (a message) instead of reviving under the restored principal; a restart that finds the settlement still waiting re-identifies before it revives, the same way.
  - **Breaking** (`@routecraft/ai`, internal surface): `AgentSessionRuntime.settleBackground(key, outcome)` reads the tool, the caller and the start time from the record, so `BackgroundOutcome` carries only the handle and the outcome; the in-memory `backgroundOrigins` map is gone, the origin is persisted on `AgentBackgroundCall.origin`.
  - **Core**: `Execution.resume(request, options?)` takes `RevivalOptions` with `reidentified`, the parked identity re-verified live, applied once the claim is won and refused with `RC5056` when restored or different; `PluginRoutes.canDefer(id)` answers whether an exchange on a route can park; `reidentificationDeviation` and `deferredPrincipal` are exported for a plugin that drives a revival under a re-verified identity.

- [#870](https://github.com/routecraftjs/routecraft/pull/870) [`e4870ad`](https://github.com/routecraftjs/routecraft/commit/e4870ad7d5c5e50850f0b04be14c29c4db5e5cd2) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The brand guards `isRoutecraftError`, `isExchange`, `isCraftContext`, `isRoute`, `isRouteBuilder` and `isRouteDefinition` are type predicates. A caller that checked `isRoutecraftError(err)` and then read `err.rc` previously needed a cast, because the guard returned a plain `boolean`; it now narrows to `RoutecraftError`, and the other five narrow to `Exchange`, `CraftContext`, `Route`, `AnyRouteBuilder` and `RouteDefinition`. Runtime behaviour is unchanged.

- [#1104](https://github.com/routecraftjs/routecraft/pull/1104) [`57f192c`](https://github.com/routecraftjs/routecraft/commit/57f192c8a773b04f1e989fc05f2b349309ed0df5) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `context.capability(endpoint)` and, for a plugin, `c.execution.capability(endpoint)` read one capability without copying the whole list. `directTool()` uses it, so resolving an agent's direct tools no longer copies every capability once per tool.

- [#1105](https://github.com/routecraftjs/routecraft/pull/1105) [`d6d45cf`](https://github.com/routecraftjs/routecraft/commit/d6d45cf5fa032bfb08c5fde473bff62fcaa435d5) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Four additions to `craft`:

  - `craft exec` and `craft ops` take `--timeout <duration>` (also `CRAFT_TIMEOUT` and `timeout` in the settings file). The default stays 30 seconds. A dispatch may now wait longer than five minutes, where Bun's own limit used to cut it.
  - `craft start --once <routeId>` waits for the first exchange of that route. A bare `--once` still settles on any route.
  - `craft info [dir]` shows what `craft start` would load from a project, and starts nothing.
  - `craft ops exchanges [id]` lists what an instance ran, or shows one run with its steps. `OpsHttpClient` in `@routecraft/routecraft` gains `listExchanges()` and `describeExchange()` for the same reads.

  Inside a project, `craft start --once <word>` now reads the word as a route id; write a nested project directory as a path (`./word`), or before the flag.

  `OpsHttpClient.listRoutes()` stops with an error when an instance repeats a page cursor, where it used to loop for ever.

  Breaking for a plugin that adds its own commands under the namespace `info`, or a command named `exchanges` under `ops`: `craft` now owns both words and refuses the plugin with `RC1117`.

- [#873](https://github.com/routecraftjs/routecraft/pull/873) [`a030856`](https://github.com/routecraftjs/routecraft/commit/a0308567b9f7e62da7b640ec6c01fa427d3e1109) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `ContextBuilder.routes()` and the test context's `routes()` take any number of arguments, each a route, a builder, or a list of either, so `routes(a, b, c)` registers all three. It read only the first and dropped the rest without a word wherever types are not checked: plain JavaScript, esbuild, `node --experimental-strip-types`. The argument type is exported as `RoutesArgument`. `craft exec --help` now says typed input is piped as JSON on stdin.

- [#872](https://github.com/routecraftjs/routecraft/pull/872) [`9257d63`](https://github.com/routecraftjs/routecraft/commit/9257d630c2363e910e18d8c0bd4e47e312b15e5d) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `direct<T>()` now types a source without a schema: `craft().from(direct<{ name: string }>())` carries `{ name: string }` into the pipeline. Previously the type argument selected the enricher overloads and failed with `Expected 1 arguments, but got 0`. The type argument is compile-time only; a `.input({ body })` schema staged before `.from()` still wins (and is what the engine validates), and an explicit `.from<C>()` wins over both.

- [#1104](https://github.com/routecraftjs/routecraft/pull/1104) [`57f192c`](https://github.com/routecraftjs/routecraft/commit/57f192c8a773b04f1e989fc05f2b349309ed0df5) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A `direct()` route stopped while its channel was still subscribing no longer leaves its handler on the channel. The unsubscribe could overtake the pending subscribe, which then installed the handler of a stopped route. A subscribe that settles after the stop is now unsubscribed again, so a custom channel's `unsubscribe` can be called twice. A restarted run waits until the stopped run's subscribe and unsubscribe have settled before it subscribes, so neither can replace or remove its handler. The in-memory channel was not affected: its subscribe completes at once.

- [#866](https://github.com/routecraftjs/routecraft/pull/866) [`72a278c`](https://github.com/routecraftjs/routecraft/commit/72a278c00b816e1ed684d7c23d67bcbe68aabc9b) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `http({ signature })` gains the `"ed25519"` scheme: a public-key signature over `<timestamp><separator><raw body>`, as Telnyx (`telnyx-signature-ed25519` over `<telnyx-timestamp>|<body>`) and Discord (`x-signature-ed25519` over `<x-signature-timestamp><body>`) sign their webhooks. It takes `publicKey` (the raw 32 bytes in base64 or hex, or an SPKI `PUBLIC KEY` PEM block) in place of `secret`, the signature `header`, the `timestampHeader`, and optionally a `separator`; a delivery outside `toleranceSec` (default 300) rejects `signature expired`. The key is parsed at the `http({...})` call site, so a key that does not parse, a key of another type, or a private key pasted where the public one belongs is `RC5003` there rather than an endless stream of 401s; a valid key that is not the provider's still rejects each delivery with 401, as a wrong secret does on the other schemes. The four existing schemes are unchanged.

- [#872](https://github.com/routecraftjs/routecraft/pull/872) [`9257d63`](https://github.com/routecraftjs/routecraft/commit/9257d630c2363e910e18d8c0bd4e47e312b15e5d) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A function `path` on `file()` or `directory()` selects an overload without the source role, so `.from(file({ path: (ex) => ... }))` and `.from(directory({ path: (ex) => ... }))` are compile errors instead of a refusal when the route starts. The `.to()` and `.enrich()` forms are unchanged, and options typed as `FileOptions` or `DirectoryOptions` keep the combined adapter and its runtime check.

- [#1100](https://github.com/routecraftjs/routecraft/pull/1100) [`fad7268`](https://github.com/routecraftjs/routecraft/commit/fad7268a22186c7d688e5e44e82deecf501e5bb4) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Reading runs by a filter is faster on a large store. On 500,000 exchanges a page of `exchanges({ status, from })` over 30 days drops from about 340 to 18 ms, one status or several. `exchangeCounts()` by status, error code, principal, actor or client no longer reads every match again for each part of the range: failed exchanges per route drop from 88 to about 0.2 s. Pages by route and status, error code, principal, actor or client are faster too. The answers are the same, and counts of the same size by principal now always come in the same order.

- [#872](https://github.com/routecraftjs/routecraft/pull/872) [`9257d63`](https://github.com/routecraftjs/routecraft/commit/9257d630c2363e910e18d8c0bd4e47e312b15e5d) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `@routecraft/ai` adds `fn()`: wrap an entry of `agentPlugin({ functions })` in it and the handler's `input` is typed by the entry's own schema (its output type, after any `.transform()`), so `fn({ description: "Echo the request", input: z.object({ request: z.string() }), handler: async (input) => input.request })` compiles with nothing to annotate. The record holds functions of unrelated shapes and erases each handler's input, which is why a bare object literal's handler is not checked against its schema. `fn()` returns the object it was given, typed as it was given, so its `input` keeps the concrete schema type. `FnOptions.handler` stays a function-typed property, so a handler annotated narrower than its schema's output is a compile error; the record's entry type `FnEntry` is now `RegisteredFn | LazyFn`, where the newly exported `RegisteredFn` is the input-erased shape every typed fn is assignable to. `FnDefinition` is exported as the type `fn()` accepts and returns.

  `file()` and `directory()` are generic in the route body like `http()`: a dynamic `path` callback in `.to(file({ path: (ex) => ... }))`, `.enrich(file({ ... }))` or `.enrich(directory({ ... }))` reads the typed body instead of `Exchange<unknown>`. `FileOptions<T>`, `FileAdapter<T>`, `DirectoryOptions<T>`, `DirectoryAdapter<T>` and `DirectoryChunkedAdapter<T>` default `T` to `unknown`, so existing code is unaffected.

- [#1050](https://github.com/routecraftjs/routecraft/pull/1050) [`4b3e8e5`](https://github.com/routecraftjs/routecraft/commit/4b3e8e59c02dac75f0c3b5ffa69b137e748d1e99) Thanks [@ex0b1t](https://github.com/ex0b1t)! - An http() source that refuses an oversized body now labels its 413 answer `"content too large"`. It said `"bad request"`, the label of a 400, so a caller reading the body was told the wrong thing. The http plugin's JSON refusals take their `error` word from one status table. The MCP and ACP doors now answer in lower case like every other door: `"forbidden"`, `"not found"` and `"unauthorized"` (they sent `"Forbidden"`, `"Not Found"` and `"Unauthorized"`), and a failing token validator answers `"authentication_unavailable"` as the http door does (it sent `"Authentication unavailable"`). The OpenAPI document describes 413 as "Content too large".

- [#1145](https://github.com/routecraftjs/routecraft/pull/1145) [`6a046e5`](https://github.com/routecraftjs/routecraft/commit/6a046e5f85df23960252ea816c8bfe029d7c6324) Thanks [@ex0b1t](https://github.com/ex0b1t)! - On Bun, an `http()` route reads a request body in one go when the caller declared its length, instead of chunk by chunk. A body without a declared length is still counted while it arrives and refused at `maxBodySize`.

- [#1106](https://github.com/routecraftjs/routecraft/pull/1106) [`3fcaf1c`](https://github.com/routecraftjs/routecraft/commit/3fcaf1cf945e3058e7a17851719ca7b6494b09a8) Thanks [@ex0b1t](https://github.com/ex0b1t)! - An inbound request that does not declare its length is refused as soon as it passes `maxBodySize`. It used to be held in memory whole before it was measured. On Node, a keep-alive connection now also survives a 404, 405 or 413 whose body was not read.

- [#1055](https://github.com/routecraftjs/routecraft/pull/1055) [`ef29c33`](https://github.com/routecraftjs/routecraft/commit/ef29c33b6617bf21bc00edfe924fbb65ae69d66c) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Route matching splits the request path once per request instead of once per route, at the server and again in the HTTP plugin. The saving grows with the number of routes: about 18 percent less CPU per request in our k6 runs with 23 routes, a few microseconds with three. Answers are unchanged.

- [#1040](https://github.com/routecraftjs/routecraft/pull/1040) [`a4b9554`](https://github.com/routecraftjs/routecraft/commit/a4b9554db3115501967cd2aaf2f51cfe5fa4ebbf) Thanks [@ex0b1t](https://github.com/ex0b1t)! - An `http()` mount now removes the API key from the exchange based on the auth it actually verifies with, including one inherited from `servers.<name>.auth`, instead of only the mount's own `auth` option. `servers.*.auth` is typed for bearer validators, so this only changes behaviour for an untyped config that passes an `apiKey()` there.

- [#1106](https://github.com/routecraftjs/routecraft/pull/1106) [`3fcaf1c`](https://github.com/routecraftjs/routecraft/commit/3fcaf1cf945e3058e7a17851719ca7b6494b09a8) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `mail({ action: "append" })` keeps the Bcc header on the stored message, so a draft's Bcc recipients survive the append.

- [#972](https://github.com/routecraftjs/routecraft/pull/972) [`67c1896`](https://github.com/routecraftjs/routecraft/commit/67c18968cd5e3e61647e27304268f8dace5cd262) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `verify: 'strict'` on the mail source verifies DKIM and ARC under Bun. A TXT string holds at most 255 bytes, so every real DKIM and ARC key is published as several strings of one record. Bun's `dns.resolveTxt` returns each string as a record of its own, `mailauth` read only the first, and the truncated key failed every signature as an invalid public key, so no message was ever `trust: "verified"`. The lookup of a `_domainkey` or `_dmarc` name now puts the strings of a record back together on Bun, and two records published at one name stay two. Any other name keeps its TXT records apart, so SPF at an apex that publishes several records is unaffected, and Node is unchanged.

- [#952](https://github.com/routecraftjs/routecraft/pull/952) [`6de9709`](https://github.com/routecraftjs/routecraft/commit/6de97099af8b4a8a4649f7b2399e3254a3d11be5) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Every call toward a remote MCP server's tool made from an exchange that has a context leaves a record. `plugin:mcp:remote:requested` and `plugin:mcp:remote:settled` are emitted for a call from the MCP door, from an agent and from a route's own `.to(mcp(...))` hop, with the client's `serverId` (an inline `url` call carries the URL's `origin`), the remote tool, the caller as a `PrincipalRef` (`subject`, `issuer`, `clientId`, `actorSubject`) when the call has a principal, and `policy`: `"route"` when a proxy route judged the call, `"bypassed"` when the client was reached without one. The settled event adds `outcome` (`completed`, `remote-error`, `refused`, `declined`, `deferred`, `failed`) and `durationMs`. Neither carries arguments, results or error text.

  `mcpPlugin` also logs one line per client at start saying whether it is proxied, partly proxied or not proxied, so a proxy route that was removed does not leave a client open without a trace.

  `@routecraft/routecraft` exports `principalRef`, the reduction of a principal to the reference an audit record keeps, so the record's `caller` is the same subset a deferral's receipt stores.

- [#1138](https://github.com/routecraftjs/routecraft/pull/1138) [`22156b2`](https://github.com/routecraftjs/routecraft/commit/22156b2318263701ba5af3303d494d1b7abc52fb) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Setting the system clock no longer disturbs event durations or the pacing inside a process. The durations on events come from a monotonic timer, and so do the waits: `timer()` with `fixedRate` keeps ticking after the clock is set back, `.throttle()`, `.sample()` and `.circuitBreaker()` keep their windows, and the MCP client keeps its refresh and idle times. A test that moves only `Date` therefore no longer skips such a window. Expiries and retention stay on the system clock.

  Two reports are corrected. A failed or refused `.split()` item reports its own duration, not that of the whole run. A failure in an `exit` hook or in `.output()` is reported on the exchange the run started with, also after a `.split()` without `.aggregate()`, and says how long the run took instead of 0.

- [#983](https://github.com/routecraftjs/routecraft/pull/983) [`0305bc6`](https://github.com/routecraftjs/routecraft/commit/0305bc6761492ca23e055e10b498e1e46a5e9211) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The optional peers accept their new majors beside the old ones: `croner` 10 or 11, `imapflow` 1 or 2, and `execa` 9 or 10. Nothing changes for an application that stays on the older major. `imapflow` 2 needs Node 20 and `execa` 10 needs Node 22, both inside what Routecraft already requires.

  `mail()` no longer hands a route a string as `MailMessage.date` when a message's `Date` header cannot be parsed: the date falls back to the time the message was read, as it already did for a message with no `Date` header.

- [#1031](https://github.com/routecraftjs/routecraft/pull/1031) [`88d2b43`](https://github.com/routecraftjs/routecraft/commit/88d2b43c6c6402270947e115879c34705be84a43) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A plugin step whose factory takes a readonly rest parameter, such as `(...needs: readonly string[])`, is a method on the project's builder again. It silently vanished from the builder's type, because the step's parameters were inferred as a mutable array; a callback argument with a readonly rest parameter now sees the route's body and facets as the mutable form does.

- [#896](https://github.com/routecraftjs/routecraft/pull/896) [`d655e5e`](https://github.com/routecraftjs/routecraft/commit/d655e5ea09efbe6f36781a441e90feae574469f1) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A resume acknowledgment's `continuation.body` is the terminal body as the deferred route left it: a `Date` is a `Date` and bytes are the `Buffer` or `Uint8Array` they were, on the first acknowledgment and on a duplicate's cached one alike, and an agent's background call settled from a stored outcome at boot reads the same. Until now the acknowledgment carried the store's encoded form, so a `Date` reached the ingress route as the serializer's envelope object, and because the store encodes on write, that already-encoded body was refused as a forged envelope and never cached: a duplicate resume then reported the result as unrecorded. A `DeferralStore` of your own keeps receiving the stored form on `recordContinuation`, as before, and persists it as the plain JSON it is; the kernel owns the encoding and the revival.

- [#900](https://github.com/routecraftjs/routecraft/pull/900) [`94bf311`](https://github.com/routecraftjs/routecraft/commit/94bf3113129277ac27edc11db1c962a8d44424b5) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A resumed continuation's recorded outcome is bounded, and a lost receipt is said so.

  - **A terminal body the deferral serializer refuses is warned about.** A revived continuation that completes with a function, a class instance or a `Secret` on its body logs one warning naming the deferral, the route and the offending path. The acknowledgment and the cached result already carried no body in that case, since the run's effects stand and the receipt is what is lost; this line is now the only record of the omission.
  - **A `failed` continuation's `error.message` is cut to 1024 characters** before it reaches the store, so a cause that interpolates an upstream response cannot grow the store by its size. `error.rc` is unchanged.

- [#872](https://github.com/routecraftjs/routecraft/pull/872) [`9257d63`](https://github.com/routecraftjs/routecraft/commit/9257d630c2363e910e18d8c0bd4e47e312b15e5d) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Three JSDoc lines caught up with 0.8: `route:exchange:expired` no longer says the sweeper is yet to land, the step-scope `.cache()` default is described as the application's own provider rather than a process-wide one, and `acpPlugin()` no longer tells you to list it after `agentPlugin()`, because the kernel binds agent contributions before the plugins that require them.

- [#1107](https://github.com/routecraftjs/routecraft/pull/1107) [`8286506`](https://github.com/routecraftjs/routecraft/commit/8286506d84dbdd30b15f8cf1049d3c9cd4969858) Thanks [@ex0b1t](https://github.com/ex0b1t)! - An OpenTelemetry exchange span now ends when its run parks, with `routecraft.deferral.id` on it. It used to stay open until the application stopped, and a resume in the same process lost it. A deferral that expires or is denied gets a `deferral:expired` or `deferral:denied` span carrying `routecraft.deferral.outcome` and the denial's reason in `routecraft.deferral.reason`. A run that is resumed and finishes before its park is announced is stored as finished, not as parked.

- [#1107](https://github.com/routecraftjs/routecraft/pull/1107) [`8286506`](https://github.com/routecraftjs/routecraft/commit/8286506d84dbdd30b15f8cf1049d3c9cd4969858) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The telemetry store reads and prunes less on a large store. `events()` filtered by `names`, `namePrefix`, `from` or `to` reads about the page it returns, where a filter with few matches walked the whole log; a window of more than 100,000 events that lies away from the end the page starts at reads as before. `exchanges()` filtered by a route and a principal reads an index on both. Retention no longer reads the whole event index every minute, and a backlog is removed in slices of about 20 ms with a pause between them (one statement is not cut, so stepping over many parked runs past the age can take longer), so a large one takes longer to clear but no longer holds the application's thread; opening the store does not wait for it.

- [#1095](https://github.com/routecraftjs/routecraft/pull/1095) [`22d1d26`](https://github.com/routecraftjs/routecraft/commit/22d1d264b45ff4f1409db25cc4529ed70ec740f8) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Four telemetry reads are faster on a large store. On 500,000 exchanges of which most completed, `TelemetryReader.routes()` (behind `GET /ops/metrics/routes`) drops from about 500 to 50 ms, though it still grows with the store. An unfiltered `exchanges()` page, an exchange's `steps()` and `events({ exchangeId, names })` read through the index they were meant to use, also before SQLite has gathered statistics. The answers are the same.

- [#872](https://github.com/routecraftjs/routecraft/pull/872) [`9257d63`](https://github.com/routecraftjs/routecraft/commit/9257d630c2363e910e18d8c0bd4e47e312b15e5d) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `.to()` now infers the route's body type into a fetch-only adapter's callbacks, so `.to(llm(..., { user: (ex) => ex.body.text }))`, `.to(agent({ ... }))`, `.to(embedding(...))`, `.to(http({ url: (ex) => ... }))` and `.to(direct((ex) => ...))` no longer need a type argument on the factory. The Enricher overload is tried first and excludes anything with a `send` slot, so a dual-role adapter such as `file()` or a pseudo adapter still resolves to the Destination overload: send wins and the body is unchanged.

- [#900](https://github.com/routecraftjs/routecraft/pull/900) [`94bf311`](https://github.com/routecraftjs/routecraft/commit/94bf3113129277ac27edc11db1c962a8d44424b5) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A `.validate()` whose validator is typed `never` (it always throws) types the body after it as `never` again, as it did before the step learned to refuse, so a `.choice()` branch that ends in one fits the branches' common type and compiles. The refusal-only case keeps the body type as it was.

## 0.7.2

## 0.7.1

### Patch Changes

- [#842](https://github.com/routecraftjs/routecraft/pull/842) [`a188d17`](https://github.com/routecraftjs/routecraft/commit/a188d17c1fbe6b2dbefda7b2d7d6b1fe8a28bba8) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The SQLite stores (deferral, agent sessions, telemetry) accept `better-sqlite3` 12 and 13 under Node. The peer range was `^11.0.0`, and 11 ships no prebuilt binary for Node 24, so installing it there compiled the addon from source and failed on a machine without a C++ toolchain. 13 carries Node-API binaries inside the package for Linux (glibc and musl), macOS and Windows on x64 and arm64 and has no install step, so it needs Node 22.14 or later and one of those targets; elsewhere, stay on 12. On older Node, 13 is refused with `RC5017` naming the fix, instead of crashing the process when the first database opens. 11 and 12 keep working.

- [#851](https://github.com/routecraftjs/routecraft/pull/851) [`0a016fb`](https://github.com/routecraftjs/routecraft/commit/0a016fbf65704e569b7b19c2059a2c30db071d5c) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The default `.cache()` key is now namespaced by where the cache sits and who is asking. It hashed the body alone, and the default provider is shared by the whole process, so two routes caching the same body answered for each other, and on an authenticated route a second user sending the same body received the first user's cached response. The key now covers the route id (plus, at step scope, the cache's site in the route), the principal's issuer and subject with its delegation actor chain when there is one, and the body. On a route with an `.id()`, entries already stored in an external provider miss once after the upgrade and are recomputed under the new key. An unnamed route gets a new generated id on every start, so its default key misses on every start; such a route now logs a warning telling you to add `.id()`. A custom `key` is unchanged and still used verbatim, so include the route and caller in it yourself when they matter. This ships as a patch, although it changes every default key, because it closes a cross-principal disclosure.

  Route-scope `.cache()` (before `.from()`) is now refused at build with `RC5003` on a route whose pipeline contains `.authenticate()`. The cache check runs before the pipeline, so a hit returned a cached response without running authentication. Cache the expensive step with a step-scope `.cache()` after `.authenticate()` instead.

  A default key on an exchange with no body (a bodiless `http()` GET, whose input lives in the `routecraft.http.params` and `routecraft.http.query` headers) still fails with `RC5029`, but the message now says there is nothing to key on and shows how to supply `key`, instead of claiming the body is not JSON-serialisable.

- [#853](https://github.com/routecraftjs/routecraft/pull/853) [`e3bcd7d`](https://github.com/routecraftjs/routecraft/commit/e3bcd7dbc3fbfb256ee9b1d75d60675ec735c15b) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The default step-scope `.cache()` key now covers the options of every wrapper between the cache and its step, not only their kinds. Editing such a wrapper, for example the recovery value of an `.error()` handler or a `.retry()` policy that decides which failures are recovered, used to leave the key unchanged, so an external provider kept replaying entries the old wrapper produced. Each of those edits now misses and recomputes. Wrappers outside the cache (`.error(h).cache()`) still do not enter the key, because they cannot change what it stores. Default keys of step-scope caches that have a wrapper inside them change with this release, so those entries in an external provider miss once after the upgrade and are recomputed. Step-scope caches with no wrapper inside them keep their keys.

  The default route-scope `.cache()` key (`.cache()` before `.from()`) now includes a fingerprint of the whole pipeline a hit skips: every step's definition, every wrapper with its options, and every `.choice()` branch with its predicate. It hashed only the route id, principal and body, so editing any step under a route-scope cache kept an external provider serving what the old pipeline produced. Every route-scope default key changes with this release, so those entries miss once after the upgrade and are recomputed. The route's `.input()` and `.output()` schemas are not part of the fingerprint, because input validation runs before the cache check and output validation runs on a hit as on a miss. Custom keys are unchanged at both scopes.

  The one-time miss holds for routes with an `.id()`. An unnamed route's generated id, and so every default key on it, already changes on every start, so give cached routes an `.id()`.

  `WrapperStep` subclasses must now implement `protected describeOptions(): unknown`, returning the options the wrapper was built with (callables included, `null` when it has none). It is abstract, so a custom wrapper that omits it fails to compile rather than silently dropping out of the cache key.

- [#832](https://github.com/routecraftjs/routecraft/pull/832) [`e2d6111`](https://github.com/routecraftjs/routecraft/commit/e2d61113b1c34a42a64447b4e3935419ec031a5a) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Browser preflight responses send `Access-Control-Allow-Headers: Authorization, *`. The Fetch spec excludes `Authorization` from the bare `*` wildcard, so a browser client sending a bearer token (the MCP Inspector's Direct mode) relied on browsers not enforcing that yet.

- [#853](https://github.com/routecraftjs/routecraft/pull/853) [`e3bcd7d`](https://github.com/routecraftjs/routecraft/commit/e3bcd7dbc3fbfb256ee9b1d75d60675ec735c15b) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The default `.dedupe()` key now includes who is asking. It hashed the body alone, so on an authenticated route a second user sending the same body as the first was dropped as a duplicate. The key now covers the principal's issuer and subject with its delegation actor chain when there is one, and the body, the same identity the default `.cache()` key uses. Exchanges without a principal dedupe as before, although the `key` reported on the `route:operation:dedupe:*` events is a different hash. A custom `key` is unchanged and still used verbatim, so include the caller in it yourself when callers must not dedupe each other.

  A default key on an exchange with no body (a bodiless `http()` GET) still fails with `RC5033`, but the message now says there is nothing to key on and shows how to supply `key`, instead of claiming the body is not JSON-serialisable.

- [#832](https://github.com/routecraftjs/routecraft/pull/832) [`e2d6111`](https://github.com/routecraftjs/routecraft/commit/e2d61113b1c34a42a64447b4e3935419ec031a5a) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `defineConfig` rejects a key `CraftConfig` does not declare, at any depth. Its generic parameter checked an unknown key only when it was the sole key at its level, so a misspelled or 0.6 key beside a valid one (`http: { host, port, auth }`, `shutdown: { timeout, timeoutMs }`) compiled against 0.7 and was ignored or failed at boot. It is now a compile error, the same one `const craftConfig: CraftConfig = {...}` reports; the [0.6 to 0.7 migration guide](https://routecraft.dev/docs/migrating/0.6-to-0.7) lists where each removed key went. The helper now returns `CraftConfig` rather than the literal type of its argument, so code that reads a key off the returned value treats it as optional, as it already is on `CraftConfig`.

  Shipped as a patch by decision, although both changes can stop code compiling: neither changes runtime behaviour, and the keys now rejected were already ignored or refused at boot.

- [#832](https://github.com/routecraftjs/routecraft/pull/832) [`e2d6111`](https://github.com/routecraftjs/routecraft/commit/e2d61113b1c34a42a64447b4e3935419ec031a5a) Thanks [@ex0b1t](https://github.com/ex0b1t)! - An `event()` route no longer receives the events its own exchanges cause. A route watching `route:step:*` or `route:exchange:*` started an exchange for each event its own steps produced, and the process hung with the event loop never yielding. The same held for a route watching `context:error` whose own step failed, and for the events of a route it calls through `direct()`. The route's own lifecycle events, such as `route:started`, are still delivered.

- [#852](https://github.com/routecraftjs/routecraft/pull/852) [`62e3b43`](https://github.com/routecraftjs/routecraft/commit/62e3b4374e2c371f77b67203db2a0a87d68b961a) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `.from()` accepts sources spread in after a leading source, so `.from(direct(), ...extra)` with a plain array no longer fails with TS2556. A helper that builds a shared set of channels can be spread on its own, `.from(...channels())`, when it returns the new exported `SourceList` type, the non-empty tuple `[SourceLike<unknown>, ...SourceLike<unknown>[]]`. A bare `.from()` and a spread of a plain array on its own stay compile errors, since a route needs at least one source. More than one source without `.input({ body })` still fails with `RC2001` at `.from()`, spread or not. Single-source body inference is unchanged.

- [#850](https://github.com/routecraftjs/routecraft/pull/850) [`3ba3fda`](https://github.com/routecraftjs/routecraft/commit/3ba3fda4f575996940ca4b3c572296a38b0ccfd7) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The `http()` source and the ops dispatch door now answer a route failure the caller caused with a client status, through one shared mapping, instead of a 500.

  - A payload the route's `.input()` schema refuses answers 400 on both doors (it was 500 on the `http()` source): `{ "error": "bad request", "code": "RC5065", "in": "body" | "headers", "issues": [{ "path", "message" }] }`, at most 20 issues with the rest counted in `truncated`. Issue messages are the schema's own text, sent verbatim, so a custom refinement message is client-facing. Only an RC5065 the dispatched route's own `.input()` raised maps: one raised by a route it calls through `direct()`, or thrown by a step, stays a 500.
  - A refusal by the route's own `.authorize()` answers 401 or 403 on both doors (it was 500): an expired principal is `401 expired` with an `invalid_token` challenge, a role, predicate, subject or actor refusal is `403 insufficient_permissions`, and a missing scope is `403 insufficient_scope` naming the scopes, in the shape the ops tier check already answers, with its challenge. A missing principal answers 401 only where a credential could have supplied one (the ops door on an open tier with a validator). Only refusals `authorize()` itself raised about the principal the door admitted are mapped: a check of an identity the pipeline swapped in (`.authenticate()`, a delegation) stays a 500, and the same codes thrown by an adapter for an upstream failure stay a 500.

  **Response shape change on the ops dispatch door.** Its RC5065 400 no longer carries `message`, which named the route and concatenated schema-author text; it carries `in` and `issues` instead. A client reading `message` off that response reads `issues`. The ops client and `craft exec` render the issues.

  New exports: `isAuthorizationRefusal(err, { routeId, principal }?)` tells a refusal `authorize()` raised apart from the same code thrown elsewhere, and with a caller given, a refusal of that caller apart from one of an identity the pipeline swapped in, and `isInputValidationFailure(err.cause)` narrows an RC5065's cause to its structured `{ invalid: { in, issues, routeId } }` detail.

  **`craft exec` exit code.** A dispatch the route's own `.authorize()` refuses now exits with `refused` (4) instead of `failed` (1), the same code a door-level refusal already used. A script branching on exit 1 for a refused call needs to check for 4. A remote dispatch refused by the route likewise surfaces as `RC5063` (refused) instead of `RC5064` (failed).

- [#853](https://github.com/routecraftjs/routecraft/pull/853) [`e3bcd7d`](https://github.com/routecraftjs/routecraft/commit/e3bcd7dbc3fbfb256ee9b1d75d60675ec735c15b) Thanks [@ex0b1t](https://github.com/ex0b1t)! - An `.input()` schema that fails without reporting any issue is no longer answered as the caller's mistake. Its `RC5065` carries no `InputValidationFailure` detail, so the `http()` source and the ops dispatch mount answer 500 and the MCP server the generic failure text, instead of a 400 with an empty issue list. A schema that reports its issues is unchanged.

- [#839](https://github.com/routecraftjs/routecraft/pull/839) [`df7f018`](https://github.com/routecraftjs/routecraft/commit/df7f018770e1fe669b68189f630d4873cc1e1545) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `mail()` no longer lets a message read local files or fetch URLs. Attachments were handed to nodemailer as they arrived, so an attachment in an untrusted body (an HTTP request, an MCP tool call) could add `path: "/etc/passwd"` or an `href` to an internal address, and nodemailer would read the file or fetch the URL and attach it. Attachments now carry only `filename`, `content` and `contentType`, and every message is composed with nodemailer's file and URL access disabled, on both the SMTP send and the IMAP append path.

- [#850](https://github.com/routecraftjs/routecraft/pull/850) [`3ba3fda`](https://github.com/routecraftjs/routecraft/commit/3ba3fda4f575996940ca4b3c572296a38b0ccfd7) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The mail adapter accepts `nodemailer` 10 and `mailauth` 7 alongside the majors it already supported (`nodemailer` `^6.0.0 || ^10.0.6`, `mailauth` `^4.0.0 || ^5.0.0 || ^7.1.0`), so a project can install the releases that fix the published advisories: every `nodemailer` 6.x release carries open advisories (GHSA-v53p-9fqp-m79j among them), and every `mailauth` 5.x release pins a vulnerable `joi` (GHSA-6h2x-m376-mqjq). No existing install breaks; upgrading is `bun add nodemailer@^10 mailauth@^7`. `mailauth` 7 needs Node 22.19 or later, as 5 already did.

- [#839](https://github.com/routecraftjs/routecraft/pull/839) [`df7f018`](https://github.com/routecraftjs/routecraft/commit/df7f018770e1fe669b68189f630d4873cc1e1545) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `mail({ verify: "strict" })` accepts `mailauth` 5. Every `mailauth` 4 release pins `undici` 7.25.0, which carries four HIGH advisories, and the peer range `^4.0.0` kept users off the fixed release. The range is now `^4.0.0 || ^5.0.0`. `mailauth` 5 needs Node 22.19 or later, and it enforces DMARC strict alignment (`adkim=s`, `aspf=s`), which 4 treated as relaxed: a sender that publishes strict alignment but signs from another host under the same organisational domain now reads `dmarc: "fail"`.

- [#853](https://github.com/routecraftjs/routecraft/pull/853) [`e3bcd7d`](https://github.com/routecraftjs/routecraft/commit/e3bcd7dbc3fbfb256ee9b1d75d60675ec735c15b) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A failed local MCP tool call no longer puts the error message on the wire. It used to answer with the RC message and its cause, which carry whatever the route's steps threw: hostnames, file paths, upstream response text, the route id. Any caller who could make a tool fail could read them. The call now answers `isError: true` with the tool name and the error code, such as `Error: Tool "search" failed (RC5001).`, and the message stays in the log and on the `plugin:mcp:tool:failed` event, as before.

  **This changes what agents see on a failed call.** It ships as a patch because it closes an information disclosure, the same rule the `http()` source and the ops dispatch door follow. A failure the caller caused on the tool's own route still answers with something an agent can act on:

  - An `.input()` refusal (`RC5065`) lists each issue's path and message, at most 20 with the rest counted and each clipped to 256 characters, without the RC message that named the route. The same bounds now apply to the `http()` source's and the ops door's 400.
  - An `.authorize()` refusal of the caller answers with a fixed reason: insufficient permissions (`RC5015`, `RC5034`, `RC5035`, `RC5036`), the missing scopes (`RC5038`), an expired credential (`RC5020`), or, on an HTTP mount with a validator that served the call anonymously, that the tool needs an authenticated caller (`RC5012`).
  - A result body that breaks the tool's declared `.output()` (`RC5002`, `AI2001`) names the failing fields, as the docs promised, without the route id. That schema is published as the tool's `outputSchema`; the output headers schema is not, so a headers violation answers the generic text.

  Attribution is by where the failure came from, never by code: an input or authorization refusal raised by a route the tool calls through `direct()`, a check of an identity the pipeline swapped in, and the same codes thrown by an adapter all answer with the generic text. The decline text (`AI2002`) is unchanged.

  New exports from `@routecraft/routecraft`, for a door of your own: `callerRefusalOf(err, { routeId, principal, credentialCouldHelp? })` classifies a route failure the caller caused (the classification the `http()` source, the ops dispatch door and the MCP server now share), `wireIssues(issues)` bounds schema issues for the wire, and `isOutputValidationFailure(err.cause)` narrows the cause of an `.output()` RC5002 (or an MCP AI2001) to its `{ invalidOutput: { in, issues, routeId } }` detail.

- [#853](https://github.com/routecraftjs/routecraft/pull/853) [`e3bcd7d`](https://github.com/routecraftjs/routecraft/commit/e3bcd7dbc3fbfb256ee9b1d75d60675ec735c15b) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The ops dispatch door answers 404 and 409 only for its own checks of the route id in the path, never for the same codes raised inside the dispatched route.

  A route whose pipeline fails with `RC5004` (a nested `direct()` call to an endpoint nothing answers) or `RC5060` was answered 404 or 409, and the 409 carried the error's message, which named another route. Both now answer 500 `{ "error": "dispatch failed", "code" }` with no message, like any other route failure, and `craft exec` reports them as a failed run rather than an unknown route or a usage error. An unknown id still answers 404, a route that cannot take a dispatch still answers 409 with `RC5060` and its remedy, and an imported route whose remote answers 404 still answers 404 when dispatched itself; a local route calling that imported route answers 500.

- [#846](https://github.com/routecraftjs/routecraft/pull/846) [`b846a82`](https://github.com/routecraftjs/routecraft/commit/b846a821b1a4e41f304f0bd74add91902de0a669) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The package description and README describe Routecraft as the open source AI automation platform your teams build on together, matching routecraft.dev. No code change.

## 0.7.0

### Minor Changes

- [#718](https://github.com/routecraftjs/routecraft/pull/718) [`b7255b0`](https://github.com/routecraftjs/routecraft/commit/b7255b0d69a0dcd1b4b33965a9391d287f847bca) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Named agent sessions with a durable transcript, an inbox, and interrupt ([#716](https://github.com/routecraftjs/routecraft/issues/716)).

  **`agent(name, { session })`**, and `session` on the inline form, make an agent remember: every message for one session id continues one transcript, kept under that id and loaded, appended and stored back per turn. Absent `session`, nothing changes. The model is told its own session id in a `## Session` system block.

  **Where sessions live.** Records go to their own store, chosen by a new `sessions: { store }` key on `defineConfig` (or `sessionsPlugin()`): SQLite at `.routecraft/sessions.db` by default, created by the first session written rather than at boot, `"memory"` by opt-in, or a `SessionStore` of your own, a six-operation contract (`get`, `create`, `replace` under a version compare-and-swap, `keys`, `remove`, `close`) that both shipped backends, `SqliteSessionStore` and `MemorySessionStore`, pass the same contract suite against. `remove` is there for a client that lets a person delete or archive a finished conversation; nothing in the framework calls it. `ROUTECRAFT_SESSION_STORE` names it from the environment. An explicitly configured path that cannot be opened fails at startup, and a value naming neither a location nor a backend is refused with `RC5003`; a store failure is the new `AI1012`. The continuation a turn stores between turns stays in the deferral store, because it is a deferred exchange, so `session` still needs a `deferral` block. Core exports its SQLite seam so the session store opens on the same runtime split as the deferral store and shares its path resolution, busy classification and transactional migration runner (`resolveSqliteDriver`, `resolveDatabasePath`, `isSqliteBusy`, `migrateSqlite`).

  **One turn at a time per session.** A message that arrives while a turn is running goes to the session's durable inbox; its caller is acknowledged with `AgentResult.session.status === "queued"` and the queued messages become the next turn's first user message, in order, as one message with the parts in order. That turn starts on its own at the boundary, and runs on the route: a turn that ends with work outstanding stores its exchange's continuation at the agent step (body and headers, as a `.defer()` deferral stores them), and the boundary turn is that continuation revived in process, so the route's steps after the agent run on the boundary turn's reply. **`interrupt: true`**, on either form, cancels the running turn through the existing cancellation path, keeps its partial transcript (including the tool call that was in flight), and starts a turn with what queued plus the interrupting message. A turn a restart cut short is treated the same way at the next turn. The stored record carries a shape version, so a record another release wrote fails as `AI1010` naming the store rather than as a provider refusal one turn later.

  **`AgentResult.session`** carries `{ agent, id, status, queued }`. **`FnHandlerContext.session`** hands a tool the session it runs in. A turn runs under the principal of the exchange it runs on; every inbox item records its poster's subject and the delivered message renders it per part as quoted data, and the record keeps the subject that started the session (`owner` on the management API). Who may post is the route's `.authorize()`.

  **Contributed management resources.** Core's ops plugin gains `registerOpsResource(ctx, { name, description, list, describe })`: a read-only resource another package contributes, served under the introspection tier at `GET /ops/{name}` and `GET /ops/{name}/{segment...}`, with `parsePageQuery`, `takePage` and `decodeCursor` exported so a contributor pages on the route listing's cursor contract; a throw from a contributor is a 500 carrying its code, and `RC5059` a 400. `@routecraft/ai` registers **`agent-sessions`**, which lists every session with its turn state, inbox depth and background calls in flight, filtered by `agent` and paged by `limit` and `after`.

  New events: `route:agent:session:queued`, `:interrupted`, `:restored`, `:deferred`, `:revived`. New error codes `AI1010` and `AI1012`. Core exports `deferAside` and `reviveDeferral` as internals for a tier that stores a continuation beside a completing run and revives it itself. The internal one-run module of the agent tier is renamed from `session.ts` to `run.ts` (`AgentCancellationCause` stays exported).

- [#681](https://github.com/routecraftjs/routecraft/pull/681) [`044917c`](https://github.com/routecraftjs/routecraft/commit/044917c02f7a51027fc0133135d15ece310a44b1) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `authorize()` gains `anyScope` and `effective` ([#680](https://github.com/routecraftjs/routecraft/issues/680)).

  Two gaps that both forced routes down to `predicate`, where a refusal costs the recoverable error shape: a failing predicate throws `RC5015`, which carries no `missing.scopes`, so exactly the routes that most need to name what would have worked lose the ability to.

  **`anyScope` is the OR.** `scopes` requires every entry; `anyScope` admits a principal holding any ONE of them, for a scope family whose variants are interchangeable at the door (`leave:read`, `leave:read:self`, `leave:read:base`) and narrow further down the pipeline. A refusal throws `RC5038` naming the whole accepted set rather than one entry, because any of them would have opened the door and a consent flow should be able to offer the caller the choice. Given both, `scopes` and `anyScope` compose as an AND of the two conditions. An empty array is refused with `RC2001` when the validator is built: unlike `scopes: []`, which is a requirement of nothing and vacuously satisfied, an accepted set naming nobody admits nobody, and one computed empty (a tenant lookup that missed, an unset environment variable) would otherwise remove a route's only scope gate in silence.

  The cause carries `missing.mode` alongside `missing.scopes`: `"all"` when every listed scope was required and absent, `"any"` when the list is the whole accepted set and one entry suffices. Without it a consent flow acting on the documented contract would request every member of an interchangeable family and grant a wider ring than the route ever asked for. The field is optional on `InsufficientAuthority`, so an application that throws that shape itself keeps compiling.

  **`effective` reads the actor's scopes too.** `effective: true` satisfies `scopes` and `anyScope` from the subject's ring plus the OUTERMOST actor's, which is how an agent exercises its own standing authority on a caller's behalf: an agent legitimately holds scopes nobody who asks it for something holds, and without this it can never act on anyone's behalf under its own grant.

  Three bounds on that flag, each deliberate:

  - **The outermost actor only, never the chain.** Prior actors stay audit data (RFC 8693 section 4.1), the rule `actor` already follows. Walking the chain would undo the intersection `delegate()` applies at every hop and let authority accumulate with delegation depth, and accumulating authority fails open where missing authority fails closed. A route raising `maxDelegationDepth` gets deeper delegation but no deeper scope reading.
  - **Never applies to `roles`.** A role is what the principal IS; scopes are what a keyring CARRIES, and only keyrings are inheritable.
  - **A documented no-op under the default `actor: 'none'`**, which admits no actor for the flag to read. It reads `actor.scopes`, so the actor has to carry some: an actor minted by `delegate()` does, one parsed from a token's RFC 8693 `act` claim does not, since that claim has no scope member. Map your IdP's own shape with `ClaimMappers.actor` for token-borne delegation.

  Widening a check this way ADDS the agent's standing scopes to the subject's rather than capping the caller by them: the check reads the union, and `delegate()` does not intersect delegated scopes with the actor's own either. What an agent's grant bounds is the additional authority a caller gains by going through it, which is the control this moves and why the flag is opt-in per route rather than a context-wide default.

  Existing routes are unaffected: `effective` defaults to `false`, `anyScope` defaults to absent, and the shared `missingScopes` helper the scope-gated ops tiers depend on keeps its AND semantics over the subject's own ring.

- [#795](https://github.com/routecraftjs/routecraft/pull/795) [`4afc220`](https://github.com/routecraftjs/routecraft/commit/4afc2206d5ecf62732eaade840d56d8f2ecfc9e4) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A capability now lives exactly as long as the route that answers it. The direct source registered one when its route subscribed and nothing removed it at stop, so a stopped route stayed on the agent tool surface, was reported `dispatchable` by the ops listing, and failed `RC5004` on the dispatch that followed. Registration returns an identity-bound disposer, so a remote route that has taken a shadowed endpoint is never erased by the local route's late cleanup, and a subscription that is already aborted registers nothing. A dispatch to a stopped or disabled route is refused naming that state rather than advising a `.from(direct())` it already has.

  A dispatch to another instance can no longer be re-sent by the runtime underneath the client. Below Bun 1.3.14, `fetch` re-sends a request on a fresh connection when a reused keep-alive socket closes before any response byte arrives, and `POST /ops/routes/{id}/exchanges` is not idempotent, so a dispatch whose connection dropped mid-flight ran the route twice while the caller saw one attempt and one failure. Non-idempotent calls now take a connection of their own, and only where the runtime behaves that way: reads keep the pool, and Bun 1.3.14 and later and Node on every version pay nothing.

  `GET /ops/deferrals` reports what an instance is waiting on, with `craft ops deferrals` reading the same thing from a terminal. One row per deferral: the route, the state, what it waits for, whether a delivery claim is outstanding, when it was deferred and when it comes due, and the outcome of a settled one. Never the resume token and never the stored exchange. Waiting by default, filterable by `state` and `route`, and paged oldest first.

  **Breaking:** `DeferralStore` gains a required `list()` member. Both shipped backends implement it and satisfy one contract suite; a store of your own stops compiling until it does, and a store that reaches a running instance without it is refused with `RC5066` naming the member rather than answering an empty page.

- [#638](https://github.com/routecraftjs/routecraft/pull/638) [`8aa360e`](https://github.com/routecraftjs/routecraft/commit/8aa360e34a67a0affb90bf6283405eb65fc5d51f) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Lifecycle and shutdown hardening.

  **Graceful shutdown drains instead of cancelling (behaviour change).** A
  route's single abort controller carried two meanings: "stop the sources" and
  "abandon in-flight work". Shutdown's first stage fired both, so one Ctrl-C
  killed an agent mid-tool-call while the log promised a drain. Intake and
  execution are now separate signals. The first signal closes intake and lets
  in-flight exchanges finish; only the forced stage abandons them. A finite
  source completing is likewise intake-only, so it no longer cancels exchanges
  it already emitted.

  **`shutdown: { timeoutMs }` bounds the drain**, defaulting to 30 seconds. Set
  it below your platform's kill timer so the process's own policy decides the
  outcome rather than a SIGKILL. At the deadline one warn line names the routes
  still working and how much each had in flight, in-flight execution is
  abandoned, and the process exits non-zero: `craft start --once` reports a
  forced shutdown as a failure for the same reason. What a forced stage accepts
  losing is stated in the configuration reference: exchanges abandoned mid-step
  with no terminal event. Nothing is settled or denied on the way down, so a
  deferred exchange survives a forced shutdown exactly as it survives a
  graceful one.

  **API CHANGE: `context.stop()` resolves with `{ forced, pending }`** instead
  of `void`. Existing `await context.stop()` call sites are unaffected.

  **API CHANGE: `context:stopped` carries `{ forced, pending }`** instead of an
  empty payload, so a forced shutdown is visible to a subscriber rather than
  only to whoever holds the return value or reads the exit code. The shape does
  not vary: a clean stop carries `forced: false` and an empty `pending`. A
  handler typed against the old empty payload keeps compiling.

  **API CHANGE: `Route.signal` now fires only when in-flight work is abandoned.**
  It previously fired at the start of shutdown, and that meaning moved to the new
  `Route.intakeSignal`. Code outside this repository that read `route.signal` to
  notice a shutdown keeps compiling and silently stops reacting to a graceful
  one: read `route.intakeSignal` instead. `Route` also gains `intakeSignal`,
  `abortExecution()` and `inFlightCount`, so an out-of-repo implementation of the
  interface must add them.

  **`shutdown.timeoutMs` is validated at construction** and refuses a
  non-positive or non-finite value with `RC5058`, rather than clamping: `0` reads
  as "no bound" and would behave as "force immediately".

  **`route:started` fires earlier for callable sources (behaviour change).** A
  bare `from(async (sub) => ...)` source signalled readiness only on its first
  message, so a quiet polling route (an empty mail folder, an idle queue)
  delayed plugin start, the deferral sweeper, `whenStarted()` and every
  readiness probe by the full 30s backstop on every boot. Readiness now fires
  when the route invokes the callable. A source that throws synchronously while
  wiring never signals ready.

  **API CHANGE: `teardown` takes a second argument, `{ partial, started }`.**
  `partial` says the context never finished starting; `started` says whether
  this plugin's own `start()` ran. The parameter is additive, so existing
  `teardown(ctx)` implementations compile and behave unchanged. The
  already-shipped start-failure unwind now reports `partial: true` as well,
  which supersedes the `.standards/plugin-lifecycle.md` wording that shipped
  days ago: one flag meaning two things depending on which failure you hit is
  the ambiguity the argument removes.

  **`build()` unwinds the plugins it applied when a later step fails.** A
  plugin that threw left every earlier plugin applied and unreachable, because
  `build()` returns no context to tear down. Under a supervisor that retries
  boot that leaked one resource per attempt, and a held SQLite handle also kept
  the file locked, so a transient failure became a permanent one reported as
  lock contention. The unwind runs in reverse, tolerates a throwing teardown,
  covers `registerRoutes()` as well as `initPlugins()`, and rethrows the
  original error unchanged.

  **A boot summary line** reports how many routes started of how many, naming
  those that failed and those still waiting when the backstop fired. Info when
  all started, warn otherwise.

  **One SQLite driver resolver and one minimal typing** replace three drifted
  copies. The typing now serves deferral, telemetry and the CLI's telemetry
  reader; the resolver serves deferral and telemetry, while the CLI keeps its
  own Bun-only load because `runtime-gate.ts` refuses to start under Node.
  Telemetry resolves through the resolver, so a
  Node deployment with `better-sqlite3` installed gets the SQLite sink it
  configured instead of silently getting nothing, and its mutable
  `static loadDriver` test seam is replaced by an injectable argument.
  `loadOptionalPeer` no longer hardcodes "adapter" in its missing-peer message,
  since half its callers are not adapters.

- [#645](https://github.com/routecraftjs/routecraft/pull/645) [`602787a`](https://github.com/routecraftjs/routecraft/commit/602787a60494f73cdd6d9d550c293ea0e6fd3dfa) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The management API on the ops server, plus `craft exec` and `craft ops` ([#209](https://github.com/routecraftjs/routecraft/issues/209), [#194](https://github.com/routecraftjs/routecraft/issues/194), [#644](https://github.com/routecraftjs/routecraft/issues/644)).

  A running instance can now be driven over HTTP, locally or remotely, and two CLI command families are clients of that one surface.

  ## The API

  Three resources on the ops mount, under `/ops`. Dispatching creates an exchange, so the exchange is a sub-resource of the route it runs on rather than a verb of its own.

  | Method and path                   | Tier          | What                                 |
  | --------------------------------- | ------------- | ------------------------------------ |
  | `GET /ops/routes`                 | introspection | List routes, filtered and paginated  |
  | `GET /ops/routes/{id}`            | introspection | Describe one route                   |
  | `POST /ops/routes/{id}/exchanges` | dispatch      | Dispatch work and return the outcome |

  The handlers are transport-agnostic and the mount is a thin door over them, so the console's control API can grow over the same handlers later without protocol rework.

  **Secure by default, and loudly so.** Every tier is disabled unless named, and a disabled tier answers **404 rather than 403**: an unconfigured instance discloses neither its route inventory nor that a management surface exists. Each tier takes `false` (the default), `true` (open), or a scope string the caller's principal must carry. `ops:introspection` and `ops:dispatch` are the documented names, `ops:operations` is reserved, and dispatch is always its own scope so a dashboard token that reads the inventory cannot also run work.

  Authentication is ordinary mount auth: the ops mount's own `auth`, else the named server's, per the existing inheritance rules. Nothing bespoke. A tier naming a scope with no validator in scope fails the boot rather than guessing, since admitting everyone and refusing everyone are opposites and neither is what was written.

  **No bypass and no synthetic operator principal.** A dispatch runs the full pre-from chain and `.authorize()` sees exactly the principal the validator minted, so an operator dispatch is indistinguishable from any other authenticated caller.

  **Collections page for real.** Every collection response is `{ items, nextCursor }`, never a bare array, with keyset cursors matching the deferral store's idiom. A cursor is valid only for the filter that produced it, and a malformed `limit` is refused rather than clamped: a caller silently handed a bounded page cannot tell a truncated answer from a complete one.

  **A deferral is an outcome.** A dispatch against a deferrable route answers 202 with the standard `Deferred` acknowledgment. A drop is reported separately from a failure, because a filter saying no and a step breaking need different answers.

  ## The clients

  `craft exec <route> [--field=value ...]` dispatches and prints the result; input can also arrive as JSON on stdin. `craft ops health | ready | routes [id] | indicators [name]` reads the instance's own state.

  Both resolve one **personal settings file** (`.routecraft/settings.yaml`, project-local then global), overridden by `CRAFT_URL` / `CRAFT_TOKEN` / `CRAFT_FORMAT` and then by flags. It is the person's file, never app configuration. A connection failure names both the address used and which source supplied it. Output is `pretty` by default, with `json` and `raw`.

  The CLI groups by operator task rather than by URL prefix: `craft ops health` reads `/health/**`, which is deliberately not under `/ops`, and both are stated once in the docs so nobody "fixes" the apparent inconsistency in either direction. Health never walls but returns more when authenticated, so the clients present a credential whenever the settings provide one and say which view is being shown rather than rendering a status with no reason.

  ## Breaking notes

  **`ops.auth: false` is no longer refused.** It previously threw as a no-op; it now carries the server plugin's meaning unchanged, so no validator is effective for the mount. Consequences: the `health.details` gate closes, and a scope-gated tier has nothing to check against and fails the boot. Nothing that worked before stops working; what changes is that a spelling which used to be an error is now meaningful.

  **`apiKey()` gains `scopes`**, applied to the principal minted by the static `keys` allowlist, so a deployment without an identity provider can satisfy a scope check. It is refused alongside `verify`, where the returned principal already says what it carries.

  New error codes: `RC5059` (a refused paging argument) and `RC5060` (a dispatch against a route with no `direct()` door).

  `missingCredentialResponse` moved into the shared HTTP response module, and the `~standard.jsonSchema` reader was extracted out of the deferral descriptor so both callers share one implementation. The JSON Schema dialect is passed explicitly at each call site, so a display choice in the management API can never move a stored continuation hash.

- [#592](https://github.com/routecraftjs/routecraft/pull/592) [`489fb85`](https://github.com/routecraftjs/routecraft/commit/489fb85ea8479a36a4a43ec19288884e42c81c5c) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Resumed continuations honour the filter chain, and the detached definition is derived per position ([#580](https://github.com/routecraftjs/routecraft/issues/580)).

  A resumed exchange's continuation ran under a `RouteDefinition` assembled as an object literal with empty filter arrays, inherited from the `.debounce()` release path. The pre-from filter chain therefore did not apply to execution two at all, and the one position that did (`error`) applied because it had been copied by hand rather than chosen.

  **`.concurrency()` now bounds resumed continuations.** This is the user-visible fix. A route declaring `.concurrency({ max: 5 })` because a downstream tolerates five calls at a time was getting five ingress executions **plus unbounded resumes** against that same downstream, so a batch of approvals landing together could overrun the limit the bulkhead exists to enforce. Ingress executions and resumed continuations now compete for the same limiter.

  **`.retry()` and `.timeout()` now apply to execution two.** Both are safe against the store transition: attempts and deadlines run before any terminal outcome is recorded, so a retried continuation never spends the approval it was answering.

  **Upgrade note.** A route that already declares route-scope `.retry()` alongside a `.defer()` gains at-least-once execution of the steps after the defer point, where the chain previously did not reach them. That is the same guarantee those retries already gave the steps before the defer, but it is new for the continuation and needs no opt-in, so make continuation steps idempotent or move side effects a downstream cannot absorb twice behind a step-scope wrapper you control. This is why the bump is `minor` rather than `patch`: previously documented "does not run" behaviour becomes "runs".

  **Which positions apply is now declared, not inherited.** `pipeline/chain-policy.ts` keys a survival record by `Exclude<keyof RouteDefinition, NonChainField>`, so every chain position states an answer for each of the three runs that re-enter a route partway down (a resume, a `.debounce()` release, and an error-channel re-entry), each with its own reason. Adding any field to `RouteDefinition` fails the build until it is classified, and adding a fourth kind of detached run fails every position until each says what it means, which is what stops a future chain position from silently not applying to continuations.

  Positions that stay off on a resume, with the reasoning now in code and on the [filter chain page](https://routecraft.dev/docs/advanced/filter-chain): `authorize` (a restored principal fails `RC5043` by design, so copying it would refuse every resume), `parse` (the stored body is already parsed), `input` (it validates the shape arriving at the route, and execution two starts mid-pipeline with a transformed body), `throttle` (it admits new work, and the exchange was admitted on execution one), `circuitBreaker` (a continuation runs after the resume has claimed the deferral, so fast-failing there would spend the approval; its home is the resume ingress route's own chain), and `cache` (already refused at build alongside a reachable defer).

  `.debounce()` release behaviour is unchanged, now because its own policy says so rather than by sharing one.

- [#586](https://github.com/routecraftjs/routecraft/pull/586) [`a9b355c`](https://github.com/routecraftjs/routecraft/commit/a9b355c66ebf7572e46705626bf2909664b7da50) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `craft start`, the convention-based project runtime ([#131](https://github.com/routecraftjs/routecraft/issues/131)), and drop-in compatibility for Claude Code agent files ([#340](https://github.com/routecraftjs/routecraft/issues/340)).

  **`craft start [dir]`** boots a whole project from its folder layout instead of a hand-written barrel: `craft.config.ts`, then `plugins/`, then any folder an ecosystem package has claimed, then `capabilities/`. Both the root-level and `src/`-nested layouts work, and a folder that is absent is skipped. A directory holding `route.ts` is one capability and is not descended into, so colocated tests, fixtures and private helpers are never imported. A `plugins/` module that default-exports a factory is an error naming the file, because a factory needs arguments the runtime cannot invent.

  **`registerProjectDiscoverer`** lets a package claim a convention folder and turn it into a config fragment, which is how `agents/` and `skills/` get their meaning without the CLI ever depending on `@routecraft/ai`. A discoverer receives a context object (the folder, the content root, the project root, and the configuration accumulated so far) and declares its ordering as `after: ["skills"]` rather than a magic number. Cycles are an error; a dependency on a folder nobody registered is satisfied. A claimed folder present with no discoverer registered fails loudly, naming the erased type-import case, since that is the one the author will be staring at.

  Skills compose house folder, then frontmatter `skills:` refs in declared order, then the bundle's own folder, most specific winning and every source named in the startup log. Refs are local paths or `npm:` package refs resolved against installed packages only. Precedence is code wins, convention fills the gaps, applied per field: an agent declared in `craft.config.ts` keeps every field it set and discovery contributes only the skill set it left unset.

  `--once` shuts down after the first exchange reaches a terminal outcome, and pairs with `--timeout <ms>` so a project that produces nothing reports instead of hanging.

  **Claude Code agent files** load without edits: unknown frontmatter is ignored with a warning, `tools` and `disallowedTools` accept Claude's comma-separated string, `model` accepts the `opus` / `sonnet` / `haiku` aliases and `inherit`, and a reference to a Claude built-in this runtime does not provide is dropped with a warning rather than failing the load. `disallowedTools` without `tools` is rejected at load: a per-agent list replaces the context default rather than narrowing it, so a deny list alone cannot be honoured and silently inheriting the denied tools would be the worst reading of the file.

  New error code `AI1004` for a `skills:` ref that does not resolve.

- [#774](https://github.com/routecraftjs/routecraft/pull/774) [`a224251`](https://github.com/routecraftjs/routecraft/commit/a2242515d1e9329d93225b9bb2fca91a3663671f) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Executor integration and the `.defer()` / `.resume()` operations ([#550](https://github.com/routecraftjs/routecraft/issues/550), slice 2 of [#417](https://github.com/routecraftjs/routecraft/issues/417)).

  The user-visible half of durable defer and resume, built on slice 1's store, records and signed tokens. A capability can now pause mid-pipeline, wait for an answer that arrives out of band, and continue from the same position without re-running earlier steps.

  **`.defer({ schema, ttl })`** produces the `defer` outcome [#437](https://github.com/routecraftjs/routecraft/issues/437) reserved. The executor serializes the exchange, computes the continuation hash, writes the deferral, emits `route:exchange:deferred`, and schedules nothing: no worker defers, and the route stays live for every other exchange. `schema` types `ex.deferral.result` for the rest of the branch the way `.input()` types the body, and is optional: a site that declares none types the result as `unknown` and validates nothing.

  **Execution one always answers.** A durable defer cannot hold a caller across the days an approval takes, so the run terminates at the defer and returns a `Deferred` value: `202` plus `Retry-After` on `http()` (the status carries the discrimination, so the declared 200 body stays the route's own output), the value itself on `direct()` (narrow it with `isDeferred`), an ack rather than a nack on queue-shaped sources, and a log line on `cron()` / `simple()` / file sources. The route's real output flows to its destinations on execution two.

  **`.resume(map?)`** addresses an exchange by signed token, never a route by name, so a mail-born exchange can be continued by an HTTP-born answer with the original source taking no part in execution two. It verifies the token, checks the continuation still matches, validates the answer against the deferring step's live `schema`, wins the `markResumed` compare-and-swap, and re-enters at position N+1 with `ex.deferral.result` / `resumedBy` / `resumedAt` populated. A duplicate answer returns the first one's cached continuation result without re-running anything. The mapping function owns shape; revival owns validation.

  **`ex.deferral`** is readable before the defer runs, so a notification step can send a working resume link. A `.tap()` snapshot follows its owner rather than its own fresh id, since "notify, then deferral" is exactly a tap.

  **Refusals, at the earliest point each is knowable.** Defer inside `.split()`, a `.multicast()` path or a `.dispatch()` target is refused at build time with the new `RC5051`; under a step-scope wrapper or alongside route-scope `.cache()` with `RC5003`; a context with a deferrable route and no `deferral` config refuses to start with the new `RC5052`; an exchange that cannot be persisted fails at deferral time with `RC5042`, not at resume.

  **Revival failures are catchable, not dead ends.** Unknown (`RC5046`), expired (`RC5047`), changed continuation (`RC5048`), rejected answer (`RC5049`) and denied (`RC5050`) all throw in the resume ingress route. The three that leave an approver stranded (`RC5047`, `RC5048`, `RC5050`) additionally re-enter the deferred route's error channel, so a route-scope `.error()` there can notify and re-ask. `RC5049` stays in the ingress: a malformed answer is a per-request input error, the deferral stays resumable, and routing it through the deferred route would let any token holder drive that route's re-ask path with junk.

  New events `route:exchange:deferred` / `:resumed` / `:expired` on the fixed registry. New optional `deferral` field on the builder state bag, which threads the `schema` type through the chain: a hand-written state bag such as `RouteBuilder<{ body: X }>` now describes a chain only if it carries that field too.

  `SerializedOutcome` gains a `deferred` status, for the two-stage-approval case where the continuation reaches another `.defer()`: recording that as `completed` would publish a false receipt and hand the first approver the second one's resume token.

  MCP carriage (`structuredContent` plus the derived `oneOf` output schema) is gated on [#214](https://github.com/routecraftjs/routecraft/issues/214) and is not in this slice.

- [#774](https://github.com/routecraftjs/routecraft/pull/774) [`a224251`](https://github.com/routecraftjs/routecraft/commit/a2242515d1e9329d93225b9bb2fca91a3663671f) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Deferrals expire, heal their own delivery, and get retired on a schedule; plugins get a `start()` phase; contexts are single-use ([#551](https://github.com/routecraftjs/routecraft/issues/551)).

  A `ttl` used to be enforced only when a late answer arrived. Nobody presents a token for a deferral that timed out, so an unanswered one sat in the store past its deadline and its route was never told: the "nobody approved in 72 hours, escalate" flow the deadline exists for did not run. A sweeper now retires overdue deferrals on a schedule, emitting `route:exchange:expired` and re-entering the route's error channel with `RC5047`, and scans at startup before the context reports ready so an outage's backlog reaches its routes ahead of new traffic.

  **Deferrals now expire by default.** Omitting `ttl` previously meant no expiry at all; it now means the context's `defaultTtl`, which is `72h`. A deployment relying on deferrals that live indefinitely must set `deferral: { defaultTtl: 'never' }`.

  **Expiry delivery is crash-safe, and at-least-once.** Retiring is claim -> notify -> settle (`expired` / `denied`). The claim is `claimedAt` on a record that is still `waiting`, so it is not an outcome: a process that dies mid-delivery leaves a claim the sweeper releases after `expiryLease` (default `60m`) and redelivers, so the approver hears about the expiry despite the crash; a crash after notifying but before settling redelivers one duplicate escalation. The two claim kinds replay differently, because only one of them is taken past a deadline. A token presented under an expiry claim reads as expired (`RC5047`) and a released expiry claim is past its deadline, so a late answer is refused either way. A token presented under a denial claim reads as denied (`RC5050`), and releasing that claim leaves the record resumable again until something settles it, since a denial says nothing about the deadline.

  **Settled records are now purged.** `retention` (default `90d`, `"never"` to keep everything) drives `purgeSettled` once at boot and hourly after. Previously nothing ever removed a settled record, so a long-running process accumulated every exchange that ever deferred.

  **The sweep pages on a keyset cursor** ordered `(expiresAt, id)`, advancing past every visited record, so records a context cannot retire (a renamed route's deferrals, a shared store) can never starve the work behind them, whatever their number.

  **What an out-of-tree store implements.** `findExpired(now, limit, after?)` takes a required limit and an optional keyset cursor and must order by `(expiresAt, id)`; `claimExpiry(id, at)` takes the delivery claim and `releaseClaims(before)` releases stale ones; `markExpired` / `markDenied` settle a claimed record rather than a merely waiting one; `resumedWithoutContinuation(limit?)` is diagnostic-only. A record is resumable while it is `waiting` with no `claimedAt`, which the exported `resumable(record)` predicate answers, and the shipped sqlite backend spells the same compare as its `WHERE` clause.

  **Breaking: `plugin:started` changes meaning.** The `apply()` phase events are renamed `plugin:applying` / `plugin:applied`, and the new `start()` lifecycle phase takes the plain names `plugin:starting` / `plugin:started`, so the event vocabulary matches the lifecycle (applying, starting, stopping). `plugin:started` does not disappear: an existing subscriber keeps compiling and keeps firing, but it now marks start-done instead of apply-done and fires later than it did, after every route is up.

  **Breaking: a context is single-use.** `context.start()` after `context.stop()` now refuses with `RC1004` instead of resolving readiness over routes whose controllers are gone. Build a fresh context from your config; the process is the real restart unit, and `craft run` already behaves this way. Two concurrent `start()` calls now collapse into one boot instead of running every plugin `start()` hook twice.

  **New: `CraftPlugin.start?(ctx)`**, a third lifecycle phase between `apply` and `teardown`, running after every route has signalled readiness (bounded by a 30s backstop for sources that never signal). Hooks run in registration order, each awaited; a throwing hook fails `context.start()` with the original error after tearing the context down. `CraftContext.whenStarted()` resolves once no route is still coming up and every hook has finished, which is what `startAndWaitReady()` in `@routecraft/testing` awaits. A single route failing to come up is deliberately not observable there; watch `route:started` for per-route readiness.

  Also fixed: a transient store error while caching a completed continuation's result no longer reports the finished work as failed to the caller, and `defaultTtl` was ignored on the sqlite backend, which is the production default.

- [#774](https://github.com/routecraftjs/routecraft/pull/774) [`a224251`](https://github.com/routecraftjs/routecraft/commit/a2242515d1e9329d93225b9bb2fca91a3663671f) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Deferral: securing resume is now possible, and still yours to define ([#632](https://github.com/routecraftjs/routecraft/issues/632)).

  **The framework ships a policy point, not a policy language.** How approvals work is the application's design: Routecraft has no notion of an approver, a role, a four-eyes rule, or an escalation, and shipping one would get it wrong for somebody. What it now guarantees is the part you cannot build from outside.

  **`.resume({ authorize })`.** One hook on the resuming route, receiving `{ principal, deferred, payload, record }`: the live principal (whatever the route's `.authenticate()` resolved), the deferred principal restored from storage, the submission exactly as it arrived, and the record's context view (`id`, `meta`, `routeId`, `deferredAt`, `expiresAt`). Never the deferred body: the hook runs before the principal is authorized, so a body-reading hook would put the deferred payload in front of exactly the party the check exists to reject. `payload` is RAW, because `schema` validation runs only once the hook has passed: a submission the hook refuses never reaches the validator and never spends the link. Return false or throw to refuse.

  **`.defer({ meta })`, identical on both surfaces.** Plain JSON under the exchange's own rules (`RC5042`), persisted verbatim, never interpreted, never surfaced on the acknowledgment, and handed to the hook at revive. `ctx.defer()` takes exactly what `.defer()` takes, so an agent-raised deferral and a route-raised one are one mechanism with one resuming path. Because `meta` lives only on the record, a defer site that snapshots its policy there gets policy-travels-with-the-deferral by construction rather than by a tamper check.

  **The refusal contract.** Every refusal happens before the store's compare-and-swap, so saying no never spends the rightful principal's single-use link, and before the record's lifecycle is disclosed, so a refused caller cannot learn whether the deferral is still open. `false`, a throw, and a hook that never settles are one `RC5056` with one message, distinguished only in the boundary log, because a hook whose failures can be told apart from outside is an oracle for what it knows; a thrown cause never reaches the wire. An async hook is bounded by the route's own lifecycle rather than a framework knob (the route's stop signal, widened by an enclosing `.timeout()`), and the deferral's deadline is re-checked once it resolves so an overrun reports `RC5047`.

  **With no hook the door is bearer**, exactly as before. Resume is securable, not secured; the docs say so in the reference rather than warning about it at startup.

  **Per-call resume credentials** (`RC5055`). A parallel agent tool batch produces one deferral while each handler mints its own credential through `ex.deferral.tokenFor(call)`. A recipient sent a link by a handler that then lost the deferral is refused instead of resuming the winner's deferral, record-only and before anything else. `tokenFor` refuses a missing binding at the mint site rather than silently handing back an unbound credential.

  **The pre-claim window is ordered, and the ordering is the security property.** The deadline arm and the continuation arm each settle a record and drive the deferred route's error channel, so the credential binding and the hook run above both, and above the settled-state disclosure. The hash is compared non-destructively for the same reason. Previously either transition was reachable by a party the checks exist to reject, who could deny the record, burn the rightful principal's claim, and drive an approver notification with it.

  **Docs.** A "Securing resume" section on the resume reference carries six patterns as real running code, each proven on its accept and refuse path in `packages/routecraft/test/securing-resume.bun.test.ts`: four eyes, scope gate, channel segmentation, policy travels with the deferral, same-user continuation, and threshold by scope over a narrowed payload.

  **Breaking.** `.defer({ expect })` is now `.defer({ schema })` and the option is OPTIONAL: a site that declares none defers with no contract, validates nothing at the ingress, and types `ex.deferral.result` as `unknown`. The rename carries through `ctx.defer()`, `DeferError`, `testFn`'s structural defer, the `Deferred` acknowledgment's wire field (both the advertised JSON Schema and the structural validator), the stored record, and `describeExpect` to `describeSchema`. The sqlite store migrates itself. `DeferralExpect` is now `DeferralSchema` and carries an `absent` sentinel distinct from the degraded fallback, so a site edited between "declared but unrenderable" and "no schema at all" moves the digest instead of quietly accepting anything.

  **Breaking.** `Deferred` no longer carries `question` or `reason`, and neither defer surface accepts them. The acknowledgment is `{ status, deferralId, token, schema?, expiresAt? }`: it crosses the wire to whoever called the route, so it carries the CONTRACT and nothing else, while everything policy-shaped lives on the record where only the hook and an operator can read it. `DeferError`, `ctx.defer()`, `DeferSignal`, both stores, and the advertised MCP schema drop the fields together. Put what you were carrying there into `meta`, or send it through the notification step that already runs before the deferral.

- [#774](https://github.com/routecraftjs/routecraft/pull/774) [`a224251`](https://github.com/routecraftjs/routecraft/commit/a2242515d1e9329d93225b9bb2fca91a3663671f) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Deferral store, records, and signed resume tokens ([#549](https://github.com/routecraftjs/routecraft/issues/549), slice 1 of [#417](https://github.com/routecraftjs/routecraft/issues/417)).

  The persistence and identity layer for deferred exchanges. No DSL and no executor changes yet: `.defer()` and `.resume()` arrive in [#550](https://github.com/routecraftjs/routecraft/issues/550), and TTL plus the expiry sweeper in [#551](https://github.com/routecraftjs/routecraft/issues/551). This slice ships the foundation those build on, in core rather than in `@routecraft/ai`, because the store is shared by plain capabilities, human approvals, and the agent tier alike.

  **The record and the contract.** `Deferral` is a deferred exchange plus everything needed to revive it: route, position, continuation hash, serialized exchange, resume-payload schema, action fingerprint, state, and the resume receipt. `stepState` is one opaque slot the store never interprets, which is what lets the agent tier share this store instead of growing a second one. `DeferralStore` is async throughout and its state transitions are compare-and-swap rather than read-then-write, so a resume racing the sweeper has exactly one winner and multi-node coordination stays addable later.

  **Two backends, one contract suite.** `MemoryDeferralStore` for tests and ephemeral use; `SqliteDeferralStore` as the durable default. The sqlite backend runs on a per-runtime driver split: `bun:sqlite` under Bun, `better-sqlite3` as a new optional peer under Node via `loadOptionalPeer` (`RC5017` with an install hint). `node:sqlite` is deferred; the version matrix behind that call and its graduation condition are recorded in the driver's JSDoc. Both backends pass the same contract suite, and the sqlite one passes it under Bun and Node.

  **Signed resume tokens.** HMAC-SHA256, base64url, mintable before the deferring step runs so a notification step can send a working resume link. The signing secret is required configuration, read from `ROUTECRAFT_DEFERRAL_SECRET` or `deferral: { secret }`, and its absence is a build-time `RC5040` rather than a surprise on the first defer. At least 32 bytes are required, because a token holder can guess the secret offline without limit. It is never generated into the store. `testContext()`, `NODE_ENV=development` and `NODE_ENV=test` mint an ephemeral in-memory key.

  **Continuation hashing.** `continuationHash` covers steps `N+1` to the end plus the resume-payload schema, not the whole pipeline, so a deploy that touches code before the defer point does not invalidate approvals in flight while a change to what the approval authorizes still does. A step contributes its inline lambdas, its adapter's options, and the arguments its factory was called with, so repointing a destination after the defer point (`file({ path: a })` to `b`, or a dynamic path callback) invalidates a deferred approval rather than resuming it into a write somewhere else. It covers step definitions only, never the behaviour of what the tail calls. `actionFingerprint` binds an approval to the exact operation it authorized.

  **Serialization is a security boundary.** `serializeExchange` refuses anything but plain JSON data with `RC5042`, naming the path that failed, which is what keeps live resolvers out of the store; `Date` round-trips faithfully through a reserved envelope that body data cannot forge. Symbol-keyed properties are refused rather than silently dropped, and `__proto__` is written without going through the inherited setter, so a field named that survives the round trip instead of vanishing. Values carrying the reserved `Secret` brand are refused ahead of [#526](https://github.com/routecraftjs/routecraft/issues/526). A rehydrated principal is marked restored rather than authentic ([#355](https://github.com/routecraftjs/routecraft/issues/355)), so `authorize()` rejects it with the new `RC5043` instead of trusting a shape read off disk.

  **Running a 0.7.0 canary? Your deferral database does not come with you.** A canary kept deferred exchanges under the suspension name, so on defaults the release reads a different file (`.routecraft/deferrals.db` rather than `.routecraft/suspensions.db`), creates it empty, and never opens the old one: those records are abandoned rather than migrated, and the old file is yours to delete. If you carried a configured path over to `deferral: { store }` or `ROUTECRAFT_DEFERRAL_STORE` unchanged, the release opens that file, does not recognise it as a deferral store, and refuses at boot with `RC5044`; delete that database or point the setting at a new path. Either way no canary record is carried into the release.

  New config key `deferral`, new store key `DEFERRAL_RUNTIME`, new error codes `RC5040` to `RC5045`, and new exports `markRestored` / `isRestored`. `DeferralStore` carries a `purgeSettled(before)` retention method so a long-running process does not accumulate every exchange that ever deferred; the sweeper wires it up in the lifecycle slice.

- [#667](https://github.com/routecraftjs/routecraft/pull/667) [`67189a4`](https://github.com/routecraftjs/routecraft/commit/67189a4036ec9462110b138996c517d89eb80262) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Every authored time option now takes `Duration` (`number | "5m"`), and the `Ms` suffix is gone from all of them.

  The framework had two conventions and they had drifted into a contradiction: `.cache({ ttl })` took raw milliseconds while `.defer({ ttl })` took `Duration`, so the same property name meant two different types on two operations. One option used `Duration` and roughly two dozen used raw milliseconds.

  The rule is now one line: **input options a user writes take `Duration`; values the framework reports stay millisecond numbers.** `Duration` is a superset of `number`, so widening breaks nothing on its own; the break is the rename, because a name ending in `Ms` that accepts `"5m"` lies.

  Reported values are deliberately unchanged: `durationMs` on events, `ageMs` on ops responses, `backoffMs` on `route:retry:attempt`, and every other emitted millisecond stays exactly as it was. Those are machine-readable data, not authored configuration. Internal resolved shapes (`ResolvedTimeoutOptions.timeoutMs`, `refillPerMs`, `DeferralRuntime.defaultTtlMs`) are computed values and stay too.

  ## Migration

  | Surface               | Old                                     | New                                                                 |
  | --------------------- | --------------------------------------- | ------------------------------------------------------------------- |
  | `timer()`             | `intervalMs`                            | `interval`                                                          |
  | `timer()`             | `delayMs`                               | `delay`                                                             |
  | `timer()`             | `jitterMs`                              | `maxJitter`                                                         |
  | `cron()`              | `jitterMs`                              | `maxJitter`                                                         |
  | `http()`              | `timeoutMs`                             | `timeout`                                                           |
  | `mail()`              | `pollIntervalMs`                        | `pollInterval`                                                      |
  | `mail({ reconnect })` | `baseDelayMs`                           | `baseDelay`                                                         |
  | `mail({ reconnect })` | `maxDelayMs`                            | `maxDelay`                                                          |
  | `.timeout()`          | `.timeout(timeoutMs: number)`           | `.timeout(duration: Duration)`                                      |
  | `.delay()`            | `.delay(delayMs: number)`               | `.delay(duration: Duration)`                                        |
  | `.retry()`            | `backoffMs`                             | `backoff`                                                           |
  | `.retry()`            | `maxBackoffMs`                          | `maxBackoff`                                                        |
  | `.circuitBreaker()`   | `windowMs`                              | `window`                                                            |
  | `.circuitBreaker()`   | `cooldownMs`                            | `cooldown`                                                          |
  | `.debounce()`         | `waitMs`                                | `wait`                                                              |
  | `.debounce()`         | `maxWaitMs`                             | `maxWait`                                                           |
  | `.batch()`            | `flushIntervalMs`                       | `flushInterval`                                                     |
  | `.sample()`           | `intervalMs`                            | `interval`                                                          |
  | `.cache()`            | `ttl: number`                           | `ttl: Duration` (name unchanged)                                    |
  | `.dedupe()`           | `ttl: number`                           | `ttl: Duration` (name unchanged)                                    |
  | `defineConfig`        | `shutdown.timeoutMs`                    | `shutdown.timeout`                                                  |
  | `defineConfig`        | `servers.<name>.shutdownGraceMs`        | `servers.<name>.shutdownGrace`                                      |
  | `defineConfig`        | `telemetry.sqlite.eventFlushIntervalMs` | `telemetry.sqlite.eventFlushInterval`                               |
  | `defineIndicator`     | `maxAgeMs`                              | `maxAge`                                                            |
  | `mcpPlugin`           | `restartDelayMs`                        | `restartDelay`                                                      |
  | `mcpPlugin`           | `toolRefreshIntervalMs`                 | `toolRefreshInterval`                                               |
  | `@routecraft/testing` | `routesReadyTimeoutMs`                  | `routesReadyTimeout`                                                |
  | `@routecraft/testing` | `delayBeforeDrainMs`                    | `delayBeforeDrain`                                                  |
  | `.throttle()`         | `per: ThrottleTimeUnit`                 | `per: ThrottleTimeUnit \| Duration` (widened, unit words unchanged) |

  Existing numeric values keep working under every new name, so the migration is a rename and nothing else:

  ```ts
  // before
  .from(timer({ intervalMs: 60_000 }))
  .retry({ maxAttempts: 3, backoffMs: 1000, maxBackoffMs: 10_000 })

  // after, unchanged behaviour
  .from(timer({ interval: 60_000 }))
  .retry({ maxAttempts: 3, backoff: 1000, maxBackoff: 10_000 })

  // or, now that the unit can be said out loud
  .from(timer({ interval: '1m' }))
  .retry({ maxAttempts: 3, backoff: '1s', maxBackoff: '10s' })
  ```

  `jitter` becomes `maxJitter` on `timer()` and `cron()` rather than the bare `jitter` a straight desuffixing would give. Two reasons. It is genuinely a maximum: each delay is drawn uniformly from `[0, maxJitter)`, matching the `maxBackoff` / `maxWait` / `maxDelay` prefix already in the DSL. And `.retry({ jitter })` is a _fraction_ in `[0, 1]`, not a duration, so a bare `jitter` would have meant two different types on two operations, which is exactly the `ttl` defect this change exists to close. `.retry({ jitter })` is deliberately untouched: a fraction is the right model where the backoff it perturbs varies per attempt.

  `.throttle({ per })` now also accepts a `Duration`, so a window no unit word names (`per: "90s"`) is expressible. The unit words keep their exact meaning. **A bare number is milliseconds**, as everywhere else a `Duration` is accepted: `per: 60` is a 60ms window, not a minute. Write `per: "60s"` or `per: "minute"`.

  Two supporting changes come with it. `assertDurationMs` is folded into `parseDuration`, which grows an optional `min` floor (`0` for waits, `1` for deadlines), so one guard now owns the whole grammar instead of two that could drift. `Duration` and `parseDuration` move from `deferral/` to `shared/` internally; both are still exported from the package root, so nothing changes for consumers.

  The `craft start --timeout` flag now also accepts a duration string (`--timeout 30s`); a bare number is still milliseconds.

- [#676](https://github.com/routecraftjs/routecraft/pull/676) [`567c922`](https://github.com/routecraftjs/routecraft/commit/567c9221fc3ea6fd4eb334836c2d1cd600daa0fa) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `timingSafeStringEqual` is now exported from the package root.

  A custom `validator` is the supported way to admit a request on a shared secret, and it works on every surface that takes one, the MCP server included. Until now nobody outside the package could write that comparison safely: `===` on a secret returns as soon as two bytes differ, and the time it took is a measurement an attacker can repeat to recover the secret a byte at a time. The framework had the constant-time comparison already and kept it to itself.

  The documented custom-validator example on `ValidatorAuthOptions` now uses it, so the pattern a reader copies is the safe one.

- [#573](https://github.com/routecraftjs/routecraft/pull/573) [`8f01cf8`](https://github.com/routecraftjs/routecraft/commit/8f01cf8802e17217eb045116ed248fc22a3d09e5) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `forward()` now carries the caller's identity and trace ([#567](https://github.com/routecraftjs/routecraft/issues/567)).

  `Route.buildForward()` built the forwarded exchange with no headers, so a forwarded call arrived anonymous and separately traced. A target declaring `.authorize()` refused it with `RC5012`; a target without one ran with no authority at all. The forwarded call also got a fresh correlation id, breaking the audit chain at the forward boundary.

  This affected every caller of `forward()`: route-scope and step-scope `.error()` handlers, `circuitBreaker` fallbacks, and `BlockClient.forward` in `@routecraft/ai`, which is the documented way to back an agent block with a route. A memory or knowledge block resolved that way was either refused by its target or served identically to every caller regardless of who asked.

  A `direct()` destination never had the bug because it hands the target its live exchange, headers and all. Forward builds a fresh envelope, so it has to pass the caller's headers explicitly. It now does, which brings the two in-process paths to parity.

  Headers travel by reference rather than as a copy. Both authenticity brands (`markAuthentic`, `markRestored`) are identity-keyed `WeakSet` membership, so any copy silently drops them: a copied restored principal would fail `authorize()` with `RC5023` ("self-asserted") instead of the correct `RC5043` ("restored, not verified live"), and re-branding one to compensate would launder an unverified identity into a trusted one. Propagation is unconditional and cannot escalate: it is the same frozen authority the calling route was already running under.

  `Route.getForward()` now takes the calling exchange as a required argument. It is `@internal`, and required rather than optional so a new call site cannot silently reintroduce the anonymous forward.

  **Engine-owned headers are re-established at every route ingress.** `buildExchange` is the single ingress constructor, so it now mints a fresh `routecraft.id` rather than letting one be inherited. An inherited exchange id collides in every store keyed by it: telemetry spans (`${exchangeId}:${contextId}`), the `exchanges` and `exchange_snapshots` tables, and deferral ids (`${exchangeId}~${sequence}`). The correlation id, not the exchange id, is what links a hop. This corrects the pre-existing `direct()` behaviour too, where the target route previously ran under the caller's exchange id.

  **Split hierarchy no longer crosses a route boundary.** `buildExchange` now drops `routecraft.split_hierarchy` at route ingress. A split group can only join within the executor run that created it, so a hierarchy arriving from another route was unjoinable by construction, and actively harmful: `.aggregate()` looks the trailing group id up in the context-wide split-parent store, so it would find the _caller's_ parent exchange and delete that entry on completion, corrupting an aggregation still in flight on the calling route. This also closes the same latent hazard on the pre-existing `direct()` path.

  Two consequences worth knowing. A target route with a strict `.input({ headers })` schema now sees the caller's headers and may reject a forward that previously passed. And forwarding a principal whose `expiresAt` has passed now surfaces the expiry error rather than `RC5012`, which is the correct failure but a different one.

- [#721](https://github.com/routecraftjs/routecraft/pull/721) [`07e9b4c`](https://github.com/routecraftjs/routecraft/commit/07e9b4c118ad509d13b3e07dccdca488481f9788) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `html()` text extraction changes what it returns: escaped markup is no longer deleted, and whitespace inside the match is no longer collapsed ([#719](https://github.com/routecraftjs/routecraft/issues/719)).

  `extract: "text"`, `"innerText"` and `"textContent"` ran a tag-stripping regex over text cheerio had already decoded. At that point there is no markup left to strip, so the regex could only match content the page had escaped on purpose: `<pre>type X = Array&lt;string&gt;;</pre>` came back as `type X = Array;`, with no signal to the caller that anything had been dropped. Removing it changes two things, on all three roles that extract (transformer, source, enricher).

  **Whitespace inside the match now survives.** This is the half that reaches the most routes. The stripping step also collapsed every run of whitespace to a single space, so any page with ordinary indentation was being flattened:

  ```
  <div class="card">
    <h2>Getting started</h2>
    <p>Install the   package
       and run it.</p>
  </div>

  before: "Getting started Install the package and run it."
  after:  "Getting started\n  Install the   package\n     and run it."
  ```

  Only the ends are trimmed, per matched element in the array case. A `<pre>` therefore keeps its newlines and indentation too, which is the code-sample case that motivated the fix.

  **Escaped markup now survives.** `Array&lt;string&gt;` extracts as `Array<string>` rather than `Array`. The value is decoded and unsanitised: a page that escaped a payload gets it back as live markup, so escape it at the sink before writing extracted text into HTML or into any line-structured format.

  **You are affected if** a route compares extracted text to a literal, keys or hashes on it, validates it against a schema, or writes it to a line-oriented sink. There is no compile error and no new option to notice. Collapse it in the route where you want the old shape:

  ```ts
  .transform(html<unknown, string>({ selector: '.card', extract: 'text' }))
  .transform((text) => text.replace(/\s+/g, ' '))
  ```

  `<style>` and `<script>` subtrees are still removed from text extraction, which is the part that genuinely needed handling. `extract: "html"`, `"outerHtml"` and `"attr"` are unchanged.

- [#655](https://github.com/routecraftjs/routecraft/pull/655) [`72073ae`](https://github.com/routecraftjs/routecraft/commit/72073ae5cebb5d3d01c5bd6a9cf760c298469835) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Two options on the `http()` client: `maxBodySize` and `redirect`.

  **`maxBodySize` caps the response body, defaulting to 10 MB.** This is a behaviour change for any route already moving larger payloads through `http()`: raise the option on that call to keep working. The name and the number are the http plugin's inbound `maxBodySize`, deliberately, so one concept means one thing on both sides of the framework.

  The cap is enforced at the two moments the size can be known. A declared `Content-Length` above the cap is refused before the body is read; otherwise the body streams and the running count is checked as it arrives, so the response is abandoned the moment the ceiling is crossed. The second arm is what bounds memory rather than only bounding what the route receives, and it is the only one available for a chunked response that declares nothing.

  Exceeding the cap fails the exchange with the new `RC5061`, naming the option, the limit, and the size that was declared or counted. The body is never truncated to fit: half a JSON document parses as though it were whole, and a route acting on it would be quietly wrong instead of loudly failed. The cap applies to error responses too, and the size error names the status so the HTTP failure stays legible.

  **`redirect: "follow" | "manual" | "error"` mirrors the platform, and the default stays `"follow"`.** Nothing changes for a route that does not set it.

  `"manual"` returns the 3xx itself with `Location` readable, so a route that validated a URL can re-run its own rule on each hop instead of having the adapter walk somewhere the route never approved. A 3xx under `"manual"` does not trip `throwOnHttpError`, because it is the outcome the route asked for; every other non-2xx still does.

  ```ts
  .enrich(http({ url: (ex) => ex.body.url, maxBodySize: 2_000_000, redirect: 'manual' }))
  .choice(when(isRedirect, revalidateAndFollow))
  ```

  `isRedirect` and `HTTP_REDIRECT_STATUSES` are exported alongside the option, because the adapter already owns that rule and the obvious hand-rolled version (`status >= 300 && status < 400`) includes `304`, which is a cache answer rather than a hop. What to do on a hop stays the route's own business.

  `maxBodySize` accepts `Infinity` as the named opt-out; zero and negatives are refused rather than read as "no limit".

  The option reports what happened and hands control back. It carries no allowlist, no address classification and no cross-host rules: whether a URL is acceptable is the route's decision, where a reader can see the rule and change it. `.standards/package-boundaries.md` section 6.1 records that as a general rule for framework additions.

- [#713](https://github.com/routecraftjs/routecraft/pull/713) [`3cd2c9f`](https://github.com/routecraftjs/routecraft/commit/3cd2c9f19b0d6d6f22763461662c1eab1991d8d5) Thanks [@claude](https://github.com/apps/claude)! - `http({ responseBody: "bytes" })` stops the client corrupting binary responses ([#712](https://github.com/routecraftjs/routecraft/issues/712)).

  The `http()` client read every response through a `TextDecoder` and handed the route a string. There was no binary arm, so any body that is not valid UTF-8 was silently destroyed: each invalid sequence became U+FFFD and re-encoded as three bytes, and the original could not be recovered.

  The corruption was asymmetric, which is why it survived. Measured on a real fetch:

  ```
  jpeg:     8 bytes in, 16 out, identical=false
  ogg/opus: 8 bytes in,  8 out, identical=true
  ```

  An Ogg page header is the ASCII `OggS`, so a voice note passed through intact, while a JPEG's leading `ff d8 ff e0` did not. A route fetching both saw one work and the other fail, which reads as a problem with the file rather than with the transport. Until now such a route had to call `fetch` directly and reimplement the size cap and the timeout.

  ```ts
  .enrich(http({ url: (ex) => ex.body.mediaUrl, responseBody: 'bytes' }))
  ```

  `responseBody: "text"` is the default and is exactly today's behaviour. `"bytes"` hands the route a `Uint8Array` of what arrived, with no decoding and no JSON parsing. Name the result type yourself (`http<In, Uint8Array>({ ... })`): the option deliberately does not change it, since an option value selecting an adapter's type is what the Option Laws forbid. `maxBodySize` and `timeout` apply unchanged, counting bytes as they arrive. With `throwOnHttpError`, a failing binary response reports its size and content type instead of quoting a decoded body, since decoding it for the message would reintroduce the corruption on the error path.

  The mode is explicit rather than sniffed from the content type: sniffing would silently change the body type of an existing route that receives `application/octet-stream` today and reads it as a string.

  **The `body` option's type is narrowed, though in practice only `bigint` and `symbol` bodies stop compiling.** It was `unknown | ((exchange) => unknown)`, and a union containing `unknown` collapses to `unknown`, so the callback form had no contextual parameter type and every call site annotated its own exchange by hand. The value arm is now a named `HttpRequestPayload` (string, number, boolean, null, object, `Uint8Array`, `ArrayBuffer`, `URLSearchParams`, `FormData`). `object` is a member and absorbs almost everything, so the union is broad in practice: a route passing a value outside it will no longer compile, but that is only `bigint` and `symbol`. A callback's return type is still unchecked for the same reason. In exchange, `body: (ex) => ...` now gets `ex` typed as the route's exchange with no annotation.

  Also fixed: the client set `Content-Type: application/json` when it found no header spelled exactly `Content-Type`, so a route that set `content-type` in lowercase got the header twice, arriving as `application/json, application/json`. The lookup is case-insensitive now.

  Not included, by design: streaming the response body to the route. The body is buffered under the cap in both modes; a route that needs a stream is a different option.

- [#711](https://github.com/routecraftjs/routecraft/pull/711) [`261d9a4`](https://github.com/routecraftjs/routecraft/commit/261d9a45659ae32ff8e06f5ed2d523983e48dac2) Thanks [@claude](https://github.com/apps/claude)! - `http({ respond })` decides when the caller is answered, so a webhook can acknowledge before the pipeline runs ([#710](https://github.com/routecraftjs/routecraft/issues/710)).

  An `http()` source answered the caller with the pipeline's result, which is right for an API and wrong for a webhook whose work outlasts the sender's patience. Bird treats anything past a few seconds as a failed delivery and redelivers under the same `webhook-id` for about 27 hours, Stripe and Svix behave the same way, and the Standard Webhooks specification says to acknowledge before processing. Route authors worked around this with two routes and a `direct()` hand-off, a split that existed only because the framework had no way to answer early.

  `respond` is a function called once per request, after every gate has passed and after the pipeline has been started. The response is sent when it returns, so the function decides whether the caller waits:

  ```ts
  // Acknowledge, then process: `finished` is never touched.
  .from(http({ path: '/hooks/bird', method: 'POST', respond: () => ({ status: 202 }) }))

  // Answer with the result, which is what omitting the option does.
  respond: async ({ finished }) => ({ status: 200, body: (await finished).body })
  ```

  It receives `{ request, finished }` and returns `{ status, headers?, body? }`, which the dispatcher serialises by the same rules as a pipeline result. Returning `undefined` defers to the pipeline and answers with its result, so one responder can decide per request. `status` is required and validated, since an omitted one would otherwise be a silent 200 that a webhook sender reads as an acknowledgement, and a status that forbids a body drops it so Bun and Node answer alike. `request` is the parsed request the route sees, never the `Request`, whose body has already been read to parse it and verify its signature. Omitting `respond` entirely keeps the previous behaviour exactly, including streaming and the deferral acknowledgement, which a responder does not carry.

  Every gate runs before the responder: a bad signature is still a 401 and the responder never runs.

  **Failures move to the error channel.** Once a responder has answered, the response is gone, so a pipeline failure reaches the route's `.error()` handler and the ordinary error events (`route:error`, `context:error`, `route:exchange:failed`) and nowhere else. Give such a route an `.error()` handler.

  **Shutdown still waits.** A detached run is the route's in-flight work from the moment it starts, and the context drains that work before any listener closes. The pipeline is started before the responder is called, which is what puts it inside that drain.

  **Two refusals, both deliberately wider than they look.** Nothing can tell before calling a responder whether it will await the pipeline, since that is decided inside the function, so both guards cover every responder including one that would have been safe. A responder on a route that also uses `.batch()` is refused (`RC5003`) at subscribe, because a batched message waits in the buffer instead of counting as in-flight work and would be discarded at shutdown after the answer had gone. And once shutdown has begun a responder is not called at all: the request answers `503` with `retry-after` so the sender redelivers to the next instance.

  **Bound admission, not execution.** Answering early removes the backpressure the caller's wait provided. `.throttle()` and `.concurrency()` before `.from()` still apply, but their defaults (`mode: "queue"` with no `maxQueue`, `mode: "delay"`) cap how many run at once while letting the wait line grow without limit, which a redelivery burst turns into unbounded heap. Give `.concurrency()` a `maxQueue`, or `mode: "reject"`, on any route that answers early. Note also that a refusal only reaches the sender when it happens before the answer: `.authorize()` runs inside the pipeline, so a denial stops the work without the caller being able to tell it from acceptance.

  **OpenAPI.** A route with a responder advertises no success code, because the document cannot know what a function returns; its rejection codes stay, since every gate still runs ahead of it. A route that wants documented success codes omits the option.

  Not included, by design: no retry, replay, or persistence of a detached delivery. One lost to a crash is the sender's redelivery to make, which is what deduplicating on `webhook-id` in the route is for.

- [#670](https://github.com/routecraftjs/routecraft/pull/670) [`d738d05`](https://github.com/routecraftjs/routecraft/commit/d738d05b946292bb4ebb78984507877f8ed3d259) Thanks [@(ex)](<https://github.com/(ex)>)! - Server-Sent Events and streaming responses on the http source ([#388](https://github.com/routecraftjs/routecraft/issues/388)).

  A route can now answer with a stream. The dispatcher rejected one with `RC5018` and the comment "SSE deferred"; that gate is gone and the two body shapes it refused have become two rows in the response-convention table.

  ## Framing

  An `AsyncIterable` body answers `text/event-stream; charset=utf-8` with `Cache-Control: no-cache`, one SSE frame per yielded value. An object carrying a `data` property is an event descriptor, so `event`, `id` and `retry` are read from it; any other value becomes `data: <JSON>`. Strings and `Uint8Array`s pass through as raw bytes, which is the escape hatch for a hand-built frame, an SSE comment, or a different line format entirely.

  A `ReadableStream` body passes through unframed as `application/octet-stream`, with the caller owning every header. Framing follows the body type rather than the content type, so a route that overrides the content type to `application/x-ndjson` yields strings and writes its own newlines.

  ```ts
  craft()
    .id("order-events")
    .from(http({ path: "/orders/:id/events", method: "GET" }))
    .transform(async function* (_, ex) {
      for await (const update of watchOrder(
        ex.headers["routecraft.http.params"].id,
      )) {
        yield { event: "update", id: update.sequence, data: update };
      }
    })
    .to(noop());
  ```

  There is no `sse()` adapter, and there will not be one. SSE is an HTTP response, not a protocol: no upgrade, the same request/response shape, one exchange per request with the pre-from chain applying once at entry. WebSocket is genuinely different and gets its own adapter.

  ## Lifecycle

  A client that disconnects cancels the route's iterator, visible as a `return()` into a generator's `finally` or a `for await` exiting. `plugin:http:request:completed` is held back until the stream closes, so `durationMs` spans request receipt to stream end. Open streams end when the context begins stopping rather than being waited out by the listener's grace window, and a streaming request claims a per-request idle-timeout exemption so a quiet stream is not reaped.

  **Resilience operations apply up to the first byte, and no further.** Once the status line is sent the response cannot be replayed: `retry()` cannot re-run a half-delivered stream, and `timeout()` bounds time to first byte rather than the life of the stream.

  Every event stream opens with a `: open` comment. Neither runtime puts the status line on the wire before the body's first chunk, so without it a stream that starts quiet leaves the client's `fetch` unresolved and an `EventSource` without its `open`.

  `Last-Event-ID` arrives on the exchange like any other request header. Replay is the route's own business, since only the route knows what its ids mean.

  ## Streaming an agent

  `agent({ stream: true })` produces the token deltas instead of the consolidated `AgentResult`, so a route serving a model's reply over SSE is one declarative step:

  ```ts
  craft()
    .id("chat-stream")
    .input({ body: ChatInput })
    .from(http({ path: "/chat/stream", method: "POST" }))
    .to(
      agent({
        system: aria,
   => (ex.body as z.infer<typeof ChatInput>).message,
        stream: true,
      }),
    );
  ```

  The queue and the abort that closes it live inside the adapter beside `onDelta`, and abandoning the stream aborts the run, so a client that disconnects mid-answer stops the model. Only the `stream: true` call site widens its declared output; every other agent route still says `AgentResult`. Setting `stream` alongside `onDelta` is refused at construction, since they are the pull and push spellings of one thing.

  ## The ops event tail

  `GET /ops/events` tails the context event bus as SSE, gated by a new `events` tier (`ops:events` is the documented scope name). Its own tier rather than a corner of introspection: a route listing describes an app's shape, while the tail carries what it is doing right now. A bounded buffer keeps a slow reader from growing memory without bound, and a dropped-count frame says so rather than leaving a silent gap.

  ## Bounds on a streaming listener

  A streaming response is exempt from the idle reaper, which was the only limit
  on how long a connection could stay open, so two options on a server
  definition put a ceiling back. `idleTimeout` (a `Duration`, default `"255s"`)
  sets the reap window for ordinary connections and is refused above Bun's 255s
  ceiling rather than clamped, because a config honoured on Node and capped on
  Bun means two different things depending on where it runs.
  `maxStreamingRequests` (default `500`) caps the streams one listener carries
  and answers `503` with `Retry-After` past it. A backstop below the
  file-descriptor cliff, the same kind of number as `maxBodySize`'s 10 MB, and
  a complement to `.concurrency({ max, mode: "reject" })` rather than a
  replacement: the route operation shapes one endpoint, the listener cap catches
  the routes that never thought about it. It counts requests that claim a slot,
  so a surface declaring itself long-lived for every request (today, the MCP
  mount) is not counted and the cap is not a total.

  A stream admitted on an expiring credential now closes at expiry, through the
  same `isPrincipalExpired` boundary the rest of the framework checks. No 401 is
  attempted, because one cannot follow a `200` already on the wire; an
  `EventSource` reconnects by specification and meets ordinary admission. A
  browser client authenticates through `apiKey({ in: "query" })`, documented
  with the caveat that query strings reach access logs and browser history.

  ## Notes

  `RC5018` keeps its meaning for request-side refusals (413 and 400); only the streaming-response arm is gone. `HttpMountContext` gains `claimStreamingSlot()`, which exempts a request from the reaper and counts it against the cap in one decision, returning a release or refusing. `plugin:http:request:completed` gains an optional `error`, so a stream that breaks after its status line is sent stops being counted as a `200`. The cycle-safe JSON the telemetry sink kept private moved to a shared module and now identifies framework objects by their brand rather than by key names, matching how `logger.ts` already discriminates them. `anySignal` is exported for composing cancellation scopes, replacing six hand-rolled variants that had drifted on the empty case.

- [#700](https://github.com/routecraftjs/routecraft/pull/700) [`a97f6b2`](https://github.com/routecraftjs/routecraft/commit/a97f6b260f6143c2139b15a596c2074920403a14) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `http({ signature })` verifies the Standard Webhooks scheme ([#698](https://github.com/routecraftjs/routecraft/issues/698)).

  Deliveries signed per [the specification](https://www.standardwebhooks.com/), which Resend, Bird and Svix among others send, now verify declaratively instead of forcing `rawBody: true` and a hand-rolled HMAC in a route step.

  ```ts
  .from(http({
    path: '/hooks/bird',
    method: 'POST',
    signature: {
      scheme: 'standard-webhooks',
      secret: process.env.BIRD_WEBHOOK_SECRET!,
    },
  }))
  ```

  The scheme reads the three headers the specification fixes (`webhook-id`, `webhook-timestamp`, `webhook-signature`), signs `<id>.<timestamp>.<raw body>` with the base64-decoded secret, and admits when any space-separated `v1,` entry matches under the existing constant-time comparison, which is what key rotation looks like on the wire. `toleranceSec` bounds replay exactly as it does for Stripe, defaulting to 300 seconds. Verification is checked against the published vector from the specification's own reference implementation, not one this repo invented.

  **This scheme takes no `header`.** The specification fixes all three names it reads, so there is nothing to configure but the secret, and renaming only the signature header would have built a route that constructs cleanly and then rejects every delivery. `header` stays required for the other three schemes, and the options type is now a discriminated union on `scheme`, so passing a header here, or omitting one there, is a compile error as well as a construction-time `RC5003`.

  **A malformed secret fails at the `http({...})` call site**, not on the first delivery, where it would have looked like the sender's fault. The `whsec_` prefix and base64 padding are both optional, matching the reference implementation. The refusal names the field and the expected shape, never the value, since error causes reach logs.

  This covers the symmetric half of the specification. Asymmetric signatures (`v1a`, ed25519) are not verified, and such an entry is skipped like any other unsupported version. Svix's own default headers are `svix-` prefixed rather than `webhook-`, so a delivery from a sender that has not white-labelled them needs the manual escape hatch; the reference page says so.

  Redeliveries inside the freshness window are the route's to deduplicate, through the specification's `webhook-id`; the gate does not track delivery ids. A passing signature authenticates the sending system and mints no principal. Both are now written down in `.standards/security.md` beside the defaults themselves.

  The three shipped schemes behave exactly as before. Internally, `verifyWebhookSignature` takes the request's header set rather than one pre-read value and dispatches on the scheme before reading anything, because a scheme decides for itself which headers it needs; the replay bound is shared with `"stripe-timestamped"` rather than copied.

- [#762](https://github.com/routecraftjs/routecraft/pull/762) [`f29693f`](https://github.com/routecraftjs/routecraft/commit/f29693f781a4809da44fddcbf394c929f2a6d224) Thanks [@copacabanaservice01](https://github.com/copacabanaservice01)! - Make repeated graceful shutdown signals idempotent and add dedicated SIGQUIT/SIGBREAK force signals.

- [#679](https://github.com/routecraftjs/routecraft/pull/679) [`3b48ba5`](https://github.com/routecraftjs/routecraft/commit/3b48ba52bfe8bc91cf77de8023e080e534b5eca2) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Http surfaces become discoverable protected resources, and the CLI reads the challenge ([#669](https://github.com/routecraftjs/routecraft/issues/669)).

  Routecraft verifies; issuers issue. This release makes a refused caller able to find out who issues, on every http surface rather than only MCP.

  ## Server
  - The RFC 9728 protected-resource metadata builder and the CORS policy engine move from `@routecraft/ai` into core (`buildProtectedResourceMetadata`, `HttpCorsOptions`, exported from the package root). MCP consumes the shared implementation with unchanged behaviour on its own claimed paths; `McpCorsOptions` and `McpCorsOriginResolver` remain as aliases.
  - Every http server serves `/.well-known/oauth-protected-resource`, with RFC 9728 path-suffixed documents mirroring any path no mount claims exactly. Documents are sourced from the owning mount's effective validator (issuer from `jwt()` / `jwks()`) and declared scopes; the ops mount declares its scope-gated tier values as `scopes_supported`. A bare `{ validator }` with no issuer yields an honest minimal document.
  - Every bearer 401 (shared middleware, the synthesized missing-credential response on http and ops) carries a `resource_metadata` hint in its `WWW-Authenticate` challenge; the ops `insufficient_scope` 403 carries it alongside the `scope` it already named.

  ## CLI
  - `craft exec` and `craft ops` parse `WWW-Authenticate` on a refusal, follow the `resource_metadata` hint (best effort, 5s timeout), and extend the refusal with which scope is required, who issues acceptable tokens, and how to supply a credential (`--token`, `CRAFT_TOKEN`, settings file).
  - `.routecraft/settings.yml` is accepted beside `settings.yaml`, resolved independently per location; a location carrying both spellings refuses with both paths named.

  ## Docs

  The credential ladder as recipes on securing-capabilities and the ops reference: no auth, a static key compared with `timingSafeStringEqual`, a self-signed JWT via `jwt({ secret })`, and a real IdP via `jwks()`. The static-key recipe is compiled and run verbatim by the test suite.

- [#679](https://github.com/routecraftjs/routecraft/pull/679) [`3b48ba5`](https://github.com/routecraftjs/routecraft/commit/3b48ba52bfe8bc91cf77de8023e080e534b5eca2) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `direct({ internal: true })`: a trusting subroutine can close its external doors ([#677](https://github.com/routecraftjs/routecraft/issues/677)).

  An internal direct source keeps its in-process endpoint, so `direct("id")` enrichers and `forward()` compose against it unchanged, and skips the capability registry: the route is not dispatchable through the ops management API (the listing shows `dispatchable: false`) and not resolvable as an agent `directTool`.

  Both external doors refuse by name. Ops dispatch keeps `RC5060` but says the route is declared internal instead of advising a direct source the route already has, and a `directTool` naming an internal route fails `context.start()` with the boundary-route guidance: expose a route carrying `.input()`, `.description()` and `.authorize()`, and point the tool at that.

  The default is unchanged: `direct()` routes stay dispatchable, and the option is additive.

- [#576](https://github.com/routecraftjs/routecraft/pull/576) [`fbf9bfc`](https://github.com/routecraftjs/routecraft/commit/fbf9bfc56507eb492ce4ebf5aaac3ac5715b8c02) Thanks [@ex0b1t](https://github.com/ex0b1t)! - **Behaviour change.** An MCP tool whose route drops the exchange now returns an error result instead of the caller's own request ([#214](https://github.com/routecraftjs/routecraft/issues/214)).

  A dropped exchange (a `.filter()` rejecting, a `.choice()` matching no branch, an error handler returning `recovery.drop()`) resolves with the body it came in with. The MCP server was publishing that as the tool's result, `structuredContent` included, so a client received its own arguments back and could not tell them from an answer the tool had computed. `CraftClient.sendDirect` and the route-scope `forward` have always raised `RC5031` for exactly this case; MCP was the one request/reply surface still echoing.

  Such a call now comes back as `isError: true` with a message saying the tool declined the request, under the new error code `AI2002`, and never carries the request body back. This applies to every MCP tool, whether or not its route declares `.output()`, because an echoed request is not a result under any schema.

  A decline is not counted as a failure. It emits the new `plugin:mcp:tool:declined` event and logs at warn, leaving `plugin:mcp:tool:failed` and error-level logs to mean what they did before. A tool whose route filters declines as a matter of course, and an error-rate alert should not fire on ordinary traffic.

  If a route reaches a drop on a path where the caller should receive a value, give it a branch that produces one (an empty list, an explicit not-found shape) or recover with a body in `.error()`. A drop that is genuinely the right answer now says so honestly instead of fabricating a result.

  Core exports `isDropped(exchange)` so request/reply source adapters outside core can tell "the route declined" apart from "the route produced this", which is not otherwise reachable: the flag lives on the exchange's internals.

- [#576](https://github.com/routecraftjs/routecraft/pull/576) [`fbf9bfc`](https://github.com/routecraftjs/routecraft/commit/fbf9bfc56507eb492ce4ebf5aaac3ac5715b8c02) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Enforce the `outputSchema` an MCP tool advertises ([#214](https://github.com/routecraftjs/routecraft/issues/214)).

  A route exposed with `.from(mcp())` that declares `.output({ body })` has that schema advertised as the tool's `outputSchema` in `tools/list`, and spec-compliant clients parse the result's `structuredContent` against it. The MCP server now checks the body it is about to publish and refuses one the schema rejects: the call returns `isError: true` carrying the failing fields (new error code `AI2001`) instead of a result that contradicts what the server promised.

  The route pipeline already validated the exchanges it completes, and keeps reporting those violations as `RC5002`. What this adds is a check at the surface that made the promise, for results that reached it without passing through that validation: a tool registered directly in `MCP_LOCAL_TOOL_REGISTRY` today, and a deferral once [#550](https://github.com/routecraftjs/routecraft/issues/550) lands.

  A body the route already validated is deliberately not re-checked. Output validation replaces the body with the schema's output value, so re-running the schema would reject what it had just produced: a route declaring `.output({ at: z.string().transform((s) => new Date(s)) })` would fail every call with "expected string, received Date". Core records which schema accepted the body and exposes it as `wasOutputValidated(exchange, schema)`, beside `isDropped`, compared by identity so an exchange validated against one contract does not count as validated against another. Any request/reply adapter enforcing the same schema at its own boundary can avoid the same trap.

  Tools whose route declares no `.output()` advertise no schema and are unchanged.

  The advertised contract now has one owner: `advertisedOutputArms(entry)` is what `tools/list` publishes and what enforcement accepts, so the two cannot drift.

  A run that defers at a `.defer()` answers with the framework's `Deferred` acknowledgment rather than the route's declared output, and the pipeline skips output validation for it. Enforcement accepts it (via `isDeferred`), so a deferring MCP tool answers with its acknowledgment instead of a validation error. Advertising that second arm as `oneOf: [Output, Deferred]` in `tools/list` is still open: it needs a schema for the acknowledgment and a signal that a route can defer, neither of which core exposes yet. Until then a strict client that validates `structuredContent` against the advertised schema will reject a deferral response, exactly as it did before this change.

  Core also exports `validateAgainst(schema, value)`, the Standard Schema helper the pipeline validates with, typed to the schema's output and returning the raw `issues` alongside the formatted message, for adapter authors who need a validation failure as data to hand back over the wire rather than as a thrown error.

- [#631](https://github.com/routecraftjs/routecraft/pull/631) [`443b160`](https://github.com/routecraftjs/routecraft/commit/443b160380cabbea7d880fb3899c8265e5a43bb5) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Unify mount auth across http, mcp and ops, and make the listener a mount property ([#628](https://github.com/routecraftjs/routecraft/issues/628)).

  One vocabulary on every mount:

  - `auth` unset inherits the server validator as a wall when one exists.
  - `auth: <config>` is the mount's own wall, replacing the server's validator.
  - `auth: false` removes the wall and keeps the inherited validator reachable, so a route's `.authorize()` still pulls identity through it. On mcp this replaces "credentials are never inspected": a valid token now attaches a principal to tool calls and an invalid one is treated as absent.

  The registry resolves the rule once into per-mount facts (`HttpMountAuth` on the mount context: `configured` / `own` / `optedOut` / `walled`); `serverAuthConfigured` is removed from `WebIngress` and `HttpMountContext`.

  The ops surface gains `auth`, feeding its `health.details` gate through the mount's effective validator without ever walling the probes. The gate now fails closed with no validator in scope: an explicit `when-authenticated` refuses the boot, and the unwritten default withholds details with a startup warning instead of serving them to every caller.

  `server` becomes a mount property on http: each entry under `mounts` names its own listener (default `"default"`), the plugin's top-level `server` remains only as the single-mount shorthand and is refused alongside `mounts`, and the built-ins describe only routes on their own listener.

  ```ts
  defineConfig({
    servers: { default: { port: 8080 }, internal: { port: 9090 } },
    ops: { auth: { kind: "apiKey", name: "x-ops-key", keys: [opsKey] } },
    mcp: { auth: jwks({ issuer }) },
    http: {
      mounts: {
        api: { path: "/api", auth: { kind: "apiKey", keys: [apiKey] } },
        webhooks: { path: "/webhooks", auth: false },
        admin: { path: "/admin", server: "internal" },
      },
    },
  });
  ```

- [#620](https://github.com/routecraftjs/routecraft/pull/620) [`a18bee7`](https://github.com/routecraftjs/routecraft/commit/a18bee75b821c63bd53041d0e353b59bc476ad29) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Add named HTTP servers and bind-time mount claims so HTTP routes, MCP, health endpoints, and custom plugins can share one listener on distinct paths while retaining isolated-server topology.

  This removes the listener-owned `http.port`, `http.host`, `mcp.port`, and `mcp.host` options. Define the listener once and select it by name:

  ```ts
  // Before
  defineConfig({
    http: { host: "0.0.0.0", port: 8080 },
    plugins: [mcpPlugin({ transport: "http", host: "0.0.0.0", port: 8081 })],
  });

  // After: shared listener, distinct paths
  defineConfig({
    servers: { public: { host: "0.0.0.0", port: 8080 } },
    http: { server: "public" },
    plugins: [mcpPlugin({ transport: "http", server: "public", path: "/mcp" })],
  });
  ```

  Use a separate server name to give any surface a dedicated port. Further
  user-visible changes:

  - Listener lifecycle events move from `plugin:http:server:listening` /
    `plugin:http:server:closed` to `server:listening`, `server:failed`, and
    `server:closed`, each carrying the server name.
  - Bearer `auth:rejected` reasons are now the bounded underscore vocabulary
    shared with MCP (`invalid_token`, `unsupported_scheme`, `infrastructure`,
    `expired`, `insufficient_scope` where applicable), rather than the previous
    HTTP free-text literals.
  - A bearer verification that fails on the server side (JWKS unreachable,
    network error) now answers `500` on the HTTP surface instead of
    `401 invalid token`, so clients keep their cached token during an IdP blip.
  - `mcpPlugin({ transport: "http" })` now requires an explicit HTTPS
    `resource.url` unless `NODE_ENV` is exactly `development` or `test`
    (an unset `NODE_ENV` counts as production and fails closed). Previously an
    omitted `resource.url` silently advertised the bound address.
  - Servers optionally take a server-level `auth` validator inherited by every
    mounted surface (opt out per mount with `auth: false`) and a
    `shutdownGraceMs` bound on graceful drain.
  - The http plugin gains named path-scoped mounts, and the mount now decides
    authentication. `http: { mounts: { api: { path: "/api" }, default: { path:
"/", auth: false } } }` walls `/api` (inheriting the server validator) while
    the catch-all stays public; routes pick a surface with `http({ mount:
"api", path: "/orders" })` (paths are relative to the mount prefix). The
    per-route `http({ auth: "required" | "optional" | "skip" })` option is
    REMOVED: a public route is public because of where it lives, a route that
    needs identity on a public mount declares `.authorize()` (which forces
    verification through the server validator), and there is no route-level way
    to weaken a mount's wall. The former `"optional"` personalisation mode has
    no equivalent.
  - The bearer middleware now enforces principal expiry itself (floored,
    inclusive, fail-closed on non-finite values), so a custom validator that
    returns an already-elapsed `expiresAt` is rejected with `expired` on HTTP
    routes too, not only on MCP.
  - `plugin:mcp:server:listening` is removed. Subscribe to `server:listening`
    on the MCP transport's named server instead; the MCP path is config
    (`mcpPlugin({ path })`).
  - `auth:rejected` / `auth:success` carry a consistent `source` per surface:
    `http` for the default HTTP mount, `http:<name>` for named mounts, `mcp`
    for the MCP transport, on every rejection path including missing
    credentials and webhook signatures.
  - The HTTP bearer missing-credential reason is now `missing_header` (event
    and 401 body), matching MCP and the documented bounded vocabulary;
    api-key keeps `missing api key`.
  - Mount paths are validated as static canonical pathname prefixes: no `?`,
    `#`, `:param` segments, empty segments, backslashes, or percent-encoding,
    and the path must survive URL parsing unchanged (no `.` or `..` segments,
    no spaces or characters the parser rewrites). `mcpPlugin({ path })` is held
    to the same contract and additionally rejects `"/"` (previously a root
    path was silently remapped to `/mcp`); the shared validator is exported as
    `normalizeStaticPathPrefix`.
  - `mcpPlugin`'s HTTP transport no longer waits for its named server to bind
    during the plugin `start()` hook, so plugin registration order relative to
    the servers plugin cannot deadlock startup. A missing or undeclared server
    still fails fast at apply time.
  - Listeners reap idle connections after 255s, and mounts that hold quiet
    long-lived streams (the MCP transport; custom mounts via
    `longLived: true`) exempt their requests per request, so silent streams
    are never cut while idle sockets still get reaped.

- [#623](https://github.com/routecraftjs/routecraft/pull/623) [`cf46f07`](https://github.com/routecraftjs/routecraft/commit/cf46f0707913ff4902ea45e71066ce5500f65939) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Add the ops plugin: an operational surface mounted on a named server, with health as its first capability.

  Enable it with `defineConfig({ ops: {} })`. It needs no application code: route lifecycle, circuit-breaker position and the context's own serving state are all derived from events the framework already emits.

  ```ts
  defineConfig({
    servers: { ops: { port: 9090 } },
    ops: { server: "ops" },
  });
  ```

  Five paths, three signals, separated by what acting on the answer does:

  - `GET /health`: operational health, every component. What an uptime monitor pages on.
  - `GET /health/live`: liveness. 200 while the process is up, and nothing else ever, so a third party going down cannot restart every replica.
  - `GET /health/ready`: readiness. Instance-domain components only, because derotating a replica helps only when the peers are in a better position.
  - `GET /health/routes/<id>` and `GET /health/indicators/<name>`: one component with its own status code.

  Further user-visible details:

  - The report carries `view` and `status`; there is no separate `ready` flag, because it would be exactly `status !== "down"` and a derivable field of that name on the operational aggregate invites routing traffic on the deployment-wide signal.
  - Statuses are `up`, `degraded`, `down`, `inactive`. An exchange error is a route issue, not a health issue: only a dead source (`down`), an open breaker or a deliberate offline (`degraded`) move a route's status. A finished one-shot route reports `inactive` and is excluded from aggregation.
  - `defineIndicator({ name })` declares a dependency the framework cannot see, and the handle it returns is the push surface (`up()`, `down()`, `inactive()`). Register handles through `ops.indicators`. Give an indicator a `route` to bind it to a probe route's exchange outcomes and the route needs no health code at all; give it `maxAgeMs` to make silence go stale.
  - Per-component `details` maps default to `when-authenticated`, collapsing to `always` on a server with no validator configured (the same collapse the http plugin applies to `/ready`). `always` and `never` are the other settings. Statuses themselves are always served, so a probe with no credential always works.
  - The mount claims `/health` and `/ops` exhaustively, so a collision with another surface fails at bind time rather than being decided by dispatch order. `/ops/*` answers 404 until the action surface ships.
  - The http plugin now declares its `/health`, `/ready` and `/openapi.json` built-ins as mount claims, so another surface can no longer shadow them silently on dispatch score. The ops surface is the one deliberate exception: with both plugins on one server the http `/health` built-in stands down and ops answers that path, since the report is a strict superset of the constant. `WebIngress` gains `hasMount(id)` so a surface can make that decision from inside its `claims()` thunk.
  - `defineIndicator` refuses a name that is not usable as a single URL path segment, since the name is the last segment of `/health/indicators/<name>`.
  - A handle declared with `defineIndicator` but never listed in `ops.indicators` is reported at context start. Pushing through an unregistered handle is inert by design, so without the report the surface would look instrumented while watching nothing.
  - A server carrying `health.details: "when-authenticated"` with no validator configured warns at start, because the configured value reads back as a gate while behaving as `always`.
  - `plugin:ops:health:changed` fires on every component transition, carrying `component`, `name`, `from` and `to`.
  - The ledger is published on the store under `OPS_HEALTH_STATE` so other surfaces can read health without going through HTTP.

- [#774](https://github.com/routecraftjs/routecraft/pull/774) [`a224251`](https://github.com/routecraftjs/routecraft/commit/a2242515d1e9329d93225b9bb2fca91a3663671f) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Re-entrant defer sites: a step can defer the exchange it is executing, own the closure state that revives it, and be denied cleanly when its run is cancelled ([#268](https://github.com/routecraftjs/routecraft/issues/268), [#269](https://github.com/routecraftjs/routecraft/issues/269), [#552](https://github.com/routecraftjs/routecraft/issues/552), [#581](https://github.com/routecraftjs/routecraft/issues/581) groundwork).

  The core seam the agent tier plugs into, kept agent-ignorant:

  - **`markDeferCapable(adapter)`** brands a `.to()` / `.enrich()` adapter as able to raise a durable deferral from inside its own execution. The defer-site walk assigns such steps a re-entrant `DeferSite` whose continuation includes the step itself, so a resume re-runs the step to finish the work it deferred in the middle of. The step's own definition is therefore covered by the continuation hash: editing it invalidates its deferred exchanges through the `RC5048` re-ask path. The `.split()` / `.multicast()` / `.dispatch()` refusals a static `.defer()` gets at build time apply as recorded refusals that fire on the first actual deferral (`RC5051`), because whether a capable step ever defers is dynamic.
  - **`DeferSignal`** is the throwable a branded adapter raises: `{ schema?, ttl?, meta?, callBinding?, stepState? }`. It converts into the ordinary `defer` StepOutcome inside the hosting step, before any step-scope wrapper can observe the throw (a retry wrapper seeing the raw signal would re-run the deferral and charge the work twice).
  - **`stepState`** rides `DeferRequest` into the record's existing opaque slot, under the same plain-JSON rule as the exchange (`RC5042`), and comes back through exchange internals (`peekResumeStepState`): the step reads without consuming, the executor clears when the step settles, and a retried attempt still resumes, while a later defer-capable step in the same continuation starts clean. Nothing agent-shaped enters the core record.
  - **Validation narrows for re-entrant sites only**: no live `schema` can be read back off the route (it was raised inside the step's own code), so `RC5049` never fires there and the raw payload is delivered to the re-entering step as its deferred call's result. A resume-token holder can therefore hand such a step arbitrary JSON; the step is the validator. Static `.defer()` sites keep full validation.
  - **New `deferredSchema` / `DEFERRED_JSON_SCHEMA` exports** give transports a Standard Schema for the acknowledgment, which is what lets the MCP server advertise `oneOf: [Output, Deferred]`. The acknowledgment stays `{ status, deferralId, token, schema?, expiresAt? }`: it crosses the wire, so it carries the contract and nothing policy-shaped.
  - **New `RC5054`**: a run cancelled around its own deferral (an elapsed route-scope `.timeout()`) refuses to defer before the store write, or immediately denies the just-written deferral after it, so no live resume link survives a run whose caller was told it failed. A token presented later reads `RC5050`. `context.stop()` is not cancellation: deferred exchanges survive it, which is the store's entire purpose.

- [#667](https://github.com/routecraftjs/routecraft/pull/667) [`67189a4`](https://github.com/routecraftjs/routecraft/commit/67189a4036ec9462110b138996c517d89eb80262) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Stale option names now fail at build instead of being ignored.

  The `Ms` rename and the removals that came with it are only enforced by
  TypeScript, and only on an object literal. A plain-JS caller, an `as any`, or an
  options object assembled elsewhere and spread in gets no check at all, and the
  option is simply dropped: `timer({ intervalMs: 60_000 })` would have silently run
  on the 1000ms default. That is a worse failure than a route that refuses to
  build, and the spread case is not hypothetical, it is how a renamed option
  survived unnoticed across seven call sites in this repo's own test helpers.

  Every authored options surface now rejects two kinds of stale name:

  - Any key ending in `Ms`. Authored time options take a `Duration` and carry no
    unit suffix, so `Ms` on one can only be a pre-0.7 name. The error names the
    replacement.
  - Options removed for their own reasons, listed per surface:
    `timer({ exactTime })`, `timer({ timePattern })`, `timer({ jitter })`,
    `cron({ jitter })` and `retry({ exponential })`, each pointing at what to
    write instead.

  The guard is on `timer()`, `cron()`, `http()`, `mail()` (including the nested
  `reconnect` options), `.retry()`, `.circuitBreaker()`, `.debounce()`,
  `.sample()`, `.batch()`, `defineIndicator()`, `mcpPlugin()`, `testContext()`,
  `t.test()`, and the context's own config (`shutdown`, each `servers.<name>`, and
  `telemetry.sqlite`). Config is checked in the `CraftContext` constructor rather
  than in `defineConfig()`, which is an optional typing helper a config object can
  skip entirely.

  `jitterMs` is pointed at `maxJitter` rather than at the bare desuffixed
  `jitter`, because `retry({ jitter })` is a fraction and sending the reader there
  would be worse than saying nothing.

- [#767](https://github.com/routecraftjs/routecraft/pull/767) [`7d5f9d8`](https://github.com/routecraftjs/routecraft/commit/7d5f9d80da42a8e354dc71fb140a5a1cf7b7bf69) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `remotes`: the dispatchable routes of another instance become direct endpoints here ([#763](https://github.com/routecraftjs/routecraft/issues/763)).

  A local instance names other running instances in `craft.config.ts`, and every dispatchable route they expose through the ops management API is a direct endpoint on the local one. `direct()`, `forward()`, `directTool()`, `Direct(...)` in an agent's tool list, the tool policy, the local `/ops/routes` listing, `craft ops routes` and `craft exec` all see them as routes, with nothing to learn.

  ```ts
  export default defineConfig({
    remotes: {
      default: {
        url: "https://routecraft.example.internal",
        auth: { token: () => process.env.RC_REMOTE_TOKEN },
      },
      lab: {
        url: "https://lab.example.internal",
        auth: { token: () => process.env.RC_LAB_TOKEN },
      },
    },
  });

  // .enrich(direct('hello'))       the default remote's route, advertised bare
  // .enrich(direct('lab:hello'))   any other remote is qualified
  // tools(['Direct(hello)', 'Direct(lab:hello)', 'Remote(lab)'])
  ```

  **Git-style names.** The routes of `default` are advertised bare; every other remote's routes are qualified `name:id`, and `default:id` names the default remote explicitly. Two remotes never collide. A local route with the same id as a default-remote route shadows it: the local one answers, the remote stays reachable as `default:id`, and the shadow is logged as a warning on every refresh that finds it and on every call that resolves to the local route. That overlap is the promotion window, never an error.

  **Credentials are the environment's.** `auth.token` is a string or a function evaluated per request, so a rotated token is picked up without a restart. The identity the remote sees is whatever its own validator mints from the token; this feature makes no call on api keys versus JWTs. A bearer over plain `http:` is refused at configuration unless the address is loopback, the rule the CLI already enforces.

  **Inventory and schemas are the framework's.** `GET /ops/routes?dispatchable=true` and `GET /ops/routes/{id}` at start, on an interval (`refresh`, default `60s`), and forced by a dispatch that meets a 404 for a route the inventory still lists. A remote unreachable at boot registers nothing, logs, and reports its `remote.<name>` health indicator down; its routes appear on the refresh that first reaches it.

  **Outcomes map onto the in-process ones.** Completed is the body; dropped is `RC5031`; deferred is the standard `Deferred` acknowledgment, with resume at the remote's door under its policy; a remote 500 is `RC5064` carrying the remote's code; a 401 or 403 from the door is `RC5063`; an unreachable remote or a timeout is `RC5062`.

  **The listing names the origin.** An imported route shows in the local `/ops/routes` as dispatchable with `sources: ["remote"]` and a `remote` field. The agent tool policy's `direct` rule sees `source.remote`, so a policy can keep an agent local-only. Re-exposure through the local door is intentional: a local instance with an open dispatch tier re-exports every imported route under its own door, exactly as a tool fronting an authenticated REST call does.

  **Agent tools.** `Direct(hello)` keeps its `direct__hello` wire name; `Direct(lab:hello)` and every expansion of `Remote(lab)` become `remote__lab__hello`, one separator per part, because a colon is outside the provider charset. A remote's name is constrained at configuration the way an MCP client's is.

  **The ops client lives in core.** `createOpsHttpClient` is exported from `@routecraft/routecraft` and `packages/cli` imports it; `craft exec`, `craft ops` and the refusal-hint behaviour are unchanged. A plugin can also contribute a health indicator without the app listing it (`contributeOpsIndicator`), which is how a remote reports.

- [#667](https://github.com/routecraftjs/routecraft/pull/667) [`67189a4`](https://github.com/routecraftjs/routecraft/commit/67189a4036ec9462110b138996c517d89eb80262) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Remove two `timer()` options that never worked: `exactTime` and `timePattern`.

  `timePattern` was declared on `TimerOptions` and documented in the adapter
  reference, and was **never read** by the source. It has done nothing since it was
  introduced.

  `exactTime` was worse than inert, because it looked like it worked. It anchored
  only the FIRST fire: without `fixedRate` every subsequent fire used `interval`, so
  `timer({ exactTime: "09:00:00" })` fired at 09:00 and then every 1000ms forever.
  With `fixedRate: true` it hardcoded 24 hours and ignored `interval`. `delay` was
  silently ignored whenever it was set. It validated nothing, so `"9am"` produced
  `setTimeout(NaN)` and a hot loop, and `"25:00:00"` silently rolled into the next
  day at 01:00. It had no timezone support and no test coverage.

  **Replacement: `cron()`.**

  ```ts
  // before, which did not do this
  timer({ exactTime: "09:00:00" });

  // after
  cron("0 9 * * *", { timezone: "Europe/Amsterdam" });
  ```

  `cron()` gets the timezone handling `exactTime` never had. Note that it pulls the
  `croner` optional peer, which `timer()` does not require; that is a real
  consequence of the move even though nothing could have been relying on `exactTime`
  behaving correctly.

  The `exactTime` branches come out of `TimerSourceAdapter.subscribe()` with the
  option, so the adapter is simpler rather than carrying dead scheduling paths.

- [#786](https://github.com/routecraftjs/routecraft/pull/786) [`4bfc060`](https://github.com/routecraftjs/routecraft/commit/4bfc060bc0e63a8f04e891cbb04c08ead4a4a54e) Thanks [@claude](https://github.com/apps/claude)! - `RC5065`: a caller's bad payload is its own error code, and the ops dispatch mount answers it 400 with the reason ([#778](https://github.com/routecraftjs/routecraft/issues/778)).

  `.input()` validation threw `RC5002`, the same code as `.output()` validation, a mid-pipeline `validate()` step and an empty aggregation. One code covering both a caller's mistake and the instance's meant no transport could tell them apart, so the ops dispatch mount answered every one of them `500 {"error":"dispatch failed","code":"RC5002"}`.

  Two things were wrong with that. A malformed request is not a server fault, and `RC5002` is `retryable: false`, so a client honouring the status retried a request that could never succeed. And the message never crossed the wire, so a caller was told a code and nothing else while the instance's log held the sentence naming the field.

  **`.input()` body and header validation now throws `RC5065`.** Everything else stays `RC5002`. The split is what lets a transport answer them differently, and it is the reason this is not simply a status-code change.

  ```
  POST /ops/routes/strict/exchanges   {"userId": 42}

  before  500  {"error":"dispatch failed","code":"RC5002"}
  after   400  {"error":"bad request","code":"RC5065",
                "message":"Body validation failed for route \"strict\": \"userId\": Invalid input: expected string, received number"}
  ```

  `craft exec` renders that message as it stands, so a rejected dispatch now names the field and the rule instead of a code:

  ```
  $ craft exec strict
  Body validation failed for route "strict": "userId": Invalid input: expected string, received undefined
  ```

  **The message crosses the wire here and nowhere else.** A route failure is still `500` carrying only its code, because `rcError` messages interpolate causes and adapter failures carry hostnames, file paths and upstream response text. Input validation runs at filter chain position [#4](https://github.com/routecraftjs/routecraft/issues/4), before any step of the pipeline, so the only thing its message can describe is the payload the caller just sent and the schema it did not satisfy. An `.output()` violation, which is the instance failing its own contract, stays a `500` with no message.

  **Migrating.** A route-scope `.error()` matching `rc === "RC5002"` to recover a bad payload matches `"RC5065"` now; one matching it to catch an output or `validate()` failure is unchanged. Nothing else moves: the failure is raised at the same chain position, is routable through `.error()` the same way, and carries the same `retryable: false`.

- [#667](https://github.com/routecraftjs/routecraft/pull/667) [`67189a4`](https://github.com/routecraftjs/routecraft/commit/67189a4036ec9462110b138996c517d89eb80262) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Add `.enabled()`: a route can now declare whether it runs at all.

  A capability whose credentials are absent had no good state. It either registered and failed at runtime, where the agent calls a tool that cannot work and gets an error it cannot interpret, or it was commented out by hand. Neither is legible, and a route that is missing looked exactly like one that is deliberately off, though only the first is an incident.

  ```ts
  craft()
    .id("mail-inbound")
    .description("Triage inbound mail")
    .enabled(() =>
      env.MAIL_USER && env.MAIL_APP_PASSWORD
        ? true
        : "MAIL_USER and MAIL_APP_PASSWORD are not set",
    )
    .from(mail({ account: "default", folder: "INBOX" }))
    .to(direct("triage"));
  ```

  A route whose predicate is false is **disabled**: registered and known to the context, not started, not intaking, and **not advertised as an agent tool**. The tool list is derived from what the context has enabled, so a disabled capability is simply not offered to the model. That is what makes "the agent must not use this until I supply credentials" true by construction rather than by the model behaving well.

  Returning a string disables the route AND is the reason ops reports, so there is no second declaration to go stale. A predicate that throws leaves the route disabled with the error message as its reason and never fails the boot: a missing credential is a configuration state, not a reason to take the process down. Async predicates are awaited before any route starts.

  **Refresh is manual by default.** The predicate runs once as the route starts and is not run again until something asks, which keeps the common environment-variable case free of any recurring cost:

  ```ts
  .enabled(predicate)                            // manual (default)
  .enabled(predicate, { refresh: "manual" })     // manual, said explicitly
  .enabled(predicate, { refresh: "5m" })         // interval
  .enabled(predicate, { refresh: "0 * * * *" })  // cron schedule
  ```

  Omitting `refresh` and passing `"manual"` mean the same thing. The sentinel
  exists for a computed cadence, where it says what it means instead of assembling
  the options object conditionally (`refresh: pollCadence ?? "manual"`), and it
  restores the sentinel precedent `deferral` already sets with
  `defaultTtl: "never"` and `retention: "never"`.

  `refresh` takes `Duration` or a cron expression, told apart by shape. A cron cadence loads `croner` lazily, the same optional peer `cron()` uses, so a context that does not ask for one never pays for it. A malformed cadence is refused while the route is built.

  **`drainGrace` sets how long the drain gets, per route.** Taking a route out of service defaults to the context's `shutdown.timeout`, and `.enabled({ drainGrace })` overrides it because the author is the one who knows what that pipeline's in-flight work costs. `drainGrace: "never"` waits indefinitely, which is the only setting under which no in-flight exchange is ever abandoned; under any bounded grace a still-running exchange is abandoned mid-step and emits no terminal event, exactly as in a forced shutdown. `.standards/error-and-logging-policy.md` has been updated to name a forced stop in both its forms rather than only the shutdown one.

  **A refresh cadence that cannot be armed fails the boot.** A malformed `Duration` was already refused when the route was built, but a cron cadence only warned when croner armed it, which left one arm of the same option silently degraded. It now throws, matching `cron()` itself, which already rejects its subscribe on a bad expression or an absent `croner`. The expression is checked at startup rather than at build time because `croner` is an optional peer behind an async dynamic import; the framework does not pre-validate cron syntax itself, since a second grammar would disagree with croner at the edges and rejecting a valid expression is worse than checking a moment later.

  **Transitions reuse the existing per-route drain.** Enabled to disabled fires the route's intake signal so it stops accepting new work while in-flight exchanges finish, then abandons execution once the `shutdown.timeout` grace deadline passes: exactly what shutdown does, through the same two signals. A flag flip is never a data-loss event and there is no second stop path. Disabled to enabled starts the route normally and returns it to `capabilities()`.

  **Ops reports disabled distinctly.** A new `disabled` route lifecycle carries the reason in `details.reason` and maps to `inactive`, so it is listed but excluded from aggregation. It is deliberately not `offline` (which degrades): `failed` is a route that should be running and is not, `offline` is a running deployment losing capability, and `disabled` is capability that was never configured. Overall health is never degraded by a disabled route, because a deliberate configuration state is not an open circuit.

  `context.reevaluateEnablement(routeId?)` re-checks on demand and applies any transition, so an operator can set the secret and bring the capability up without a process restart. A genuine transition emits `route:enablement:changed`; a refresh that re-confirms the current verdict is silent.

  Two related behaviours changed to make this hold. A context whose routes are all disabled no longer auto-stops, because a disabled route has not completed, it never ran, and stopping would make the re-enable loop unreachable. `@routecraft/testing`'s readiness gate now settles a route that starts **or** is disabled, so a test with a dormant capability no longer waits out its timeout.

- [#699](https://github.com/routecraftjs/routecraft/pull/699) [`3f64e8c`](https://github.com/routecraftjs/routecraft/commit/3f64e8c71452b0b4357a920ab2f4073d15e1f9f0) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Scaffolding from a repository keeps the files it copies, and deferred agent threads can be rewritten in place.

  **The scaffolder no longer loses files ([#653](https://github.com/routecraftjs/routecraft/issues/653)).** A built-in example copied with `force: false` and no `errorOnExist`, so an example file landing where the base template already wrote one vanished with nothing in the output to say so. The collisions are now walked before the copy and named afterwards.

  **A URL example's `package.json` is merged, not overwritten.** It used to replace the base manifest outright, which threw away the project name the user had just typed and the package manager they picked, and meant `mergeExampleDeps` never ran on that path at all. The template still wins on everything it declares; `name` and `packageManager` stay with the scaffold, and the three dependency maps plus `scripts` merge key by key.

  **A `/tree/<branch>` URL no longer needs a subpath.** The pattern demanded one, so a whole repository at a named branch was unexpressible and a template repository could not scaffold from the branch under test in its own CI. The parser is now `parseGitHubExampleUrl`, exported and tested on its own. A branch is still one path segment: `feature/my-branch` parses as branch `feature` with subpath `my-branch`, because nothing in the URL says which slash is the boundary, and the JSDoc now says so instead of claiming multi-segment support the pattern never had.

  **The copy filter matches path segments.** It matched substrings, so `.gitignore` and every file under `.github/` were dropped along with the `.git` directory they were never aimed at, and a capability folder named `pnpm-lock.yaml-parser` went with the lockfile. `bun.lock` and `bun.lockb` join the lockfiles that are deliberately excluded.

  **Breaking (0.x, so `minor`): `DeferralStore` gains a required `replaceStepState` member.** A custom store implementation has to add it; the two shipped backends already have it, so a deployment that uses `memory` or `sqlite` is unaffected.

  **`DeferralStore.replaceStepState`** compare-and-swaps the opaque `stepState` slot of a record that is still `deferred`, leaving every other field alone. It is the one write that edits a deferred record in place rather than settling it, and it exists for compaction: a thread that has outgrown the model's context window can only be shrunk while the exchange stays deferred. The compare is a `stepStateFingerprint` of the state the caller read, so two rewrites of the same read produce one winner, and the swap only matches a still-deferred row, so a resume that got there first wins outright. Both shipped backends implement it, and the cross-runtime suite proves they agree.

  **`replaceDeferredThread` and `assertResumableThread`** (`@routecraft/ai`) put an agent's thread through that swap safely. A rewrite that breaks tool-call / tool-result pairing, duplicates a call id, empties the thread, or drops the deferred call the approver's answer lands on is refused with **`AI1008`** before the store is touched, so a failed compaction costs nothing and the run resumes uncompacted.

  **`AI1009`** separates "the prompt does not fit the model's context window" from every other dispatch failure. The two need opposite reactions and no shared status code distinguishes them; the classifier reads OpenAI's `context_length_exceeded` where there is one and matches the phrasings Anthropic, Google and the local runtimes actually emit otherwise. Every other failure is rethrown untouched, with its retryability intact.

- [#773](https://github.com/routecraftjs/routecraft/pull/773) [`5f0a786`](https://github.com/routecraftjs/routecraft/commit/5f0a78620f03ddbb1774381d133d772f2741be16) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Enforce one shared Host and browser-origin gate for MCP and ACP before preflight, authentication and SDK dispatch. ACP previously accepted foreign Host values, including rebinding-shaped requests to an unauthenticated loopback listener with `cors: false`. Both protocols now reject missing, malformed or untrusted Host values independently of CORS and authentication.

  Add `servers.<name>.allowedHostnames` for exact public hostnames preserved by reverse proxies. Bound hostnames and supported loopback aliases remain trusted, and MCP preserves its own `resource.url` hostname. Incoming Host, Forwarded and X-Forwarded-Host values never expand the trust set.

  **Breaking:** requests carrying Origin now require an exact entry in the mount's `browserOrigins`, even for local browser tools. CORS is independent: `cors: false` delegates header handling to a proxy without disabling admission, and enabled CORS still refuses origins its own policy denies. Add `browserOrigins: ["http://localhost:6274"]` for local browser tooling, or name the production browser's exact origin and configure CORS at the mount or proxy. Native editor clients without Origin continue to work with a trusted Host.

  Ingress-served ACP discovery uses the owning mount's gate. Rejections return 403 and emit `server:request:rejected` with bounded server, mount and reason fields. Other HTTP mounts retain their admission contract unless they register `HttpMount.requestValidation`.

- [#649](https://github.com/routecraftjs/routecraft/pull/649) [`0f2879a`](https://github.com/routecraftjs/routecraft/commit/0f2879a3264bd05d406c3c89de57c8ee0bc0fb48) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `shell()`, isolated by default, and the framework half of the `Bash` agent tool ([#181](https://github.com/routecraftjs/routecraft/issues/181), [#343](https://github.com/routecraftjs/routecraft/issues/343)).

  **`shell(command, args?, options?)` in `@routecraft/os`** runs a command and produces `{ stdout, stderr, exitCode, signal?, truncated }`. It is fetch-shaped, like `agentBrowser()` beside it: `.enrich()` merges the result, `.to()` replaces the body with it, `.tap()` discards it.

  **It never invokes a shell.** The program is spawned directly with an argument vector, so no `bash` or `sh -c` interprets a command line and an argument can never become a command. That is the security boundary, and it is stronger than escaping. Ask for shell interpretation visibly with `shell("bash", ["-c", script])`.

  **Mark what came from outside with `untrusted()`.** Direct spawning stops an argument becoming a command; it does not stop one posing as an _option_ to the program you invoked, which is how `--upload-pack=evil` reaches `git clone`. Marked values get flag-injection protection, every argument gets control-character hygiene. Protection is per value because blanket protection strips the leading dashes off the author's own flags. The new `require-untrusted-shell-args` lint rule catches a value you forgot to mark. It ships in both presets as a warning rather than an error while its analysis is young, so a misfire is a nuisance in an editor instead of a failed build; raise it to `error` once you trust it on your own code.

  **A tier refuses an option it cannot satisfy, and never ignores one.** `network` defaults to denied, so `isolation: "none"` was handing back full egress under a default that said otherwise. That combination is now refused with `OS1004`, naming `network: true` as the way to accept egress out loud. Running uncontained costs two visible words rather than one silent default, and denied egress is the guarantee worth protecting: the `unshare` tier deliberately does not contain filesystem reads, so no-network is what stands between a command reading a credential and sending it somewhere.

  **The environment baseline carries fixed values, not inherited ones.** Granting the names while inheriting the values reopened what the grant model exists to close: `HOME` pointed at the caller's real home, so every command found `~/.aws/credentials` and `~/.ssh/config` unasked, and `PATH` was the caller's, so one writable entry on it chose the program. `PATH`, `HOME`, `LANG` and `TZ` now have documented fixed values, and `passEnv` is how a command asks for the caller's own.

  **Isolation tiers, named for their mechanism so the name is the promise.** `unshare` (Linux kernel namespaces) is the default; `none` is an explicit opt-out. The `unshare` tier guarantees no network egress unless the call sets `network: true`, no visible host processes, no host privileges, contained mounts, invisible host SysV IPC objects, and a hostname of its own. It does **not** contain filesystem reads: the command can still read every file the caller can, `~/.ssh` and `.env` included. That non-promise is documented on the adapter page rather than left implied.

  A tier that cannot be established fails with `OS1001` naming the cause and the ways out. `shell()` never degrades to a weaker tier.

  **The environment is granted, not inherited.** A command gets `PATH`, `HOME`, `LANG`, `TZ` and nothing else; further variables are declared per call with `env` (values) or `passEnv` (forwarded by name). Per-call options beat the `ROUTECRAFT_SHELL_ISOLATION` operator override, which beats `shellPlugin()` context defaults.

  **A lazily-resolved tool is no longer a lesser tool.** `directTool(routeId)` returns a thunk, because `craft.config.ts` is evaluated before any route is registered and the tool needs the route's `.description()` and `.input()`. Paths that read the registry entry before that resolution saw a thunk carrying nothing and reported the absence as a property of the tool. After context start a route-backed tool now answers every question an eagerly authored one does: the `tools()` catalogue reports its description and tags, so a builder filtering on either still selects it.

  That is what `Bash: directTool("bash-runner")` with `tools: Bash` in an agent file needs to work end-to-end, and the `Bash` tool itself is assembly rather than framework: a route running `shell()` on an isolation tier, shipped by the scaffolder's template.

  **Two `tools()` entries for one tool compose their guards instead of replacing.** Naming a tool twice, most realistically as a broad `MCP(server)` grant plus a narrower entry restricting one of its tools, kept whichever entry came last and silently dropped the guard the other carried. Both guards now run, and an entry carrying no guard can no longer strip one an earlier entry attached.

  **Agent-file loader.** `disallowedTools` matches the reference it names and nothing else, so a deny for one `Direct(...)` route cannot remove another. The deny-only error explains that honouring a deny list against inherited defaults was declined rather than citing a ticket that has since been closed.

  **Guard refusals are countable.** A call-time guard rejection emits `route:agent:tool:refused`, carrying the tool and the error code and nothing else. It is separate from `route:agent:tool:denied`, which fires when a policy withholds a tool at selection time so the model never sees it: counting them together would mix "this agent may not have that tool" with "this agent asked for something its guard rejected", and the second is what tells an operator an agent is probing the edges of what it was given. The refused input is deliberately absent even under snapshot capture, because a refused tool input is the input least worth trusting and can carry a token someone passed as an argument.

- [#661](https://github.com/routecraftjs/routecraft/pull/661) [`1ed5edf`](https://github.com/routecraftjs/routecraft/commit/1ed5edfd7c6023c58d5c87829b362744d65e3c32) Thanks [@ex0b1t](https://github.com/ex0b1t)! - One shared guard for "is this a Standard Schema", and one `isThenable` ([#545](https://github.com/routecraftjs/routecraft/issues/545), [#575](https://github.com/routecraftjs/routecraft/issues/575)).

  Mostly consolidation. The thenable defect itself was fixed in [#660](https://github.com/routecraftjs/routecraft/issues/660); this is the follow-up that stops the duplication growing back. Three behaviour changes come with it, each described below: callable schemas such as ArkType are now accepted where they were refused, an ArkType deferral digest changes (denying and re-asking any such exchange deferred across the upgrade), and an event handler returning a bare thenable is no longer misreported as having thrown.

  **`isStandardSchema(value)` is new public API**, exported from `@routecraft/routecraft` beside `formatSchemaIssues` and `validateAgainst`. It answers one question: does this value carry a callable `~standard.validate`, and so can it be handed to `validateAgainst`, which dereferences that property unguarded. Seven boundaries hand-rolled the same index cast and predicate before it existed. Each of them keeps its own throw, its own error code and its own message, because those differ per boundary on purpose: a plugin option validator throws a plain `Error`, the fn registry throws `RC5003` naming the fn, and the structured-text fallback declines with `undefined` rather than throwing at all. Only the cast and the test moved. It is built on the existing `standardExtensionOf` rather than re-deriving the null-and-object-and-bag extraction, which would have added another spelling of the thing this change removes.

  `isThenable` is now one implementation in core, covering the three core sites that had their own. It stays core-internal, so it is not part of this or any public surface, and `@routecraft/ai` keeps its own copy across the package boundary.

  **A callable schema now reads as a schema.** `standardExtensionOf` admitted only `typeof "object"`, so an ArkType schema, which is a function object carrying `~standard`, read as carrying no bag at all. `validateAgainst` validates one happily, so the test was narrower than the validation it feeds. Two consequences, both improvements, one with a migration note:

  - ArkType schemas are accepted wherever the new guard runs, rather than being refused by boundaries that previously indexed `~standard` directly.
  - A deferral deferred under an ArkType schema now hashes its rendered JSON Schema rather than falling back to vendor and version. That fallback is identical for every schema a vendor produces, so the changed-schema half of the resume compatibility check could not fire for ArkType at all: schema edits under a deferred ArkType exchange went uncaught. They are caught now. **The digest changes for ArkType schemas only** (Zod and the other object-shaped libraries are byte-identical). Know what that costs on the upgrade: an ArkType deferral deferred before this release resumes into a hash mismatch, and a mismatch is not a soft check failure. It reaches `refuseContinuation`, which **denies the record** (RC5048, reason `continuation changed`) and **re-asks the approver**, so the deferred exchange does not resume and a human is asked again. Settle or drain ArkType-schema deferrals before upgrading if a re-ask is disruptive.

  **One behaviour fix comes with it.** An event handler that returned a thenable rather than a `Promise` was logged as having thrown when it had returned normally: the bus followed its duck-type with `result.catch(...)`, which a thenable does not carry, so the call threw from inside the surrounding `try`. The thenable is adapted before `catch` is reached, and a rejecting one is still caught and logged as a rejection.

  A repo-internal ESLint rule now bans `instanceof Promise` in `packages/*/src`, so a sixth hand-rolled site is caught at review rather than found by its symptoms. It is not in `@routecraft/eslint-plugin-routecraft`, which `eslint.config.mjs` scopes to `examples/**` and which therefore could not guard framework source at all.

  `agent()`'s two output guards collapsed into one because both already produced the same message. `validateFnOptions` adopts partially: it keeps a first guard that rejects a value that is not schema-shaped at all, separately from the shared predicate rejecting a schema-shaped value with no validator, because the two messages diagnose different mistakes.

- [#660](https://github.com/routecraftjs/routecraft/pull/660) [`cc652b9`](https://github.com/routecraftjs/routecraft/commit/cc652b909f208baad8fec1f5740a8cbed5ce9208) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A schema whose `validate()` returns a thenable now validates instead of passing ([#545](https://github.com/routecraftjs/routecraft/issues/545), [#575](https://github.com/routecraftjs/routecraft/issues/575)).

  Standard Schema allows `validate()` to return a result or a promise of one, and "promise" there is the thenable contract, not the `Promise` class. Every validation boundary in the framework tested for the class, so a schema returning a plain thenable was missed. The miss did not skip validation: the thenable object itself became the result record, its absent `issues` read as success, and the caller's original unvalidated input came back marked ok.

  That reached route `.input()`, route `.output()` (which then stamped the exchange as output-validated), deferral resume payloads, MCP advertised-output enforcement, `schema()`, `testFn`, and the MCP options validator. `.input()` is a boundary control, so a caller who asked for validation silently got none.

  **What changes.** Such a schema now decides the outcome it always meant to. A route that used to accept a body its schema rejects now fails it with `RC5002`. Real `Promise`-returning schemas are unaffected.

  **The one thing to know.** Awaiting an arbitrary thenable runs schema-author `then` code on the validation path, so a schema that never settles now hangs the validation where it used to silently pass. That is the safer of the two failures, but it is a new one.

  **The one thing to know, part two.** Nothing bounds that wait. `.input()` is position [#4](https://github.com/routecraftjs/routecraft/issues/4) of the pre-from filter chain and `.timeout()` is [#8](https://github.com/routecraftjs/routecraft/issues/8), so a route timeout sits below validation and cannot reclaim a hung one.

  The AI SDK bridge (`jsonSchema({ validate })`) is a synchronous seam and refuses asynchrony rather than awaiting it. It now refuses a thenable too, where it used to return `{ success: true, value: undefined }`, passing and corrupting at once. It also fails on `issues: []`, which its length check used to let through the same way: present `issues` mean failure whether or not the schema said why, which is the rule `validateAgainst` already applied.

  **A schema returning a non-record now fails with a message instead of crashing, synchronous schemas included.** A `validate()` that produced `undefined`, `null` or a primitive rather than a result record killed `validateAgainst` with a raw `TypeError` out of framework internals, in two places: `undefined` and `null` on the `issues` read, a primitive on the `value` check. An array was worse than a crash: it is a non-null `object`, so it cleared both and reached the fallback that returns the caller's input, reporting success on unvalidated data. All of them now come back as an ordinary failure naming what the schema returned. This was never thenable-specific; the guard sits after the await, so the synchronous path is covered by the same line.

  `validateWithSchema` for MCP plugin options changes on its success path as well: a schema that passes without returning a `value` now yields the caller's own options rather than throwing, and the remaining "produced undefined options" refusal fires only on an explicit `{ value: undefined }`.

  `@routecraft/testing` gains `thenableSchema(outcome)`, a Standard Schema whose `validate()` returns a non-`Promise` thenable, for holding your own validation boundaries to the contract rather than the class.

### Patch Changes

- [#789](https://github.com/routecraftjs/routecraft/pull/789) [`0a253e5`](https://github.com/routecraftjs/routecraft/commit/0a253e58b669e51391df9e1184e84b897ceb4470) Thanks [@claude](https://github.com/apps/claude)! - A failed `craft exec` now names the next step, and `start` and `run` take the logging flags directly.

  The dispatch surface sends an error code and withholds the message on purpose. What was missing was any sign the message exists: a reader handed `RC5031` had nothing to do with it. A failed dispatch now names the instance whose log holds the sentence, and the errors page link is anchored at the code from the code's own metadata rather than pointing at the top of a long page. A code this process never registered still links to the index, which is the normal case for an ecosystem code and better than a confident link into the wrong page.

  `craft start --log-level info` used to die on "unknown option", and `craft run app.ts --log-level info` was swallowed by the pass-through and handed to the route, so the flag that keeps logs off a stdio MCP server's protocol stream silently did nothing. Both commands now declare `--log-level` and `--log-file`, and the command's own flag wins over the global one. On `run` they go before the file, because everything after it still belongs to the route. The docs that told readers to write them after the file, including the stdio MCP remedy in the 0.4-to-0.5 migration, are corrected.

  Every logged `RoutecraftError` repeated its own message, because `processError` adopts a thrown message as its own and keeps the original as the cause, and pino appends a cause to a message that already was the cause. The exact duplicate is collapsed; a cause that says something the error does not is still appended.

- [#774](https://github.com/routecraftjs/routecraft/pull/774) [`a224251`](https://github.com/routecraftjs/routecraft/commit/a2242515d1e9329d93225b9bb2fca91a3663671f) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Retention counts from settlement, not from the deferral ([#634](https://github.com/routecraftjs/routecraft/issues/634)).

  `purgeSettled` measures the retention window from settlement rather than from the deferral, so a record that waits 89 days and settles on day 89 gets the full configured window from the moment it settled rather than being purged the next day. The timestamp is `outcome.at`, stamped by whichever transition settled the record (resumed, expired, denied), and a settled record the store cannot date is skipped rather than purged on a fallback clock.

  `parseDuration(value, field)` is now exported from `@routecraft/routecraft`, so code that computes a ttl can validate it under exactly the rules the defer surfaces apply. `ctx.defer({ ttl })` (and its `testFn` twin) now validate the ttl at the call site with `RC5003`, matching `.defer()`, instead of surfacing a malformed duration after the handler has unwound.

- [#774](https://github.com/routecraftjs/routecraft/pull/774) [`a224251`](https://github.com/routecraftjs/routecraft/commit/a2242515d1e9329d93225b9bb2fca91a3663671f) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The deferral counter refuses corruption instead of resetting ([#635](https://github.com/routecraftjs/routecraft/issues/635)).

  The framework-owned `routecraft.deferral.sequence` header used to tolerate any malformed value by resetting the counter to 0, silently re-deriving a deferral id an earlier deferral of the same exchange already used. Resume tokens sign the id, so a reused id would let an old unspent link verify against a new deferral. A malformed or exhausted counter value now refuses with the new `RC5057`, with the two cases distinguishable in the message; a missing header still reads as zero, since an exchange that has never deferred legitimately carries none. The refusal surfaces only on deferral surfaces (`ex.deferral`, or the deferral itself), so routes that never touch deferral are unaffected by a mangled header.

- [#626](https://github.com/routecraftjs/routecraft/pull/626) [`dbf4610`](https://github.com/routecraftjs/routecraft/commit/dbf46104fe102e6d0a3f91d3dddc82193df45310) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Name the mount topology when a declared server has nothing mounted on it.

  `servers.mcp: server has no mounts.` said nothing about what did mount, which
  is the fact a reader needs: an empty server usually means the surface meant
  for it never mounted, not that the config naming it is wrong. The refusal now
  lists every mount and the server it landed on, and reports all empty servers
  together rather than one boot at a time:

  ```text
  servers.mcp: server has no mounts. Mounted surfaces: http -> servers.public.
  Either remove the unused server, or bind a surface to it. A surface that names
  the server in config but did not mount is usually a plugin that failed to
  apply, a misspelt server name, or a plugin version that predates named servers.
  ```

  The check moved from `HttpMountRegistry.validate()` up to the servers plugin,
  which is the only place that can see across servers. A registry validated
  directly no longer refuses itself for being empty.

- [#626](https://github.com/routecraftjs/routecraft/pull/626) [`dbf4610`](https://github.com/routecraftjs/routecraft/commit/dbf46104fe102e6d0a3f91d3dddc82193df45310) Thanks [@ex0b1t](https://github.com/ex0b1t)! - An IMAP pool drained mid-connect no longer throws during teardown.

  The pool reserves a slot before its connect resolves, since the reservation is
  what bounds the pool size. `drain()` dereferenced every slot's client
  unconditionally, so a shutdown that began while a connection was still being
  established threw `null is not an object`. That is the ordinary shape of a
  shutdown during startup, and the thrown teardown masked whatever had actually
  failed the boot.

  Drain now skips a slot that holds no client yet, and an acquire whose connect
  lands after the drain logs its own connection out rather than leaving a socket
  open with nothing referencing it.

- [#642](https://github.com/routecraftjs/routecraft/pull/642) [`50ef8c3`](https://github.com/routecraftjs/routecraft/commit/50ef8c337f98a642641b2a6c3d83fb17c1e1741b) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A `stop()` racing boot no longer tears a plugin down while its own lifecycle
  hook is still running.

  A stop that arrived while a plugin's `apply()` or `start()` was awaiting
  produced the order enter, teardown, resolve: the plugin was torn down (the
  teardown walk keys off the applied set, so it was never skipped), but
  anything the hook acquired after its last await point was acquired after the
  release meant to cover it, and nothing released it afterwards. A process that
  exits hides this because the OS reclaims; an embedder or a test suite
  building successive contexts in one process keeps the interval or socket.

  Shutdown now waits for the in-flight hook before teardown, on a promise
  scoped to the plugin lifecycle hooks alone. It deliberately does not cover
  `run()`, which for an indefinite route resolves only once the context stops.
  The wait is unbounded, matching plugin teardown: a hook that never settles is
  a defective plugin rather than a shutdown-policy question, and interrupting
  instead would require every plugin author to write `start()` so it tolerates
  teardown-before-completion.

  Both lifecycle walks also re-check for a stop before each plugin, so a stop
  mid-boot no longer applies or starts plugins that teardown has already
  walked past.

  **One constraint comes with the wait, documented rather than enforced.** A
  lifecycle hook must not `await` its own `ctx.stop()`: it would wait for a
  shutdown that is waiting for the hook. Both intents keep a working spelling,
  and they differ by a keyword. Use `throw` to abort the boot with a reason,
  which unwinds through the teardown walk and surfaces the error, or call
  `ctx.stop()` without awaiting it to stand the context down without failing
  the boot. Nothing detects the awaited form, so it hangs at boot on the first
  run; the unawaited form is pinned by a test.

- [#749](https://github.com/routecraftjs/routecraft/pull/749) [`6f30b1b`](https://github.com/routecraftjs/routecraft/commit/6f30b1b2d1cf710a13e71676050512538c2d3abf) Thanks [@ex0b1t](https://github.com/ex0b1t)! - A SQLite store now knows its own file, and two stores pointed at one path are refused where a person can act on it.

  Every store in `.routecraft/` versions its schema through `PRAGMA user_version`, which is one integer per database. Two stores sharing a path therefore cannot both be satisfied: whichever opens first stamps its own version and the other refuses. Until now the loser only knew that the number it found was not its own, so a deferral database given the session store's path was reported as an agent session store "on schema version 4, newer than this build understands (2)", advising the reader to run a newer Routecraft build. No build will ever understand that file, because the file belongs to another store. Reported from JetBrains against a project that had configured `deferral: { store }` and `sessions: { store }` onto one path, where the failure surfaced inside the ACP authentication loop rather than at boot, because the session store opens lazily on the first conversation.

  Two changes, at the two moments the mistake is visible.

  **Configuration refuses the collision at boot.** `sessions: { store }` and `deferral: { store }` resolving to the same file now fails while a person is still reading startup output, naming both settings and the shared path. Claims are held per context, and `":memory:"` is exempt because each in-memory database is private to the connection that opened it. A setting holds one path, and gives up whatever it held whenever it resolves again: whether it lands on another file, on the memory backend, or on a backend the caller supplied. So the path an unconfigured default takes does not go on blocking a store that legitimately wants it, and a store that degrades to memory because no sqlite driver is available does not turn that deliberate degradation into a boot error for the next store to ask.

  **A file carries the identity of the store that owns it.** Each store stamps `PRAGMA application_id` and refuses a file stamped by another, saying which store it belongs to rather than reporting a version. Files written before stamping existed are adopted rather than stranded: a file with no schema at all, or one already carrying the store's own table, is claimed and stamped on open, so every database the published canary wrote still migrates. Anything else is refused, and the message lists the tables it actually holds, which is what an operator sees running `sqlite3` against it. Emptiness is decided over every schema object rather than over tables alone, so a file holding only a view, an index or a trigger is not mistaken for an unused one.

  The version message now only appears when it is true, which is a file written by a genuinely newer build of the same store.

  No migration is required and no data is touched. `migrateSqlite` takes `applicationId` and `identityTable`, and `SqliteMigrationFailure` gained a `foreign` kind alongside `tables` and `applicationId`, which matters only to code calling the shared runner directly.

- [#676](https://github.com/routecraftjs/routecraft/pull/676) [`567c922`](https://github.com/routecraftjs/routecraft/commit/567c9221fc3ea6fd4eb334836c2d1cd600daa0fa) Thanks [@ex0b1t](https://github.com/ex0b1t)! - The stream expiry check now applies the clock tolerance that admitted the credential.

  `isPrincipalExpired` documents itself as the single source of the expiry boundary, and the checkpoint that closes a stream when its credential lapses called it without the tolerance the admitting verification had applied. So a client inside the tolerance window looped: admission admitted it, the stream armed, found the credential expired by its own stricter boundary, and closed, and the client reconnected into the same pair of answers.

  The resolved tolerance now rides on the admit verdict, beside the principal and the credential it already carried, so anything re-checking that credential inherits the boundary by construction rather than by remembering to pass an argument. Resolving it a second time from config at each consumer would reproduce the same class of bug the moment the two resolutions drifted.

  The timer sleeps to the deadline the tolerance moves rather than to `exp`, since waking inside the window would find the credential good and re-arm on the fifty-millisecond floor for the rest of it.

  Revoking the stream also no longer depends on the notification succeeding. The signal called `onExpired` and then aborted, so a notifier that threw took the abort with it: on the synchronous arm the throw escaped and the caller got no signal, and on the timer path it was an uncaught exception with the abort never running, leaving the expired credential's stream open. The abort now runs first and a throw from the callback is swallowed.

## 0.6.0

### Minor Changes

- [#538](https://github.com/routecraftjs/routecraft/pull/538) [`53ee88c`](https://github.com/routecraftjs/routecraft/commit/53ee88c9ae3f3eb89d2d673db8ac039de9b062ec) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Adapter role model: `Source` / `Destination` / `Enricher`, and the DSL option laws ([#532](https://github.com/routecraftjs/routecraft/issues/532)).

  Mid-route reads were modeled as "a Destination whose `send` returns the content", which overloaded one slot with two contracts (push-out void vs pull-in value) and forced adapter factories to infer their category from option VALUES (`mode: 'read'`, path-string sniffing, category-by-absence). That inference is structurally unsound through overloads, so the slot is split instead: `Destination.send` is now strictly void (push OUT; the body flows through unchanged) and the new `Enricher.fetch` pulls a value IN. The operation keyword selects the role: `.from()` subscribes, `.to()`/`.tap()` prefer `send` and fall back to `fetch` (a fetch result replaces the body in `.to()`; `.tap()` always discards), `.enrich()` fetches.

  Breaking changes:

  - `.enrich(x)` with the aggregator omitted now REPLACES the body with the fetched value (it previously spread-merged). `only()` and `none()` remain for merging; the `replace()` helper is deleted (it is the default now). Custom aggregator functions are unchanged, but the aggregator type is renamed `DestinationAggregator` to `EnrichAggregator`. A fetch resolving `undefined` means "no value" and leaves the body unchanged; the bare-enrich / fetch-only-`.to()` overloads reflect this via the new `FetchedBody` helper type (a result type including `undefined` infers the union of the previous body and the defined results).
  - File-family adapters (`file`, `csv`, `json`, `jsonl`, `xml`, `html`) drop the `mode` option. Position selects the role; send behavior uses `append: true` / `delete: true` (mutually exclusive, RC5003 at construction). `jsonl`'s send now overwrites by default (`append: true` restores the old default; audit every `.to(jsonl(...))` event log). Note the same silent flip for `.tap()`: a migrated `.tap(json({ path }))` resolves to `send` and writes, where the old `mode: 'read'` tap read and discarded; use `.enrich()` to read. The per-mode aliases (`FileReadAdapter`, `CsvReadAdapter`, `JsonReadAdapter`, `JsonlReadAdapter`, `XmlReadAdapter`, `HtmlReadAdapter`) are deleted.
  - `json()`'s transformer extraction option is renamed `path` to `pointer`; `path` now always means a file path and its presence alone selects the file roles (no more slash-sniffing).
  - Sends that produce receipts surface them via headers instead of body replacement: `.to(mail())` sets `routecraft.mail.sentMessageId` / `.accepted` / `.rejected` / `.response` (the `MailSendResult` type is deleted; the inbound `routecraft.mail.messageId` set by the source is left untouched so mail-to-mail routes keep their correlation id); carddav writes/deletes set the `routecraft.carddav.url` / `.uid` / `.etag` keys the read side already uses, plus `.created` for insert-vs-update (`CarddavWriteResult` / `CarddavDeleteResult` are deleted). Adapters set receipts through the new `SendContext.setHeader` sink on `send`; observability hooks split per slot (`getMetadata(result)` for fetch, `getSendMetadata(receipts)` for send).
  - Pull-in adapters are now typed `Enricher` and their classes renamed accordingly: `HttpEnricherAdapter`, `MailEnricherAdapter`, `DirectEnricherAdapter`, `LlmEnricherAdapter`, `AgentEnricherAdapter`, `EmbeddingEnricherAdapter`, `McpEnricherAdapter`, `AgentBrowserEnricherAdapter`. Route-level behavior of `.to(http({ url }))`, `.to(direct("x"))`, `.to(llm(...))` is unchanged.
  - `chunked: true` requires the literal `true` (a widened boolean is a compile error), and the chunked variant keeps the send/fetch roles.
  - `ToResultBody` is deleted; `CallableDestination<T>` is void-only; `CallableEnricher<T, R>`, `Enricher<T, R>`, `SendContext`, and `ToTarget` are new exports.
  - `@routecraft/testing`: `spy()` grows a `fetch` face (records into `calls.enrich` and returns the current body); a `mockAdapter` `send` handler's return value now follows the step's slot resolution (used by fetch-resolved steps, discarded by send-resolved `.to()`).
  - `@routecraft/ai`, `@routecraft/os` and `@routecraft/testing` raise their `@routecraft/routecraft` peer range to `>=0.6.0`: their declarations reference the new role-model types, so pairing them with a 0.5.x core no longer type-checks.

  Also in this release:

  - `json()` and `html()` reject `path: ""` (RC5003) instead of silently falling through to the transformer role, and `getMetadata` / `getSendMetadata` now receive the exchange as a second argument so adapters can derive per-call metadata without instance state (the `direct` adapter reported a concurrent exchange's endpoint before).
  - `.to()` receipt headers are subject to the same framework-owned key rule as `.header()`: an adapter setting `routecraft.id` / `.operation` / `.route` / `.split_hierarchy` through `SendContext.setHeader` is warned about and ignored rather than corrupting engine state.
  - CSV appends terminate their chunk with a newline (repeated `.to(csv({ append: true }))` writes previously spliced records together, e.g. `a,b` + `c,d` = `a,bc,d`) and are serialised per path, so concurrent appends can no longer both write the header.
  - CardDAV deletes surface the resolved `routecraft.carddav.etag` alongside `.url` / `.uid`, and the role facades keep their adapter constructor so class-based `mockAdapter(CarddavAdapter, ...)` still intercepts.
  - Mail IMAP operations (`move` / `copy` / `delete` / `flag` / `unflag` / `append`) report their metadata again: the adapter's hook was renamed to `getSendMetadata` to match the slot the step resolves.

- [#536](https://github.com/routecraftjs/routecraft/pull/536) [`0cfd01c`](https://github.com/routecraftjs/routecraft/commit/0cfd01c5bacca05405bd093a3f1183a9249adff6) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Agent tool policy, plus one tool-name contract on `__`

  **Breaking: synthetic tool names normalise on `__`.** `direct_<routeId>` becomes `direct__<routeId>` and `_block_load_<name>` becomes `_block__load__<name>`. Fn ids and the `mcp__<server>__<tool>` form are unchanged. `__` is now the only structural separator, so a single underscore is never a boundary and a route named `fetch_order` stays unambiguous against its prefix. The authoring grammar (`Direct(...)`, `MCP(...)`) does not change, and markdown frontmatter carrying raw `mcp__server__tool` still resolves. Update anything pinning a generated name: guards keyed on tool name, assertions on `toolCalls[].toolName` or `blocksLoaded[].toolName`, recorded transcripts, evals.

  **Breaking: `ResolvedTool` gains a required `source` field**, a discriminated union of `fn` / `direct` / `mcp` / `block` set by the resolver. Only affects code that hand-constructs a `ResolvedTool`, such as test fixtures or a custom bridge.

  **Breaking: `Direct(<routeId>)` and fn ids are validated against the provider tool-name charset.** A route id or fn id that cannot survive as a provider-facing name (`/^[A-Za-z0-9_-]{1,64}$/`) now raises `RC5003` naming the offending character or length, instead of reaching the provider and being rejected there. Expose an unsafe route id under a tool-safe alias with `directTool(routeId)`. An MCP client tool whose remote name cannot form a valid wire name is dropped from the agent's tool list with a warning rather than failing the dispatch.

  **New: `agentPlugin({ toolPolicy })`**, repository-wide admission control for the agent tool surface, keyed by tool kind (`fn` / `direct` / `mcp`), each `true`, `false`, or a predicate over a read-only tool descriptor. Omitting `toolPolicy` admits everything, so existing contexts are unaffected. Supplying it makes the surface an allowlist and every kind must be decided explicitly. Enforced at the single point every agent form converges on, so no agent can opt out, and multiple installs compose with AND. A denied tool is dropped, logged, and emitted as `route:agent:tool:denied`.

  **New event: `route:agent:tool:denied`**, emitted once per tool refused admission by a policy, carrying `agentName`, `toolName`, `toolKind`, and a `reason` of `rule`, `rule-error`, or `unknown-provenance`.

- [#419](https://github.com/routecraftjs/routecraft/pull/419) [`9d9d7f0`](https://github.com/routecraftjs/routecraft/commit/9d9d7f0e4d61717d12760c0aff50ae4341ac5ab0) Thanks [@ex0b1t](https://github.com/ex0b1t)! - 0.6.0: prettier plugin for compact DSL chains, changesets-based release engineering (fixed core train, per-push canaries of the packages each merge changed, tokenless npm trusted publishing with provenance), and normalized workspace dependency ranges.

- [#468](https://github.com/routecraftjs/routecraft/pull/468) [`6722d4a`](https://github.com/routecraftjs/routecraft/commit/6722d4a75de6c7d08ec438d97c1bc07ce780df98) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Add the `concurrency` (bulkhead) wrapper operation.

  `.concurrency({ max })` bounds how many exchanges run an operation at once, the sibling of `.throttle()` (which bounds a rate). Dual-mode like the other resilience wrappers: step scope wraps the next step, route scope (before `.from()`) bounds the whole pipeline at the innermost resilience position (inside `.retry()` / `.timeout()`, so a slot is held per attempt and freed between retry backoffs). The default `queue` mode applies backpressure (bounded by `maxQueue`); `mode: "reject"` fails fast with the new `RC5026` (retryable). A `key` selector partitions the pool per user / tenant / pool (bounded by `maxKeys`). Emits `route:concurrency:queued` / `:acquired` / `:released` / `:rejected`.

- [#478](https://github.com/routecraftjs/routecraft/pull/478) [`faa5331`](https://github.com/routecraftjs/routecraft/commit/faa5331f3aae3da6ed980c85fa35d2beb147ee72) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Add the `debounce` flow-control operation.

  `.debounce({ waitMs })` suppresses bursts of exchanges, releasing only the last one in a burst after a quiet period (file-change batching, search-as-you-type). Each arrival resets a `waitMs` quiet timer and supersedes the one being held; an optional `key` selector debounces independently per group, and an optional `maxWaitMs` cap (measured from the burst start, never reset) guarantees eventual release under continuous activity. Emits `route:operation:debounce:held` / `:dropped` / `:released`.

  Debounce is the first operation to hold an exchange OUTSIDE the pipeline queue and re-run it later, so it introduces two additive primitives: `StepContext.captureDownstream()` (snapshot the steps after a step and run a held exchange through them as a detached, route-tracked pipeline with its own `exchange:started` / `:completed` lifecycle) and `Route.onDrain()` (a flush hook run at the start of `drain()` / shutdown). Because the released exchange is the route's primary flow, the detached run honors the route-scope `.error()` handler and enforces `.output()` schemas before completing, and a release that cannot clone the held body fails that exchange cleanly instead of crashing the timer. A pending exchange is flushed on drain rather than being lost. Adds `OperationType.DEBOUNCE`. Route scope only (not available inside a fan-out path, and not wrappable by step-scope resilience wrappers).

- [#513](https://github.com/routecraftjs/routecraft/pull/513) [`db38127`](https://github.com/routecraftjs/routecraft/commit/db3812755bdf36bc15ef284a479b8288deaababd) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Delegation-aware `Principal` and `authorize()`: distinguish a user acting directly, an agent (or any party) acting on a user's behalf, and an agent acting under its own authority.

  `Principal` gains `actor` (RFC 8693 `act`, nested, outermost-only policy input), `subjectProfile` (`user` / `service` / `ai_agent`), `mayAct` (RFC 8693 `may_act`, enforced in-process), and `grantId`. A new `delegate()` helper and `.delegate()` operation mint delegated principals: subject and roles pass through, scopes become `intersect(subject, consent ceiling)`, chains nest, expiry takes the minimum, and authenticity covers the whole chain. `authorize()` gains `subject`, `actor`, and `maxDelegationDepth` matchers; `jwt()`/`jwks()` parse `act` / `may_act` / `sub_profile` and gain a `ClaimMappers.roles` mapper, failing closed on unparseable delegation claims. New error codes RC5034-RC5038.

  BREAKING: `authorize()` defaults to `actor: 'none'`, so principals carrying an actor (minted by `delegate()` or parsed from a token's `act` claim, including Clerk impersonation sessions) are rejected until a route declares its permitted actors. `.delegate()` fails closed when the resolver returns `undefined`: the subject's direct principal is stripped by default (the exchange continues anonymous) instead of passing through with full authority; pass `{ otherwise: 'keep' }` for continuations that serve the caller directly. The strip skips anonymous exchanges, delegated principals, and `ai_agent` subjects. A missing scope now raises RC5038 (recoverable, with `missing.scopes` on the cause) instead of RC5015; role and predicate failures keep RC5015. See the 0.5-to-0.6 migration guide.

- [#479](https://github.com/routecraftjs/routecraft/pull/479) [`23257a0`](https://github.com/routecraftjs/routecraft/commit/23257a04d3086eb9fdcdc651764948c224f855ae) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Add the `directory` source adapter for scanning a directory.

  `directory({ path })` scans a directory and lists its entries, each a `DirectoryEntry` carrying the entry's `path`, `name`, `ext`, `relativePath`, `size`, `modifiedAt`, `createdAt`, and `isDirectory`. By default it emits a single exchange with the full `DirectoryEntry[]` listing; pass `chunked: true` to emit one exchange per entry, matching the non-chunked/chunked convention of the `csv` and `jsonl` adapters. Supports `recursive` and `includeDirs`, lists files only by default, and orders entries deterministically by relative path. Filtering is left to the normal operations (`.filter()` per entry in chunked mode, or `.transform()` / `.split()` on the array) so you can narrow by metadata or name, then read content with the `file` adapter (`.enrich(file({ path: (ex) => ex.body.path, mode: 'read' }), ...)`). Entries that vanish mid-scan or broken symlinks are skipped with a debug log, other unreadable entries are skipped with a warning, and a missing or unreadable directory throws a clear `directory adapter:` error.

- [#478](https://github.com/routecraftjs/routecraft/pull/478) [`faa5331`](https://github.com/routecraftjs/routecraft/commit/faa5331f3aae3da6ed980c85fa35d2beb147ee72) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Add the `dispatch` flow-control operation.

  `.dispatch(strategy, ...targets)` runs exactly one of several targets, chosen by a load-balancing strategy, the sibling of `multicast` (all targets) and `choice` (one by predicate). The required leading strategy is `"failover"` (try targets in order until one succeeds; pairs with per-target `.retry()` / `.circuitBreaker()`), `"round-robin"`, `"weighted"` (smooth weighted round-robin over the new `weighted(target, n)` helper, which co-locates a relative weight with its target), or `{ strategy: "sticky", key, maxKeys? }` (exchanges sharing a key stick to one target, via an LRU-bounded affinity map). Side-effect-only like `multicast`: the selected target runs on its own clone and the original continues unchanged; a target failure stays isolated to its clone's error events, and an exhausted `failover` chain emits `route:operation:dispatch:exhausted`. Emits `route:operation:dispatch:selected` / `:exhausted`. The executor's step context gains a `runPath` capability (a single isolated nested run that reports its outcome) so `failover` can advance on a failed target.

- [#523](https://github.com/routecraftjs/routecraft/pull/523) [`10dc341`](https://github.com/routecraftjs/routecraft/commit/10dc3413ea61fe4a67673debf8ecfdaf9a0eb23c) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Add signed-webhook support to the `http()` source. `http({ rawBody: true })` attaches the exact wire bytes of the request body to the exchange as `routecraft.http.rawBody` (a `Uint8Array`), so any signature scheme can be verified in a route step. `http({ signature: { header, secret, scheme, prefix?, toleranceSec? } })` verifies the raw bytes before the route runs, covering `hmac-sha256-hex` (GitHub-style, optional prefix), `hmac-sha1-hex` (legacy), and `stripe-timestamped` (`t=...,v1=...` with freshness checking); failing requests return `401` with a bounded reason, raise `RC5039`, and emit `auth:rejected` with `scheme: "signature"`. Comparison is timing-safe, `signature` on a bodyless method fails at construction with `RC5003`, oversized bodies still 413 before any HMAC runs, and the gate is independent of the global `auth` middleware. Also fixes a latent module cycle (`exchange -> context -> route -> wrapper -> exchange`) surfaced by the new cross-runtime tests: type-only braced imports are now `import type`, which `verbatimModuleSyntax` fully elides instead of keeping as side-effect imports.

- [#481](https://github.com/routecraftjs/routecraft/pull/481) [`f43d5ea`](https://github.com/routecraftjs/routecraft/commit/f43d5ea3797c38e64df3210953999770e1056a5f) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Fold `.input()` validation into the pre-from filter chain (breaking behaviour change).

  Validation now runs at chain position [#4](https://github.com/routecraftjs/routecraft/issues/4) for every source shape: inside the synthetic parse step when the source attaches a parser, and as a standalone synthetic `input` step when it does not. Previously, parser-less sources validated eagerly in the consumer handler, so an `RC5002` bypassed the route-scope `.error()` handler entirely and surfaced as `route:exchange:dropped`. Now `.error()` can observe and recover an input failure exactly like an `authorize` or `parse` rejection, and an unrecovered failure takes the normal error path: `route:step:failed` (operation `"input"`), `route:error`, `context:error`, `route:exchange:failed`, while still rejecting the sender. Migrate observers accordingly: validation failures no longer emit `route:exchange:dropped`, and a cross-route failure (producer `.to(direct(...))` into a validating consumer) now fires `context:error` on both routes, the same accounting as any other consumer-route failure.

- [#546](https://github.com/routecraftjs/routecraft/pull/546) [`31bae7f`](https://github.com/routecraftjs/routecraft/commit/31bae7f1ab11e1ec302bc98b7a14ea01c84d463e) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `jwt()` and `jwks()` now surface their configured `clockToleranceSec` on the returned options, alongside the `issuer` they already surfaced.

  A consumer that re-checks a verified principal's `expiresAt` needs to know the skew the verifier allowed. Without it, a token accepted by `jwks({ clockToleranceSec: 30 })` whose `exp` is 10 seconds in the past would be refused by the very layer meant to catch validators that ignore expiry. The field is left absent when the option was not configured, so a consumer can distinguish "not configured" from an explicit zero.

  `authorize()` now floors its expiry comparison to whole seconds, matching `jwt()` and jose. Its unfloored comparison put the boundary up to a second ahead of the verifier's, so a token verified in the same second it expired could be rejected a few milliseconds later.

  `jwt()`, `authorize()` and the MCP expiry gate now treat the expiry boundary as inclusive: a token whose `exp` equals the current second is expired. This matches `jose` (`exp <= now - tolerance`), which `jwks()` already went through, and RFC 7519 section 4.1.4, which requires the current time to be before `exp`. `jwt()` previously honoured such a token for one further second, so `jwt()` and `jwks()` disagreed by a second at the boundary.

- [#541](https://github.com/routecraftjs/routecraft/pull/541) [`a051bc0`](https://github.com/routecraftjs/routecraft/commit/a051bc07ef3536ed90c8427cf28c4323af1280e0) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Finish the role model's option laws: arity is no longer a discriminant, and "key present" means supplied.

  Three residuals survived the [#532](https://github.com/routecraftjs/routecraft/issues/532) refactor and are cleared here.

  `mail()`'s read side split on argument count: `mail(folder)` returned an `Enricher` and `mail(folder, options)` returned a `Source`, so adding a second argument changed the ROLE. That is law 2 ("options never change the adapter's type") expressed positionally, and law 4 only ever sanctioned KEY presence. Both shapes now return one read adapter (`MailFolderAdapter`) carrying `subscribe` and `fetch`, with the operation keyword picking between them. The change is additive: everything that compiled before still compiles and behaves identically, while `.from(mail('INBOX'))` and `.enrich(mail('INBOX', opts))` are newly valid.

  `json()`, `html()`, `csv()`, `jsonl()` and `xml()` treated a supplied-but-undefined `path` as an absent one, so options built programmatically (`json({ ...cfg })` where `cfg.path` is `string | undefined`) silently produced a transformer that ignored every file option beside it. That is the absence-axis twin of the widened-boolean hazard the laws already ban. A supplied `path` of `undefined` now throws `RC5003` like the empty string does; only an omitted key selects the transformer role. TypeScript already rejects the typed form under `exactOptionalPropertyTypes`, so this is the runtime backstop for untyped callers and casts. All five factories now share one guard (`selectsFileRole`) rather than hand-rolling the check, so the rule cannot drift apart between them again.

  The chunked adapters advertised `Source & Destination & Enricher` but nothing exercised the send and fetch roles of a chunked adapter, leaving the type's claim unverified. `.to(csv({ chunked: true }))` and `.enrich(csv({ chunked: true }))` are now covered, confirming that `chunked` concerns the subscribe role only.

  `.standards/adapter-architecture.md` gains law 4b (arity is not a discriminant) and tightens law 4's definition of presence.

- [#468](https://github.com/routecraftjs/routecraft/pull/468) [`6722d4a`](https://github.com/routecraftjs/routecraft/commit/6722d4a75de6c7d08ec438d97c1bc07ce780df98) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Harden `.retry()` backoff and remove the `exponential` option (breaking).

  `retry({ exponential })` is removed in favour of `factor`, a numeric growth multiplier: the wait before attempt `n` is `backoffMs * factor^(n - 1)`. Migrate `exponential: true` to `factor: 2` and `exponential: false` (or omitted) to `factor: 1` (the new default, fixed backoff). Passing `exponential` now throws `RC5003` at build with a migration hint. Two new options ship alongside: `maxBackoffMs` caps a single wait so a steep `factor` cannot grow unbounded, and `jitter` (`"none"` | `"full"` | a `0..1` fraction) randomises each wait to de-sync retry storms (it only ever shortens a wait, so the cap still holds).

- [#463](https://github.com/routecraftjs/routecraft/pull/463) [`f1896a5`](https://github.com/routecraftjs/routecraft/commit/f1896a542ae1a3bc4de76f5650ef0ab728ba6908) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Add the `sample` and `dedupe` flow-control operations.

  `sample({ every })` passes every Nth exchange and `sample({ intervalMs })` passes the first exchange in each time window, dropping the rest (silently, like a `filter` returning false). `dedupe(options?)` suppresses duplicate exchanges by a derived key with reserve-on-entry / commit-on-completion / release-on-failure semantics, an optional `key` function, and `ttl` / `maxKeys` bounds on the per-route in-memory key set. Both emit `route:operation:<op>:*` events. The default key derivation (SHA-256 of the body's JSON serialisation) is shared with `cache` via the new `hashExchangeBody` utility.

- [#481](https://github.com/routecraftjs/routecraft/pull/481) [`f43d5ea`](https://github.com/routecraftjs/routecraft/commit/f43d5ea3797c38e64df3210953999770e1056a5f) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Propagate an `AbortSignal` from `.timeout()` into the wrapped step.

  Promises cannot be cancelled, so an expired deadline used to leave the abandoned work running to completion in the background. The step now receives a signal through its step context that fires on expiry (abort reason: the `RC5011` error), at both step scope and route scope; nested timeouts link their signals so the earliest deadline wins. Function-form steps get it as a trailing argument (`.process((ex, { signal }) => fetch(url, { signal }))`, also on `.transform()`, `.to()`, and `.enrich()`), adapter authors read `ctx.signal` in `Step.execute`, and the built-in `http()` destination forwards it into its fetch automatically. `.tap()` deliberately receives no signal: taps run detached, so an abandoned attempt must not cancel an observation in flight. The `.timeout(ms)` surface is unchanged.

- [#434](https://github.com/routecraftjs/routecraft/pull/434) [`828e7c9`](https://github.com/routecraftjs/routecraft/commit/828e7c957637c896aca35073768fd0ec72ce13b8) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `.input({ body: schema })` now retypes the route builder: the following `.from(source)` opens the pipeline with the schema's inferred output type, so the duplicated `.from<T>()` generic is no longer needed (an explicit generic still overrides). Adds `PreFromTypedBuilder` and the shared `PreFromStaging` surface. The mail send payload gains threading and custom header support: `inReplyTo` (seeds `References` too), `references`, and `headers`, so agent replies stitch into the original email thread.

- [#474](https://github.com/routecraftjs/routecraft/pull/474) [`545f433`](https://github.com/routecraftjs/routecraft/commit/545f433c69234c745d8a6a3d3a075eada22d60ab) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Add the `xml` adapter: read, write, and transform XML through a plain-object representation, mirroring the `json` and `csv` codec adapters. Works as a transformer (parse an XML string in the body), a source (read and parse a file), a returning destination (`mode: 'read'`), a write destination, and a `delete` destination. Malformed XML surfaces as an observable per-exchange `RC5016` failure honouring `onParseError` (`fail` / `abort` / `drop`). `fast-xml-parser` is loaded as an optional peer dependency through `loadOptionalPeer` (missing install reports `RC5017` with an install hint) and bundled by the CLI.

### Patch Changes

- [#481](https://github.com/routecraftjs/routecraft/pull/481) [`f43d5ea`](https://github.com/routecraftjs/routecraft/commit/f43d5ea3797c38e64df3210953999770e1056a5f) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Fix the published bundles silently dropping every core config applier (`mail`, `carddav`, `direct`, `cron`, `http`, `telemetry`).

  The package's `sideEffects` allowlist named only the dist entry points, which marked the `src` config modules as pure, so esbuild pruned their side-effect imports out of the bundle during the package's own build: `defineConfig({ mail: { accounts } })` typechecked but was never applied at runtime, and `mail("INBOX", { account: "default" })` failed with "IMAP host is required". The field is removed (dist ships only the entry bundles, so it granted consumers nothing), and the build now runs a post-build guard that imports both bundles and asserts every `registerConfigApplier` key found in the source is live in the registry.

- [#525](https://github.com/routecraftjs/routecraft/pull/525) [`f2b6e9f`](https://github.com/routecraftjs/routecraft/commit/f2b6e9f9ab533bf643a30ab99c92bc8662b66c92) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Route every mail adapter driver import (`imapflow`, `nodemailer`, `mailparser`) through `loadOptionalPeer`, so a missing optional peer surfaces as `RC5017` with an install hint instead of a raw module-not-found error, and warn at context construction when a `defineConfig` key has no registered config applier (a typo like `htttp`, or an applier whose registering module never loaded, was previously a silent no-op). Missing-peer errors are terminal at the mail source's reconnect boundary: a missing package can never be fixed by reconnecting, so the source surfaces the install hint immediately instead of burning up to 30 reconnect attempts into RC5010. A new contract test asserts no bare external dynamic import exists in core outside `loadOptionalPeer`.

- [#564](https://github.com/routecraftjs/routecraft/pull/564) [`fd5c640`](https://github.com/routecraftjs/routecraft/commit/fd5c64039dd55f04f8e229021f2911a23f22ad8a) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Stop the http plugin's OpenAPI auto-detection from advertising a workspace container's identity.

  `findPackageInfo` now yields nothing when the nearest `package.json` is a monorepo root (it declares a `workspaces` field, or a `pnpm-workspace.yaml` sits beside it), so `/openapi.json` serves the neutral fallbacks `Routecraft HTTP API` / `0.0.0` instead of the container's private, often stale `name` / `version`. A workspace container is repository infrastructure, not a service identity: release tooling never versions it, so its `version` drifts, and its metadata must not leak through a publicly served document. Apps run from their own directory are unaffected, `private: true` manifests without workspaces still auto-detect as before, and `builtins.openapi.info` continues to override everything.

- [#546](https://github.com/routecraftjs/routecraft/pull/546) [`31bae7f`](https://github.com/routecraftjs/routecraft/commit/31bae7f1ab11e1ec302bc98b7a14ea01c84d463e) Thanks [@ex0b1t](https://github.com/ex0b1t)! - `loadOptionalPeer` recognises more of the phrasings a runtime uses for a missing optional peer, so `RC5017` and its install hint fire where a raw `ERR_MODULE_NOT_FOUND` used to escape.

  Node names the package even when the import used a subpath, but Bun quotes the full specifier, so loading `pkg/subpath` reported a bare module-not-found on the runtime the CLI actually requires. The quoted name is now accepted with an optional subpath suffix.

  Detection also scans every quoted occurrence in the message rather than the first. A message that names a longer package sharing the requested one's prefix before naming the requested one (`'@modelcontextprotocol/server-legacy'` ahead of `'@modelcontextprotocol/server'`) failed the boundary check against the wrong occurrence and never examined the right one. The boundary itself is unchanged: a package whose name merely starts with the requested one is still not a match, and the resolved-path phrasing still means a broken install rather than an absent peer.

- [#560](https://github.com/routecraftjs/routecraft/pull/560) [`4c7cbfa`](https://github.com/routecraftjs/routecraft/commit/4c7cbfab2146dbc9625649b40ffe9d6b72e734b3) Thanks [@ex0b1t](https://github.com/ex0b1t)! - Raise the optional `fast-xml-parser` peer floor to `^5.10.1`, excluding the `>=5.9.3 <5.10.1` window affected by GHSA-8r6m-32jq-jx6q (repeated DOCTYPE declarations reset entity expansion limits). The `xml()` adapter ships for the first time in this release, so no existing install has a floor established by Routecraft.
