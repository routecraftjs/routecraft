import type { CraftContext } from "../../context";
import { rcError } from "../../error";
import { OperationType } from "../../exchange";
import { nestedStepsOf, routeCanDefer } from "../../kernel/continuation/sites";
import type { RouteDefinition } from "../../route";
import type { Adapter, Step } from "../../types";
import type { Source, Subscription } from "../../operations/from";
import {
  HTTP,
  type HttpMountRuntime,
  type HttpRouteAnswers,
  type HttpRouteEntry,
} from "../../plugins/http/registry";
import {
  compilePathMatcher,
  type PathMatcher,
} from "../../plugins/http/path-matcher";
import { METHODS_WITHOUT_BODY } from "../../plugins/http/body-parser";
import { invalidSignatureOptionsReason } from "../../plugins/http/webhook-signature";
import type {
  HttpMethod,
  HttpRequestBody,
  HttpResponder,
  HttpResponseDocs,
  HttpServerOptions,
} from "./types";

const HTTP_METHODS: ReadonlySet<string> = new Set([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
]);

/**
 * Resolve the route's method, defaulting to GET and upper-casing so an
 * untyped JS caller passing `method: "post"` matches the dispatcher's
 * uppercase comparison instead of silently registering a route that can
 * never match a request. Anything outside the supported set (including
 * non-strings squeezed past the types) fails RC5003 at the http({...})
 * call site rather than registering a dead route.
 */
function normalizeMethod(options: HttpServerOptions): HttpMethod {
  const method = options.method ?? "GET";
  const normalized =
    typeof method === "string" ? method.toUpperCase() : undefined;
  if (normalized === undefined || !HTTP_METHODS.has(normalized)) {
    throw rcError("RC5003", undefined, {
      message: `http() source: invalid method ${String(method)}. Allowed: ${[...HTTP_METHODS].map((m) => `"${m}"`).join(", ")}.`,
    });
  }
  return normalized as HttpMethod;
}

/**
 * Refuse a `respond` that is not callable. An options object built
 * programmatically (or by an untyped caller) would otherwise register a route
 * whose responder throws on the first request, which is a 500 per delivery
 * rather than a boot failure.
 */
function assertRespondCallable(options: HttpServerOptions): void {
  if (options.respond !== undefined && typeof options.respond !== "function") {
    throw rcError("RC5003", undefined, {
      message: `http() source: respond must be a function, received ${typeof options.respond}. It is called once per request and returns the response to send, e.g. respond: () => ({ status: 202 }).`,
    });
  }
}

/** Refuse a documented status no HTTP answer can have. */
function assertResponseDocs(options: HttpServerOptions): void {
  for (const status of Object.keys(options.responses ?? {})) {
    if (/^[1-5](\d\d|XX)$/.test(status)) continue;
    throw rcError("RC5003", undefined, {
      message: `http() source: responses has the key "${status}", which is not a status. Use a status such as "409", or a class such as "4XX".`,
    });
  }
}

const DROPPING_OPERATIONS: ReadonlySet<OperationType> = new Set([
  OperationType.FILTER,
  OperationType.SAMPLE,
  OperationType.DEBOUNCE,
  OperationType.DEDUPE,
  OperationType.CHOICE,
]);

function mayDrop(steps: ReadonlyArray<Step<Adapter>>): boolean {
  return steps.some(
    (step) =>
      DROPPING_OPERATIONS.has(step.operation) ||
      nestedStepsOf(step).some(
        (nested) => nested.rejoins === true && mayDrop(nested.steps),
      ),
  );
}

/** What the route's definition says it can answer. */
function answersOf(
  definition: RouteDefinition | undefined,
  context: CraftContext,
  checksCaller: boolean,
): HttpRouteAnswers {
  return {
    alwaysHasBody: definition?.discovery?.output?.body !== undefined,
    drops: definition !== undefined && mayDrop(definition.steps),
    defers: definition !== undefined && routeCanDefer(definition, context),
    checksInput: definition?.discovery?.input !== undefined,
    checksCaller,
    limitsRate: (definition?.throttle?.length ?? 0) > 0,
  };
}

/**
 * Join a mount prefix and a mount-relative route path into the full request
 * pattern. `"/"` plus `"/orders"` is `/orders`; `"/api"` plus `"/orders"`
 * is `/api/orders`.
 */
function joinMountPath(mountPath: string, routePath: string): string {
  const prefix = mountPath === "/" ? "" : mountPath.replace(/\/+$/, "");
  const suffix = routePath.startsWith("/") ? routePath : `/${routePath}`;
  return `${prefix}${suffix}` || "/";
}

/**
 * Source adapter exposed by `http({ path, method })` when used with
 * `.from(...)`. Registers itself in the http plugin's registry on
 * subscribe; deregisters on abort. The plugin owns the listener, the auth
 * middleware, and the dispatcher -- this adapter is just the entry that
 * tells the dispatcher "this route claims this path/method".
 */
export class HttpSourceAdapter implements Source<HttpRequestBody> {
  readonly adapterId = "routecraft.adapter.http.source";

  /**
   * @param options - The `http()` source options
   * @param answersFor - Internal: see {@link HttpRouteEntry.answersFor}
   */
  constructor(
    private readonly options: HttpServerOptions,
    private readonly answersFor?: string,
  ) {
    // Validate the method unconditionally so an unsupported or non-string
    // method fails here, not as a dead route at subscribe time.
    normalizeMethod(options);
    assertRespondCallable(options);
    assertResponseDocs(options);

    // Auth is mount-owned; the removed per-route auth modes fail loudly so
    // an untyped caller migrating from 0.6 learns the new model instead of
    // silently keeping a knob that no longer exists.
    const legacyAuth = (options as { auth?: unknown }).auth;
    if (legacyAuth !== undefined) {
      throw rcError("RC5003", undefined, {
        message:
          "http() source: per-route `auth` was removed. The mount decides authentication: put public routes on a mount with `auth: false`, walled routes on a mount with a validator, and use `.authorize()` on a route that needs identity on a public mount.",
      });
    }

    if (options.mount !== undefined && options.mount.length === 0) {
      throw rcError("RC5003", undefined, {
        message: "http() source: mount name must not be empty",
      });
    }

    if (options.queryAsBody === true) {
      const method = normalizeMethod(this.options);
      if (!METHODS_WITHOUT_BODY.has(method)) {
        throw rcError("RC5003", undefined, {
          message: `http() source: queryAsBody needs a method without a body, got "${method}". A ${method} carries its own body; read the query from routecraft.http.query instead.`,
        });
      }
    }

    if (options.signature !== undefined) {
      // The body parser skips METHODS_WITHOUT_BODY entirely, which would
      // silently skip verification too. A signature gate on a route that
      // never has a body to sign is a configuration error; fail at the
      // http({...}) call site, not at the first delivery. Checking the
      // shared set (not a local copy) keeps this guard in lockstep with
      // the parser's skip.
      const method = normalizeMethod(this.options);
      if (METHODS_WITHOUT_BODY.has(method)) {
        throw rcError("RC5003", undefined, {
          message: `http() source: signature verification requires a body-bearing method, got "${method}". Webhook providers sign the request body; use POST, PUT, or PATCH.`,
        });
      }
      const invalid = invalidSignatureOptionsReason(options.signature);
      if (invalid !== null) {
        throw rcError("RC5003", undefined, {
          message: `http() source: ${invalid}`,
        });
      }
    }
  }

  async subscribe(sub: Subscription<HttpRequestBody>): Promise<void> {
    await subscribeHttpEntry(sub, {
      label: "http() source",
      method: normalizeMethod(this.options),
      path: this.options.path,
      mount: this.options.mount,
      rawBody: this.options.rawBody ?? false,
      ...(this.options.queryAsBody === true ? { queryAsBody: true } : {}),
      signature: this.options.signature,
      respond: this.options.respond,
      ...(this.options.responses !== undefined
        ? { responses: this.options.responses }
        : {}),
      ...(this.answersFor !== undefined ? { answersFor: this.answersFor } : {}),
      batchRefusal:
        "http() source: respond cannot be combined with a batching route. A batched message waits in the buffer instead of running, so it is not in-flight work and a graceful shutdown discards it, while the responder has already answered. Drop .batch() from this route, or drop respond and let the framework answer with the pipeline's result.",
    });
  }
}

/**
 * What a source registers on an http mount: one entry, plus how it is
 * answered. Shared by `http()` and `site()`, so the mount lookup, the
 * duplicate checks and the registry lifetime are decided once.
 *
 * @internal
 */
export interface HttpEntrySpec {
  /** Names the source in error messages, e.g. `"http() source"`. */
  readonly label: string;
  readonly method: HttpMethod;
  /** Path relative to the mount prefix. */
  readonly path: string;
  readonly mount: string | undefined;
  readonly rawBody: boolean;
  /** See {@link HttpServerOptions.queryAsBody}. */
  readonly queryAsBody?: boolean;
  readonly signature: HttpServerOptions["signature"];
  readonly respond: HttpResponder | undefined;
  /** See {@link HttpServerOptions.responses}. */
  readonly responses?: HttpResponseDocs;
  /** Refusal message when a responder meets a batching consumer. */
  readonly batchRefusal: string;
  /** The entry serves pages a browser loads (`site()`). */
  readonly document?: boolean;
  /** See {@link HttpRouteEntry.answersFor}. */
  readonly answersFor?: string;
  /**
   * Runs once the mount is resolved, before the entry registers: whatever
   * the route needs before it can answer (a site reads its files here).
   * Returns the handler to register in place of the plain emit.
   */
  readonly prepare?: (input: {
    readonly mount: HttpMountRuntime;
    readonly matcher: PathMatcher;
    readonly requiresPrincipal: boolean;
    readonly emit: HttpRouteEntry["handler"];
  }) => Promise<HttpRouteEntry["handler"]> | HttpRouteEntry["handler"];
}

/**
 * Resolve the mount, register one entry in its registry, and hold it until
 * the route aborts.
 *
 * @internal
 */
export async function subscribeHttpEntry<T>(
  sub: Subscription<T>,
  spec: HttpEntrySpec,
): Promise<void> {
  const { context, meta } = sub;
  const mounts = context.lookup(HTTP)?.mounts;
  if (!mounts) {
    throw rcError("RC5003", undefined, {
      message: `${spec.label} requires the http plugin. Add \`servers: { default: { port: 8080 } }, http: {}\` to defineProject({...}).`,
    });
  }

  // No silent fallback: an omitted `mount` resolves only to a mount
  // literally named "default", so a forgotten mount name can never land a
  // route on an unintended surface.
  const mountName = spec.mount ?? "default";
  const mount = mounts.get(mountName);
  if (!mount) {
    const names = [...mounts.keys()].map((n) => `"${n}"`).join(", ");
    throw rcError("RC5003", undefined, {
      message:
        spec.mount === undefined
          ? `${spec.label}: no mount named "default" exists; declare mount explicitly. Configured mounts: ${names}.`
          : `${spec.label}: mount "${mountName}" is not configured. Configured mounts: ${names}.`,
    });
  }
  const registry = mount.registry;

  if (spec.respond !== undefined && meta?.bufferedConsumer === true) {
    // A buffering consumer defers the message instead of starting the
    // pipeline, so the route never counts it as in flight and a graceful
    // shutdown drains past it: an answer already sent would outlive the
    // delivery. Whether a responder awaits the pipeline is decided inside
    // the function at request time, so the refusal covers every responder.
    throw rcError("RC5003", undefined, { message: spec.batchRefusal });
  }

  const method = spec.method;
  // Route paths are relative to the mount prefix; the matcher covers the
  // full request path so dispatch and OpenAPI need no join at read time.
  const matcher = compilePathMatcher(joinMountPath(mount.path, spec.path));
  const routeId = meta?.routeId ?? `http:${method}:${matcher.pattern}`;
  const requiresPrincipal = meta?.requiresPrincipal === true;

  // Two patterns of the same shape match exactly the same paths, so neither
  // could ever be more specific than the other: refuse the tie.
  const assertUnclaimed = (): void => {
    if (registry.has(routeId)) {
      throw rcError("RC5003", undefined, {
        message: `${spec.label}: duplicate route id "${routeId}"`,
      });
    }
    for (const existing of registry.values()) {
      if (
        existing.method === method &&
        existing.matcher.shape === matcher.shape
      ) {
        throw rcError("RC5003", undefined, {
          message: `${spec.label}: duplicate route ${method} ${matcher.shape} (already claimed by "${existing.routeId}")`,
        });
      }
    }
  };
  assertUnclaimed();

  const emit: HttpRouteEntry["handler"] = (body, headers) =>
    sub.emit({
      message: body as T,
      ...(headers ? { headers } : {}),
    });
  const handler =
    spec.prepare === undefined
      ? emit
      : await spec.prepare({ mount, matcher, requiresPrincipal, emit });

  const entry: HttpRouteEntry = {
    routeId,
    method,
    matcher,
    requiresPrincipal,
    rawBody: spec.rawBody,
    ...(spec.queryAsBody === true ? { queryAsBody: true } : {}),
    signature: spec.signature,
    respond: spec.respond,
    answers: answersOf(
      context.getRouteById(routeId)?.definition,
      context,
      requiresPrincipal || mount.walled || spec.signature !== undefined,
    ),
    ...(spec.responses !== undefined ? { responses: spec.responses } : {}),
    discovery: meta?.discovery,
    visibility: meta?.visibility ?? "public",
    registeredBy: meta?.registeredBy ?? { kind: "app" },
    ...(spec.document === true ? { document: true } : {}),
    ...(spec.answersFor !== undefined ? { answersFor: spec.answersFor } : {}),
    handler,
  };
  // Routes start concurrently, so another may have registered while
  // `prepare` awaited.
  assertUnclaimed();
  registry.set(routeId, entry);

  if (!sub.signal.aborted) sub.ready();

  // Hold the subscription open until the route is aborted. The dispatcher
  // calls the entry's handler for each incoming request; no per-request
  // work happens here.
  await new Promise<void>((resolve) => {
    if (sub.signal.aborted) {
      registry.delete(routeId);
      resolve();
      return;
    }
    sub.signal.addEventListener(
      "abort",
      () => {
        registry.delete(routeId);
        resolve();
      },
      { once: true },
    );
  });
}
