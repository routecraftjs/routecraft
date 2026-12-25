import type { McpCallerTokenAuth } from "./caller-token.ts";
import type { McpConnectAuth } from "./connect.ts";
import type {
  AuthorizeOptions,
  Duration,
  EnablementDeclaration,
} from "@routecraft/routecraft";
import type { Exchange, RouteOrigin, Tag } from "@routecraft/routecraft";
import type {
  Principal,
  TraceContextMode,
  ValidatorAuthOptions,
} from "@routecraft/routecraft";
import { TOOL_NAME_PATTERN } from "../tool-name.ts";
import type { McpCorsOptions } from "./cors.ts";
import type { UserinfoOption } from "./userinfo.ts";

/**
 * Characters allowed in an MCP tool name. Enforced on route ids by the
 * `mcp()` source and on exposed proxied-tool names by the proxy
 * resolver.
 *
 * An alias for the package-wide {@link TOOL_NAME_PATTERN}: the MCP
 * surface and the agent surface answer to the same provider constraint,
 * so they share one definition rather than restating it. Kept under the
 * MCP name because it is part of this module's published surface.
 */
export const MCP_TOOL_NAME_PATTERN = TOOL_NAME_PATTERN;

/**
 * The tool-calling surface of a managed stdio client, as stored under
 * the MCP service's `stdio` map. `callTool` returns extracted content;
 * `callToolRaw` returns the raw MCP result for verbatim passthrough.
 */
export interface McpStdioToolCaller {
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
  callToolRaw(
    name: string,
    args: Record<string, unknown>,
    meta?: Record<string, string>,
  ): Promise<McpRawToolResult>;
  /**
   * Read a resource, such as the view a tool lists. A caller without it
   * still lists its tools' views, and a read of one answers the generic
   * view failure.
   */
  readResource?(uri: string): Promise<McpRemoteResource>;
}

/**
 * @deprecated Use `RouteSchemas` from `@routecraft/routecraft`. Kept as an
 * alias so existing imports do not break during migration.
 */
export type McpInput = import("@routecraft/routecraft").RouteSchemas;

/**
 * @deprecated Use `RouteSchemas` from `@routecraft/routecraft`. Kept as an
 * alias so existing imports do not break during migration.
 */
export type McpOutput = import("@routecraft/routecraft").RouteSchemas;

/**
 * What `tools/call` hands a local tool: the request body and the
 * tool/request/auth headers the MCP server set. An exchange is one.
 */
export type McpToolRequest = Pick<Exchange, "body" | "headers">;

/**
 * Entry in the MCP service's `local` registry. One per `.from(mcp(endpoint, options))`
 * route. Holds the discovery metadata needed for `tools/list` and the invocation
 * handler used by `tools/call`.
 */
export interface McpLocalToolEntry {
  /** Tool name, the route id unless the route was served under another name. Used as `tool.name` in MCP `tools/list`. */
  endpoint: string;
  /**
   * The route behind the tool when its name is not the route id (a core
   * route served through `TOOL_SOURCE`). A refusal is classified against the
   * route that raised it, so this is the id a call is matched to.
   */
  routeId?: string;
  /** Human-readable display title forwarded to `tools/list` when provided. */
  title?: string;
  /** Human-readable description of the tool (required for MCP discoverability). */
  description: string;
  /** Input schemas (request body, request headers). */
  input?: import("@routecraft/routecraft").RouteSchemas;
  /** Output schemas (response body, response headers); forwarded to `tools/list`. */
  output?: import("@routecraft/routecraft").RouteSchemas;
  /**
   * The route behind this tool can defer at a durable deferral: it carries
   * a static `.defer()` site, or a defer-capable step (an agent whose
   * tool may raise one). Recorded at registration so the advertised output
   * arms include the framework's `Deferred` acknowledgment: a run that
   * defers answers with it instead of the declared output, and a schema that
   * omitted the arm would be one the server provably violates. Deliberately
   * an over-approximation ("may defer"), which is the honest direction:
   * a client must be able to handle the acknowledgment even if a given
   * deployment never produces one.
   */
  deferrable?: boolean;
  /** MCP tool annotations (read-only hints, destructive hints, etc.). */
  annotations?: McpToolAnnotations;
  /** Icons forwarded to `tools/list` per the MCP spec. */
  icons?: McpIcon[];
  /** MCP Apps view the host renders the tool's result in. */
  ui?: McpUiOptions;
  /**
   * Who the tool is for, listed as `_meta.ui.visibility`. A proxied tool
   * carries its remote's values as given, so any string can occur.
   */
  visibility?: readonly string[];
  /**
   * The route's `.authorize()` options, one per call, read when the server
   * lists tools: a caller is shown the tool only when every one admits it.
   * The route's own gate still runs on every call.
   */
  authorize?: readonly AuthorizeOptions[];
  /**
   * Who registered the route behind this tool. A plugin's route yields its
   * name to a proxied tool instead of the proxied tool being dropped.
   */
  registeredBy?: RouteOrigin;
  /**
   * Invocation handler. Receives the request body and the tool/request/auth
   * headers the MCP server set, runs the route on its own exchange, and
   * returns that exchange once the route has processed it.
   */
  handler: (request: McpToolRequest) => Promise<Exchange>;
}

/**
 * A route that proxies a registered client's tools, as the `mcp({ proxy })`
 * source registers it with the MCP service. The server turns it into one
 * advertised tool per remote tool it covers, following the client's live
 * tool list; the registration itself is static.
 */
export interface McpProxyRegistration {
  /** The registered client whose tools this route proxies. */
  serverId: string;
  /** The one remote tool an exact registration names, or `"*"` for every tool. */
  tool: string;
  /** What an exposed name starts with; `""` for the bare remote name. */
  prefix: string;
  /** Exposed name override, exact registrations only. */
  name?: string;
  /** Remote tools a star registration leaves out, star registrations only. */
  exclude?: readonly string[] | McpProxyExclude;
  /** The route behind the registration, for the log and the ops listing. */
  routeId: string;
  /** The route's `.description()`, replacing the remote's when set. */
  description?: string;
  /** The route's `.title()`, replacing the remote's when set. */
  title?: string;
  /** Annotation overrides merged over the remote's, per key. */
  annotations?: McpToolAnnotations;
  /** Icons for every exposed tool, replacing the remote's when set. */
  icons?: McpIcon[];
  /** The route can park, so every exposed tool advertises the `Deferred` arm. */
  deferrable?: boolean;
  /** An exact route's `.input()`, advertised and enforced in place of the remote's. */
  input?: import("@routecraft/routecraft").RouteSchemas;
  /** An exact route's `.output()`, advertised and enforced in place of the remote's. */
  output?: import("@routecraft/routecraft").RouteSchemas;
  /** A star route's per-tool schema derivation; see {@link McpServerOptions.schemas}. */
  schemas?: McpProxySchemas;
  /** An exact route's view, served in place of the remote's. */
  ui?: McpUiOptions;
  /** Who an exact route says its tool is for, in place of the remote's word. */
  visibility?: readonly McpToolVisibility[];
  /**
   * The route's `.authorize()` options, one per call, read when the server
   * lists tools: a caller is shown the tool only when every one admits it.
   * The route's own gate still runs on every call.
   */
  authorize?: readonly AuthorizeOptions[];
  /**
   * Runs the route with the arguments as the body. The server adds the
   * remote tool's name, the client and the annotations to the headers it
   * passes, beside the request and auth headers every tool call carries.
   */
  handler: (request: McpToolRequest) => Promise<Exchange>;
}

declare module "@routecraft/routecraft" {
  interface RoutecraftHeaders {
    /** The MCP tool name that triggered this exchange. */
    "routecraft.mcp.tool"?: string;
    /** Correlation id for the single MCP request that produced this exchange. */
    "routecraft.mcp.request"?: string;
    /** The registered client a proxied call is forwarded to. */
    "routecraft.mcp.client"?: string;
    /** The remote tool's annotations, on a proxied call. */
    "routecraft.mcp.annotations"?: McpToolAnnotations;
    /** On a route that proxies a remote server: the tool's approved class. */
    "routecraft.mcp.class"?: McpToolClass;
  }
}

/**
 * What a tool is allowed to do, as the person who approved it in the
 * lockfile decided. A policy keys on this rather than on the annotations
 * the server publishes about itself. A tool nobody has approved, or one
 * served on a definition that changed since, is `"destructive"`.
 */
export type McpToolClass = "read" | "write" | "destructive";

/**
 * How a client treats a tool the lockfile (`mcp.lock`) does not vouch for.
 * Setting `pins` on a client, even as `{}`, pins it.
 *
 * - `added`: a tool the lockfile has never seen. `"hold"` withholds it,
 *   `"serve"` serves it.
 * - `changed`: a locked tool whose definition no longer matches. `"hold"`
 *   withholds it, `"warn"` serves the new definition with a warning and an
 *   event, `"serve"` serves it quietly.
 *
 * A key left out is `"hold"`. A withheld tool is not listed to any caller
 * or agent, and a call to it is refused (`AI2004`) on every path.
 */
export interface McpPins {
  added?: "serve" | "hold";
  changed?: "serve" | "warn" | "hold";
}

/**
 * HTTP client config for a remote MCP server (Streamable HTTP).
 * Used in mcpPlugin({ clients: { name: config } }).
 */
export interface McpClientHttpConfig {
  transport?: "streamable-http";
  /** The server's URL: https, or http on a loopback host. See {@link McpClientHttpConfig.allowHttp} for http elsewhere. */
  url: string;
  /**
   * Accept a plain `http` URL for a host that is not loopback. The
   * credential and every tool argument then cross the network unencrypted,
   * so this is for a host on a private network only.
   */
  allowHttp?: boolean;
  /**
   * How requests to this server authenticate: a static token or headers
   * sent on every request, or `connect()` for a server behind an OAuth
   * login. The credential store keeps what the login obtains: one
   * credential per caller, each signing in from the link their first call
   * hands them, or one shared credential that `craft connect` obtains
   * (`owner: "client"`). `callerToken()` sends a token the application
   * finds for each caller, and stores nothing.
   */
  auth?: McpClientAuthOptions | McpConnectAuth | McpCallerTokenAuth;
  /**
   * Hold this client to the tool definitions approved in `mcp.lock`; see
   * {@link McpPins}. The lockfile is written by `craft mcp pin` and
   * approved by committing it. With `pins` set and no readable lockfile,
   * the application does not start.
   *
   * @example
   * ```ts
   * clients: {
   *   books: { url: env.BOOKS_MCP_URL, pins: { added: "hold", changed: "warn" } },
   * }
   * ```
   */
  pins?: McpPins;
  /** Whether tool calls carry the caller's trace context; see {@link McpClientOptions.traceContext}. */
  traceContext?: boolean;
  /**
   * Whether this client is configured, with the meaning a route's
   * `.enabled()` gives its verdict: `true` enables, a string disables and is
   * the reason, `false` disables with a generic one. A predicate is
   * evaluated once, as the plugin binds.
   *
   * A disabled client opens no connection and lists no tools. An agent's
   * `MCP(<client>)` or `MCP(<client>:<tool>)` reference to it is left out
   * of the agent's tools with one warning naming the reason, rather than
   * failing the turn, so a tool list can name an optional integration
   * without a guard in code. A proxy route over it serves no tools, and a
   * call to it is refused with the reason.
   *
   * @example
   * ```ts
   * clients: {
   *   vendor: {
   *     url: env.VENDOR_MCP_URL,
   *     auth: { token: env.VENDOR_TOKEN },
   *     enabled: env.VENDOR_TOKEN ? true : "VENDOR_TOKEN is unset",
   *   },
   * }
   * ```
   */
  enabled?: EnablementDeclaration;
}

/**
 * Stdio client config for a local MCP server subprocess.
 * Used in mcpPlugin({ clients: { name: config } }).
 * The plugin spawns the process, manages its lifecycle, and auto-restarts on crash.
 */
export interface McpClientStdioConfig {
  transport: "stdio";
  /** The executable to run (e.g. "npx", "node", "python"). */
  command: string;
  /** Command line arguments to pass to the executable. */
  args?: string[];
  /** Environment variables for the child process. Defaults to a safe subset of the parent env. */
  env?: Record<string, string>;
  /** Working directory for the child process. Defaults to the current working directory. */
  cwd?: string;
  /** Whether tool calls carry the caller's trace context; see {@link McpClientOptions.traceContext}. */
  traceContext?: boolean;
  /** Whether this client is configured; see {@link McpClientHttpConfig.enabled}. */
  enabled?: EnablementDeclaration;
  /** Hold this client to the lockfile; see {@link McpClientHttpConfig.pins}. */
  pins?: McpPins;
}

/**
 * Union of client configs accepted by mcpPlugin({ clients }).
 */
export type McpClientServerConfig = McpClientHttpConfig | McpClientStdioConfig;

/**
 * Header keys set on exchanges created by the MCP server.
 *
 * Authenticated identity is exposed via `ex.principal` (a getter over
 * `ex.headers["routecraft.auth.principal"]`); read principal fields off the
 * structured object instead of looking them up under flat header keys.
 *
 * @example
 * ```ts
 * import { McpHeadersKeys } from '@routecraft/ai'
 *
 * .process((ex) => {
 *   const subject = ex.principal?.subject
 *   const tool = ex.headers[McpHeadersKeys.TOOL]
 * })
 * ```
 */
export enum McpHeadersKeys {
  /** The MCP tool name that triggered this exchange. */
  TOOL = "routecraft.mcp.tool",
  /** Correlation id for the single MCP request that produced this exchange. */
  REQUEST = "routecraft.mcp.request",
  /**
   * On a route that proxies a remote server (`mcp({ proxy })`): the
   * registered client the call is forwarded to. The star form of the
   * `mcp()` enricher reads {@link TOOL} and this to know what to call.
   */
  CLIENT = "routecraft.mcp.client",
  /**
   * On a route that proxies a remote server: the remote tool's annotations
   * as the client listed them, for a `.cache({ when })` that serves only
   * the read-only tools, or any step that treats a destructive tool
   * differently.
   */
  ANNOTATIONS = "routecraft.mcp.annotations",
  /**
   * On a route that proxies a remote server: the tool's {@link McpToolClass},
   * always present. It is the class approved in the lockfile for a pinned
   * tool served on its approved definition, and `"destructive"` otherwise,
   * so a step that keys on it never trusts what a server says of itself.
   */
  CLASS = "routecraft.mcp.class",
}

/**
 * Protected-resource (RFC 9728) metadata for the MCP server.
 *
 * Used by every auth helper to populate
 * `/.well-known/oauth-protected-resource` and the `resource_metadata`
 * parameter on 401 responses. Orthogonal to the auth mode: identifies WHAT
 * is being protected, not HOW it authenticates.
 *
 * When omitted entirely, the framework still advertises a baseline metadata
 * document built from the server's `publicOrigin`, or the bound URL without
 * one, and the IdP issuer surfaced by `jwks()` / `jwt()` / `oauth()`.
 */
export interface McpResourceOptions {
  /**
   * Identifies this MCP server as an OAuth 2.0 Protected Resource (RFC 9728).
   * Becomes the `resource` field in the metadata document, and its hostname
   * is admitted by the listener's Host check.
   *
   * Required for the HTTP transport, and must be HTTPS, unless `NODE_ENV` is
   * `development` or `test`; an unset `NODE_ENV` counts as production. The
   * server refuses to start otherwise (RC5003), because the URL clients
   * reach through a proxy cannot be inferred from the local bind address.
   * In development and test, an unset value is derived from the server's
   * `publicOrigin`, or from the bound URL without one.
   */
  url?: string | URL;
  /**
   * OAuth scopes this resource advertises as supported.
   * Becomes the `scopes_supported` field in the metadata document. An empty
   * array is treated as unset and the field is omitted entirely (RFC 9728
   * §2 permits this; most MCP clients treat absence and empty as equivalent).
   */
  scopesSupported?: string[];
  /**
   * URL to human-readable documentation describing this protected resource.
   * Becomes the `resource_documentation` field in the metadata document.
   */
  documentationUrl?: string | URL;
}

/**
 * Authentication options for the MCP HTTP server.
 * Only applies when `transport` is `"http"`. Ignored for stdio.
 *
 * The MCP server is an OAuth 2.0 **Resource Server**: it verifies bearer
 * tokens and advertises its Authorization Server via RFC 9728 metadata, so
 * clients run the OAuth flow directly against the IdP. Build the options with
 * `jwks()`, `jwt()`, a custom validator, or the `oauth()` helper (which layers
 * `requiredScopes` and issuer advertisement over any of those).
 */
export type McpHttpAuthOptions = ValidatorAuthOptions & {
  /**
   * IdP issuer(s) advertised as `authorization_servers` in the RFC 9728
   * protected-resource metadata, and used to resolve the OIDC Discovery
   * document for plugin-level `mcpPlugin({ userinfo: true })`. Surfaced
   * automatically by `jwks()` / `jwt()` / `oauth()`.
   */
  issuer?: string | string[];
  /**
   * Scopes required on every request to `/mcp`. A token missing any of them
   * is refused with `403 insufficient_scope` (RFC 6750 §3.1), distinct from
   * the `401` an unauthenticated or invalid token receives.
   *
   * Enforcement policy, not metadata: advertise the scopes a client may ask
   * for via `mcpPlugin({ resource: { scopesSupported } })`.
   */
  requiredScopes?: string[];
  /**
   * Clock skew allowed when the server re-checks the verified principal's
   * `expiresAt`. Surfaced automatically by `jwks()` / `jwt()` / `oauth()` from
   * the tolerance the verifier itself applied, so the gate does not refuse a
   * token the verifier accepted within skew. Defaults to `0`. A route's
   * `authorize()` applies the same tolerance unless it sets its own.
   */
  clockToleranceSec?: number;
};

/**
 * A function that provides a bearer token for outbound requests.
 * Called on every request; may be synchronous or asynchronous.
 * Useful for dynamic tokens (JWT refresh, rotating API keys, etc.).
 */
export type McpClientTokenProvider = () => string | Promise<string>;

/**
 * Auth config for an outbound MCP HTTP client connection.
 * Passed as request headers on every connection to the remote server.
 */
export interface McpClientAuthOptions {
  /**
   * Bearer token(s) or provider for the `Authorization` header.
   * Builds `Authorization: Bearer <token>`.
   *
   * - `string` -- single static token.
   * - `string[]` -- array of tokens; one is selected per request (round-robin).
   * - `() => string | Promise<string>` -- called per request for dynamic tokens.
   */
  token?: string | string[] | McpClientTokenProvider;
  /**
   * Additional headers to include on every request to the remote server.
   * If `Authorization` is set here, it overrides `token`.
   */
  headers?: Record<string, string>;
}

/**
 * Options for the MCP plugin (mcpPlugin).
 * One plugin per adapter: this is the single options type for the MCP plugin.
 */
export interface McpPluginOptions {
  /** Server name in MCP protocol handshake. Default: "routecraft". Machine identifier. */
  name?: string;

  /**
   * Human-readable display title for this MCP server. Defaults to `name` when unset.
   * Used for MCP `serverInfo.title` (where the SDK protocol exposes it) and as
   * the `resource_name` field in RFC 9728 protected-resource metadata. Also
   * the name a vendor shows at sign-in for a client that registers itself
   * (`connect()` with no `clientId`).
   */
  title?: string;

  /** Server version. Default: "1.0.0" */
  version?: string;

  /**
   * Human-readable server description, forwarded as MCP `serverInfo.description`.
   * Defaults to `"Powered by Routecraft.dev"` when unset; pass an empty string
   * (`""`) to omit it entirely.
   */
  description?: string;

  /**
   * Server website, forwarded as MCP `serverInfo.websiteUrl`. Defaults to
   * `"https://routecraft.dev"` when unset; pass an empty string (`""`) to omit it.
   */
  websiteUrl?: string;

  /**
   * Server-wide usage guidance, forwarded as the MCP `initialize` result's
   * `instructions`. Clients may inject it into the model's context as a hint
   * (advisory per the spec, not guaranteed). Use it for cross-tool guidance the
   * model cannot infer from individual tool schemas.
   */
  instructions?: string;

  /**
   * Icons identifying this server, forwarded as MCP `serverInfo.icons` and
   * inherited by tools that do not set their own icons. Defaults to the
   * Routecraft logo (PNG and SVG, light and dark variants) when unset; pass an
   * empty array
   * (`[]`) to serve no icon.
   */
  icons?: McpIcon[];

  /** Transport mode for MCP server. Default: "stdio" */
  transport?: "stdio" | "http";

  /** Named server to mount the HTTP transport on. Defaults to `"default"`. */
  server?: string;

  /** HTTP path for the MCP endpoint. Defaults to `"/mcp"`. */
  path?: string;

  /**
   * Protected-resource (RFC 9728) metadata for the HTTP transport. When set,
   * the server advertises the path-suffixed metadata document
   * (`/.well-known/oauth-protected-resource/mcp` for the default path) and
   * adds `resource_metadata="..."` to 401 `WWW-Authenticate` headers. Used by
   * every auth helper; ignored for stdio.
   *
   * Outside `development` and `test`, `resource.url` is required for the HTTP
   * transport; see {@link McpResourceOptions.url}. In development and test,
   * omitting it still serves baseline metadata, deriving `resource` from the
   * server's `publicOrigin`, or the bound URL without one, and `authorization_servers` from the validator's IdP issuer
   * when present.
   */
  resource?: McpResourceOptions;

  /**
   * Authentication for the HTTP transport. When set, every request to the
   * configured MCP `path` must include a valid `Authorization: Bearer
   * <token>` header. When omitted, the named server's validator (if any) is
   * inherited. `false` removes the wall: this surface never demands
   * credentials, requires no scopes, and issues no challenge, but the
   * server's validator stays reachable, so a valid token still attaches a
   * principal to tool calls (which is how a tool's `.authorize()` admits on
   * a public mount) and an invalid or expired one is treated as absent.
   * Ignored for stdio.
   *
   * @example
   * ```ts
   * import { jwt } from "@routecraft/ai";
   * auth: jwt({ secret: process.env.JWT_SECRET! })
   * ```
   */
  auth?: McpHttpAuthOptions | false;

  /**
   * Whether a tool call's W3C trace context (`_meta.traceparent`,
   * `_meta.tracestate`, as MCP carries it per SEP-414) joins the exchange to
   * the caller's journey. `"authenticated"` (the default) adopts it only
   * from a caller whose token `auth` verified, so over stdio, which carries
   * no credential, only `"always"` adopts it; `"always"` from any caller;
   * `"never"` starts a new chain for every call.
   */
  traceContext?: TraceContextMode;

  /**
   * Principal enrichment that runs after `auth` verifies a token, for the
   * HTTP transport. Orthogonal to the auth mode: works with `jwks()` /
   * `jwt()` (validator mode), a custom `{ validator }`, and `oauth()`.
   * Three input shapes:
   *
   * - `true`: auto-discover the userinfo endpoint via OIDC Discovery at
   *   `${issuer}/.well-known/openid-configuration`. Requires the verifier to
   *   expose a single-string `issuer` (`jwks()` / `jwt()` do).
   * - `string | URL`: explicit userinfo endpoint URL. The framework fetches
   *   it with the bearer token and lifts standard OIDC claims (`email`,
   *   `name`, `roles`) onto the principal.
   * - `(principal, token) => Promise<Partial<Principal>>`: custom enrichment
   *   from any backend (WorkOS / Clerk Backend API, internal DB, etc.).
   *
   * For URL and discovery modes the userinfo response `sub` MUST equal the
   * verified token's `sub` (OIDC Core §5.3.2); mismatches reject the
   * request. Verify wins on `subject`, `issuer`, `audience`, `expiresAt`,
   * `claims`; other fields are overwritten by the enrichment, and the raw
   * userinfo response is surfaced on `principal.userinfoClaims`. Results are
   * cached per token (SHA-256 keyed) and evicted at `expiresAt`; concurrent
   * requests for the same token share one in-flight fetch. All enrichment
   * errors are fail-closed (the request is rejected). Defaults to no
   * enrichment. This requires an explicit `mcpPlugin({ auth })` validator;
   * inherited named-server auth cannot be enriched and fails during startup
   * instead of being silently ignored.
   */
  userinfo?: UserinfoOption;

  /**
   * CORS configuration for the HTTP transport. Controls which browser origins
   * can read responses from `/mcp`, `/.well-known/oauth-protected-resource`,
   * and the 401 `WWW-Authenticate` hint. Ignored for stdio.
   *
   * Default response-header policy: loopback-only. Browser access itself
   * requires an explicit `browserOrigins` opt-in, independently of CORS.
   *
   * - `cors: false` -- disable CORS entirely (e.g. fronted by a CDN/proxy that owns CORS).
   * - `cors: { origin: "https://app.example.com" }` -- exact origin allowlist.
   * - `cors: { origin: ["https://a.example", "https://b.example"] }` -- multi-origin allowlist.
   * - `cors: { origin: "*" }` -- permissive opt-in.
   * - `cors: { origin: (req) => ... }` -- custom resolver.
   *
   * Server-to-server callers (curl, `mcp-remote`, the MCP CLI) are unaffected
   * regardless of this setting because they do not send an `Origin` header.
   *
   * Method, allowed-header, exposed-header, credentials, and preflight-cache
   * values are framework constants and not user-configurable. `WWW-Authenticate`
   * is always exposed so browser clients can read the RFC 9728 hint on a 401.
   */
  cors?: false | McpCorsOptions;
  /**
   * Explicit browser-access opt-in: exact HTTP(S) origins, including port.
   * Unset denies requests carrying Origin, including loopback browsers.
   * Independent of CORS: also configure `cors` (or the proxy) to let the
   * browser read responses. Clients without Origin are unaffected.
   */
  browserOrigins?: readonly string[];

  /**
   * Filter which tools to expose. Default: all mcp() routes.
   * Can be an array of endpoint names or a filter function.
   */
  tools?: string[] | ((entry: McpLocalToolEntry) => boolean);

  /**
   * Named remote MCP servers for .to(mcp("name:tool")).
   * Keys are server names; values are HTTP or stdio config.
   * Stdio clients are managed as subprocesses with auto-restart.
   * HTTP clients are used for ephemeral tool calls.
   */
  clients?: Record<string, McpClientHttpConfig | McpClientStdioConfig>;

  /**
   * Max auto-restart attempts for stdio clients before giving up.
   * Applies to all stdio clients. Default: 5.
   */
  maxRestarts?: number;

  /**
   * Base delay before the first restart attempt.
   * Subsequent attempts use exponential backoff. Default: 1000.
   */
  restartDelay?: Duration;

  /**
   * Multiplier for exponential backoff between restart attempts.
   * Delay = restartDelay * (restartBackoffMultiplier ^ restartCount). Default: 2.
   */
  restartBackoffMultiplier?: number;

  /**
   * Interval at which tools are re-listed from HTTP clients.
   * Set to 0 to disable periodic refresh. Default: 60000 (60s).
   */
  toolRefreshInterval?: Duration;
  /**
   * Where the lockfile of the pinned clients is read from, relative to the
   * directory the application starts in. Default: `mcp.lock`. Read only
   * when a client sets `pins`.
   */
  lockfile?: string;
}

/**
 * MCP tool annotations describing tool behavior to clients.
 * All properties are hints; clients should not rely on them for correctness or safety.
 *
 * Mirrors the MCP specification (2025-03-26) `ToolAnnotations` shape.
 *
 * @see https://modelcontextprotocol.io/specification/2025-03-26/server/tools#annotations
 */
export interface McpToolAnnotations {
  /** Human-readable title for the tool (used for display in UIs). */
  title?: string;
  /** If true, the tool does not modify any state (default assumed false by clients). */
  readOnlyHint?: boolean;
  /** If true, the tool may perform destructive operations (default assumed true by clients). */
  destructiveHint?: boolean;
  /** If true, calling the tool repeatedly with the same args has no additional effect (default assumed false by clients). */
  idempotentHint?: boolean;
  /** If true, the tool may interact with the "open world" (external systems, network, etc.) (default assumed true by clients). */
  openWorldHint?: boolean;
}

/**
 * Icon reference for an MCP server or tool. Mirrors the MCP specification's
 * `Icon` shape, which is reused by `serverInfo.icons`, `Tool.icons`, and the
 * resource/prompt primitives.
 */
export interface McpIcon {
  /** URL or data URI of the icon. */
  src: string;
  /** MIME type of the icon, e.g. `"image/svg+xml"` or `"image/png"`. */
  mimeType?: string;
  /** One or more icon sizes, e.g. `["48x48"]` or `["48x48", "96x96"]`. */
  sizes?: readonly string[];
  /** The client UI theme this icon is designed for. */
  theme?: "light" | "dark";
}

/**
 * Options for `mcp()` when used as a server in `.from()`.
 *
 * MCP-protocol-specific extras only. Shared discovery fields (title,
 * description, input, output schemas) live on the route via `.title()` /
 * `.description()` / `.input()` / `.output()` and are enforced by the
 * framework; `description` is required for MCP tools and the source will
 * reject a subscribe call whose route has no description set.
 */
export interface McpServerOptions {
  /**
   * Who a host offers this tool to: its model (`"model"`), MCP Apps views
   * (`"app"`), or both. Listed as `_meta.ui.visibility`, with or without a
   * {@link McpServerOptions.ui | view}. Left out, nothing is listed and a
   * host treats the tool as for both.
   *
   * A hint for the host, not access control: any client can still call the
   * tool, and `.authorize()` decides every call. Not the route's
   * `.visibility()`, which says who may find the route.
   *
   * On an exact proxy it replaces what the remote lists. A star proxy takes
   * none; it passes each remote tool's own value through.
   *
   * @example
   * ```ts
   * // Called by a button in another tool's view, never offered to the model.
   * craft()
   *   .id("save-layout")
   *   .description("Save the layout of the board")
   *   .input({ body: Layout })
   *   .from(mcp({ visibility: ["app"] }))
   * ```
   */
  visibility?: readonly McpToolVisibility[];

  /**
   * MCP tool annotations describing behavior hints (read-only, destructive, etc.).
   * Forwarded on `tools/list`.
   *
   * @example
   * ```ts
   * .id("list-users")
   * .description("List all users")
   * .from(mcp({ annotations: { readOnlyHint: true, destructiveHint: false } }))
   * ```
   */
  annotations?: McpToolAnnotations;

  /** Icons forwarded on `tools/list` per the MCP spec. */
  icons?: McpIcon[];

  /**
   * An MCP Apps view: HTML the host renders the tool's result in, instead of
   * showing it as JSON. Hosts without MCP Apps support keep reading the text
   * result, so adding a view changes nothing for them.
   *
   * The view draws from the tool's `structuredContent`, so the route must
   * declare `.output({ body })`. It is served to every client of the server
   * behind the same auth as the tools, so it must be static: data reaches it
   * through the tool result, never baked into the HTML.
   *
   * On an exact proxy (`proxy: "server:tool"`) the view replaces the remote
   * tool's own view, or gives it one, and needs no `.output()`: the remote's
   * output schema is advertised as before, and without one the view reads
   * the result's `content`. A star proxy takes no view; it passes each
   * remote tool's own view through.
   *
   * @example
   * ```ts
   * craft()
   *   .id("send-mail")
   *   .description("Send an email")
   *   .output({ body: SendMailResult })
   *   .from(mcp({ ui: { html: fromFile("./mail-card.html") } }))
   * ```
   *
   * @see https://github.com/modelcontextprotocol/ext-apps
   */
  ui?: McpUiOptions;

  /**
   * Make this route the tools of a registered client, or one of them.
   *
   * `"github:*"` (or `"github"`) exposes every tool the `github` client
   * lists; `"github:create_issue"` exposes that one tool. Each exposed tool
   * carries the remote's name, description, schemas, annotations and icons,
   * and a call runs this route with the arguments as the body, the remote
   * tool's name on `McpHeadersKeys.TOOL`, the client on
   * `McpHeadersKeys.CLIENT` and the annotations on
   * `McpHeadersKeys.ANNOTATIONS`. The route forwards with
   * `.to(mcp("github:*"))` (or the exact form), and everything above that
   * step sees the arguments, everything below it the result.
   *
   * The route id names the route, never a tool. An exact route wins over a
   * star route for the tool it names; two exact routes for one tool, or two
   * star routes for one client, are refused at start (`RC5003`).
   *
   *
   * ```ts
   * craft()
   *   .id("github")
   *   .authorize({ scopes: ["github:read"] })
   *   .from(mcp({ proxy: "github:*" }))
   *   .to(mcp("github:*"))
   * ```
   */
  proxy?: string;

  /**
   * What an exposed proxied tool's name starts with. Defaults to the
   * client's name and an underscore (`github_create_issue`), so two
   * clients that both list a `search` never collide and the model can see
   * where a call goes. `""` exposes the remote names bare, and accepts the
   * collisions that come with it. Only with `proxy`.
   */
  prefix?: string;

  /**
   * Remote tools a star `proxy` leaves out, by their names on the remote:
   * a non-empty list of valid tool names. An excluded tool is not served
   * by this route on any mount and is withheld from an agent that references
   * it, so an exact route over it stands alone instead of taking precedence;
   * without the exclusion an exact route wins while it is live and the star
   * route serves the tool again when it goes. A name the client does not
   * list warns once and leaves nothing out. Only with a star `proxy`.
   *
   * A function decides per tool instead, handed the tool as the client
   * lists it with its approved {@link McpToolClass}, and leaves out every
   * tool it returns `true` for. Its answer is kept for as long as the
   * tool's listing stands, so it must depend on the tool alone. One that
   * throws leaves the tool out.
   *
   * @example
   * ```ts
   * mcp({ proxy: "books:*", exclude: (tool) => tool.class !== "read" })
   * ```
   */
  exclude?: string[] | McpProxyExclude;

  /**
   * The exposed name of the one tool an exact `proxy` names, in place of
   * the prefixed remote name. Must match `[A-Za-z0-9_-]{1,64}`. Refused
   * with a star `proxy`.
   */
  name?: string;

  /**
   * Derive the schemas a star `proxy` advertises for each remote tool, in
   * place of the remote's, for a route whose steps change the arguments or
   * the result (a redacted field the remote's `outputSchema` requires).
   * Handed the tool as the client lists it; returns JSON Schema objects.
   * Called whenever the tool list is resolved, so keep it a pure function
   * of the remote tool. One that throws leaves that tool on the remote's
   * schemas, with a warning, and never fails the listing.
   * A key left `undefined` keeps the remote's schema; `output: null`
   * advertises no output schema, so the tool publishes no
   * `structuredContent`. Like the remote's own, a derived JSON Schema is
   * advertised as written and not validated by the server: a client that
   * checks `structuredContent` against the advertised schema is what holds
   * the result to it. An exact route's `.output()` is a schema the route
   * validates itself.
   *
   * Only with a star `proxy`. An exact route declares its schemas with
   * `.input()` and `.output()`, and a star route refuses both, since one
   * schema cannot describe every tool of a client.
   *
   * @example
   * ```ts
   * mcp({
   *   proxy: "crm:*",
   *   schemas: (remote) => ({ output: withoutProperty(remote.outputSchema, "bank_account") }),
   * })
   * ```
   */
  schemas?: McpProxySchemas;
}

/**
 * The remote tool a star route's {@link McpServerOptions.schemas} derives
 * from and its {@link McpServerOptions.exclude} function judges.
 */
export interface McpProxiedToolInfo {
  /** The tool's name as the remote lists it. */
  readonly name: string;
  /** The remote's description, when it gives one. */
  readonly description?: string;
  /**
   * What the tool is allowed to do: the class approved in the lockfile for
   * a pinned client's tool, `"destructive"` otherwise.
   */
  readonly class: McpToolClass;
  /** The remote's input JSON Schema. */
  readonly inputSchema: Readonly<Record<string, unknown>>;
  /** The remote's output JSON Schema, when it declares one. */
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  /** The remote's annotations, when it declares any. */
  readonly annotations?: McpToolAnnotations;
}

/** What a star route's schema derivation returns for one tool. */
export interface McpDerivedSchemas {
  /** The input JSON Schema to advertise, or `undefined` for the remote's. */
  readonly input?: Record<string, unknown>;
  /**
   * The output JSON Schema to advertise, `undefined` for the remote's, or
   * `null` for none.
   */
  readonly output?: Record<string, unknown> | null;
}

/** A star route's per-tool schema derivation. */
export type McpProxySchemas = (remote: McpProxiedToolInfo) => McpDerivedSchemas;

/** A star route's per-tool exclusion: `true` leaves the tool out. */
export type McpProxyExclude = (tool: McpProxiedToolInfo) => boolean;

/** The options of a route that is its own tool: {@link McpServerOptions} without the proxy keys. */
export type McpToolSourceOptions = Omit<
  McpServerOptions,
  "proxy" | "prefix" | "exclude" | "name" | "schemas"
>;

/** What a star proxy source takes: every tool of a client. */
export interface McpStarProxyOptions extends Pick<
  McpServerOptions,
  "prefix" | "exclude" | "schemas" | "icons"
> {
  name?: never;
  annotations?: never;
  ui?: never;
  visibility?: never;
}

/** What an exact proxy source takes: one tool of a client. */
export interface McpExactProxyOptions extends Pick<
  McpServerOptions,
  "prefix" | "name" | "annotations" | "icons" | "ui" | "visibility"
> {
  exclude?: never;
  schemas?: never;
}

/**
 * The options that go with a `proxy` ref, by its form: `"server:*"` and a
 * bare `"server"` are a star proxy, `"server:tool"` an exact one. A ref
 * known only as `string` takes either set, and `mcp()` checks it when
 * called.
 */
export type McpProxyOptionsFor<P extends string> = string extends P
  ? Omit<McpServerOptions, "proxy">
  : P extends `${string}:*`
    ? McpStarProxyOptions
    : P extends `${string}:${string}`
      ? McpExactProxyOptions
      : McpStarProxyOptions;

/**
 * Origins an MCP Apps view may reach beyond its own inline content, mirrored
 * onto the view's sandbox Content Security Policy by the host. Every list
 * defaults to empty: inline and own-origin only.
 */
export interface McpUiCsp {
  /** Origins the view may `fetch`, XHR, or open a WebSocket to. */
  connectDomains?: string[];
  /** Origins the view may load scripts, styles, images, and fonts from. */
  resourceDomains?: string[];
  /** Origins the view may embed in a nested iframe. */
  frameDomains?: string[];
  /** Origins the view's document base URI may point at. */
  baseUriDomains?: string[];
}

/** An MCP Apps view attached to a route's MCP tool. See {@link McpServerOptions.ui}. */
export interface McpUiOptions {
  /**
   * The view's HTML document, or a function that resolves it on every
   * `resources/read` and every listing (`fromFile()` returns one, so edits
   * show without a restart). The URI the view is listed under changes with
   * the HTML, so a host does not show an old copy; a listing waits at most a
   * second for the function and otherwise keeps the last known URI.
   */
  html: string | (() => string | Promise<string>);
  /** Outside origins the view may load from or connect to. */
  csp?: McpUiCsp;
  /** Ask the host to draw a visual border around the view. */
  prefersBorder?: boolean;
}

/** Who a host offers a tool to: its model, or the MCP Apps views it renders. */
export type McpToolVisibility = "model" | "app";

export type McpOptions = McpServerOptions;

/**
 * Extracts MCP tool arguments from an exchange. Default implementation uses exchange.body.
 */
export type McpArgsExtractor = (
  exchange: Exchange<unknown>,
) => Record<string, unknown>;

/**
 * Options for mcp() when used as a Client in .to() to call a remote MCP server.
 * Provide either url (inline HTTP) or serverId (from plugin/store); tool is required.
 *
 * Supported transports:
 * - **HTTP:** use `url` for an inline endpoint or `serverId` for a named backend.
 * - **Stdio:** use `serverId` referencing a stdio client from mcpPlugin({ clients }).
 *   The destination adapter resolves the manager from the context store and calls
 *   tools directly on the subprocess -- no HTTP involved.
 */
export interface McpClientOptions {
  /** URL of the remote MCP server: https, or http on a loopback host; http elsewhere needs `allowHttp`. Omit when using serverId. */
  url?: string;
  /** With `url`: accept plain `http` for a host that is not loopback. See {@link McpClientHttpConfig.allowHttp}. */
  allowHttp?: boolean;
  /**
   * Tool name to invoke, or `"*"` to invoke the tool named on
   * `McpHeadersKeys.TOOL`, which a route proxying a remote server
   * (`mcp({ proxy })`) carries on every exchange.
   */
  tool: string;
  /** Server id from context store; resolved to URL at runtime. Use when URL is registered via mcpPlugin({ clients }). */
  serverId?: string;
  /**
   * Extract tool arguments from the exchange. Receives the full exchange.
   * Default: body as object -> use as args; otherwise { input: body }.
   */
  args?: McpArgsExtractor;
  /**
   * Auth credentials for an inline `url` call. A `serverId` call sends the
   * auth registered on the client in `mcpPlugin({ clients })`, and `mcp()`
   * refuses `auth` beside `serverId` with `RC5003`.
   */
  auth?: McpClientAuthOptions;
  /**
   * Send the exchange's W3C trace context on the call, in `_meta` as MCP
   * carries it (SEP-414), so the server continues the journey: a Routecraft
   * server keeps the correlation id and records this exchange as the cause
   * when it adopts the context. `false` sends nothing and `true` sends it
   * whatever else says; unset follows the client's registration, then the
   * config's `traceContext.outbound`, which is on unless set.
   */
  traceContext?: boolean;
}

/**
 * Represents a tool exposed via MCP
 */
export interface McpTool {
  name: string;
  /** Human-readable display title. */
  title?: string;
  description?: string;
  inputSchema: {
    type: "object";
    properties?: Record<string, unknown>;
    required?: string[];
    [key: string]: unknown;
  };
  /**
   * JSON Schema for the tool output when the route declares one. The root
   * is usually an object schema, but not always: a deferrable tool
   * advertises `anyOf: [Output, Deferred]` with no `type` at the root
   * (SEP-2106 permits non-object roots; see #574 for the wider question).
   */
  outputSchema?: {
    type?: "object";
    properties?: Record<string, unknown>;
    required?: string[];
    [key: string]: unknown;
  };
  /** MCP tool annotations (behavior hints) reported by the server. */
  annotations?: McpToolAnnotations;
  /** Icons forwarded to clients per the MCP spec. */
  icons?: McpIcon[];
  /** Protocol extension metadata, such as the MCP Apps view pointer. */
  _meta?: { ui?: { resourceUri?: string; visibility?: string[] } } & Record<
    string,
    unknown
  >;
}

/** A remote server's `resources/read` answer, as the MCP server relays it. */
export interface McpRemoteResource {
  contents: Array<
    {
      uri: string;
      mimeType?: string;
      text?: string;
      blob?: string;
      _meta?: Record<string, unknown>;
    } & Record<string, unknown>
  >;
  _meta?: Record<string, unknown>;
}

/**
 * What a remote tool lists for MCP Apps: its view, a `ui://` resource read
 * from that server, and who the tool is for. A tool may list either alone.
 */
export interface McpRemoteView {
  /** The remote's `ui://` URI, read from the remote; never served under this name. Absent for a tool without a view. */
  resourceUri?: string;
  /** `_meta.ui.visibility` as the remote lists it: `"model"`, `"app"` or both. */
  visibility?: string[];
}

/**
 * A tool entry in the unified MCP tool registry.
 * Combines local mcp() route tools and remote client tools (stdio and HTTP).
 */
export interface McpToolRegistryEntry {
  /** Tool name (unique within a source, may collide across sources). */
  name: string;
  /** Human-readable display title reported by the source server. */
  title?: string;
  /** Human-readable description of the tool. */
  description?: string;
  /** JSON Schema for tool input. */
  inputSchema: Record<string, unknown>;
  /** JSON Schema for tool output, when the source server reports one. */
  outputSchema?: Record<string, unknown>;
  /** Icons reported by the source server. */
  icons?: McpIcon[];
  /** The MCP Apps view the source server lists for the tool, and who the tool is for. */
  ui?: McpRemoteView;
  /** Source server ID (e.g. a stdio/HTTP client name). */
  source: string;
  /**
   * Transport type of the source. stdio/http are populated automatically by mcpPlugin.
   * "local" is reserved for callers who manually register tools with local provenance.
   */
  transport: "stdio" | "http" | "local";
  /** MCP tool annotations (behavior hints). */
  annotations?: McpToolAnnotations;
  /**
   * What the tool is allowed to do: the class approved in the lockfile when
   * its client is pinned and it is served on its approved definition,
   * `"destructive"` otherwise.
   */
  class: McpToolClass;
  /**
   * Capability tags. For a pinned client they come from {@link class}, so
   * a selector or a guard does not read the server's account of itself.
   * Otherwise they are derived from the MCP `annotations` field at
   * registration time. Mirrors the `Tag` namespace fns and direct
   * routes use; surfaced on `ToolsCatalog.mcp[].tags` for the builder
   * form of `tools((catalog) => ...)` so MCP tools can be filtered
   * alongside fn / route entries.
   *
   * Mapping: `readOnlyHint -> "read-only"`,
   * `destructiveHint -> "destructive"`, `idempotentHint -> "idempotent"`,
   * `openWorldHint -> "open-world"`.
   */
  tags?: readonly Tag[];
}

/**
 * Raw MCP `tools/call` result as returned by the SDK, before any content
 * extraction: content blocks of any spec type, structured content, and the
 * error flag, which `toolResultBody` interprets.
 */
export interface McpRawToolResult {
  content?: Array<{
    type: string;
    text?: string;
    data?: string;
    [key: string]: unknown;
  }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  [key: string]: unknown;
}

/**
 * MCP tool call result
 */
export interface McpToolResult {
  content: Array<{
    type: "text" | "image" | "resource";
    text?: string;
    data?: string;
    mimeType?: string;
  }>;
  isError?: boolean;
}

// Re-export Principal for convenience so consumers don't have to import from core.
export type { Principal };
