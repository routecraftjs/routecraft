import type { Authority } from "../../kernel/authority.ts";
import {
  requestValidationFailure,
  resolveAllowedHostnames,
  resolveRequestValidation,
  type ResolvedRequestValidation,
} from "./request-validation.ts";
import { port, type PortLookup } from "../../kernel/port.ts";
import type { Logger } from "../../logger.ts";
import type { EventDetailsMap, EventName } from "../../types.ts";
import { rcError } from "../../error.ts";
import { diagnoseRejection } from "../../auth/error-classification.ts";
import type { HttpServerRuntime } from "../http/server/index.ts";
import type { HttpAuth, HttpMethod } from "../../adapters/http/types.ts";
import type {
  HttpMount,
  HttpMountAuth,
  HttpMountAuthPolicy,
  PathClaim,
  WebIngress,
} from "./types.ts";
import type { ValidatorAuthOptions } from "../../principal.ts";
import {
  createAuthMiddleware,
  issuerOfAuth,
  type AuthHint,
  type AuthResult,
  type HttpAuthMiddleware,
} from "../http/auth.ts";
import { isLiteralPath, tokenisePath } from "../http/path-matcher.ts";
import { RequestTarget } from "../http/request-target.ts";
import {
  buildProtectedResourceMetadata,
  PROTECTED_RESOURCE_METADATA_PATH,
} from "./protected-resource.ts";

/**
 * The application's named servers, by name: where a surface (http, ops,
 * MCP, ACP) mounts. Provided by the servers plugin.
 */
export const WEB_INGRESS = port<ReadonlyMap<string, WebIngress>>(
  "routecraft.web-ingress@1",
);

/**
 * What a mount registry reports through: its logger, and the event bus for
 * `server:request:rejected` and the shared ingress's auth events. A
 * `PluginContext` is one; so is a `CraftContext`.
 */
export interface IngressHost {
  readonly logger: Logger;
  emit<K extends EventName>(event: K, details: EventDetailsMap[K]): void;
  /**
   * Brands the identities a mount verifies, so they are authentic to the
   * same authority the gates check.
   */
  readonly authority: Authority;
}

const ALL_METHODS: readonly HttpMethod[] = [
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
];

function methodsOf(claim: PathClaim): readonly HttpMethod[] {
  return claim.kind === "prefix" ? ALL_METHODS : (claim.methods ?? ALL_METHODS);
}

function methodsOverlap(a: PathClaim, b: PathClaim): boolean {
  const right = new Set(methodsOf(b));
  return methodsOf(a).some((method) => right.has(method));
}

function prefixContains(prefix: string, path: string): boolean {
  if (prefix === "/") return true;
  return path === prefix || path.startsWith(`${prefix}/`);
}

function patternsOverlap(left: string, right: string): boolean {
  const a = tokenisePath(left);
  const b = tokenisePath(right);
  if (a.length !== b.length) return false;
  return a.every((segment, index) => {
    const other = b[index]!;
    return (
      segment.startsWith(":") || other.startsWith(":") || segment === other
    );
  });
}

/**
 * A pattern has a fixed segment count, so it reaches into a prefix claim only
 * when it is at least as deep as the prefix and its leading segments can
 * match the prefix's literals. Comparing on the pattern's static prefix alone
 * would flag `/api/:id` against the disjoint mount `/api/v1/deep`, and a
 * literal root route (static prefix `/`) against every mount.
 */
function patternOverlapsPrefix(pattern: string, prefixPath: string): boolean {
  const patternSegments = tokenisePath(pattern);
  const prefixSegments = tokenisePath(prefixPath);
  if (patternSegments.length < prefixSegments.length) return false;
  return prefixSegments.every((segment, index) => {
    const candidate = patternSegments[index]!;
    return candidate.startsWith(":") || candidate === segment;
  });
}

function claimsOverlap(a: PathClaim, b: PathClaim): boolean {
  if (!methodsOverlap(a, b)) return false;
  if (a.kind === "exact" && b.kind === "exact") return a.path === b.path;
  if (a.kind === "exact" && b.kind === "pattern") {
    return b.matcher.match(a.path) !== null;
  }
  if (a.kind === "pattern" && b.kind === "exact") {
    return a.matcher.match(b.path) !== null;
  }
  if (a.kind === "exact" && b.kind === "prefix") {
    if (b.path === "/") return false;
    return prefixContains(b.path, a.path);
  }
  if (a.kind === "prefix" && b.kind === "exact") {
    if (a.path === "/") return false;
    return prefixContains(a.path, b.path);
  }
  if (a.kind === "prefix" && b.kind === "prefix") {
    if (a.path === "/" || b.path === "/") return false;
    return prefixContains(a.path, b.path) || prefixContains(b.path, a.path);
  }
  if (a.kind === "pattern" && b.kind === "prefix") {
    if (b.path === "/") return false;
    return patternOverlapsPrefix(a.matcher.pattern, b.path);
  }
  if (a.kind === "prefix" && b.kind === "pattern") {
    return claimsOverlap(b, a);
  }
  if (a.kind === "pattern" && b.kind === "pattern") {
    return patternsOverlap(a.matcher.pattern, b.matcher.pattern);
  }
  return false;
}

function describeClaim(claim: PathClaim): string {
  const methods = methodsOf(claim).join(",");
  if (claim.kind === "pattern") return `${methods} ${claim.matcher.pattern}`;
  return `${methods} ${claim.path}${claim.kind === "prefix" ? "/*" : ""}`;
}

/**
 * Dispatch tiers: an exact claim always beats a pattern, a pattern always
 * beats a prefix, and the `/` fallback (length 1) loses to every other
 * prefix. Within a tier, the longer static path wins.
 */
function scoreClaim(
  claim: PathClaim,
  path: string,
  segments: readonly string[],
): number | undefined {
  if (claim.kind === "exact") {
    return claim.path === path ? 1_000_000 + path.length : undefined;
  }
  if (claim.kind === "pattern") {
    const params =
      claim.matcher.matchSegments !== undefined
        ? claim.matcher.matchSegments(segments)
        : claim.matcher.match(path);
    return params ? 500_000 + claim.staticPrefix.length : undefined;
  }
  return prefixContains(claim.path, path) ? claim.path.length : undefined;
}

/** Streaming responses one listener carries before it refuses more. */
const DEFAULT_MAX_STREAMING_REQUESTS = 500;

/**
 * The caller's address for one request: the socket peer, or with `hops`
 * trusted proxies in front, the `hops`-th `X-Forwarded-For` entry from the
 * right. Every entry from there rightwards was written by a trusted proxy;
 * anything further left came from the client.
 */
function peerAddressFor(
  request: Request,
  runtime: HttpServerRuntime | undefined,
  hops: number,
): string | undefined {
  const socket = runtime?.peerAddress(request);
  if (hops === 0) return socket;
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded === null) return socket;
  const entries = forwarded
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  if (entries.length === 0) return socket;
  return entries[Math.max(0, entries.length - hops)];
}

interface ClaimHit {
  readonly mount: HttpMount;
  readonly claim: PathClaim;
}

/**
 * Whether `claim` names `path` itself, so that nothing else can outrank it
 * there: validation refuses a second claim to the same path and method.
 */
function isLiteralClaim(claim: PathClaim, path: string): boolean {
  if (claim.kind === "exact") return true;
  return claim.kind === "pattern" && isLiteralPath(claim.matcher, path);
}

export class HttpMountRegistry implements WebIngress {
  readonly serverName: string;
  readonly publicOrigin: string | undefined;
  boundAddress: { readonly host: string; readonly port: number } | undefined;
  private readonly mounts = new Map<string, HttpMount>();
  private readonly requestPolicies = new Map<
    string,
    ResolvedRequestValidation
  >();
  private readonly allowedHostnames: ReadonlySet<string>;
  private readonly serverAuth: ValidatorAuthOptions | undefined;
  private readonly host: IngressHost;
  private readonly authByMount = new Map<
    string,
    HttpAuthMiddleware | undefined
  >();
  private readonly authPolicyByMount = new Map<
    string,
    HttpMountAuthPolicy | undefined
  >();
  private readonly authFactsByMount = new Map<string, HttpMountAuth>();
  private evaluatedClaims: ReadonlyArray<{
    mount: HttpMount;
    claims: readonly PathClaim[];
  }> = [];
  private validated = false;
  /**
   * The claim that answers a method and a literal path, kept once found. Only
   * exact claims and patterns without parameters go in, so it never holds
   * more than was claimed.
   */
  private readonly literalClaims = new Map<string, ClaimHit>();

  private warnedPublicOrigin = false;

  /** Streaming responses currently open on this listener. */
  private streaming = 0;
  private readonly maxStreamingRequests: number;
  private readonly trustedProxies: number;

  constructor(
    serverName: string,
    host: IngressHost,
    serverAuth?: ValidatorAuthOptions,
    maxStreamingRequests = DEFAULT_MAX_STREAMING_REQUESTS,
    allowedHostnames?: readonly string[],
    trustedProxies = 0,
    publicOrigin?: string,
  ) {
    this.trustedProxies = trustedProxies;
    this.publicOrigin = publicOrigin;
    this.allowedHostnames = resolveAllowedHostnames([
      ...(allowedHostnames ?? []),
      ...(publicOrigin !== undefined ? [new URL(publicOrigin).hostname] : []),
    ]);
    this.serverName = serverName;
    this.host = host;
    this.serverAuth = serverAuth;
    this.maxStreamingRequests = maxStreamingRequests;
  }

  /**
   * Take a streaming slot, or refuse when the listener is full.
   *
   * The release is idempotent: a response can end more than one way (drained,
   * cancelled, failed) and the paths that report it are deliberately not
   * exclusive, so double-releasing must not hand the listener free budget.
   */
  private takeStreamingSlot(
    request: Request,
    runtime: HttpServerRuntime | undefined,
  ): (() => void) | undefined {
    if (this.streaming >= this.maxStreamingRequests) return undefined;
    this.streaming++;
    runtime?.exemptFromIdleTimeout(request);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.streaming--;
    };
  }

  resolveMountAuth(auth: HttpMount["auth"]): HttpMountAuth {
    const own = auth !== undefined && auth !== false;
    const optedOut = auth === false;
    // `false` keeps the inherited validator: it removes the wall, not the
    // ability of a route's .authorize() to pull identity through it.
    const configured = own || this.serverAuth !== undefined;
    return { configured, own, optedOut, walled: configured && !optedOut };
  }

  mountHttp(mount: HttpMount): () => void {
    // Claims are evaluated once at start() validation; a mount arriving after
    // that would silently never dispatch, so refuse it loudly instead.
    // (see hasMount below for why registration order does not matter to it)
    if (this.validated) {
      throw rcError("RC5003", undefined, {
        message: `servers.${this.serverName}: mount "${mount.id}" registered after the server validated its mounts. Register mounts during plugin bind(c), before context start().`,
      });
    }
    if (this.mounts.has(mount.id)) {
      throw rcError("RC5003", undefined, {
        message: `servers.${this.serverName}: duplicate mount id "${mount.id}"`,
      });
    }
    if (mount.requestValidation !== undefined) {
      this.requestPolicies.set(
        mount.id,
        resolveRequestValidation(mount.requestValidation),
      );
    }
    this.mounts.set(mount.id, mount);
    this.authFactsByMount.set(mount.id, this.resolveMountAuth(mount.auth));
    return () => {
      if (this.mounts.get(mount.id) !== mount) return;
      this.mounts.delete(mount.id);
      this.requestPolicies.delete(mount.id);
      // Prune every derived structure, not only the source map: dispatch
      // routes off the evaluated snapshot, so an unmount that left it in
      // place would keep serving a surface that believes it is gone.
      this.evaluatedClaims = this.evaluatedClaims.filter(
        (entry) => entry.mount !== mount,
      );
      this.literalClaims.clear();
      this.authByMount.delete(mount.id);
      this.authPolicyByMount.delete(mount.id);
      this.authFactsByMount.delete(mount.id);
    };
  }

  setBoundAddress(host: string, port: number): void {
    this.boundAddress = { host, port };
  }

  /** Mount ids registered on this server, in registration order. */
  mountIds(): readonly string[] {
    return [...this.mounts.keys()];
  }

  validate(): void {
    const evaluated = [...this.mounts.values()].map((mount) => ({
      mount,
      claims: [...mount.claims()],
    }));
    this.evaluatedClaims = evaluated;
    this.validated = true;
    this.authByMount.clear();
    this.authPolicyByMount.clear();
    for (const { mount } of evaluated) {
      const facts = this.authFactsByMount.get(mount.id)!;
      // Walled, inheriting, and enforcing: an opted-out mount and a surface
      // that never walls (ops) both resolve the server validator without it
      // gating anything, so announcing inheritance for them would misstate
      // the exposure.
      const inherited =
        facts.walled && !facts.own && mount.enforcesWall !== false;
      const auth = this.effectiveAuthOf(mount);
      this.authByMount.set(
        mount.id,
        createAuthMiddleware(auth, this.host.authority, this.host.logger),
      );
      const issuer = issuerOfAuth(auth);
      this.authPolicyByMount.set(
        mount.id,
        issuer !== undefined ? { issuer } : undefined,
      );
      if (inherited) {
        this.host.logger.info(
          { server: this.serverName, mount: mount.id },
          "Server mount inherited authentication",
        );
      }
    }
    // The `/` fallback is exempt from prefix-overlap (it is the designated
    // loser), so two mounts both claiming it would pass the pairwise check
    // and shadow each other by iteration order. Refuse that explicitly.
    const fallbackOwners = evaluated
      .filter(({ claims }) =>
        claims.some((claim) => claim.kind === "prefix" && claim.path === "/"),
      )
      .map(({ mount }) => mount.id);
    if (fallbackOwners.length > 1) {
      throw rcError("RC5003", undefined, {
        message: `servers.${this.serverName}: mounts ${fallbackOwners.map((id) => `"${id}"`).join(", ")} all claim the "/" catch-all. At most one mount per server may own the fallback.`,
      });
    }
    for (let i = 0; i < evaluated.length; i++) {
      for (let j = i + 1; j < evaluated.length; j++) {
        const left = evaluated[i]!;
        const right = evaluated[j]!;
        for (const a of left.claims) {
          for (const b of right.claims) {
            if (!claimsOverlap(a, b)) continue;
            throw rcError("RC5003", undefined, {
              message: `servers.${this.serverName}: mount "${left.mount.id}" claim ${describeClaim(a)} conflicts with mount "${right.mount.id}" claim ${describeClaim(b)}`,
            });
          }
        }
      }
    }
  }

  /**
   * Whether a mount with this id is registered here.
   *
   * Answered from the registration map rather than the evaluated snapshot, so
   * a `claims()` thunk can consult it: thunks run once every mount has
   * registered, which makes the answer independent of plugin order.
   */
  hasMount(id: string): boolean {
    return this.mounts.has(id);
  }

  /**
   * The auth a mount effectively verifies with: its own when it declares
   * one, else the server's. `false` and unset both resolve the inherited
   * validator, per the mount option contract. The single derivation both
   * `validate()` (the enforced policy) and the metadata serving (the
   * advertised policy) read, so the two cannot drift.
   */
  private effectiveAuthOf(mount: HttpMount | undefined): HttpAuth | undefined {
    return mount === undefined
      ? this.serverAuth
      : this.effectiveAuth(mount.auth);
  }

  effectiveAuth(auth: HttpMount["auth"]): HttpAuth | undefined {
    return auth === false || auth === undefined ? this.serverAuth : auth;
  }

  /**
   * The mount that owns a resource path, ignoring methods.
   *
   * Method-blind on purpose: the metadata document describes a resource,
   * and a path served only for POST (a dispatch endpoint) still has
   * exactly one owning mount whose auth the document must state.
   */
  private resolveOwningMount(path: string): HttpMount | undefined {
    const segments = tokenisePath(path);
    let best: { mount: HttpMount; score: number } | undefined;
    for (const { mount, claims } of this.evaluatedClaims) {
      for (const claim of claims) {
        const score = scoreClaim(claim, path, segments);
        if (score === undefined) continue;
        if (best === undefined || score > best.score) {
          best = { mount, score };
        }
      }
    }
    return best?.mount;
  }

  /**
   * Serve the RFC 9728 document for a metadata path no mount claims.
   *
   * The suffix mirrors the resource path per RFC 9728 section 3.1, so the
   * document for `/ops/routes` is looked up by resolving which mount owns
   * `/ops/routes` and reading its effective auth: issuer from the same
   * resolved policy the mount enforces with, scopes from what the mount
   * declared. A suffixed path no mount owns gets no document at all: a 200
   * would assert a protected-resource identity for a resource the server
   * does not serve, and a spec-following client would then request a token
   * for it. Only the root document (the server itself) is served without
   * an owning mount, from the server-level validator, and a server with no
   * auth still answers it with the honest minimum: the resource identity
   * and nothing more.
   *
   * Identical for every credential state and served before any
   * verification, so a caller with a stale or malformed token can still
   * learn where to re-authenticate. `no-cache` because the body derives
   * from live configuration and, without a declared `publicOrigin`, from
   * the caller's own Host: an hour-stale
   * copy misdirects the one caller who reads it to find the current way
   * in, and a shared cache with a normalised key could hand one host's
   * identity to another. No CORS headers: this fallback serves surfaces
   * that never declared a browser policy, and the craft CLI (no Origin
   * header) is unaffected. The MCP mount keeps serving its own document
   * under its own CORS policy.
   */
  private serveResourceMetadata(
    request: Request,
    path: string,
    method: HttpMethod,
  ): Response | undefined {
    const isMetadataPath =
      path === PROTECTED_RESOURCE_METADATA_PATH ||
      path.startsWith(`${PROTECTED_RESOURCE_METADATA_PATH}/`);
    if (!isMetadataPath) return undefined;
    if (method !== "GET" && method !== "HEAD") return undefined;

    const suffix = path.slice(PROTECTED_RESOURCE_METADATA_PATH.length);
    const resourcePath = suffix === "" ? "/" : suffix;
    const mount = this.resolveOwningMount(resourcePath);
    if (mount === undefined && suffix !== "") return undefined;
    if (mount !== undefined) {
      const refusal = this.validateRequest(request, mount);
      if (refusal) return refusal;
    }
    const issuer =
      mount !== undefined
        ? this.authPolicyByMount.get(mount.id)?.issuer
        : issuerOfAuth(this.serverAuth);
    this.warnUndeclaredOrigin(request);
    const body = JSON.stringify(
      buildProtectedResourceMetadata({
        resource: `${this.originOf(request)}${suffix}`,
        ...(issuer !== undefined ? { issuer } : {}),
        ...(mount?.resourceMetadata?.scopesSupported !== undefined
          ? { scopesSupported: mount.resourceMetadata.scopesSupported }
          : {}),
      }),
    );
    return new Response(method === "HEAD" ? null : body, {
      status: 200,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-cache",
      },
    });
  }

  /** The origin clients reach this server at, as far as the server can tell. */
  private originOf(request: Request): string {
    return this.publicOrigin ?? new URL(request.url).origin;
  }

  /**
   * Say once that a document just named an address the client did not use. The
   * forwarded scheme decides only whether to log, never what is answered: any
   * client can send it.
   */
  private warnUndeclaredOrigin(request: Request): void {
    if (
      this.warnedPublicOrigin ||
      this.publicOrigin !== undefined ||
      new URL(request.url).protocol !== "http:" ||
      request.headers.get("x-forwarded-proto") !== "https"
    ) {
      return;
    }
    this.warnedPublicOrigin = true;
    this.host.logger.warn(
      { server: this.serverName },
      "A proxy serves https, but OAuth clients are told http addresses. Set publicOrigin on this server to the origin clients use.",
    );
  }

  /** Reject before preflight, auth, SDK work or stream allocation. */
  private validateRequest(
    request: Request,
    mount: HttpMount,
  ): Response | undefined {
    const policy = this.requestPolicies.get(mount.id);
    if (policy === undefined) return undefined;
    const reason = requestValidationFailure(
      request,
      this.boundAddress?.host,
      this.allowedHostnames,
      policy,
    );
    if (reason === undefined) return undefined;
    const detail = { server: this.serverName, mount: mount.id, reason };
    this.host.logger.debug(detail, "Protocol ingress request refused");
    this.host.emit("server:request:rejected", detail);
    return Response.json(
      { error: "forbidden" },
      {
        status: 403,
        headers: { "cache-control": "no-store" },
      },
    );
  }

  /** The best claim to a request's method and path. */
  private claimFor(
    method: HttpMethod,
    target: RequestTarget,
  ): ClaimHit | undefined {
    const { pathname, segments } = target;
    let best: (ClaimHit & { score: number }) | undefined;
    for (const { mount, claims } of this.evaluatedClaims) {
      for (const claim of claims) {
        if (!methodsOf(claim).includes(method)) continue;
        const score = scoreClaim(claim, pathname, segments);
        if (score === undefined) continue;
        if (best === undefined || score > best.score) {
          best = { mount, claim, score };
        }
      }
    }
    return best;
  }

  async dispatch(
    request: Request,
    runtime?: HttpServerRuntime,
  ): Promise<Response> {
    const target = new RequestTarget(request.url);
    const path = target.pathname;
    const method = request.method.toUpperCase() as HttpMethod;
    const key = `${method} ${path}`;
    let best = this.literalClaims.get(key);
    if (best === undefined) {
      best = this.claimFor(method, target);
      if (best !== undefined && isLiteralClaim(best.claim, path)) {
        this.literalClaims.set(key, best);
      }
    }
    // RFC 9728 discovery: the ingress owns the well-known namespace unless
    // a mount claims the specific path (exact or pattern), the way the MCP
    // mount claims and serves its own suffixed document under its own CORS
    // policy and resource identity. A prefix claim (notably the "/"
    // catch-all of a default http mount) does not take a metadata path: it
    // would only 404 a document the ingress can answer truthfully.
    if (best === undefined || best.claim.kind === "prefix") {
      const metadata = this.serveResourceMetadata(request, path, method);
      if (metadata) return metadata;
    }
    if (!best) {
      return Response.json({ error: "not found", path }, { status: 404 });
    }
    const mount = best.mount;
    const refusal = this.validateRequest(request, mount);
    if (refusal) return refusal;
    if (mount.longLived) runtime?.exemptFromIdleTimeout(request);
    const authMiddleware = this.authByMount.get(mount.id);
    // Joined as strings: resolving a path such as `//host` against the origin
    // would let the caller replace it.
    const resourceUrlOf = (): string =>
      `${this.publicOrigin ?? target.parsed.origin}${path}`;

    // Verification is pulled by the mount, never pushed by the ingress: a
    // public path (discovery, health, a route with auth: "skip") must not
    // pay validator work or pollute the auth event stream just because the
    // listener is shared. Memoized so the mount and its inner dispatcher
    // resolve the same request at most once, with the events emitted at
    // that single resolution. First call's hint wins; see
    // HttpMountContext.authenticate.
    let resolved: Promise<AuthResult | undefined> | undefined;
    let firstDocument: boolean | undefined;
    const authenticate = (hint?: AuthHint): Promise<AuthResult | undefined> => {
      const document = hint?.document === true;
      if (resolved !== undefined && document !== firstDocument) {
        this.host.logger.warn(
          { source: mount.id, document, firstDocument },
          "authenticate() called again with a different hint; the first answer stands",
        );
      }
      firstDocument ??= document;
      resolved ??= (async () => {
        if (!authMiddleware) return undefined;
        const auth = await authMiddleware(request, hint, {
          resourceUrl: resourceUrlOf(),
        });
        const route = hint?.routeId !== undefined && { routeId: hint.routeId };
        if (auth.kind === "admit") {
          if (hint?.probe !== true) {
            this.host.emit("auth:success", {
              ...route,
              subject: auth.principal.subject,
              scheme: auth.principal.scheme,
              source: mount.id,
            });
          }
        } else if (auth.kind === "reject") {
          const { fields, err } = diagnoseRejection(auth.cause);
          const detail = {
            ...route,
            reason: auth.reason,
            scheme: auth.scheme,
            source: mount.id,
            ...fields,
          };
          if (err !== undefined) {
            this.host.logger.debug(
              { ...detail, err },
              "Auth rejected: the verifier refused the credential",
            );
          }
          this.host.emit("auth:rejected", detail);
        }
        return auth;
      })();
      return resolved;
    };

    return mount.handler(request, {
      serverName: this.serverName,
      target,
      get resourceUrl() {
        return resourceUrlOf();
      },
      authenticate,
      claimStreamingSlot: () => this.takeStreamingSlot(request, runtime),
      peerAddress: peerAddressFor(request, runtime, this.trustedProxies),
      authPolicy: this.authPolicyByMount.get(mount.id),
      auth:
        this.authFactsByMount.get(mount.id) ??
        this.resolveMountAuth(mount.auth),
    });
  }
}

/**
 * One named server, or a refusal that lists the servers that exist.
 *
 * @param from - The {@link WEB_INGRESS} value, or anything that can look the
 *   port up (a plugin context that declared it, or a `CraftContext`)
 * @param serverName - The server to mount on
 * @throws RC5003 when no server by that name is defined
 */
export function requireWebIngress(
  from: ReadonlyMap<string, WebIngress> | PortLookup | undefined,
  serverName = "default",
): WebIngress {
  const ingresses =
    from !== undefined && "lookup" in from ? from.lookup(WEB_INGRESS) : from;
  const ingress = ingresses?.get(serverName);
  if (ingress) return ingress;
  const names = ingresses ? [...ingresses.keys()] : [];
  throw rcError("RC5003", undefined, {
    message: `Server "${serverName}" is not defined. Defined servers: ${names.length > 0 ? names.join(", ") : "none"}. Configure defineProject({ servers: { ${serverName}: { port: 8080 } } }).`,
  });
}
