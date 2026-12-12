import type { Plugin, PluginContext } from "../../kernel/plugin.ts";
import { rcError } from "../../error";
import type {
  HttpAuth,
  HttpMountDefinition,
  HttpPluginOptions,
} from "../../adapters/http/types";
import { apiKeyLocationOf, missingCredentialReason } from "./auth";
import {
  buildReadyResponse,
  createBuiltins,
  createOpenApiGatedHandler,
} from "./builtins";
import {
  createDispatcher,
  type AuthAwareBuiltins,
  type GatedBuiltins,
  type RequestCompletedHandler,
} from "./dispatcher";
import { HTTP, type HttpMountRuntime, type HttpRouteView } from "./registry";
import type { HttpOpenApiInfo } from "./openapi";
import type { HttpWebhookSignatureRejection } from "./webhook-signature";
import { findPackageInfo } from "./package-info";
import { requireWebIngress, WEB_INGRESS } from "../server/registry.ts";
import { normalizeStaticPathPrefix } from "../server/mount-path.ts";
import type { PathClaim, WebIngress } from "../server/types.ts";
import { staticPathPrefix } from "./path-matcher.ts";
import { resolveMaxBodySize } from "./max-body-size.ts";
import {
  TRACE_CONTEXT_MODES,
  isTraceContextMode,
  type TraceContextMode,
} from "../../trace-context.ts";

/** Resolved per-mount config after the single-mount sugar is normalised. */
interface ResolvedMount {
  readonly name: string;
  readonly path: string;
  readonly server: string;
  readonly auth: HttpAuth | false | undefined;
  readonly traceContext: TraceContextMode;
}

/**
 * HTTP plugin. Owns the route registries and request dispatchers for its
 * path-scoped mounts, registered on a named server (the listener itself
 * belongs to `defineProject({ servers })`). Materialised by the config
 * applier so users typically configure it via `defineProject({ http: {...} })`
 * rather than pushing it onto `config.plugins`. The function is still
 * exported for advanced users who want to wire it manually.
 *
 * The mount is the authentication wall: a mount with an effective validator
 * (its own `auth`, or the server's) requires a valid credential for every
 * route; `auth: false` removes the wall while keeping the inherited validator
 * reachable, so routes never see credentials except those that declare
 * `.authorize()`, which pull verification through it.
 *
 * Lifecycle:
 *   - `bind(c)`: provide the mount table as {@link HTTP}, and mount each
 *     dispatcher on its mount's named server.
 *   - `stop(c)`: unmount the dispatchers and clear the registries.
 */
export function httpPlugin(options: HttpPluginOptions): Plugin {
  const { mounts: mountsResolved, declined, maxBodySize } = validate(options);

  const perRequestEnabled = options.events?.perRequest ?? true;

  // Built-ins config: every endpoint takes the same {enabled, requireAuth}
  // shape. Defaults differ per endpoint (see HttpBuiltinOptions JSDoc).
  const healthEnabled = options.builtins?.health?.enabled ?? true;
  const readyEnabled = options.builtins?.ready?.enabled ?? true;
  const readyRequireAuth = options.builtins?.ready?.requireAuth ?? true;
  const openapiEnabled = options.builtins?.openapi?.enabled ?? true;
  const openapiRequireAuth = options.builtins?.openapi?.requireAuth ?? false;

  // Resolve the OpenAPI `info` block once: auto-detect `title` (name) and
  // `version` from the nearest package.json, then layer the caller's
  // explicit overrides on top. Description / contact / license are NOT
  // auto-pulled (see HttpOpenApiInfo JSDoc for the security rationale).
  // Skip the fs walk entirely when openapi is disabled.
  const openapiInfoOverride = options.builtins?.openapi?.info;
  const pkg = openapiEnabled ? findPackageInfo() : {};
  const openapiInfo: HttpOpenApiInfo = {
    ...(pkg.name !== undefined ? { title: pkg.name } : {}),
    ...(pkg.version !== undefined ? { version: pkg.version } : {}),
    ...(openapiInfoOverride ?? {}),
  };

  // Mount tables and unmounts belong to the application that bound this
  // descriptor: one descriptor may serve two contexts, and a table in the
  // closure would hand one listener the other's routes and let one stop
  // tear the other down.
  const runtimes = new WeakMap<
    PluginContext,
    {
      unmounts: Array<() => void>;
      mountRuntimes: Map<string, HttpMountRuntime>;
      /** Configured mounts plus those plugins added through {@link HTTP}. */
      mounts: ResolvedMount[];
      /** Declined names a plugin actually offered, so start() can spot typos. */
      declinedOffers: Set<string>;
    }
  >();

  // Built-ins (/health, /ready, /openapi.json) serve only from the "default"
  // mount when it owns the "/" catch-all, and report routes across every
  // mount ON THAT MOUNT'S SERVER only. Aggregating across servers would
  // publish an internal listener's route inventory and schemas through the
  // public listener's OpenAPI document.
  const routesOnServer = (
    mounts: readonly ResolvedMount[],
    mountRuntimes: ReadonlyMap<string, HttpMountRuntime>,
    server: string,
  ): HttpRouteView => ({
    get size() {
      let total = 0;
      for (const mount of mounts) {
        if (mount.server !== server) continue;
        total += mountRuntimes.get(mount.name)!.registry.size;
      }
      return total;
    },
    *values() {
      for (const mount of mounts) {
        if (mount.server !== server) continue;
        yield* mountRuntimes.get(mount.name)!.registry.values();
      }
    },
  });

  return {
    id: "routecraft.http",
    secretHeaders: ["routecraft.http.cookies"],
    requires: [WEB_INGRESS],
    provides: [HTTP],
    async bind(c: PluginContext) {
      const unmounts: Array<() => void> = [];
      const mountRuntimes = new Map<string, HttpMountRuntime>();
      const mounts = [...mountsResolved];
      const declinedOffers = new Set<string>();
      /** Every offered name, accepted or not, by the plugin that offered it. */
      const offeredBy = new Map<string, string>();
      for (const mount of mounts) {
        mountRuntimes.set(mount.name, {
          path: mount.path,
          registry: new Map(),
        });
      }
      runtimes.set(c, { unmounts, mountRuntimes, mounts, declinedOffers });

      const onRequestCompleted: RequestCompletedHandler | undefined =
        perRequestEnabled
          ? (event) => c.emit("plugin:http:request:completed", { ...event })
          : undefined;

      // Streaming responses are the one kind of in-flight request that can
      // outlive any sensible grace window, because nothing about them says
      // when they end. `context:stopping` is emitted before sources are
      // closed, so every open stream hears the shutdown first and the
      // listener's graceful close finds nothing left to drain.
      const shutdown = new AbortController();
      unmounts.push(
        c.observe("context:stopping", () => {
          shutdown.abort(new Error("Context is stopping"));
        }),
      );

      // All server names resolve before anything mounts, so a misspelt
      // `server` on the third mount cannot leave the first two registered on
      // a context whose boot then fails; the unwind is not guaranteed to
      // reach this plugin's teardown.
      const ingressMap = c.require(WEB_INGRESS);
      const ingresses = new Map(
        mounts.map((mount) => [
          mount.name,
          requireWebIngress(ingressMap, mount.server),
        ]),
      );
      for (const mount of mounts) {
        mountOne(mount, ingresses.get(mount.name)!);
      }

      c.provide(HTTP, {
        mounts: mountRuntimes,
        addMount(name, definition, plugin) {
          if (!name) {
            throw rcError("RC5003", undefined, {
              message: `httpPlugin: ${plugin} offered a mount with an empty name.`,
            });
          }
          const earlier = offeredBy.get(name);
          if (earlier !== undefined) {
            throw rcError("RC5003", undefined, {
              message: `httpPlugin: mount "${name}" was offered twice, by ${earlier} and by ${plugin}.`,
            });
          }
          offeredBy.set(name, plugin);
          const configured = mounts.find((mount) => mount.name === name);
          if (configured !== undefined) {
            c.logger.info(
              {
                mount: name,
                plugin,
                server: configured.server,
                path: configured.path,
                auth: ingresses.get(name)!.resolveMountAuth(configured.auth)
                  .walled
                  ? "walled"
                  : "public",
              },
              "Configured http mount replaces the mount a plugin offered",
            );
            return {
              outcome: "replaced",
              server: configured.server,
              path: configured.path,
            };
          }
          if (declined.has(name)) {
            declinedOffers.add(name);
            c.logger.info(
              { mount: name, plugin },
              "Http mount a plugin offered is declined in config",
            );
            return { outcome: "declined" };
          }
          const site = `httpPlugin: mount "${name}" offered by ${plugin}`;
          const mount = resolveMount(
            name,
            definition,
            site,
            traceContextModeOf(options.traceContext, "httpPlugin"),
          );
          const { path, server } = mount;
          if (path === "/") {
            throw rcError("RC5003", undefined, {
              message: `${site}: a plugin may not add the "/" catch-all. Offer a prefix such as "/oauth".`,
            });
          }
          const clash = mounts.find(
            (existing) => existing.server === server && existing.path === path,
          );
          if (clash !== undefined) {
            throw rcError("RC5003", undefined, {
              message: `${site}: path "${path}" on servers.${server} is already mount "${clash.name}".`,
            });
          }
          const ingress = requireWebIngress(ingressMap, server);
          mounts.push(mount);
          mountRuntimes.set(name, { path, registry: new Map() });
          mountOne(mount, ingress);
          c.logger.info(
            {
              mount: name,
              plugin,
              server,
              path,
              auth: ingress.resolveMountAuth(mount.auth).walled
                ? "walled"
                : "public",
            },
            "Plugin added an http mount",
          );
          return { outcome: "added", server, path };
        },
      });

      function mountOne(mount: ResolvedMount, ingress: WebIngress): void {
        const runtime = mountRuntimes.get(mount.name)!;
        const mountId =
          mount.name === "default" ? "http" : `http:${mount.name}`;

        // The shared ingress emits auth:success / auth:rejected when the
        // `authenticate` thunk resolves an admit or a reject; `absent` is
        // neither, so the missing-credential 401 the dispatcher synthesises
        // on a walled mount (or an authorize-pull route) would otherwise be
        // invisible. This hook is the one place that case can still raise
        // the event. Built per mount so every rejection path on one surface
        // reports the same `source` the thunk's events carry.
        const onAuthAbsent = (scheme: string) => {
          c.emit("auth:rejected", {
            reason: missingCredentialReason(scheme),
            scheme,
            source: mountId,
          });
        };

        // Signature rejections surface through the same auth:rejected event
        // as credential failures. Wired unconditionally (unlike onAuthAbsent)
        // because the per-route signature gate is independent of the mount
        // wall; a webhook endpoint typically lives on a public mount.
        const onSignatureRejected = (reason: HttpWebhookSignatureRejection) => {
          c.emit("auth:rejected", {
            reason,
            scheme: "signature",
            source: mountId,
          });
        };

        // The effective-auth rule lives in the registry; these are facts.
        const mountAuth = ingress.resolveMountAuth(mount.auth);
        const walled = mountAuth.walled;
        const isDefaultRoot = mount.name === "default" && mount.path === "/";
        const authConfigured = walled;
        const serverRoutes = routesOnServer(
          mounts,
          mountRuntimes,
          mount.server,
        );

        // Built-ins layering (default-root mount only). See the matrix in
        // HttpBuiltinOptions: /ready and /openapi.json gate on the mount
        // wall being configured.
        const readyLayer: "off" | "public-full" | "auth-aware" =
          !isDefaultRoot || !readyEnabled
            ? "off"
            : readyRequireAuth && authConfigured
              ? "auth-aware"
              : "public-full";
        const openapiServedPublic =
          isDefaultRoot &&
          openapiEnabled &&
          (!openapiRequireAuth || !authConfigured);
        const openapiServedGated =
          isDefaultRoot &&
          openapiEnabled &&
          openapiRequireAuth &&
          authConfigured;

        const builtins = createBuiltins({
          registry: serverRoutes,
          serveHealth: isDefaultRoot && healthEnabled,
          ready: readyLayer === "public-full" ? "full" : "off",
          serveOpenApi: openapiServedPublic,
          openapiInfo,
        });

        const authAwareBuiltins: AuthAwareBuiltins | undefined =
          readyLayer === "auth-aware"
            ? {
                paths: new Set(["/ready"]),
                handler: (_req, pathname, isAuthenticated) =>
                  pathname === "/ready"
                    ? buildReadyResponse(serverRoutes, isAuthenticated)
                    : null,
              }
            : undefined;

        const gatedBuiltins: GatedBuiltins | undefined = openapiServedGated
          ? {
              paths: new Set(["/openapi.json"]),
              handler: createOpenApiGatedHandler(serverRoutes, openapiInfo),
            }
          : undefined;

        const apiKeyAt = apiKeyLocationOf(mount.auth);
        const dispatcher = createDispatcher({
          registry: runtime.registry,
          walled,
          maxBodySize,
          builtins,
          ...(authAwareBuiltins !== undefined ? { authAwareBuiltins } : {}),
          ...(gatedBuiltins !== undefined ? { gatedBuiltins } : {}),
          ...(onRequestCompleted !== undefined ? { onRequestCompleted } : {}),
          shutdownSignal: shutdown.signal,
          traceContext: mount.traceContext,
          ...(apiKeyAt !== undefined ? { apiKeyAt } : {}),
          onAuthAbsent,
          onSignatureRejected,
          logger: c.logger,
        });
        unmounts.push(
          ingress.mountHttp({
            id: mountId,
            // Forwarded verbatim, `false` included (see the plugin JSDoc).
            ...(mount.auth !== undefined ? { auth: mount.auth } : {}),
            claims: () => {
              // Routes that demand identity on an unwalled mount need a
              // validator in scope; with none anywhere the route can never
              // serve, so refuse at bind rather than 401 every request.
              if (!walled && !mountAuth.configured) {
                for (const entry of runtime.registry.values()) {
                  if (entry.requiresPrincipal) {
                    throw rcError("RC5003", undefined, {
                      message: `http mount "${mount.name}": route "${entry.routeId}" declares .authorize() but no validator is in scope. Set auth on the mount or on servers.${mount.server}.auth.`,
                    });
                  }
                }
              }
              const claims: PathClaim[] = [
                { kind: "prefix", path: mount.path },
              ];
              // Built-ins are answered inside this mount's dispatcher, so
              // without an explicit claim they are invisible to bind-time
              // validation and any other surface claiming the same path wins
              // silently on dispatch score instead of being refused.
              //
              // The ops surface is the deliberate exception: its `/health` is
              // a strict superset of the constant this one serves, so rather
              // than refusing the most natural pair of config keys
              // (`http: {}` alongside `ops: {}`) the built-in stands down and
              // lets ops answer. Every other collision still fails at bind.
              const opsOwnsHealth = ingress.hasMount("ops");
              for (const [path, enabled] of [
                ["/health", isDefaultRoot && healthEnabled && !opsOwnsHealth],
                ["/ready", isDefaultRoot && readyEnabled],
                ["/openapi.json", isDefaultRoot && openapiEnabled],
              ] as const) {
                if (enabled)
                  claims.push({ kind: "exact", path, methods: ["GET"] });
              }
              for (const entry of runtime.registry.values()) {
                claims.push({
                  kind: "pattern",
                  matcher: entry.matcher,
                  staticPrefix: staticPathPrefix(entry.matcher.pattern),
                  methods: [entry.method],
                });
              }
              return claims;
            },
            resourcePath: mount.path,
            handler: (request, mountContext) =>
              dispatcher(request, {
                authenticate: mountContext.authenticate,
                claimStreamingSlot: mountContext.claimStreamingSlot,
                resource: mountContext.resource,
              }),
          }),
        );
      }
    },
    start(c: PluginContext) {
      const runtime = runtimes.get(c);
      if (runtime === undefined) return;
      // Every bind has run, so every offer has been made: a declined name
      // nothing offered is a typo that would leave the mount it meant public.
      for (const name of declined) {
        if (runtime.declinedOffers.has(name)) continue;
        throw rcError("RC5003", undefined, {
          message: `httpPlugin: mounts.${name} is false, which declines a mount a plugin offers, but no plugin offered a mount named "${name}".`,
        });
      }
    },
    async stop(c: PluginContext) {
      const runtime = runtimes.get(c);
      if (runtime === undefined) return;
      const { unmounts, mountRuntimes } = runtime;
      for (const unmount of unmounts.splice(0)) {
        try {
          unmount();
        } catch (error) {
          c.logger.warn({ err: error }, "HTTP mount failed to unmount cleanly");
        }
      }
      for (const runtime of mountRuntimes.values()) {
        runtime.registry.clear();
      }
    },
  };
}

function validate(options: HttpPluginOptions): {
  mounts: ResolvedMount[];
  declined: ReadonlySet<string>;
  maxBodySize: number;
} {
  const removed = options as HttpPluginOptions & {
    port?: unknown;
    host?: unknown;
  };
  if (removed.port !== undefined || removed.host !== undefined) {
    throw rcError("RC5003", undefined, {
      message:
        'httpPlugin: `port` and `host` were removed. Define `servers.default: { host, port }` and use `http: { server: "default" }`.',
    });
  }
  if (options.server !== undefined && options.server.length === 0) {
    throw rcError("RC5003", undefined, {
      message: "httpPlugin: server name must not be empty",
    });
  }
  if (options.mounts !== undefined && options.auth !== undefined) {
    throw rcError("RC5003", undefined, {
      message:
        "httpPlugin: `auth` and `mounts` are mutually exclusive. Top-level `auth` is sugar for a single default mount; with `mounts`, set auth per mount.",
    });
  }
  if (options.mounts !== undefined && options.server !== undefined) {
    throw rcError("RC5003", undefined, {
      message:
        "httpPlugin: `server` and `mounts` are mutually exclusive. Top-level `server` is sugar for a single default mount; with `mounts`, set server per mount.",
    });
  }
  const maxBodySize = resolveMaxBodySize(options.maxBodySize, "httpPlugin");
  for (const name of ["health", "ready", "openapi"] as const) {
    const entry = options.builtins?.[name];
    if (entry === undefined) continue;
    // Guard against `builtins: { openapi: false as any }` slipping through:
    // without this check, apply() would silently fall back to the defaults
    // (and leave /openapi.json publicly exposed).
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw rcError("RC5003", undefined, {
        message: `httpPlugin: invalid builtins.${name} ${JSON.stringify(
          entry,
        )}. Pass an object with optional { enabled, requireAuth } fields.`,
      });
    }
    if (entry.enabled !== undefined && typeof entry.enabled !== "boolean") {
      throw rcError("RC5003", undefined, {
        message: `httpPlugin: invalid builtins.${name}.enabled ${JSON.stringify(
          entry.enabled,
        )}. Pass a boolean.`,
      });
    }
    if (
      entry.requireAuth !== undefined &&
      typeof entry.requireAuth !== "boolean"
    ) {
      throw rcError("RC5003", undefined, {
        message: `httpPlugin: invalid builtins.${name}.requireAuth ${JSON.stringify(
          entry.requireAuth,
        )}. Pass a boolean.`,
      });
    }
  }
  const openapiInfo = options.builtins?.openapi?.info;
  if (openapiInfo !== undefined) {
    if (
      typeof openapiInfo !== "object" ||
      openapiInfo === null ||
      Array.isArray(openapiInfo)
    ) {
      throw rcError("RC5003", undefined, {
        message: `httpPlugin: invalid builtins.openapi.info ${JSON.stringify(
          openapiInfo,
        )}. Pass an OpenAPI Info Object (e.g. { title, version, description }).`,
      });
    }
  }

  return {
    mounts: resolveMounts(options),
    declined: new Set(
      Object.entries(options.mounts ?? {})
        .filter(([, definition]) => definition === false)
        .map(([name]) => name),
    ),
    maxBodySize,
  };
}

function resolveMounts(options: HttpPluginOptions): ResolvedMount[] {
  if (options.mounts === undefined) {
    return [
      {
        name: "default",
        path: "/",
        server: options.server ?? "default",
        auth: options.auth,
        traceContext: traceContextModeOf(options.traceContext, "httpPlugin"),
      },
    ];
  }
  const fallback = traceContextModeOf(options.traceContext, "httpPlugin");
  const entries = Object.entries(options.mounts);
  if (entries.length === 0) {
    throw rcError("RC5003", undefined, {
      message: "httpPlugin: `mounts` must declare at least one mount.",
    });
  }
  // Keyed by server AND path: two mounts may claim the same path on
  // different listeners. The registry re-checks claim overlap per server at
  // bind; this is the same refusal made early, with the config names.
  const seenPaths = new Map<string, string>();
  const resolved: ResolvedMount[] = [];
  for (const [name, definition] of entries) {
    if (!name) {
      throw rcError("RC5003", undefined, {
        message: "httpPlugin: mount names must not be empty",
      });
    }
    if (definition === false) continue;
    const mount = resolveMount(
      name,
      definition,
      `httpPlugin: mount "${name}"`,
      fallback,
    );
    const { server, path } = mount;
    const key = `${server}\u0000${path}`;
    const owner = seenPaths.get(key);
    if (owner !== undefined) {
      throw rcError("RC5003", undefined, {
        message: `httpPlugin: mounts "${owner}" and "${name}" both claim path "${path}" on servers.${server}.`,
      });
    }
    seenPaths.set(key, name);
    resolved.push(mount);
  }
  return resolved;
}

/**
 * One mount definition resolved the same way whether the user configured it
 * or a plugin offered it, so an offer cannot skip a rule a configured mount
 * has to meet.
 *
 * @throws RC5003 for an empty server name, a bad path or a bad trace mode
 */
function resolveMount(
  name: string,
  definition: HttpMountDefinition,
  site: string,
  fallbackTraceContext: TraceContextMode,
): ResolvedMount {
  if (definition.server !== undefined && definition.server.length === 0) {
    throw rcError("RC5003", undefined, {
      message: `${site}: server name must not be empty`,
    });
  }
  return {
    name,
    path: normalizeStaticPathPrefix(definition.path, site),
    server: definition.server ?? "default",
    auth: definition.auth,
    traceContext:
      definition.traceContext === undefined
        ? fallbackTraceContext
        : traceContextModeOf(definition.traceContext, site),
  };
}

/**
 * A trace-context mode as configured, refused when it is not one of the
 * three.
 *
 * @throws RC5003 naming the value and the three accepted ones
 */
function traceContextModeOf(
  value: TraceContextMode | undefined,
  site: string,
): TraceContextMode {
  if (value === undefined) return "authenticated";
  if (isTraceContextMode(value)) return value;
  throw rcError("RC5003", undefined, {
    message: `${site}: invalid traceContext ${JSON.stringify(value)}. Pass one of ${TRACE_CONTEXT_MODES.map((m) => JSON.stringify(m)).join(", ")}.`,
  });
}
