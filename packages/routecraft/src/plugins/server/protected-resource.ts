/**
 * RFC 9728 OAuth 2.0 Protected Resource Metadata, shared by every http
 * surface.
 *
 * The document is how a refused caller learns who issues acceptable
 * credentials: a 401 challenge carries a `resource_metadata` URL, the
 * caller fetches it, and `authorization_servers` plus `scopes_supported`
 * name the way in. Core owns the builder and the serving fallback (see
 * `HttpMountRegistry.dispatch`); the MCP transport consumes the same
 * builder for the document it serves on its own claimed path.
 *
 * Everything here is sourced from configuration the operator already
 * wrote: issuer from `jwt()` / `jwks()`, scopes from what a mount
 * declares. A validator with no issuer produces an honest minimal
 * document rather than an invented one.
 */

/** Root path of the RFC 9728 protected-resource metadata document. */
export const PROTECTED_RESOURCE_METADATA_PATH =
  "/.well-known/oauth-protected-resource";

/**
 * RFC 9728 OAuth 2.0 Protected Resource Metadata payload returned by
 * `GET /.well-known/oauth-protected-resource` (and its path-suffixed
 * variants). Optional fields are omitted from the JSON when unset.
 */
export interface ProtectedResourceMetadata {
  resource: string;
  resource_name?: string;
  authorization_servers?: string[];
  bearer_methods_supported: ["header"];
  scopes_supported?: string[];
  resource_documentation?: string;
}

/** What a metadata document is built from; every field beyond `resource` is optional. */
export interface ProtectedResourceMetadataInput {
  /** Absolute URL identifying the protected resource. */
  resource: string;
  /** Human-readable name (RFC 9728 `resource_name`). */
  resourceName?: string;
  /** Issuer(s) of acceptable tokens, from the effective validator. */
  issuer?: string | string[];
  /** Scopes this resource understands, from resolved configuration. */
  scopesSupported?: readonly string[];
  /** Documentation URL (RFC 9728 `resource_documentation`). */
  documentationUrl?: string;
}

/**
 * Build the RFC 9728 protected-resource metadata document.
 *
 * `resource` is a required input rather than a default the caller patches
 * afterwards: the resolved identity depends on the bound address, and a
 * builder that returned a knowingly wrong placeholder would let any future
 * call site silently advertise it.
 *
 * `authorization_servers` is populated from the effective validator's
 * `issuer`. When the verifier exposes no issuer, the field is omitted
 * (RFC 9728 allows that): bearer is accepted and no AS is discoverable,
 * which is the truth of a bare `{ validator }`.
 */
export function buildProtectedResourceMetadata(
  input: ProtectedResourceMetadataInput,
): ProtectedResourceMetadata {
  const metadata: ProtectedResourceMetadata = {
    resource: input.resource,
    bearer_methods_supported: ["header"],
  };
  if (input.resourceName !== undefined) {
    metadata.resource_name = input.resourceName;
  }
  if (input.issuer !== undefined) {
    metadata.authorization_servers = Array.isArray(input.issuer)
      ? [...input.issuer]
      : [input.issuer];
  }
  if (input.scopesSupported !== undefined && input.scopesSupported.length > 0) {
    metadata.scopes_supported = [...input.scopesSupported];
  }
  if (input.documentationUrl !== undefined) {
    metadata.resource_documentation = input.documentationUrl;
  }
  return metadata;
}

/**
 * Where clients reach the resource one request addressed.
 *
 * An object rather than a bare string, so a refusal helper cannot be handed
 * `request.url`: behind a proxy that terminates TLS or rewrites Host, that is
 * not an address the client can use. {@link HttpMountContext} is one.
 */
export interface ResourceSite {
  /**
   * The server's declared `publicOrigin`, or the request's own origin when
   * none is declared, plus the request path. Never a query, which can hold an
   * API key, and never a fragment.
   */
  readonly resourceUrl: string;
}

/**
 * The RFC 9728 metadata URL a challenge for this resource should hint at.
 *
 * Path insertion per RFC 9728 section 3.1: the well-known prefix goes
 * between the origin and the resource path, so `/ops/routes` hints at
 * `/.well-known/oauth-protected-resource/ops/routes`.
 */
export function resourceMetadataUrlFor(site: ResourceSite): string {
  const url = new URL(site.resourceUrl);
  const suffix = url.pathname === "/" ? "" : url.pathname;
  return `${url.origin}${PROTECTED_RESOURCE_METADATA_PATH}${suffix}`;
}

/**
 * Build the RFC 6750 bearer challenge every routecraft-owned surface emits
 * on a refusal.
 *
 * One builder rather than one string per call site, because the challenge
 * is a single wire contract with a single consumer-side parser (the CLI's
 * refusal enrichment): a parameter added in one copy and not another would
 * still parse and silently say less. `realm` leads and `resource_metadata`
 * trails, matching what the MCP mount already emits, so parsers keyed on
 * either order hold.
 *
 * `resourceUrl` is required, not optional: every bearer refusal hints
 * (`.standards/security.md` section 6), and an optional parameter would let
 * the next refusal path compile while quietly dropping the hint.
 */
export function bearerChallenge(
  options: ResourceSite & { readonly params?: Record<string, string> },
): string {
  const attributes = [
    `realm="routecraft"`,
    ...Object.entries(options.params ?? {}).map(
      ([key, value]) => `${key}="${value}"`,
    ),
    `resource_metadata="${resourceMetadataUrlFor(options)}"`,
  ];
  return `Bearer ${attributes.join(", ")}`;
}
