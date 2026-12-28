# Security Standard

Authoritative rules for authentication, authorization, principal propagation, the handling of secrets, and vulnerability management of what Routecraft ships. Anchors the `packages/routecraft/src/auth/` directory and the `@routecraft/ai` OAuth surface.

---

## 1. JWT verification (`jwt()` / `jwks()`)

- **`issuer` is required.** Both `jwt()` and `jwks()` throw at construction if `issuer` is unset or empty. There is no default. This prevents cross-issuer token replay.
- **`audience` is required**, with an explicit `"*"` opt-out for IdPs that do not emit `aud` (e.g. Clerk without a configured API audience). The opt-out must be deliberate; an unset `audience` throws.
- **`exp` is mandatory** on every verified token. `principalFromJwtPayload` rejects payloads without a numeric `exp`, and `oauth()` refuses a `verify` result that carries no `expiresAt`. The MCP expiry gate consumes the resulting `OAuthPrincipal.expiresAt` but does not itself require it: a principal without one is passed through, because a credential with no expiry concept (an API key behind a custom validator) is a legitimate result. Requiring `exp` therefore belongs to the verifier layer; never relax it there on the assumption the gate will catch it.
- **Algorithm allowlist:**
  - `jwt()` (HMAC / RSA via `node:crypto`): default `HS256` / `RS256`; rejects any token whose `alg` header is outside the supported map. Do not extend the map without security review.
  - `jwks()` (asymmetric via `jose`): defaults to `RS*` / `PS*` / `ES*` / `EdDSA`. Symmetric `HS*` algorithms are **excluded by design** to prevent algorithm-confusion attacks where a malicious token signed with an `oct` key from the JWKS bypasses asymmetric verification. Do not add `HS*` to a JWKS allowlist.
- **Clock tolerance** flows from the source-side helper into the route-side validator. `jwt()` and `jwks()` surface their configured `clockToleranceSec` on the options they return, alongside `issuer`, and `oauth()` carries it through, so the MCP expiry gate applies exactly the skew the verifier applied. A consumer that re-checks `expiresAt` without it would refuse the very token the verifier just accepted. The field is absent when unconfigured, so "not configured" stays distinguishable from an explicit zero. The http auth middleware, the one door every mount (http, MCP, ACP, ops) admits through, records the tolerance the mount declares on the principal it admits (`admitWithin` in `packages/routecraft/src/auth/admission.ts`), and a route-side `authorize()` with no `clockToleranceSec` of its own applies it, so a route never refuses a token its own door accepted within skew. The record is keyed by identity: a framework copy of the same identity (a handler snapshot, the clone an agent hands a tool, a delegation whose `expiresAt` is still the subject's) carries it with `carryAdmission`, and a principal no door admitted (minted, restored) gets `0`. An explicit `authorize({ clockToleranceSec })` overrides it either way. The relaxation is bounded by the door: `authorize()` never allows more skew than the mount that admitted the credential declares, and a principal admitted twice keeps the smaller value. `oauth({ clockToleranceSec })` above its `verify` helper's value widens the route-side window too, so set it only for a raw `verify` that tolerates skew of its own.
- **The expiry boundary is inclusive and floored to whole seconds.** `jwt()`, `authorize()` and the MCP gate reject when `floor(now) >= exp + tolerance`, matching `jose` (`exp <= now - tolerance`, which `jwks()` goes through) and RFC 7519 §4.1.4, which requires the current time to be *before* `exp`. Do not relax this to an exclusive comparison: it would honour a token for a further second and reintroduce a divergence between `jwt()` and `jwks()`.

## 2. JWKS rotation

- `jwks()` builds its remote key set via `jose.createRemoteJWKSet`, which caches keys and rotates on signature mismatch. The set is constructed lazily on first verify and stored in the validator closure for the lifetime of the context.
- Do not cache the verified principal across requests at the JWKS layer. The framework's token-bound enrichment cache (`UserinfoCache` in `packages/ai/src/mcp/userinfo.ts`) is the only sanctioned caching surface, and it caches only enrichment data, never the verify result. The base verifier runs on every request so dynamic checks (introspection, revocation, clock) keep firing.

## 3. Principal propagation across the exchange

- The verified `Principal` rides on the exchange as a single structured header: `headers["routecraft.auth.principal"]`. Route callables read it as `ex.auth.principal` (the auth plugin's facet); library and adapter code reads `principalOf(exchange)`. Both are sugar over this header. Read principal fields off the structured object; never look them up under flat header keys.
- **Only authentic principals are trusted.** A principal counts as authentic when it was established by a trusted origin and branded by the application's `AUTHORITY` (the default, `routecraft.principals`, brands with `markAuthentic`; see `packages/routecraft/src/kernel/authority.ts` and `packages/routecraft/src/auth/authentic.ts`). Every mint and every trust check goes through that one authority, so a replacement decides both sides and a gate never disagrees with the step that minted: a source-side verifier (`jwt()` / `jwks()` / `oauth()`, branded at the MCP attach point), or an explicit `.authenticate()` mint. In the default authority, authenticity is membership in a module-private `WeakSet`, not a property on the object. Set membership cannot be enumerated, read back, copied, or transferred, so even code holding a genuine authentic principal (userland receives them via `ex.auth.principal`, `.process()` callbacks, and event payloads) cannot mark a different object as authentic. A property brand, even a non-enumerable private `Symbol`, would be reflectable via `Object.getOwnPropertySymbols()` and could be copied onto a forged object; the `WeakSet` is what closes that hole, so do not regress it to a property brand. A replacement `AUTHORITY` implements `brand` / `isAuthentic` its own way and takes on the same obligation: a brand that can be read back or copied onto another object is a forgery hole whatever the mechanism. `authorize()` rejects any non-authentic principal with `RC5023`. This makes minting an explicit, greppable act and prevents identity from being forged by an incidental header write or by copying an existing principal with elevated roles.
- **To establish identity, mint it; do not write the header by hand.** Use the `.authenticate()` operation to mint a branded principal from claims you have verified yourself (an e-mail sender, a Slack signature, a service account); it mints through the application's authority (`authorityOf(exchange).mint(claims)`). The standalone `authenticate()` helper is not the same thing: it brands through the default authority, so under a replaced `AUTHORITY` its principal fails the application's trust check. Outside a route, mint with `authorityOf(context).mint(claims)` instead. A plain object assigned to `headers["routecraft.auth.principal"]` is self-asserted and will not pass `authorize()`. Custom source adapters that verify identity themselves brand their resolved principal through the application's authority, `authorityOf(context).brand(principal)`, so a replaced `AUTHORITY` decides what it trusts. Because minting is an in-process capability (branding stops forgery, not fabrication by code that can call the mint), `@routecraft/eslint-plugin-routecraft` ships `restrict-principal-minting` (error in both the `recommended` and `all` presets): every direct mint site must be explicitly sanctioned with a scoped disable comment or per-file override, so adding one is always a visible act in review. The rule also flags an authority's `mint()` and `brand()` reached through `authorityOf(...)`, a `const` holding it, or `require(AUTHORITY)`. It covers direct forms only; laundering forms (local re-exports, `export *`, namespace destructuring, helper reassignment) stay outside lint coverage and are a review concern.
- **Adapters MUST NOT mutate the principal.** Principals are frozen at the trusted origin; build a derived exchange via `.authenticate()` or `DefaultExchange.rewrap` if a `.process()` step needs to swap the principal (e.g. service-account exchange). Mutating in place throws (frozen) and would break event payload immutability and downstream `.authorize()` checks. See `.standards/exchange-state-model.md`.
- **Principal fields are loggable; bearer tokens are not.** `principal.subject`, `principal.clientId`, `principal.email`, `principal.name`, `principal.scopes`, `principal.roles`, `principal.issuer`, `principal.audience` are safe to include in structured logs. Never log the raw bearer or anything derived from it that could be reversed.
- **A mount credential is secret request-local protocol state.** `HttpMountContext.authenticate()` exposes the verified raw credential on its `AuthResult` `admit` arm (`credential`) so protocol adapters can pass it through without re-reading an unverified header. It MUST NOT be logged, emitted in an event, included in an error, or persisted beyond the request. Public mount authors should consume the principal and ignore the credential unless their protocol requires the original bearer.
- **Every in-process route-to-route hop carries the caller's identity, and carries it by reference.** A `direct()` destination gets this structurally (it hands the target its live exchange); `forward()` hands the channel the calling exchange itself with the payload as its body, the same envelope, which is why `Route.getForward(caller)` takes the calling exchange as a **required** argument. Propagation is unconditional: it is the same frozen authority the calling route was already running under, so it cannot escalate, and a route that wants to act as something else mints that identity explicitly with `.authenticate()`. Never satisfy this by copying the principal: in the default authority both brands are identity-keyed `WeakSet` membership, so a copy silently drops them, turning a restored principal's `RC5043` into a misleading `RC5023`, and "fixing" that with a re-brand is precisely the laundering #355 closed. `cloneFrozenPrincipal` in `packages/ai/src/agent/tools/builders.ts` is not a template to copy: it exists only to cross the `ReadonlyPrincipal` type boundary at the agent tool bridge, and it re-brands through the same authority alone.
- **A principal that came back from storage is restored, never authentic.** When a deferred exchange is rehydrated (`deserializeExchange`), its principal is restored through the application's authority (`authorityOf(context).restore`; the default authority uses `markRestored`, `packages/routecraft/src/auth/restored.ts`), a second module-private `WeakSet` alongside the authenticity one. A restored principal is readable, so a route still sees who the exchange was running as, but it fails `authorize()` with **`RC5043`**. Do NOT re-mark a rehydrated principal authentic: nothing re-checked the signature, the expiry, or revocation, and re-branding it is exactly the laundering that #355 fixed at the agent tool-bridge. The distinct code (rather than reusing `RC5023`) exists because the caller's next move differs: a self-asserted principal needs minting, a restored one needs re-verification against a live credential. Authorize the resume ingress route instead, where the resuming principal is verified live, and read the receipt off `ex.deferral.resumedBy`.
- **A revival runs as a restored principal unless the application re-identifies it.** Two sanctioned paths replace the restored principal with a live one, and neither re-brands what was read back. `.resume({ elevate })` raises authority on a resume door: the elevated principal must match the parked one outside `scopes`, and only scopes the door may lend are added. A plugin-driven revival passes `reidentified` to `continuations.resume` (`agentPlugin({ reidentify })` is the shipped caller): the application re-verifies the identity from live state, and the kernel refuses with `RC5056` unless the answer is live-branded and identical to the parked principal on `(issuer, subject)`, roles, profile, audience, client, `mayAct`, the whole actor chain, and `scopes` on the subject and every actor. Scopes are compared here and not under `elevate` because re-identification changes nothing about authority: a revival must grant neither more nor less than the park held. The hook is bounded (it is raced against the runtime's stop and a timeout), and with no hook the revival is refused rather than run restored. The agent runtime asks it for every revival whose inbox holds a background settlement. The re-identified turn reads the settlements and nothing else: a queued message is stored with its sender's subject and no credential, so the revival does not lend it the parked person's authority and a turn of its own reads it after, restored; a message that interrupted the running turn is read first. When a person's message is queued beside that settlement and there is no hook, or it refuses, one restored turn reads both, so the message is answered and no gate trusts it. The split covers what a re-identified turn is asked, no more. A message once read is in the transcript of every later turn. A background call that a message's turn starts wakes the session as the parked person when it settles. A caller's own live turn, and a turn run in process on that caller's exchange because no continuation could be stored or revived, read what others left queued on that caller's live principal. People with different rights do not belong in one session. The comparison is `reidentificationDeviation` in `packages/routecraft/src/kernel/continuation/door.ts`; weakening it is a § 9 change.
- **`principal.claims` is the verified JWT payload.** When `mcpPlugin({ userinfo })` enrichment runs, the framework writes the raw userinfo response to `principal.userinfoClaims` and leaves `principal.claims` untouched. This invariant is enforced by the protected-fields list in `userinfo.ts`; do not move userinfo data into `claims`.

## 3a. Principal in the agent system prompt

- **The agent destination is the only sanctioned path that puts principal data into an LLM prompt.** `agent({ principal })` appends a `## Caller` section to the system prompt (`appendPrincipalToSystem` / `formatCallerSection` in `packages/ai/src/agent/destination.ts`). It is opt-in: the default omits the section so an agent never leaks identity into a prompt by accident. Set `principal: true` for the built-in block, or pass a `(principal, exchange) => string` renderer (`AgentPrincipalRenderer`) for custom wording.
- **The built-in block surfaces only a deliberate subset: `name`, `email`, `subject`, and `roles`.** `claims`, `userinfoClaims`, and the bearer token are NEVER injected (a prompt is logged, cached by providers, and echoed back in completions, so it must be treated as an exfiltration surface). `scopes` are loggable per § 3 but are deliberately excluded from the prompt as well, to avoid nudging the model to treat itself as the authorization gate; do not add them without product sign-off. A custom renderer may surface other fields but MUST observe the same exclusions: never include `claims`, `userinfoClaims`, or anything bearer-derived.
- **Identity fields are integrity-verified, not assumed structurally safe.** The block belongs in the system prompt, not the user prompt: the exchange body (user prompt) is attacker-controlled input, and the principal is verified at the source boundary, so keeping identity in the system channel stops it from being mistaken for, or smuggled in via, the body. But verification guarantees only that the claim reached us unmodified from the IdP, not that the *value* is benign: `name` / `email` are often self-service profile fields the subject controls. `formatCallerSection` therefore collapses newlines in every interpolated field (`oneLine`) so a value cannot break out of its `- Label:` line or forge a `##` heading in the trusted channel. A custom `AgentPrincipalRenderer` owns its own escaping and inherits this responsibility.
- **The block is informational, never an authorization gate.** It states identity facts only and must not instruct the model to enforce roles. Enforcement stays in `.authorize()` and tool guards (§ 7). The model may reason about identity to tailor a response, but a model decision is never a security boundary.
- **The unauthenticated case is explicit.** When no principal is present the section says the request is not authenticated and instructs the model not to invent an identity, so a missing principal cannot be silently impersonated by a hallucination.

## 3b. Trace context at a door

A caller's W3C trace context (`traceparent`, and the `rc` member of `tracestate` carrying Routecraft's exact correlation and exchange ids) joins the exchange it starts to the caller's journey. That is an observability claim, never authority, and it must stay one:

- **Nothing that decides reads the correlation or causation id.** Not `.authorize()`, not a cache key, not a deferral token or call binding, not a rate-limit key, not a dedupe key by default. A change that makes any of these read either id is a § 9 change: the id is caller-supplied at every door that adopts it.
- **One reader resolves a person by correlation id, and only for an exchange called into the journey.** The ACP surface's turn table (`turnSurfaceOf`, `turnIdOf` in `packages/ai/src/surface/`) maps an editor turn's correlation id to the person's editor connection and cancel signal. `refFor` refuses a surface to any exchange that joined its journey rather than being called into it, by correlation id and by an inherited surface header alike, unless it resolved one before it joined (`isJoinedJourney` in `packages/routecraft/src/trace-context.ts`): a door adopted the id, `.correlate()` re-stamped it, or an `event()` delivery continued it. The mark is the `routecraft.journey.joined` header, engine-owned so no route can set or clear it, and the lineage index carries it through hand-offs that build a fresh header bag (an agent tool's dispatch). A new reader of this kind takes the same check, or it hands the person to anyone who learned the id from the `tracestate` the turn sends out.
- **The `event()` guard walks only in-process parents.** It decides which events a route receives, so it never follows a cause a door adopted: the lineage index records an adopted cause as the cause an exchange reports, never as the parent it walks (`journeyOfHeaders` in `packages/routecraft/src/journey-headers.ts`). A caller naming an in-flight exchange of an auditing `event()` route as its cause cannot hide its own events from that route.
- **A door adopts only from a caller it authenticated, by default.** The http plugin and each of its mounts, the ops plugin and the MCP server take `traceContext: "authenticated" | "always" | "never"`, defaulting to `"authenticated"`: the context is adopted when the door verified a principal for this request. Otherwise a stranger could attach its requests to any journey and pollute that journey's record. `"always"` is for a mount whose callers are all trusted (an internal network, a gateway that authenticates in front). `adoptTraceContext` in `packages/routecraft/src/trace-context.ts` is the one place that decides; a door does not reimplement it.
- **A malformed context is ignored, never an error.** A `traceparent` that is malformed, version `ff` or all-zero is dropped with its `tracestate`, as W3C requires, and an `rc` field outside `[A-Za-z0-9._~:-]{1,128}` is dropped on its own. The request runs as a new chain. A malformed id supplied by code (a source's `emit`, `.correlate()`, `CraftClient` headers) is refused with `RC5003` instead, because the author controls it.
- **Outbound, the context carries only ids.** The `http()` client and the MCP client send it by default (each takes `traceContext: false`, and the config's `traceContext: { outbound: false }` turns the default off for both, with `sendsTraceContext` in `packages/routecraft/src/trace-context.ts` the one place that decides): ids and the correlation string, never a header value, a principal field or body data. The correlation string is chosen by the application (a source, `CraftClient`, `.correlate()`) or adopted from a caller, so it must never carry personal data; an id Routecraft makes goes up with time, so it tells the called service when the exchange or the journey started, and it is never used where knowing it gives access; the docs say so where it is set. W3C `baggage` is not sent; it would carry application data across doors under a different trust rule. Members other vendors put in an inbound `tracestate` are not forwarded, a deliberate departure from W3C's relay behaviour: an outbound call is a new span of this process, and forwarding would carry a caller's header values to every service called. The `rc` member's value stays within the 256 characters W3C allows; when both ids together would pass it, the exchange id is left off.

## 4. Bearer tokens are secrets

- **Never log a bearer token.** Not in log bindings, not in event payloads, not in error causes. If a token-shaped string is in scope at a log boundary, omit it or replace with a SHA-256 truncated fingerprint.
- **Never echo a verifier error message into a sanitised field.** A custom `validator` / `verify` controls its own error message and could embed the bearer in it, so `err.message` must never flow into an event payload or any other aggregator-indexed field. The `auth:rejected` `reason` is drawn from a bounded vocabulary (`expired`, `infrastructure`, `invalid_token`, `missing_header`, `unsupported_scheme`, `missing_expires_at`, `insufficient_scope`). The built-in `jwt()` verifier throws with the code `jose` gives the same failure and the claim that failed, so both built-in verifiers are diagnosed alike. A rejection is diagnosed through `diagnoseRejection` (`packages/routecraft/src/auth/error-classification.ts`) and nothing else: it reads `code` and `claim` from closed lists (the codes `jose` defines, the registered claim names), and builds the `{ err }` log binding only for an error carrying one of those codes, holding that code and nothing the error wrote. A custom validator's error reaches neither an event nor a log binding, and neither does any part of a `jose` error beyond its code and claim name: a claim failure holds the token's full claims set as `payload`, and some `jose` messages quote a header parameter the caller chose.
- **Token-keyed caches: hash the key, bound the size, coalesce in-flight.** The user-facing behaviour of `UserinfoCache` (SHA-256 token keys, the 10,000-entry insertion-order cap, one in-flight userinfo fetch per token) is documented at `apps/routecraft.dev/app/content/docs/advanced/securing-capabilities/index.mdx` ("Principal enrichment via `userinfo`"). The contributor rule stands: any new in-memory token-keyed cache MUST key by SHA-256 fingerprint, never the raw bearer (a heap dump or cache snapshot must not expose plaintext tokens), MUST have a hard upper bound, and MUST coalesce concurrent lookups for the same token onto a single in-flight promise (the IdP must see one fetch per token window, not a request flood).
- **Default keys over shared state carry the principal.** Any framework-derived default key that decides per-caller behaviour from state shared between callers MUST include, when the exchange carries a principal, its `issuer` and `subject` and those of every `actor` hop, computed by the shared `principalIdentity` (`packages/routecraft/src/operations/principal-identity.ts`) so every operation agrees on who is asking. A body-only key lets one caller decide what another gets: a response cache hands over the first caller's response, and `.dedupe()` drops a second caller's request as a duplicate of the first. When the store is also shared across routes (the application's default `.cache()` provider, an external provider), the key MUST include the route identity too; per-route state such as `.dedupe()`'s seen-key set needs no route in the key. The rule governs keys the framework derives from exchange content. An operation whose unkeyed default is one route-wide bucket (`.throttle()`, `.concurrency()`, `.debounce()`, `.sample()`, `.circuitBreaker()`) pools callers by design, since a shared cap or window is what it is for; its docs MUST say so, and where it takes a `key` (`.throttle()`, `.concurrency()`, `.debounce()`) MUST show a principal-based one for per-caller behaviour; `.sample()` and `.circuitBreaker()` take no key, so their docs say per-caller partitioning is not available. A user-supplied key is used verbatim and never augmented; its docs and error hints MUST show the principal (and the route, for a store shared across routes) in the example, and the docs MUST say that a route admitting delegation adds the current actor, so a pasted snippet does not reopen the defect.
- **Shared state hands out copies, never references.** A value kept for more than one exchange (a cache entry, a deduplicated in-flight result) is stored as a copy and read as a copy, so no exchange can change what another reads; the bundled `MemoryCacheProvider` uses `structuredClone` and refuses a value it cannot copy (`RC5028`). A provider that serialises copies by construction; one that keeps references must copy the same way. Covered by `packages/routecraft/test/exchange-isolation.bun.test.ts`.

## 5. Principal `userinfo` enrichment

- **Plugin-level, orthogonal to the explicit MCP auth mode.** `userinfo` lives on `mcpPlugin({ userinfo })`, not on `oauth()`. It runs after an explicit MCP `auth` verifies a token and works with `jwks()` / `jwt()` (validator mode), a custom `{ validator }`, and `oauth()`. The wrapper (`buildEnrichedVerifier`) is generic over the principal type and takes an explicit `(baseVerifier, userinfo, issuer)`. Named-server auth inheritance plus MCP `userinfo` is not supported: that combination fails during startup and requires the validator to be placed explicitly on `mcpPlugin({ auth })`, preventing enrichment from appearing configured while silently doing nothing. The wrapper is built eagerly so this and a misconfigured `userinfo: true` (no single-string issuer) fail before binding rather than on the first request.
- **Enrichment semantics are user-facing contract.** The `sub` invariant (**`RC5022`** on mismatch, OIDC Core §5.3.2; function mode trusted by contract with protected fields still preserved), the fail-closed posture (**`RC5021`** on every fetch / parse / network / discovery failure; no "best effort" mode), and discovery-document caching (`Cache-Control: max-age`, default one hour) are documented at `apps/routecraft.dev/app/content/docs/advanced/securing-capabilities/index.mdx` ("Principal enrichment via `userinfo`"). One review note stays here: transient discovery failures clear the in-flight promise so the next call retries cleanly; do not cache the *result* of a rejected fetch.
- **OIDC path preservation.** Discovery resolves relative to the issuer URL (`new URL(".well-known/openid-configuration", issuer)`); do not use a leading slash, which would strip the issuer's path component and break Keycloak realms, Auth0 tenant prefixes, and Azure AD `/<tenant>/v2.0` issuers.

## 6. RFC 9728 protected-resource metadata

- **The builder and the CORS engine live in core; MCP consumes them.** `buildProtectedResourceMetadata`, the well-known path constant, and the CORS policy engine live in `packages/routecraft/src/plugins/server/` (`protected-resource.ts`, `cors.ts`), per package-boundaries; `@routecraft/ai` re-exports its `McpCors*` names as aliases and its mount builds its document through the shared builder. Behaviour on MCP's own claimed paths is the MCP mount's, unchanged.
- **The ingress owns the well-known namespace unless a mount claims the exact path.** `HttpMountRegistry.dispatch` answers any `GET /.well-known/oauth-protected-resource[...]` no mount claims with an exact or pattern claim, sourcing the document from the mount that owns the mirrored resource path: issuer from the same resolved `authPolicyByMount` the mount enforces with (one derivation, so the advertised and enforced policy cannot drift; a custom validator's declared `issuer` is advertised as given and enforced only by that validator), `scopes_supported` from the mount's declared `resourceMetadata.scopesSupported` (the ops mount declares its scope-gated tier values). A prefix claim, including a default http mount's `/` catch-all, does not take a metadata path. A suffixed path no mount owns is a 404, never a confident document for a resource the server does not serve; only the root document (the server itself) is served without an owning mount, from the server-level validator. Nothing is ever invented: a bare `{ validator }` with no issuer yields a document with no `authorization_servers`. Served with `cache-control: no-cache`: the body derives from live config and, without a declared `publicOrigin`, the caller's own Host, so a cached copy misdirects or leaks one host's identity to another.
- **The core document's origin is declared, or mirrors the request.** With `servers.<name>.publicOrigin` set, `resource` and the challenge hint name it whatever the request says. Unset, they name the request's own origin, which is right for local use, port forwards and proxies that preserve both Host and scheme, and is bounded by `no-cache` (a caller can only shape the document served to itself). A listener behind a proxy that terminates TLS or rewrites Host must declare it: it cannot see the address the client used. It is never read from a forwarding header, because the value has to equal the resource tokens are issued for; `X-Forwarded-Proto` decides only whether the ingress warns, once per server, that the option is missing. The ingress resolves origin plus path once per request, and `HttpMountContext.resourceUrl` and the credential members carry that value; it never holds the query, which can hold an API key. The path always mirrors the request (RFC 9728 §3.3), so whether a token can be issued for a path below a mount is the authorization server's decision. The MCP production guard (`resource.url` required, HTTPS) is separate, and `publicOrigin` does not satisfy it.
- **Every bearer refusal hints, through one builder.** The shared middleware's 401 (`plugins/http/auth.ts`), the synthesized missing-credential 401 (`missingCredentialResponse`, used by the http dispatcher and the ops tiers), and the ops `insufficient_scope` 403 all build their `WWW-Authenticate` through `bearerChallenge` (`plugins/server/protected-resource.ts`), which requires the resource URL the ingress resolved and appends `resource_metadata` derived as `origin + well-known prefix + request path` (RFC 9728 §3.1 path insertion). One builder and a required parameter, so a future refusal path cannot compile while quietly dropping the hint. Every helper takes an object with `resourceUrl` rather than a string, so passing `request.url` does not compile either. The 403 keeps the `scope` it already named. Api-key refusals still carry no challenge at all (RFC 7235: never advertise a scheme the caller cannot use).
- **The CLI takes only the path of the hint.** `craft exec` / `craft ops` fetch the path of the `resource_metadata` URL from the instance address the operator supplied, never from the origin the hint names, so a declared `publicOrigin` still resolves through a port forward. They refuse a path outside the well-known prefix, drop the query, refuse redirects on the fetch (`redirect: "error"`), never send the bearer on it, and strip control characters from the document's strings before they reach the terminal. A `WWW-Authenticate` header is unvalidated input; without the origin pin it is an SSRF primitive aimed from the operator's network (RFC 9728 §3.3).
- **Ingress-served documents carry no CORS headers.** They serve surfaces that never declared a browser policy; the craft CLI sends no Origin and is unaffected, and MCP's own document keeps MCP's CORS policy. Granting browser origins here would be a posture change, not a convenience.
- **Resource identity lives on the plugin, not on the auth helper.** `mcpPlugin({ resource: { url, scopesSupported, documentationUrl }, title })` is the single source of truth for the RFC 9728 metadata document. Every auth helper reads from it; `oauth({ verify, issuer, requiredScopes })` contributes only the Authorization Server issuer it advertises and the scopes it enforces.
- **A public resource identity is required outside named development environments.** `validateResourceConfig` permits the bound-address HTTP fallback only when `NODE_ENV` is exactly `development` or `test`. In every other environment, including an unset or misspelled value, HTTP transport requires an explicit HTTPS `resource.url`. This allowlist prevents a production process behind a proxy from advertising an internal bind address or deriving public identity from request headers.
- **The resource URL resolves after `.listen()`.** There is no pre-listen middleware registration to close over it, so an ephemeral `port: 0` is safe: the bound port is known by the time the metadata document and 401 headers are built.
- **Discovery is a public protocol exemption.** The path-suffixed document (`/.well-known/oauth-protected-resource${mcpPath}`, and one per MCP mount below the path, whose `resource` is the configured URL with the mount's segment appended) is served before credential rejection. Anonymous, malformed-credential, stale-token, and valid-token requests therefore receive identical metadata instead of trapping a stale-token client in a 401 discovery loop.
- **401 `WWW-Authenticate` carries an absolute `resource_metadata` URL** (RFC 9728 §5.1 SHOULD). Relative URLs break reverse-proxy deployments.
- **MCP and ACP use core's shared protocol request gate before preflight, authentication and SDK dispatch.** Host validation is independent of CORS. Trust comes from bound hostnames, supported loopback aliases, explicit `servers.<name>.allowedHostnames`, the hostname of `servers.<name>.publicOrigin`, and MCP's mount-specific `resource.url` hostname, never request forwarding headers. Requests carrying Origin require the mount's explicit `browserOrigins` allowlist, including local browser tools. CORS remains an additional refusal and response-header policy; `cors: false` disables neither Host nor browser admission. Native clients without Origin are unaffected by browser admission. Ingress-served path-suffixed ACP metadata uses the owning mount's gate too.
- **CORS scope on the catch-all 404 is non-preflight only.** Owned-path responses (200, 401, the framework's 404 fallthrough) carry `Access-Control-Allow-Origin` so browser clients can read the status; OPTIONS preflight is short-circuited with a 204 **only on owned paths**. OPTIONS on an unknown path falls through to the catch-all 404 with no CORS headers attached, because granting preflight semantics on routes we do not own would extend a policy we did not author to paths we do not serve. The realistic browser impact is bounded: RFC 9728 discovery uses plain GET, and browsers do not preflight URLs they will not later fetch.

## 6a. Security defaults policy

Defaults must be safe to ship to production. Where dev ergonomics conflict with production safety, relax the default explicitly in a named development environment (`NODE_ENV` equal to `development` or `test`), through an explicit loopback check, or through a clearly named opt-in field, never the other way around.

The principle generalises across the security surface; it is not a network-exposure rule. Concrete instances already in the codebase, drawn from different parts of the stack:

- **`audience` is required, with `"*"` as the named opt-out** (see §1). The default is rejection of any token whose audience is not the configured value; opting out is deliberate and visible at construction. The "easier" inverse (default to accepting any audience, opt-in to enforcement) would be the polarity inversion this policy forbids.
- **`UserinfoCache` is bounded by default** (see §4). `DEFAULT_CACHE_MAX_ENTRIES = 10_000` is hard-coded; callers cannot accidentally create an unbounded cache. The dev relaxation (a higher cap) is a deliberate value change, not a flag flip.
- **MCP public-resource guard** (see §6). An explicit HTTPS `resource.url` is required unless `NODE_ENV` is exactly `development` or `test`; an unset environment fails closed.
- **Browser ingress on MCP and ACP** (see §6). Requests carrying Origin require explicit `browserOrigins`; CORS configuration cannot grant admission. Local browser tools also opt in. CORS response headers default to loopback-only.
- **A session cookie on an https origin must be a `__Host-` cookie** (`session()`, §6b). The prefix makes the browser refuse the cookie unless it is `Secure`, host-only and `Path=/`, so a sibling subdomain cannot set or shadow it. `session()` refuses at construction a plain name on an https origin and a `__Host-` name on an http one (which browsers would never send). An http origin is refused unless its host is loopback or `NODE_ENV` is `development` or `test`, so a production cookie never crosses the network in clear text.
- **The resume-token signing secret is required, and ephemeral keys are gated on a NAMED environment** (`packages/routecraft/src/plugins/deferral/index.ts`). A context whose routes can reach a durable `.defer()` fails at build time with `RC5040` when no secret is configured. The dev relaxation (mint an ephemeral in-memory key) fires only when `NODE_ENV` is `development` or `test`, deliberately an allowlist rather than `NODE_ENV !== "production"`: an unset `NODE_ENV` is the commonest production misconfiguration, and under the negated form it would silently enable ephemeral signing on a real deployment. The secret is never generated into the store, because a store compromise must not also yield forgeable resume tokens.
- **A per-caller MCP client's OAuth requests go outward only** (`packages/ai/src/mcp/oauth-fetch.ts`). The remote server names its own authorization server, so discovery, registration and the token calls go through one guarded fetch that refuses a redirect, a loopback, private or link-local address and a `localhost` name. The relaxations are a client that is itself on such an address, and `allowHttp: true` on the client. Names are not resolved, so a public name that points inward is for egress rules to stop.
- **Per-caller MCP credentials are sealed, or the application does not start** (`packages/ai/src/mcp/plugin.ts`). Clients that keep one credential per caller fail the start with `RC5003` when the credential store would hold them unsealed, which is the shipped store without `ROUTECRAFT_CREDENTIALS_KEY`. The dev relaxation (start with a warning) fires only when `NODE_ENV` is `development` or `test`; `credentials: { store }` with a store that protects them itself is the other way through.
- **Resume is securable, not secured, and that is a stated default rather than an oversight** (`packages/routecraft/src/plugins/deferral/resume-step.ts`). The framework ships no model of who may resume a deferred run: `.resume({ authorize })` is a developer hook, and a door that declares none is bearer, exactly as before the hook existed. This is one of two places the safe-default rule in §6a is knowingly not applied (the other is an unpinned MCP client, §11), because the alternative is the framework inventing an approval semantic it cannot get right for every application. What the framework does own is that the decision is always POSSIBLE at the only moment it is free, and the docs state the bearer default in the reference rather than hiding it behind a warning nobody reads. Do not quietly add a global default later: a context-level policy that flips the posture is ambient authority, and a site would stop being readable on its own.
- **The pre-claim window is ordered, and the ordering is the security property** (`packages/routecraft/src/kernel/continuation/resume.ts`). Two transitions in that window settle a record and drive the deferred route's error channel (the deadline arm and the continuation arm). The per-call credential binding and the `authorize` hook therefore run ABOVE both, and above the settled-state disclosure: otherwise a holder the checks exist to reject could deny the record, burn the rightful principal's single-use claim, and drive an approver notification with a credential that was never theirs, while also learning the record's lifecycle state. The hash is compared non-destructively for the same reason. Do not move a check below either transition without re-deriving that argument.
- **A refusal is non-destructive, and its cause never reaches the wire.** `false`, a throw, and an unsettled hook are one `RC5056` with one message; the boundary log is the only place they are distinguishable, because a hook whose failure modes can be probed from outside is an oracle for what it knows. Every refusal leaves the record exactly as it was found.
- **The ops surface mounts on the `default` server unless told otherwise** (`packages/routecraft/src/plugins/ops/plugin.ts`). This is the one ops default that decides network exposure, so it is recorded here alongside the details gate. It is deliberately NOT a tightening: `server` defaults to `"default"`, which on a typical app is the public listener, and component names (route ids, indicator names) are served to every caller in every mode because a probe carrying no credential must be able to read them. The bounding is that the whole surface is off until `ops` appears in config, and the reference page states plainly that an app which must not disclose its route inventory puts the mount on a server the public cannot reach. An operator who needs that gets it by naming a second server, not by a flag.
- **Ops health details are withheld by default** (`packages/routecraft/src/plugins/ops/report.ts`). `ops.health.details` defaults to `when-authenticated`, so per-component `details` maps reach only a caller the ops mount's effective validator admits (its own `ops.auth`, else the server's); `always` is the named opt-out and `never` the tightening. Statuses themselves are always served, because a probe carrying no credential is the only way an orchestrator can use the surface, and a health endpoint that answers 401 to the kubelet is a health endpoint that restarts the pod. The health surface never walls, whatever `ops.auth` says. The option feeds the details gate and, since the management tiers shipped, also identifies the caller those tiers authorize; `false` opts the mount out of enforcing, while leaving the inherited validator reachable for pulls. With no validator in scope the gate fails closed: written explicitly it refuses the boot (intent with nothing to gate on is a misconfiguration, not a thing to reinterpret), and as the unwritten default it collapses to `never` with a startup warning, because indicator details are arbitrary app-supplied objects and a default must not leak them to an anonymous caller. The gate covers diagnostics only and never topology: component names are the keys of the always-served status maps.
- **Management tiers are disabled by default, and a disabled tier answers 404** (`packages/routecraft/src/plugins/ops/route.ts`). A disabled tier registers no route, so its paths are the mount's 404, the same answer as a path nothing serves. Every `/ops` tier is off unless named: `true` (open) and a scope string are the named opt-ins, and unset means `false`. The threat this closes is an instance that exposes its route inventory, or the ability to run work, purely by installing the ops plugin for health. 404 rather than 403 is part of the default: an unconfigured instance must not disclose that a management surface exists, and it matches what a proxy in front of it would answer. `dispatch` is always its own scope and never rides along with introspection, so a token issued to a dashboard cannot run work. A scope-gated tier on a mount that declares no wall (no `auth` here, none on its server, or an explicit `auth: false`) refuses the boot rather than resolving the contradiction in either direction. Document the hazard of `true` on a publicly bound server wherever it is offered: the ops surface mounts on the `default` server unless told otherwise, which on a typical app is the public listener.
- **A dispatch answers with an error code and never an error message** (`packages/routecraft/src/plugins/ops/management-routes.ts`, and the MCP server's local tool path in `packages/ai/src/mcp/tool-failure.ts`). A route failure is whatever its steps threw, and `rcError` messages routinely interpolate the cause, so a message on the wire would hand any caller who can make a route fail the hostnames, paths and upstream text inside it. The RC code is served because it is a bounded vocabulary a client acts on; the message stays in the logs, matching the health surface's rule that no response body carries one.
- **An ops capability has its own scope, `ops:<area>:<verb>`, and its tier's scope still grants it** (`packages/routecraft/src/plugins/ops/route.ts`). A capability served as a route on the `/ops` mount (`opsRoute`) names one scope in that form, lowercase, such as `ops:deferrals:read`; any other shape refuses the boot with `RC5053`. The route admits a caller carrying either that scope or the scope its tier is set to (`anyScope`), so an operator can hand a dashboard one capability without the whole tier, and an existing tier token keeps working. The tier keeps its meaning for the route: `true` puts no `.authorize()` on it (anonymous callers pass, as on the tier), unset or `false` registers nothing (the path answers 404). A scope-gated capability scope is listed in the `/ops` discovery document beside the tier scopes; an open tier's is not, because no check reads it. The one exception is `tierGrants: false`, for a read of a stored payload (an exchange's snapshot and what its events carried, `ops:snapshots:read`): only the capability's own scope admits, on an open tier too, where the route then answers 401 to every caller without it, and that scope is advertised. The tier is for reading what the instance did; a payload is the caller's data, so stored `_snapshot` payloads are also left out of the event history.
- **The telemetry reads serve a failure's stored message** (`packages/routecraft/src/telemetry/ops-routes.ts`). The dispatch rule above keeps a message off the wire for a caller of a route. The exchange reads answer an operator reading the record: the store chose to keep the message, and `ops:exchanges:read` or the introspection tier is the gate (decided on #1022). Whoever holds that tier therefore reads failure text, which may quote upstream data; give a dashboard the capability scopes it needs rather than the tier when that matters.
- **A statically allowlisted api key may carry scopes** (`packages/routecraft/src/plugins/http/auth.ts`). `apiKey({ keys, scopes })` mints them onto the principal so a deployment with no identity provider can satisfy a scope check. Every listed key carries the same scopes, which is the honest limit of a flat allowlist; per-key authority is what `verify` is for, and passing both is refused rather than silently preferring one.
- **`shell()` runs inside an isolation tier by default, and a tier that cannot be established fails rather than degrading** (`packages/os/src/adapters/shell/isolation/`). `unshare` is the unconfigured default and `isolation: "none"` is the named opt-out, so raw host execution is always something someone wrote down. `OS1001` names the cause and the ways out; nothing selects a weaker tier on a call's behalf. The threat this closes is the one that makes every other guarantee here worthless: a route that believes it is contained and is not, which is strictly worse than one that fails, because nobody investigates a green run.
- **The `unshare` tier's promises are enumerated, and so is the one it does not make** (`packages/os/src/adapters/shell/isolation/unshare.ts`). It guarantees a PID namespace (host processes invisible and unsignalable), a network namespace, a user namespace (no host privileges), and a mount namespace. It does NOT contain filesystem reads: the command can read every file the calling user can, `~/.ssh` and `.env` included. That non-promise is stated in the tier's own documentation and on its reference page in those words, because the threat is not the gap itself but an author who reads "isolation" and assumes the opposite. Tiers are named for their mechanism so the name is the promise.
- **Network egress is denied by default, and granted per call** (`network: true`). The route grants what a command may reach, the same way it grants environment variables. The threat this closes is exfiltration: the `unshare` tier lets a command read the caller's secrets, so egress is what turns readable-but-local into stolen. The two defaults are load-bearing together, and an agent workload that needs the network belongs on a tier that contains reads.
- **A command runs as the caller, not as root inside the namespace** (`--map-current-user`, with `mapRootUser: true` the named opt-in). Least privilege: a process that believes it is root will chown and chmod things it should not, and workloads genuinely needing root inside are the minority.
- **The environment is granted, never inherited** (`packages/os/src/adapters/shell/shared.ts`). A command gets a documented baseline of `PATH`, `HOME`, `LANG`, `TZ`, none of which carries a credential, plus only what the call declares by value (`env`) or forwards by name (`passEnv`). The threat this closes is the ambient one: every token in the parent process reaching every subprocess, where a command that never asked for a credential can still leak it.
- **The command boundary is direct argv spawning, and argument hygiene layers on top rather than being it** (`packages/os/src/adapters/shell/`). `shell()` never invokes a shell, so an argument cannot become a command however hostile its content; an author who wants shell interpretation writes `shell("bash", ["-c", script])` and owns it visibly. What direct spawning does not stop is an argument posing as an *option* to the invoked program, so values from outside the author's code are marked with `untrusted()` and get flag-injection protection. Protection is per value because applying it to a whole argv destroys the author's own flags, which is how a guard that breaks legitimate use ends up switched off. The lint rule `require-untrusted-shell-args` is a safety net over the marker, never the enforcement.
- **The `docker` tier keeps every `shell()` default above inside a container, and names what it adds and what it does not** (`packages/os/src/adapters/shell/isolation/docker.ts`). Egress is `NetworkMode: none` unless granted; the command runs as the caller's uid and gid unless `mapRootUser` asks for root, which there is the host's real uid 0 rather than a namespaced one; the environment is the granted baseline with `HOME` a private tmpfs inside the container, and the image's own `ENV` beside it, which is the documented limit of the grant on this tier; the command is `Entrypoint` plus `Cmd` as argv, replacing the image's entrypoint so no baked-in shell sits in front of the program; a mount is absolute and in normal form, so a `..` from data cannot widen what the route exposed; and there is no image allowlist, for the same reason there is no command allowlist. What it contains that `unshare` does not is the filesystem; what neither contains is the kernel.
- **A command allowlist is a route's own policy, never the framework's** (ruling on #181). The framework ships containment, not approval: `shell()` spawns directly onto an isolation tier, and that tier is the boundary. A command-pattern matcher was built, reviewed, and removed before release, because a security check whose own header records that its flag table "is not, and cannot be, exhaustive" turns every future bypass into a framework vulnerability rather than a policy decision the route author owns. Approval lists also answer a question this framework does not ask: Routecraft runs autonomous agents with nobody at the call site to approve anything. A deployment wanting a permission list adds a `.validate()` step to its own route with its own parser, where the list is versioned, testable, and theirs. Guard refusals of any kind emit `route:agent:tool:refused` (§10), because a guard nobody can count refusals against provides no audit.

- **The `http()` client bounds the response it will accept** (`packages/routecraft/src/adapters/http/enricher.ts`, `plugins/http/max-body-size.ts`). `maxBodySize` defaults to 10 MB, the same number and the same name as the plugin's inbound cap, and it is one shared definition rather than two literals that agree. The threat it closes is resource exhaustion driven from the other end of a call the route made: before it, any endpoint a route talked to could return a body of any size and the process would buffer all of it. `Infinity` is the named opt-out; zero and negatives are refused rather than read as "no limit", because the two readings of `0` are opposites and an options object built programmatically must not be able to reach unbounded by accident. Enforcement is on the declared `Content-Length` and again on the running count while the body streams, so the ceiling bounds what the process spends and not merely what the route receives, and both refusing arms cancel the body: an unconsumed response holds its connection open and keeps buffering, which is the cost the refusal exists to avoid.
- **`http({ redirect })` reports a hop, and never decides about a host** (`packages/routecraft/src/adapters/http/enricher.ts`). The default stays `"follow"`, the platform's. `"manual"` exists because a route that validated a URL has that validation bypassed the moment the adapter follows a redirect the route never saw, so the 3xx comes back with `Location` readable and the route re-runs its own rule per hop. The option deliberately carries no allowlist, no address classification and no cross-host rule: whether a URL is acceptable belongs in the route where a reader can see it and change it, per `package-boundaries.md` section 6.1. Note what is the runtime's rather than ours: under `"follow"`, Node 22+ and Bun both drop `authorization` and `cookie` when a chain crosses origin, which is worth knowing and not worth relying on.

- **`auth: false` means no wall, never no validator** (`packages/routecraft/src/plugins/server/registry.ts`). One vocabulary on every mount (http, mcp, ops): unset inherits the server validator as a wall when one exists, a config of its own is the mount's wall, and `false` removes the wall while keeping the inherited validator reachable, so a route's `.authorize()` still pulls identity through it. The registry resolves this once into per-mount facts (`HttpMountAuth`: configured / own / optedOut / walled) exposed on the mount context; no surface re-derives the rule. Consequences that are deliberate: on an opted-out mcp mount a rejected credential is served anonymously (a credential must never make a caller worse off than silence on a surface with no wall; infrastructure failures still map to 500), and a valid one attaches a principal to every tool call, because MCP resolves identity eagerly by protocol shape where http pulls per route.

When you add a new default that affects authentication, authorization, network exposure, secret material, or any trust boundary:

1. Make the production-safe behaviour the unconfigured default.
2. Surface the dev/relaxed mode behind an explicit, named opt-in (config field, env gate, or loopback / `NODE_ENV` check). Never invert the polarity (no `secure: true` flag where the default is insecure).
3. Document the new default on its relevant docs reference page and in the section of this standard that governs the affected surface (§1 for token verification, §4 for caching, §6 for transport, etc.). Add a short rationale: what threat the default closes.
4. The General Checklist in `DEFINITION_OF_DONE.md` references this policy; reviewers MUST push back if a new feature ships a permissive default that needs to be tightened.

## 6b. Session credentials

`session()` (`packages/routecraft/src/plugins/http/session.ts`) lets an http mount or `ops.auth` admit a browser by the cookie a sign-in plugin set, alone or beside a bearer validator in `anyOf()`. Core owns identity at the door and the cross-site rule bound to the credential; issuing, storing, refreshing and revoking sessions stay with the provider.

- **The cross-site rule runs before the provider sees the cookie.** No request reaches `resolve` without passing it:

  | Row | Request | Admitted when | Otherwise |
  |---|---|---|---|
  | N | a page load (`Sec-Fetch-Mode: navigate`, `Sec-Fetch-Dest: document`) to a route that serves documents (`site()`) | any `Sec-Fetch-Site` | any other destination (`iframe`, `embed`, `object`) falls to S1, or to S2/S3 when `Sec-Fetch-Site` is absent |
  | S1 | any other request carrying `Sec-Fetch-Site` | `same-origin` | `cross_site_request` |
  | S2 | an unsafe method without `Sec-Fetch-Site` | `Origin` equals the configured `origin` exactly | `cross_site_request`; no `Origin` fails closed |
  | S3 | a safe method without `Sec-Fetch-Site` | `Origin` absent or equal to `origin` | `cross_site_request` |

  `origin` is configured, never derived from `Host` or forwarded headers. Bearer and API-key members of `anyOf` skip the table.
- **A GET admitted on a cookie must be free of side effects.** `SameSite=Lax` delivers the cookie on every top-level GET from any site, and row N admits it. A route with a side effect takes an unsafe method, which S1 and S2 hold to the same origin. This is documented, not detected.
- **A rejected cookie contributes no principal; the route's posture answers.** A walled mount or an `.authorize()` route answers 403 `cross_site_request` or 401 `invalid_session`; an open ops tier or an unwalled route serves the caller as anonymous.
- **Only a page load is redirected, and only it may clear the cookie.** With a `signIn` configured, a page load that a walled mount or an `.authorize()` route would refuse, without a cookie or with a dead one admitted to `resolve` by N or S3, gets `302` to the sign-in, `cache-control: no-store`, and for the dead cookie a `Set-Cookie` that clears it; an open tier or an unwalled route serves it as anonymous. Every other session refusal goes without `Set-Cookie` (401 `missing_session` or `invalid_session`, 403 `cross_site_request`, 500 for a provider fault), so a late answer from a background tab never deletes a cookie a new sign-in just set. A `signIn` location off the configured origin is logged (`RC5003`) and the 401 is answered instead.
- **The provider never mints outside the authority.** `resolve` returns a principal; core brands a copy with `scheme: "session"` and requires `expiresAt`, so a stream admitted on it closes there. A `revoked` signal from the provider closes open streams and ops tails at once.
- **The cookie is a credential.** Core never logs, emits or persists the value; it stays request-local, and on a mount whose auth reads it the dispatcher leaves the cookie off the exchange and off a responder's request, as it does a verified API key. A route that needs "this session" reads the provider's non-secret handle on `routecraft.http.session`. Mounts that do not read the cookie (a sign-in plugin's own pages) keep it.
- **Refusals are events, provider faults are logs.** `missing_session`, `invalid_session` and `cross_site_request` emit `auth:rejected` and write no log line: an anonymous page load and any third-party page raise them at will, so a log level would only add noise. A throwing `resolve`, a principal without `expiresAt` and an off-origin `signIn` are provider faults and log at `error` with the cookie's name, never its value.
- **Clear text only on loopback or in development.** An http `origin` is refused unless its host is loopback or `NODE_ENV` is `development` or `test` (section 6a).
- **A cookie never admits a protocol call or a whole server.** `servers.<name>.auth`, `mcp.auth` and `acp.auth` refuse `session()` and an `anyOf()` holding one with `RC5003`.

## 7. `authorize()` is a verification primitive

- **Checks, does not mint.** `authorize()` verifies that the exchange carries an authentic principal that meets the criteria (roles, scopes, predicate, expiry). It does NOT issue, refresh, mint, or attach credentials. Authentication happens at the source boundary (`mcp({ auth: ... })`, future `http({ auth: ... })`) or via an explicit `.authenticate()` / `authenticate()` mint.
- **Trusts only authentic principals.** Before checking roles or scopes, `authorize()` rejects a principal that was not established by a trusted origin (see §3): a self-asserted plain object fails with `RC5023`, never with `RC5015`. This keeps "this identity is forged / self-asserted" distinct from "this identity lacks a role."
- **Error codes are stable and meaningful.** The full vocabulary (`RC5012` no principal, `RC5023` not authentic, `RC5015` role / predicate, `RC5020` expired, `RC5021` / `RC5022` userinfo, delegation `RC5034`-`RC5038`) with per-code causes and client expectations is documented at `apps/routecraft.dev/app/content/docs/reference/operations/authorize/index.mdx` and in the per-code entries of the errors reference. The codes are distinct on purpose -- each distinction lets clients decide between "forge / mint correctly," "refresh," "obtain consent," and "give up"; do not collapse them.

- **Scope failures are RC5038, not RC5015.** Per § 9 this is a deliberate change in check semantics, and the rationale is the recoverable / permanent split: a role or predicate failure states something about who the subject *is*, which no ceremony changes, while a missing scope states something about what the *credential* carries, which a consent flow can widen. Collapsing them would force every consent implementation to parse error text to tell "ask the user" from "give up". The structured detail rides on the cause (`InsufficientAuthority`), not on the RC metadata, so it is in-process only: `RoutecraftError.toJSON()` serialises the cause's message and stack, not its own fields.

- **An empty accepted set is refused, not read.** `authorize({ anyScope: [] })` throws RC2001 when the validator is built. It is the one list-valued option whose empty form is not vacuously satisfied: a requirement of no scopes admits everyone and is harmless, while an accepted set naming nobody admits nobody, so reading it as "no check" would take the permissive branch of an ambiguity. A set computed empty (a tenant lookup that missed, an unset environment variable) would otherwise remove a route's only scope gate in silence, which is the same failure the non-finite `maxDelegationDepth` guard exists to prevent. `scopes: []` keeps its vacuous-truth reading, because there the two readings are not opposites.

- **The RC5038 cause says how to read its scope list.** `missing.mode` is `"all"` for a `scopes` refusal, where every listed scope is required and absent, and `"any"` for an `anyScope` refusal, where the list is the whole accepted set and one entry suffices. Without it a consent flow acting on `missing.scopes` would request every member of an interchangeable family, granting a wider ring than the route ever required. The field is optional on the type so an application that throws the shape itself still compiles; `authorize()` always sets it.

- **Fail closed on non-finite inputs.** `Number.isFinite(principal.expiresAt) && Number.isFinite(clockToleranceSec)` is checked before comparison. A `NaN` would otherwise silently bypass the guard.

- **Doors map refusals by origin, never by code.** Every door that runs a route for a caller (the `http()` source, the ops dispatch route, the MCP server, the ACP mount, `argv()`) classifies a route failure through one shared function (`callerRefusalOf` in `pipeline/caller-refusal.ts`) and renders the class in its own protocol: the http doors as 401 / 403 through `plugins/http/caller-refusal.ts`, the MCP server as a fixed tool-error text. An authorization refusal is the caller's only when `isAuthorizationRefusal(err, { routeId, principal })` says `authorize()` raised it on the route the door dispatched, about the principal the door admitted (compared by reference, as § 3 carries identity). The one route that runs another for its caller, the ops dispatch route, is registered through an internal source that names the path parameter holding the dispatched route's id (`answersFor`); the http door then also answers a refusal bound to that route and the same principal, so the dispatched route's refusals keep its own door's answer. A contributed `opsRoute()` cannot set it. A refusal of an identity the pipeline substituted (`.authenticate()`, a delegation) is the instance's and answers as any other failure (a 500, or the generic tool error), which also keeps the internal identity's requirements off the wire. The codes are shared with adapters that raise `RC5012` / `RC5015` for an upstream login refused, which is a server fault, so a code-keyed mapping would tell a caller to fix a credential the instance got wrong. Origin is a module-private `WeakMap` written by `authorizationRefusal(exchange, error)`, which binds the error to the exchange at the raise site (the shipped gate and an `ENFORCEMENT` replacement that raises its own refusals alike), for the reason § 3 gives for authenticity: a property brand can be copied onto another error. `RC5023` and `RC5043` are not mapped, because a door brands every principal it verifies, and `RC5012` is the caller's only where a credential could have supplied the principal. The four permission codes collapse to one `insufficient_permissions` class so a prober cannot tell which check it tripped. An `RC5068` from a validate hook, a `.validate()` step, an `.error()` handler or a step declared `refuses: true` maps the same way, through the private snapshot `refusalError` binds at the throw naming its route (`isHookRefusal` only reads the public detail, for diagnostics): the refuser's kind and reason cross, the hook's or step's name does not, and an `unauthenticated` kind on a door that reads no credential is answered as `forbidden`. A resume payload the ingress route's door rejects (`RC5049`) maps through the same `InputValidationFailure` cause as `.input()`, naming the ingress route. The hook's name is operator data: the ops plugin's route detail lists it, under the `introspection` tier that is off by default and never on the refused caller's door.

## 8. `loadOptionalPeer` for cryptographic peers

- `jose` is an optional peer of `@routecraft/routecraft` and is loaded via `loadOptionalPeer` from `packages/routecraft/src/auth/jwks.ts`. Missing-peer reports as `RC5017` with a copy-pasteable install hint.
- **Never embed cryptographic libraries as a hard dependency** in the core package. The framework loads via dynamic import so consumers that do not use JWKS verification ship without `jose` in their tree.
- See `.standards/ci-cd.md` § 6 for the canonical `loadOptionalPeer` pattern. New crypto / auth peers MUST follow the same shape.

## 9. Removing or weakening a check

- Any change that removes or relaxes a security check (algorithm allowlist, audience requirement, `exp` requirement, `sub` invariant, HTTPS-in-production guard, fail-closed posture) requires:
  1. An explicit rationale in the commit message naming the threat model the original check addressed.
  2. A test that asserts the new permissive behavior is bounded (e.g. only fires under a documented opt-in).
  3. A docs update describing the user-visible behavior change.
- Reviewers MUST push back on the easier path of "just delete the check." A working test suite without the original threat-model assertion is not evidence the change is safe.

## 10. Event payloads and rejection log levels

- `auth:success` and `auth:rejected` events carry sanitised detail objects: `{ subject, scheme, source }` (success) or `{ reason, scheme, source, code?, claim? }` (rejected), where `code` and `claim` come only from `diagnoseRejection` (section 4). Do not extend these payloads to include the raw token or any high-cardinality identifier (full JWT, opaque session id) that an aggregator would index and retain.
- **`reason` is a bounded enum, not free text.** Bearer authentication on HTTP and MCP uses `expired`, `infrastructure`, `invalid_token`, `missing_header`, `unsupported_scheme`, `missing_expires_at`, and `insufficient_scope` where applicable (`infrastructure` pairs with a 500 response, never a 401, so the event vocabulary always matches the wire status). API-key authentication retains `missing api key` and `invalid api key`. Session credentials use `missing_session`, `invalid_session` and `cross_site_request` with `scheme: "session"`, and `infrastructure` when `resolve` throws (section 6b). Webhook signatures use `missing signature header`, `invalid signature`, and `signature expired` with `scheme: "signature"`. Never derive `reason` from `err.message` (see section 4).
- **No event carries an exchange.** An event names its exchange by `exchangeId`. The exchange lifecycle events (`route:exchange:started`, `:completed`, `:failed`, `:refused`, `:dropped`, `:deferred`) carry `principal` as a `PrincipalRef` (`principalRef(principal)`: subject, issuer, client id, actor subject), never the `Principal` with its claims and scopes. Do not add a field that holds a live exchange, a body or a header map to an event's details.
- **Bodies and headers ride in `_snapshot`, and only to a subscriber that asked.** The bus withholds the `_snapshot` envelope from every subscription not made with `{ snapshots: true }`, and builds the exchange copy inside it itself: `Authorization`, `Cookie`, `Set-Cookie`, `Proxy-Authorization`, `X-Api-Key` and every header an installed plugin declares in `secretHeaders` are left out before the copy is made, case-insensitively and at every depth of a header's value, through objects, arrays, `Map`s and `Set`s (a door keeps the wire headers it received as a map under one header of its own), so the stripping holds by construction rather than by each emitter remembering it. The names are the one list the logger's default redaction is built from (`shared/credential-headers.ts`). The principal header is reduced to the same `PrincipalRef`, and a value branded a `Secret` is withheld. Memory shared with the live exchange (a `SharedArrayBuffer`, or a view over one) is replaced with `{ unserializable: true }`, and `route:exchange:started` and `route:exchange:deferred` carry no snapshot, the second because its body is the acknowledgment holding the resume token. The body is otherwise copied whole: asking for snapshots is asking for what the exchange carried. The opt-in belongs to the subscription, not to the handler function. An emitter hands the live exchange to `emit(event, details, exchange)` beside the details, never inside them; the exchange lifecycle events go through the `emitExchange*` helpers in `exchange.ts`, which cannot leave it out. A plugin that puts a credential on an exchange under a header of its own declares that header in `secretHeaders`. The same names are left out of the exchange a deferral persists (`serializeExchange`), and the HTTP dispatcher leaves an API key its mount verified off the exchange altogether, since a configured key name is on no list. The application logs at start who holds a snapshot subscription, each plugin by id and everything else as `application`. `event-snapshots.bun.test.ts` is the reference test.
- **Stored payloads have one door.** The telemetry store keeps `_snapshot` payloads only under `captureSnapshots`, and a model's text and reasoning only under its `modelText`. Every read of them over HTTP or MCP (`/exchanges/:id/snapshot`, `/exchanges/:id/snapshot/events`) admits `ops:snapshots:read` alone, with `tierGrants: false`; every other read strips the envelope at every level. The object form of `captureSnapshots` fails closed: an event that names no registered route keeps no payload. The model's text travels beside `ModelCall` and never in it, because the call's fields are plain event details.
- **Rejection log levels.** `auth:rejected` fires for every rejection so observers can count them, but the log level must distinguish routine handshake noise from failures that warrant attention. Log at `debug`: a request with no `Authorization` header (the spec-defined MCP OAuth discovery probe, which fires on essentially every client connect), an unparseable or non-bearer scheme, and an expired token (clients routinely present a stale cached token, then refresh). Reserve `warn` for a presented bearer token that fails validation for any other reason (bad signature, wrong audience or issuer, malformed). This keeps `warn` a usable signal rather than one line per connect. These levels belong to the line the answering mount writes (`refuseBearer` for the MCP and ACP mounts). The shared ingress adds one `debug` line carrying the `{ err }` binding when the verifier error was `jose`'s; it is diagnostic detail for a rejection the event already counts, not a second rejection line, so it stays at `debug` for every reason. Expiry is detected via `isExpiredTokenError` (`packages/routecraft/src/auth/error-classification.ts`), which keys off `jose`'s stable `ERR_JWT_EXPIRED` code.
- **Webhook signature schemes and their defaults.** `http({ signature })` covers five schemes; four take a `header` because their formats fix no name, and `"standard-webhooks"` takes none because [the specification](https://www.standardwebhooks.com/) fixes all three it reads (`webhook-signature`, `webhook-id`, `webhook-timestamp`). `"ed25519"` is the one asymmetric scheme: it holds the provider's public key, so a leaked route configuration forges nothing, and a private key pasted in its place is refused at construction rather than quietly voiding that; the signed payload always carries the provider's timestamp, so replay is bounded by the same freshness window as the other timestamped schemes and there is no body-only mode to leave it unbounded; the signature's shape is checked before any verification and the timestamp before the signature, so a flood of junk or stale deliveries pays no public-key operation; and the key is parsed at construction, so a key that does not parse, is of another type or is a private key fails at the `http({...})` call site rather than as an endless stream of invalid signatures. The `"standard-webhooks"` defaults, and the threat each closes: freshness defaults to 300 seconds, the same window `"stripe-timestamped"` uses, which bounds replay of a captured delivery by age; a delivery carrying several `v1` entries passes when any one matches, so key rotation does not black out the endpoint, and entries of any other version (the specification's asymmetric `v1a` included, which is not implemented) are skipped rather than admitted; candidates that do not match the digest shape are rejected before any HMAC, so a flood of junk signatures cannot make the process hash a full body per entry; and the secret's shape is validated at construction (the `whsec_` prefix stripped, the remainder checked as base64) while the decode itself happens per delivery, so a malformed secret fails at the `http({...})` call site rather than presenting as an endless stream of invalid signatures from the sender. Redeliveries inside the freshness window are the route's to deduplicate, via the specification's `webhook-id`; the gate does not track delivery ids.
- **A signature gate authenticates the sender, and mints nothing.** A passing signature admits the request; it does not attach a `Principal` and is not an `.authenticate()` site. Section 12 still applies to whatever the route does next: a verified delivery identifies the sending system, never the end user named inside the payload.
- **`route:agent:tool:refused` carries identity and an error code, never the refused input.** A call-time guard refusal is countable per agent and per tool, which is what lets an operator see an agent probing the edges of its grant. The refused input is deliberately absent even under snapshot capture: a refused command line is exactly the input least worth trusting, and it can carry a token someone passed as an argument. It is a separate event from `route:agent:tool:denied`, which fires when a policy withholds a tool at selection time so the model never sees it; counting the two together would mix "may not have that tool" with "asked for something its grant does not cover".

---

## 10a. Process code is trusted

Routecraft is a framework, and code that runs in the process is inside the trust zone: a plugin, an adapter or a route callback can read what another one stored, the way one class in an application reads another's field. The framework does not sandbox them from each other and does not claim to.

- **What is enforced is the boundary and the leak.** A value that arrives from outside (a request, a token, a remote server's reply) is verified before it is trusted, and a secret (a signing key, a bearer token, a resume token) never reaches a log line, an event or an error message. `deferral-leaks.bun.test.ts` is the reference test for the second.
- **What is shaped is the API.** A capability that fabricates authority (minting a principal, minting a resume token, resuming with no door, rewriting a parked step's state) is reachable only through a narrow, named call, and a lint rule (`restrict-principal-minting`, `restrict-continuation-minting`) makes each call site a visible act in review. That is review hygiene, never a security boundary: laundering forms stay outside lint coverage.
- **The rest is the developer's choice.** Where a default cannot be both safe and usable for everyone, the framework picks the safe one and documents the switch (section 6a).

## 10b. Statements inside a message

A mail header is a claim, worth as much as the server that wrote it.

- **A verdict comes from a named party.** An `Authentication-Results` counts by the server it names, an ARC chain by its signers. A header that reports its own validity (`cv=pass`) is never a verdict; only its admission of failure is believed.
- **Valid is not honest.** A chain that verifies cryptographically proves who signed it. Whether that signer is believed is the operator's list (`trusted.forwarders`), in `verify: "strict"` as well, checked against the signers the verifier itself reports.
- **A verdict covers what it checked.** DMARC vouches for the `header.from` domain it reports, and for a message with one author.
- **Both modes decide in one place**, `judgeTrust()` in the mail adapter's `analysis.ts`.
- **Header parsing is linear.** Headers have no length limit worth relying on and are parsed on the event loop, so a parser makes one pass and uses no backtracking pattern over the whole value.

---

## Boundaries

- **Source boundary** (`mcp()`, future `http()`): runs `verify` / `validator`; emits `auth:success` or `auth:rejected`; attaches `Principal` to the exchange.
- **Route boundary** (`.authorize()` / `.validate(authorize(...))`): checks principal against role / scope / predicate / expiry; ends the run as `route:exchange:refused` on rejection, unless an `.error()` handler answers it with another ending. A handler or an error-slot hook that answers with a value does not open the gate: the refusal of a route's own `.authorize()`, `.input()` or route-scope `.throttle()` stands, because nothing behind that gate ran. When an `http()` route refuses the principal its door admitted for scope, and no `.error()` handler answers the refusal, the door also emits `auth:rejected` with reason `insufficient_scope`, once per refusal, on every http route and not only the `/ops` mount. A principal set later by `.authenticate()` or a refusal the route's `.error()` answers emits no such event.
- **Userinfo boundary** (`buildEnrichedVerifier`): runs after `verify` succeeds; merges enrichment with protected fields preserved; raises `RC5021` / `RC5022` on failure.
- **HTTP transport boundary** (named ingress plus the MCP mount): serves public RFC 9728 metadata and emits 401 with `resource_metadata` on the protected MCP path. A failed token validation MUST result in `401 invalid_token` (so the client refreshes), not a generic 500. The shared auth middleware verifies once, while the MCP mount classifies the cause for protocol status, event vocabulary, and log level. Server-side failures map to 500 instead, so a backend blip is never reported as an invalid token: framework errors (`RC5021` / `RC5022`) and JWKS or network infrastructure failures map uniformly on HTTP and MCP. The default for an unclassified throw is 401, which keeps custom and built-in `jwt()` validators that reject with a plain `Error` mapping to 401.

Each boundary is the *only* place that handles its class of error (does not re-throw). Crossing a boundary without logging duplicates entries; not logging at the boundary loses the failure entirely.

## 11. Agent -> MCP auth boundary

When an agent calls an MCP tool via `tools(["mcp_<client>:<tool>"])`, the
agent runtime does NOT forward `FnHandlerContext.principal` (or the bearer it
came from) to the MCP server. The MCP server is reached using the credential
registered on `defineProject({ mcp: { clients: { name: { auth } } } })`: a static
token or header, or an OAuth login declared with `connect()`, whose tokens
the `CREDENTIALS` store keeps and refreshes. A `connect()` login belongs to
whoever its `owner` names: the caller (the default), so each person and
each agent holds their own, or the deployment (`owner: 'client'`), obtained
once with `craft connect`. A static credential always belongs to the
deployment.

This is intentional. Two trust boundaries:

- **Principal authenticates the caller into Routecraft.** It identifies the
  user / service that triggered the route or agent. Used by `.authorize()`,
  guards, and downstream `directTool` dispatches that stay inside the
  in-process trust zone.
- **MCP `auth` authenticates the Routecraft -> MCP hop.** It identifies the
  Routecraft instance, or with a per-caller `connect()` the caller's own
  account at that vendor, to the remote MCP server. The MCP server has its
  own authorisation model; the principal selects which stored credential the
  hop uses and is never itself the credential.

Per-caller credentials hold these rules, and a change that weakens one is a
§ 9 change:

- **The inbound token is never forwarded.** The caller signs in at the
  vendor separately; the gateway is the OAuth client and stores what the
  vendor issued to it.
- **No fallback.** A call whose caller holds no credential fails with
  `AI2005`. It is never served on another caller's credential or a shared
  one, and a call with no authentic principal gets no sign-in link.
- **The owner key is the whole identity.** It is built from issuer and
  subject of the principal and of every actor in its chain
  (`callerCredentialOwner`), so a subject from another issuer, or an agent
  acting for a person, never reads the person's own credential unless the
  client's `owner` function says so.
- **A sign-in link is not a capability.** Its ticket is random and lives
  ten minutes, but holding it proves nothing: a sign-in begins only for a
  person the sign-in plugin proved (`MCP_BROWSER_IDENTITY`), and only when
  that person is the holder, by issuer and subject, or the client's
  `mayConnect` admits them. A ticket presented by anyone else is refused
  and stays usable for its owner. The link still stays out of the `AI2005`
  message, logs and events at every door; the one place it is written into
  an error's text is the tool error an agent's model reads, because an
  agent cannot open a browser and must pass the link to its person. The
  `route:agent:tool:error` event carries that same text when its snapshot
  is on.
- **The framework serves no page.** Every screen a person sees, and every
  form a browser posts, belongs to the plugin that provides
  `MCP_BROWSER_IDENTITY`; the connection source it is handed takes the
  proven person on every call and reaches only what that person holds or
  may connect. Without such a plugin a per-caller client is switched off
  rather than served without knowing who is in the browser. The shipped
  stand-in, `fixedBrowserIdentity()`, proves nothing and so binds only in a
  named development or test environment, per § 6a.
- **The vendor's return address is the one unauthenticated path a browser
  is sent to.** It answers `GET` only and always with a redirect to the
  plugin's result screen.
- **A client with no `clientId` registers the gateway at the vendor, at a
  person's sign-in and never before.** A configured `clientId` always wins.
  Otherwise the gateway names its client metadata document where the
  authorization server takes one, and registers dynamically where it does
  not; a server offering neither refuses the sign-in. The document is the
  second unauthenticated path: `GET` only, served only behind an https
  `resource.url`, built from configuration and never from the request, and
  holding only public client metadata: the gateway's name, its callback
  and its grant settings. The registration request
  goes to the endpoint the authorization server's metadata names and
  carries no secret. The gateway refuses that endpoint unless it is https,
  or loopback and named by an authorization server that is itself
  loopback. The SDK makes that https-or-loopback check on the token
  endpoint only, so the gateway makes it on the registration endpoint:
  a vendor's metadata could otherwise aim a person's sign-in at an
  internal http host. The gateway
  registers as a public client: PKCE protects the code, and a secret it
  was issued unasked is kept with the credential, under the credential
  store's own protection, and never logged.
  Every credential names the client its tokens were issued to, so one
  caller's refused client removes at most the stored registration that is
  that same client, and never another caller's grant. A sign-in completes only in the browser that began it: the
  cookie that binds them is `HttpOnly`, `SameSite=Lax`, and `Secure` with
  the `__Host-` prefix on https. A gateway sign-in that lapsed meanwhile
  does not lose the grant; a browser the plugin now names as another
  person does.
- **The connected account is named, and checked only on request.** There is
  no account rule by default, because a vendor account is often unrelated
  to the gateway's login; the account's name is stored with the credential
  so the person sees what they connected. A client's `account` rule, such
  as `sameEmail()`, runs before anything is stored when it is set.
- **A stored version is never issued twice.** A credential store never
  issues a version twice for one owner, also after a delete, so a refresh
  that began before a disconnect cannot overwrite the account connected
  after it. The shipped stores draw every version from one counter for the
  whole store, so they keep nothing about an owner once it is removed.
  `credentialStoreConformance` from `@routecraft/testing` checks the rule.

If an agent needs to thread user-specific data into an MCP tool call (e.g.
"only fetch documents for tenant X"), do it as a regular tool argument: the
agent can read `ctx.principal` in a guard or in its own handler and put a
`tenantId` field into the MCP call's input. The MCP server then enforces
that argument against its own policy. Never repurpose a credential field as
a per-user parameter; never reuse a per-user bearer as an MCP credential.

The one exception is `callerToken()`: the application hands the gateway a
token the vendor issued for the admitted caller, and the gateway sends it on
that caller's own connection only. It is a token issued for the MCP server,
never the bearer that admitted the caller: one whose audience names the
gateway is refused, since forwarding it is token passthrough. A caller who
acts for someone else is refused before the function runs, so an agent is
never handed the token of the person it acts for. The gateway keeps no copy
past the connection, and an error the function throws reaches no log, event
or error with its text.

When a route proxies the tool (`.from(mcp({ proxy }))`), the agent's
`MCP(server:tool)` reference runs through that route, and the dispatch
carries the agent's principal exactly as a `directTool` dispatch does, so
the route's `.authorize()` and steps judge the agent, until a step that
establishes identity (`.authenticate()`) replaces it on purpose. The hop from that
route to the MCP server still authenticates with the client's registered
`auth` alone; the principal stops at the route. While that route is
declared but not live (held back by `.enabled()`), the tool is withheld
from the agent rather than offered raw, per § 6a. An agent reference has
no flag that skips a proxy route: a call that must not pass the route's
policy is a hop on another route (`.to(mcp('server:tool'))`), offered to
the agent as `Direct(<routeId>)`.

A tool definition is input from the remote: its description is text a model
reads, and its annotations are the server's account of itself. A client
that sets `pins` is held to the definitions in `mcp.lock`, and the rules
are:

- The registry judges a listing before it stores it, so no reader of the
  registry sees a withheld tool. A new consumer of remote tools reads the
  registry, never a client's listing directly.
- Every call the platform makes to a configured client passes
  `dispatchMcpCallRaw`, which refuses a tool the pins do not serve
  (`AI2004`). A new call path goes through it. `McpService.stdio` is the
  transport handle dispatch uses; it carries no pin check, and code that
  calls it directly is outside this rule, as is code that opens its own
  connection to the remote.
- Nothing approves a definition at run time. Approval is a commit of the
  lockfile, read once at bind.
- A policy keys on the approved `class`, which is `destructive` for
  anything served without approval, not on `annotations`.
- The definition a caller receives is the definition that was hashed: the
  registry entry is built from `pinnedDefinition`, and a new field of a
  tool is added there or not served. Records keyed by a name the remote
  chose have no prototype (`ownRecord`), so `__proto__` is a key like any
  other.
- Pinning is opt-in per client, a stated exception to §6a: an
  application that calls a server it runs itself has nothing to review,
  and a default that fails every start without a lockfile would be
  switched off rather than used. The unpinned default is made visible
  instead: every tool of an unpinned client is classed
  `destructive`.
- A per-caller client without `pins` lists its tools live, and only on
  the credential of the caller who is listing, never on another's. The
  list is that caller's alone: a vendor can let an account write its own
  tool names and descriptions, so one account's list reaching another
  person's agent is cross-user prompt injection. A caller with no
  credential sees none of the client's tools. Calls are not shared
  either: each runs on the caller's own credential.
- Pinning does not cover what a tool does when called, nor the time
  between two listings. The reference page says so in those words.

The remote MCP server is outside the trust zone, and so is the path to it.
What it sends is data, and it is given nothing the configuration did not
name:

- **The URL is `https`.** Plain `http` is accepted for a loopback host, and
  for another host only with `allowHttp: true` on the client or the call
  (`assertRemoteUrl` in `packages/ai/src/mcp/sdk.ts`). The credential and
  the arguments travel in that request.
- **A redirect is followed only within the configured origin.** That is
  the MCP SDK's default policy (`redirectPolicy: "same-origin"`), which
  `connectMcpHttpClient` never overrides: a redirect elsewhere fails the
  call, so the credential reaches no host the remote chose. A test pins it
  (`packages/ai/test/mcp-outbound.bun.test.ts`).
- **A `401` does not choose where a login credential goes.** The
  `resource_metadata` URL in a challenge is ignored; discovery reads the
  server's own well-known path.
- **The remote's error text stays out of messages, logs and events.** It
  reaches the caller it answers (the MCP caller of the proxying route, the
  model that called the tool) and a route that asks for it with
  `remoteErrorTextOf`.
- **A proxied tool's name is never settled by arrival order.** Two routes
  that would expose one name expose neither.
- **A star route does not speak for tools it has not seen.** A title, a
  description or a hint on one is refused at start.
- **Every call is on record.** `plugin:mcp:remote:requested` and
  `plugin:mcp:remote:settled` are emitted on every path to a remote tool
  from an exchange that has a context, with `policy: "bypassed"` where no
  proxy route judged the call. They carry the caller, when the call has a
  principal, as a `PrincipalRef` (`principalRef`, the one reduction an
  audit record uses) and never arguments, results or error text. A
  hand-built exchange with no context has no bus and leaves no record.

The remote's annotations and descriptions are still its own claims, relayed
as published unless an exact route states its own; a policy keyed on
`readOnlyHint` trusts the server that far.

## 12. Agent identity and delegation

Anchors `packages/routecraft/src/auth/delegate.ts` and the delegation-aware
surface of `authorize()`. Grounded in RFC 8693 (`act` / `may_act`), RFC 9068
(`roles`), and the OAuth actor profile draft (`sub_profile`).

- **`subject` is the party on whose behalf an action is taken; `actor` is the
  party performing it.** `actor` nests (RFC 8693 § 4.1); the outermost entry is
  the current actor and **only the current actor is an access-control input**.
  Prior actors are audit data and MUST NOT be exposed as an authorization
  input. `authorize({ actor })` matches the outermost entry exclusively.
- **Routecraft supports delegation, never impersonation** (RFC 8693 § 1.1).
  A minted principal always retains its subject and always names its actor.
  There is no API that replaces a subject with an agent.
- **Authenticity is a property of the whole chain.** The `WeakSet` brand is
  applied to the root, and `markAuthentic` deep-freezes the `actor` chain and
  the `mayAct` list, because both are policy inputs: a shallow freeze would
  let any holder of the principal rewrite the current actor or widen the
  consent list of an already-authentic identity. Chains are constructed only
  inside `delegate()`; `authenticate()` rejects `actor` and `grantId` (RC5024)
  so re-minting cannot fabricate a delegated identity while skipping the
  `mayAct` check and the scope intersection. `mayAct` is still accepted at
  mint: it describes the subject, like roles.
- **The delegation semantics are user-facing contract.** The scope
  intersection (`intersect(subject, ceiling)`, roles pass through, the
  actor's own scopes are deliberately not a term), the fail-closed strip on
  missing consent with the `{ otherwise: "keep" }` opt-out, actor identity as
  the `(issuer, subject)` pair, and the fail-closed `act` / `may_act` token
  parsing (with `ClaimMappers.actor` / `ClaimMappers.mayAct` for non-standard
  shapes) are documented at
  `apps/routecraft.dev/app/content/docs/reference/operations/delegate/index.mdx`
  and `apps/routecraft.dev/app/content/docs/advanced/securing-capabilities/index.mdx`
  ("Agents acting on behalf of users"). Review notes that stay here:
  - A matcher with no fields set matches any actor; validate config before
    building matchers from it.
  - The `act` parse is depth-capped and rejects beyond the cap rather than
    truncating, since a silently shortened chain misreports the current
    actor.
  - A configurable scope-composition strategy (merging or otherwise varying
    the two-way intersection) was considered and DEFERRED until a real case
    demands it; the intersection is two-way and final.
- **`actor: 'none'` is the `authorize()` default**, per § 6a. A capability is
  not agent-reachable unless it says so. `maxDelegationDepth` defaults to `1`
  and its walk is bounded, so a hand-assembled cyclic chain fails rather than
  hanging the check.
- **Scope checks read the subject's ring unless the route opts in, and then
  one ring out and no further.** `authorize({ effective: true })` satisfies
  `scopes` and `anyScope` from the subject's scopes plus the OUTERMOST
  actor's, which is how an agent exercises its own standing authority on a
  caller's behalf. It stops there deliberately: walking the chain would read
  authority from parties the `actor` matcher never considers, undo the
  intersection `delegate()` applies at every hop, and let authority
  accumulate with delegation depth, which fails open where missing authority
  fails closed. A route raising `maxDelegationDepth` gets deeper delegation
  but no deeper scope reading; that limitation is accepted, and the recorded
  alternative if it ever bites is to let `maxDelegationDepth` bound how far
  `effective` walks. Under the default `actor: 'none'` the flag is a
  documented no-op rather than a build-time error, since no actor is admitted
  for it to read.
- **Widening a check to the actor's ring ADDS to it. The agent bounds what it
  lends, not what the caller can reach.** With `effective: true` the check
  reads the union of the subject's ring and the outermost actor's, so a caller
  passes on their own scopes or on the agent's. The agent is not a cap
  anywhere: `delegate()` deliberately does not intersect delegated scopes with
  the actor's own, and this flag does not either. What an agent's standing
  grant bounds is the ADDITIONAL authority a caller gains by going through it,
  and that is where this moves the control: keeping that grant narrow stops
  being tidiness and becomes the limit on what the agent can lend. It is
  therefore opt-in per route and never a context-wide default, so a scope that
  cannot be lent across principals (one meaning "the holder's own rows", which
  the agent has no rows to resolve against) can keep reading the subject's ring
  alone.
- **`effective` never applies to `roles`.** A role is what the principal IS;
  scopes are what a keyring CARRIES, and only keyrings are inheritable. An
  agent driving a request does not become the subject, so no flag combination
  may make a role check read the actor's roles. The two are checked from
  different rings for the same reason `delegate()` passes roles through
  unchanged and intersects scopes.
- **Agent-ness is structural, never a role.** `subjectProfile` and `actor` are
  set by the framework at trusted boundaries. Roles come from the IdP and are
  a namespace we do not control, so an "is an agent" role would be forgeable
  where the structural field is not. An absent `subjectProfile` is
  unclassified and MUST attract restrictive policy.
- **A channel identifier is not a credential.** An inbound channel assertion
  (a DKIM-passing sender, a signed Slack event) establishes identification
  only. Converting one into an agent's authority requires a consent record;
  `.authenticate()` MUST NOT be used to mint a user principal from a channel
  identifier and hand it straight to an agent.
- **A model's judgement is never an authorization boundary.** One agent
  reviewing another's work is quality control. Enforcement stays in
  `authorize()` and tool guards.
- **Scopes gate the verb; guards gate the object.** A scope string cannot
  express "to whom" or "which record". Parameter-level authorization belongs
  in `ToolGuard`, not in the scope vocabulary.

## 13. Vulnerabilities and the supply chain

What a user deploys is scanned before it can merge, and what the scan cannot fix is decided on, in writing, with a date.

- **The scanned artefact is the shipped artefact.** The `security` CI job builds the project `create-routecraft` scaffolds, with the Dockerfile the scaffolder writes, from the checkout's own packages (`.github/scripts/security-reference-project.ts`). It departs in two ways only: devDependencies are dropped, since the image installs with `--production`, and one line lets the install stage see the packed tarballs. A second profile adds every optional peer of core, `@routecraft/ai` and `@routecraft/os` at the newest version its declared range allows, because an adapter's library is where most CVEs arrive. The docs site's image is scanned the same way, on the pull request and again in the release before it is pushed, where the scan reports and does not block.
- **The gate.** A fixable HIGH or CRITICAL vulnerability, or a secret in an image, fails the job on a pull request and in the merge queue. Security blocks a change, never a release: on a push to `main` and in the release the same scans only report, so a CVE published after the merge is reported in code scanning (the push's SARIF upload and the nightly rescan) instead of stopping a publish halfway. Unfixed findings are reported to code scanning but cannot fail it, since no pull request can fix them. Trivy runs from its official image pinned by digest (`.github/scripts/trivy.sh`), never through a third-party action holding the job's token, and `trivy.sh gate` holds the gate's flags so every workflow applies the same policy. The database is live, so a CVE published today fails a pull request that did not cause it. That is intended: whoever meets it fixes it (usually a lockfile or peer-range bump) or waives it, in that pull request or a separate one merged first. A nightly rescan (`security-rescan.yml`) applies the same gate to the released packages and the live site image and uploads its findings to code scanning, one category per target, where an alert closes itself once a later scan no longer finds it. A finding never fails the run: a scheduled run reports on `main`'s head commit, and a CVE published after the merge must not show `main` as broken. The gate is what forces the fix: a pull request runs it only when package paths change, but the merge queue runs it on every merge, so nothing merges until the finding is fixed or waived. Only a scan that cannot run fails the rescan, because a broken scanner would otherwise go unnoticed.
- **Accepted findings.** An entry in `.trivyignore.yaml` MUST say why the fix cannot land from this repository (a peer range that needs a major the adapter has not adopted, a transitive dependency with no fixed release), MUST name the package it applies to in `purls`, and MUST expire within 30 days. An expired entry fails the gate again, which is the point: the decision is taken afresh, not forgotten. A finding is fixed rather than waived whenever the fix is ours to make.
- **A peer range is part of the fix.** A library ships no lockfile, so a fixed transitive release reaches users on their next install without a Routecraft release. It does not when our declared range excludes the fixed version; widening that range is then a security fix and is released as one.
- **Images.** A Dockerfile this repository ships, to users or to production, uses a pinned `-distroless` Bun runtime, runs as `nonroot`, writes only where it must, and keeps `.env` files out of the build context. The runtime has no shell, so its commands are in exec form.
- **Untrusted payloads reach libraries with dangerous options.** An adapter passes an exchange body to a library only through the fields it declares, and disables the library's file and network access where the library offers the switch. The mail adapter's attachment handling (`path`, `href`, `raw`, and `disableFileAccess` / `disableUrlAccess`) is the reference case.
- **SBOM.** Every run of the `security` job writes a CycloneDX SBOM for the starter image and for the adapter dependency tree (the `sbom` artifact). Released images carry SBOM and build-provenance attestations.
- **Response times.** A fixable CRITICAL reaching users is released within 7 days of the gate, the rescan (its first code scanning alert) or an advisory reporting it, a fixable HIGH within 30. Reporting is private, through `SECURITY.md`, which states these times publicly.
