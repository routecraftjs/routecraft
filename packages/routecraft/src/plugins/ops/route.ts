import type { StandardSchemaV1 } from "@standard-schema/spec";
import {
  craft,
  type PreFromBuilder,
  type RootState,
  type RouteBuilder,
} from "../../builder.ts";
import { dispatchingHttpSource, http } from "../../adapters/http/index.ts";
import type {
  HttpMethod,
  HttpRequestBody,
  HttpResponder,
} from "../../adapters/http/types.ts";
import { METHODS_WITHOUT_BODY } from "../http/body-parser.ts";
import { rcError } from "../../error.ts";
import type { PluginContext } from "../../kernel/plugin.ts";
import type { RouteDefinition } from "../../route.ts";
import type { Retyped, SetBody } from "../../step-builder-base.ts";
import {
  TOOL_NAME_CHARACTER_CLASS,
  TOOL_NAME_MAX_LENGTH,
  toolSource,
} from "../../tool-source.ts";
import { OPS, type OpsService } from "./store.ts";
import { OPS_TAG } from "./tag.ts";
import type { OpsTiers } from "./types.ts";

/** A capability scope: `ops:<area>:<verb>`, such as `ops:deferrals:read`. */
export type OpsScope = `ops:${string}:${string}`;

const OPS_SCOPE = /^ops:[a-z][a-z0-9-]*:[a-z][a-z0-9-]*$/;

const TOOL_NAME = new RegExp(
  `^${TOOL_NAME_CHARACTER_CLASS}{1,${String(TOOL_NAME_MAX_LENGTH)}}$`,
);

/** What an ops route served as a tool declares about the tool. */
export interface OpsRouteTool {
  /**
   * The tool's name, `[A-Za-z0-9_-]`, at most 64 characters, by convention
   * `ops-<area>-<verb>` such as `ops-deferrals-list`. `ops.mcp` names it to
   * expose it.
   */
  name: string;
  /** What the tool does, as the model reads it; also the route's description. */
  description: string;
}

/** What an ops route declares about itself. */
export interface OpsRouteOptions<I = HttpRequestBody> {
  /** The route id. */
  id: string;
  /** The tier whose setting decides who may call the route. */
  tier: keyof OpsTiers;
  /** The capability's own scope, granted beside the tier's scope. */
  scope: OpsScope;
  /**
   * Whether the tier's scope admits a caller too. Default `true`. `false`
   * for a read the tier must not hand out wholesale, such as the stored
   * headers and body of an exchange: only {@link scope} admits, also on an
   * open tier, where the route then refuses every caller without it.
   */
  tierGrants?: boolean;
  /** Path under `/ops`, such as `/deferrals`. */
  path: string;
  /** Default `GET`. A `GET` or `HEAD` route is tagged `read-only`. */
  method?: HttpMethod;
  /**
   * Route-scope operations, declared before the source as on any route:
   * `.throttle()`, `.cache()`, `.timeout()` and the rest of the chain.
   */
  prepare?: (route: OpsRoutePrepare) => OpsRoutePrepare;
  /**
   * The body schema. On a method without a body (`GET`) the query string
   * and the path parameters are the body (`queryAsBody`), so this one
   * schema validates the http call and, with {@link tool}, the tool's
   * arguments alike. A query string carries every value as text and a tool
   * call carries JSON, so the schema must accept both forms of each field.
   */
  input?: StandardSchemaV1<unknown, I>;
  /**
   * Serve the route as a tool too, when `ops.mcp` names it and a plugin
   * serves tools (`mcpPlugin()`). Needs {@link input} and a method without
   * a body. A route whose tier is open (`true`) is not served as a tool.
   */
  tool?: OpsRouteTool;
}

/**
 * How the ops plugin's own dispatch route meets the door, kept apart from
 * {@link OpsRouteOptions} so no contributed route can claim it: `answersFor`
 * names the path parameter of the route it runs on the caller's behalf,
 * `rawBody` keeps the request bytes, `respond` builds the answer.
 */
interface OpsRouteDoor {
  answersFor: string;
  rawBody: boolean;
  respond: HttpResponder;
}

/** The route before its source, as {@link OpsRouteOptions.prepare} sees it. */
export type OpsRoutePrepare = PreFromBuilder<RootState>;

/**
 * The start of an ops route: `craft()` with the id, `hidden` visibility, the
 * ops and read-only tags and the tier's authorization applied, and the ops
 * mount as its source.
 */
function startOpsRoute<I>(
  mount: string,
  scopes: readonly string[] | undefined,
  options: OpsRouteOptions<I>,
  exposed: OpsRouteTool | undefined,
  door?: OpsRouteDoor,
): OpsRouteStart<I> {
  const method = options.method ?? "GET";
  const tags = isReadOnly(method) ? [OPS_TAG, "read-only"] : [OPS_TAG];
  let base: OpsRoutePrepare = craft()
    .id(options.id)
    .visibility("hidden")
    .tag(tags);
  if (options.tool !== undefined) {
    base = base.description(options.tool.description);
  }
  const prepared = options.prepare ? options.prepare(base) : base;
  const gated =
    scopes === undefined
      ? prepared
      : prepared.authorize({ anyScope: [...scopes] });
  const source = {
    mount,
    path: options.path,
    method,
    ...(options.input !== undefined &&
    METHODS_WITHOUT_BODY.has(method.toUpperCase())
      ? { queryAsBody: true }
      : {}),
  };
  const opened = (
    options.input === undefined
      ? gated
      : gated.input({ body: options.input as StandardSchemaV1 })
  ) as OpsRoutePrepare;
  const http_ =
    door === undefined
      ? http(source)
      : dispatchingHttpSource(
          { ...source, rawBody: door.rawBody, respond: door.respond },
          door.answersFor,
        );
  const start = exposed
    ? opened.from(http_, toolSource({ name: exposed.name }))
    : opened.from(http_);
  return start as unknown as OpsRouteStart<I>;
}

function isReadOnly(method: HttpMethod): boolean {
  const verb = method.toUpperCase();
  return verb === "GET" || verb === "HEAD";
}

/**
 * What {@link opsRoute} hands the plugin to finish the route with: the
 * route after its source, its body the {@link OpsRouteOptions.input}
 * schema's output, or the raw http body without one.
 */
export type OpsRouteStart<B = HttpRequestBody> = Retyped<
  RouteBuilder<RootState>,
  SetBody<RootState, B>
>;

/**
 * Register an ops capability as a route on the ops mount, from a plugin's
 * `bind`.
 *
 * The tier keeps its meaning: unset or `false` registers nothing, so the
 * path answers the mount's 404; `true` puts no `.authorize()` on the route,
 * so it admits anonymous callers as the tier does; a scope string admits a
 * caller carrying either the capability's own `scope` or the tier's, which
 * is how an operator hands out one capability without the whole tier, and
 * the capability scope is then listed in the `/ops` discovery document.
 * `tierGrants: false` drops the tier's scope, open tier included, so only
 * the capability's own scope admits. The
 * route is `hidden`, tagged `ops` (left out of the telemetry store by
 * default) and `read-only` for a `GET` or `HEAD`, and runs the whole route chain:
 * `.throttle()`, `.cache()` and the rest apply as on any route.
 *
 * With `input`, the read declares its arguments; on a method without a body
 * the query string and the path parameters are that body, so one schema
 * serves the path and, with `tool`, the MCP tool of the same route, which
 * `ops.mcp` decides whether to expose.
 *
 * Does nothing in an application with no ops plugin; the plugin declares
 * `optional: [OPS]` either way.
 *
 * @example
 * ```ts
 * opsRoute(c, { id: "ops.queues.list", tier: "introspection", scope: "ops:queues:read", path: "/queues" },
 *   (route) => route.transform(() => listQueues()))
 * ```
 *
 * @param c - The contributing plugin's context
 * @param options - Id, tier, scope, tierGrants, path, method, input and tool
 * @param finish - Completes the route from its start
 * @returns Whether the route was registered
 * @throws RC5053 when `scope` is not `ops:<area>:<verb>`, `path` does not
 *   start with a literal segment, or `tool` has a bad name or no `input`
 */
export function opsRoute<I = HttpRequestBody>(
  c: Pick<PluginContext, "lookup" | "routes">,
  options: OpsRouteOptions<I>,
  finish: (route: OpsRouteStart<I>) => { build(): RouteDefinition[] },
): boolean {
  validateOpsRoute(options);
  const ops = c.lookup(OPS);
  if (ops === undefined) return false;
  return register(ops, c.routes, options, finish);
}

/**
 * {@link opsRoute} over an ops service already in hand, for the ops plugin
 * itself: it provides {@link OPS} and so cannot look it up.
 *
 * @internal
 */
export function registerOpsRoute<I = HttpRequestBody>(
  ops: OpsService,
  routes: PluginContext["routes"],
  options: OpsRouteOptions<I>,
  finish: (route: OpsRouteStart<I>) => { build(): RouteDefinition[] },
  door?: OpsRouteDoor,
): boolean {
  validateOpsRoute(options);
  return register(ops, routes, options, finish, door);
}

/** Reject a scope or path an ops route may not take. */
function validateOpsRoute<I>(options: OpsRouteOptions<I>): void {
  const tool = options.tool;
  if (tool !== undefined) {
    if (!TOOL_NAME.test(tool.name)) {
      throw rcError("RC5053", undefined, {
        message: `Ops route "${options.id}": tool name "${tool.name}" must match [A-Za-z0-9_-]{1,64}, such as "ops-deferrals-list".`,
      });
    }
    if (options.input === undefined) {
      throw rcError("RC5053", undefined, {
        message: `Ops route "${options.id}": the tool "${tool.name}" needs an input schema, which validates the query string and the tool's arguments alike.`,
      });
    }
    const method = (options.method ?? "GET").toUpperCase();
    if (!METHODS_WITHOUT_BODY.has(method)) {
      throw rcError("RC5053", undefined, {
        message: `Ops route "${options.id}": the tool "${tool.name}" is on ${method}, and only a read without a body is served as a tool.`,
      });
    }
  }
  if (!OPS_SCOPE.test(options.scope)) {
    throw rcError("RC5053", undefined, {
      message: `Ops route "${options.id}": scope "${options.scope}" must read ops:<area>:<verb>, lowercase, such as "ops:deferrals:read".`,
    });
  }
  if (options.path.split("/").some((part) => part.startsWith("*"))) {
    throw rcError("RC5053", undefined, {
      message: `Ops route "${options.id}": path "${options.path}" may not hold a rest segment, because it would also answer the shorter ops paths beside it.`,
    });
  }
  const segment = options.path.replace(/^\/+/, "").split("/")[0] ?? "";
  if (segment === "" || segment.startsWith(":")) {
    throw rcError("RC5053", undefined, {
      message: `Ops route "${options.id}": path "${options.path}" must start with a literal segment, because /ops itself is no capability and a parameter there would answer for every other ops path.`,
    });
  }
}

/** The ops routes each ops service has registered, by method. */
const claimed = new WeakMap<
  OpsService,
  Array<{ id: string; method: string; segments: string[] }>
>();

/**
 * Refuse an ops route whose path could answer a request another ops route
 * of the same method serves. The http router ranks a literal segment over
 * a parameter, so `GET /routes/stats` would quietly take the describe of a
 * route whose id is `stats`, under its own tier. An identical shape is
 * left to the http source, which refuses duplicates at boot.
 */
function claimPath<I>(ops: OpsService, options: OpsRouteOptions<I>): void {
  const method = (options.method ?? "GET").toUpperCase();
  const segments = options.path.split("/").filter((part) => part !== "");
  const shape = (parts: string[]) =>
    parts.map((part) => (part.startsWith(":") ? ":" : part)).join("/");
  const held = claimed.get(ops) ?? [];
  for (const other of held) {
    if (other.method !== method) continue;
    if (other.segments.length !== segments.length) continue;
    if (shape(other.segments) === shape(segments)) continue;
    const overlaps = segments.every(
      (part, i) =>
        part === other.segments[i] ||
        part.startsWith(":") ||
        other.segments[i]!.startsWith(":"),
    );
    if (overlaps) {
      throw rcError("RC5053", undefined, {
        message: `Ops route "${options.id}": ${method} /ops/${segments.join("/")} overlaps ops route "${other.id}" at /ops/${other.segments.join("/")}, so one would answer requests meant for the other.`,
      });
    }
  }
  held.push({ id: options.id, method, segments });
  claimed.set(ops, held);
}

function register<I>(
  ops: OpsService,
  routes: PluginContext["routes"],
  options: OpsRouteOptions<I>,
  finish: (route: OpsRouteStart<I>) => { build(): RouteDefinition[] },
  door?: OpsRouteDoor,
): boolean {
  const tier = ops.tier(options.tier);
  const exposed =
    options.tool !== undefined && ops.offerTool(options.tool.name, tier)
      ? options.tool
      : undefined;
  if (tier === undefined || tier === false) return false;
  claimPath(ops, options);
  const scopes =
    options.tierGrants === false
      ? [options.scope]
      : tier === true
        ? undefined
        : [options.scope, tier];
  const start = startOpsRoute(ops.mount, scopes, options, exposed, door);
  routes.register(...finish(start).build());
  if (scopes !== undefined) ops.advertiseScope(options.scope);
  return true;
}
