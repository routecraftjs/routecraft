import { port } from "../../kernel/port.ts";
import type { Exchange, ExchangeHeaders } from "../../exchange";
import type { RouteDiscovery, RouteOrigin, RouteVisibility } from "../../route";
import type {
  HttpAuth,
  HttpMethod,
  HttpResponseDocs,
  HttpResponder,
} from "../../adapters/http/types";
import type { TraceContextMode } from "../../trace-context.ts";
import type { PathMatcher } from "./path-matcher";
import type { HttpWebhookSignatureOptions } from "./webhook-signature";

/**
 * What a route's own definition says about its possible answers. A handler
 * is a closure, so what it decides is documented by
 * {@link HttpServerOptions.responses} instead.
 */
export interface HttpRouteAnswers {
  /** A result always has a body: the route declares `.output()`. */
  readonly alwaysHasBody: boolean;
  /** A step may drop the exchange. */
  readonly drops: boolean;
  /** The run may stop to wait, and answers with the acknowledgment. */
  readonly defers: boolean;
  /** The payload is checked by `.input()`. */
  readonly checksInput: boolean;
  /** A credential is needed: the mount's wall, or the route's `.authorize()`. */
  readonly checksCaller: boolean;
  /** A route-level `.throttle()` may refuse. */
  readonly limitsRate: boolean;
}

/**
 * One entry in an http mount's route registry. Created when a
 * `from(http({...}))` source subscribes and removed on abort. The mount's
 * dispatcher matches incoming requests against this registry.
 *
 * The route's `handler` is the runtime-provided callback that turns a message
 * into a fully-processed {@link Exchange}. The source's job is just to call
 * it (and to convert the result back into the wire format).
 */
export interface HttpRouteEntry {
  readonly routeId: string;
  readonly method: HttpMethod;
  /** Matcher over the FULL request path (mount prefix already joined in). */
  readonly matcher: PathMatcher;
  /**
   * The route declares a route-entry `.authorize()`. On a walled mount this
   * is redundant (the wall already ran); on a public mount it forces the
   * dispatcher to pull credential verification for this route.
   */
  readonly requiresPrincipal: boolean;
  /** Whether the route opted in to `routecraft.http.rawBody` on the exchange. */
  readonly rawBody: boolean;
  /** The route takes its query string and path parameters as the body. */
  readonly queryAsBody?: boolean;
  /** Webhook-signature gate; requests failing verification 401 before the route runs. */
  readonly signature: HttpWebhookSignatureOptions | undefined;
  /**
   * Decides when the caller is answered and with what. Undefined leaves the
   * dispatcher's own path, which awaits the pipeline and serialises it.
   */
  readonly respond: HttpResponder | undefined;
  /** Route-level discovery bundle, used by /openapi.json. */
  readonly discovery: RouteDiscovery | undefined;
  /** The route's level; /openapi.json documents only public routes. */
  readonly visibility: RouteVisibility;
  /**
   * Who registered the route. A plugin's route is a framework door: a failure
   * answers with its RC code, `RC5059` answers 400 with its message, and
   * `HEAD` is served from its `GET`. An application's route keeps the wire its
   * author owns.
   */
  readonly registeredBy: RouteOrigin;
  /**
   * The route serves pages a browser loads as documents (a `site()` route).
   * `HEAD` is answered from it, a refusal of a document request is plain
   * text, and `/openapi.json` leaves it out.
   */
  readonly document?: boolean;
  /**
   * The path parameter naming a route this entry runs on the caller's
   * behalf (the ops dispatch route). The door answers that route's caller
   * refusals as it answers this route's own, so dispatching through a route
   * changes nothing on the wire.
   */
  readonly answersFor?: string;
  /** Which answers the route can give beside a result, used by /openapi.json. */
  readonly answers: HttpRouteAnswers;
  /** The route author's own words for its answers, over the derived ones. */
  readonly responses?: HttpResponseDocs;
  /** Provided by the source on subscribe; the dispatcher calls it once it has a parsed body. */
  readonly handler: (
    body: unknown,
    headers: ExchangeHeaders,
  ) => Promise<Exchange>;
}

/**
 * Per-mount route registry. The http plugin instantiates one per configured
 * mount; source adapters resolve their mount by name and push/pop entries.
 */
export type HttpRouteRegistry = Map<string, HttpRouteEntry>;

/**
 * Read-only view over route entries, satisfied by a single registry Map and
 * by the combined all-mounts view the built-ins (`/ready`, `/openapi.json`)
 * consume so they report every mount's routes.
 */
export interface HttpRouteView {
  readonly size: number;
  values(): IterableIterator<HttpRouteEntry>;
}

/**
 * What the http source needs to know about one configured mount: where its
 * routes register and which path prefix route patterns are joined onto.
 */
export interface HttpMountRuntime {
  /** Mount path prefix; `"/"` for the catch-all. */
  readonly path: string;
  readonly registry: HttpRouteRegistry;
  /**
   * Every route on the mount requires an admitted credential: the mount has
   * an effective validator, did not opt out with `auth: false`, and is not
   * an `identify: "optional"` mount. Fixed when the mount binds.
   */
  readonly walled: boolean;
}

/**
 * A mount a plugin contributes in its own `bind`, beside the configured
 * ones. It passes the same checks as a configured mount, its routes get the
 * same door, and `/ready` and OpenAPI report them.
 */
export interface HttpMountContribution {
  /** The name routes select with `http({ mount })`; unique across every mount. */
  readonly name: string;
  /** Path prefix the mount owns. */
  readonly path: string;
  /** Named entry from `CraftConfig.servers`. Defaults to `"default"`. */
  readonly server?: string;
  /** As on a configured mount: unset inherits the server's, `false` removes the wall. */
  readonly auth?: HttpAuth | false;
  /**
   * `"optional"`: no wall, and every caller the validator admits is named on
   * the exchange; a missing or rejected credential leaves the caller
   * anonymous. A route that needs identity refuses through `.authorize()`.
   */
  readonly identify?: "optional";
  /** This mount's inbound trace-context rule; unset takes the http plugin's `traceContext`. */
  readonly traceContext?: TraceContextMode;
  /**
   * This mount's request body cap in bytes; unset takes the http plugin's
   * `maxBodySize`. For a plugin that takes large bodies on one path (uploads),
   * so no other mount has to accept them.
   */
  readonly maxBodySize?: number;
  /** The scopes the mount's RFC 9728 metadata advertises. */
  readonly scopesSupported?: readonly string[];
}

/** What the http plugin offers: its mounts, and a way for a plugin to add one. */
export interface HttpMounts {
  /** Every mount, configured or contributed, by name. */
  readonly mounts: ReadonlyMap<string, HttpMountRuntime>;
  /**
   * Add a mount. Call it from `bind` of a plugin that requires {@link HTTP}.
   *
   * @throws RC5003 when the name or the server and path are taken, the
   *   server is unknown, or the server has already validated its mounts
   */
  contribute(mount: HttpMountContribution): void;
}

/**
 * The http plugin's mount table. An `http()` source resolves its mount here
 * at subscribe time and registers its route in that mount's registry.
 */
export const HTTP = port<HttpMounts>("routecraft.http@2");
