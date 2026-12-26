import { METHODS_WITHOUT_BODY } from "./body-parser";
import type {
  HttpRouteEntry,
  HttpRouteRegistry,
  HttpRouteView,
} from "./registry";

interface OpenApiParameter {
  name: string;
  in: "path";
  required: true;
  description?: string;
  schema: { type: "string" };
}

interface OpenApiOperation {
  operationId: string;
  summary?: string;
  description?: string;
  parameters?: OpenApiParameter[];
  responses: Record<string, { description: string }>;
}

type OpenApiMethod =
  "get" | "post" | "put" | "patch" | "delete" | "head" | "options";

interface OpenApiPathItem {
  get?: OpenApiOperation;
  post?: OpenApiOperation;
  put?: OpenApiOperation;
  patch?: OpenApiOperation;
  delete?: OpenApiOperation;
  head?: OpenApiOperation;
  options?: OpenApiOperation;
}

/**
 * `info` block of an OpenAPI 3.1 document. Mirrors the OpenAPI Info Object
 * shape (`title`, `version`, optional `description`, `contact`, `license`).
 *
 * Defaults are auto-detected from the host project's `package.json` at
 * plugin apply time:
 *
 * - `title`   -> `package.json` `name` (literal, including any `@scope/`).
 * - `version` -> `package.json` `version`.
 *
 * Description / contact / license are **not** auto-pulled even when
 * present in `package.json`: those fields commonly carry internal
 * context (TODO notes, author emails, license boilerplate) that should
 * not leak into a publicly served document by default. Set them
 * explicitly to publish them.
 *
 * Auto-detection deliberately yields nothing when the nearest
 * `package.json` is a workspace container (a `workspaces` field, or a
 * `pnpm-workspace.yaml` beside it): a monorepo root's private, often
 * stale identity must not be advertised on a publicly served document.
 * See `findPackageInfo` for the full resolution rules.
 *
 * Any explicit field passed by the caller wins over the auto-detected
 * default; no usable `package.json` falls back to the hardcoded
 * "Routecraft HTTP API" / "0.0.0".
 */
export interface HttpOpenApiInfo {
  title?: string;
  version?: string;
  description?: string;
  contact?: { name?: string; url?: string; email?: string };
  license?: { name: string; identifier?: string; url?: string };
}

interface OpenApiDocument {
  openapi: "3.1.0";
  info: HttpOpenApiInfo & { title: string; version: string };
  paths: Record<string, OpenApiPathItem>;
}

/**
 * Translate the http plugin's route registry into an OpenAPI 3.1 document.
 *
 * Best-effort by design in v1: paths, methods, summaries, descriptions, and
 * path-parameter slots are all emitted, but request/response body schemas
 * come back as the empty schema `{}` because Standard Schema does not
 * define a generic `toJsonSchema()`. The follow-up issue will plug in
 * optional-peer converters (`@valibot/to-json-schema`, `zod-to-json-schema`,
 * etc.) via `loadOptionalPeer`.
 */
export function buildOpenApiDocument(
  registry: HttpRouteView,
  info?: HttpOpenApiInfo,
): OpenApiDocument {
  const resolvedInfo: HttpOpenApiInfo & { title: string; version: string } = {
    title: info?.title ?? "Routecraft HTTP API",
    version: info?.version ?? "0.0.0",
  };
  if (info?.description) resolvedInfo.description = info.description;
  if (info?.contact) resolvedInfo.contact = info.contact;
  if (info?.license) resolvedInfo.license = info.license;

  const doc: OpenApiDocument = {
    openapi: "3.1.0",
    info: resolvedInfo,
    paths: {},
  };

  for (const entry of registry.values()) {
    // A document route serves pages and assets, not an API operation.
    if (entry.visibility !== "public" || entry.document === true) continue;
    const path = patternToOpenApi(entry.matcher.pattern);
    const method = entry.method.toLowerCase() as OpenApiMethod;
    const item = (doc.paths[path] ??= {});
    const op: OpenApiOperation = {
      operationId: entry.routeId,
      responses: responsesOf(entry),
    };
    const summary = entry.discovery?.title;
    if (summary) op.summary = summary;
    const description = entry.discovery?.description;
    if (description) op.description = description;
    const { paramNames, rest } = entry.matcher;
    const parameters = paramNames.map<OpenApiParameter>((name) => ({
      name,
      in: "path",
      required: true,
      schema: { type: "string" },
    }));
    if (rest !== undefined) {
      parameters.push({
        name: rest,
        in: "path",
        required: true,
        description: "The rest of the path; it may span several segments.",
        schema: { type: "string" },
      });
    }
    if (parameters.length > 0) op.parameters = parameters;
    item[method] = op;
  }

  return doc;
}

/**
 * What the route can answer, as far as its definition says: its result, a
 * drop, a wait, its gates and a failure. `4XX` stands for what a check or an
 * `.error()` handler refuses with, which only the author can name.
 */
function responsesOf(
  entry: HttpRouteEntry,
): Record<string, { description: string }> {
  const { answers } = entry;
  const takesBody = !METHODS_WITHOUT_BODY.has(entry.method);
  const responses: Record<string, { description: string }> = {};
  const add = (when: boolean, status: string, description: string): void => {
    if (when) responses[status] = { description };
  };
  // A responder is a function, so nothing here knows what it returns.
  const ownAnswer = entry.respond === undefined;
  add(ownAnswer, "200", "Successful response");
  add(ownAnswer && answers.defers, "202", "Accepted; the run waits");
  add(
    ownAnswer && (answers.drops || !answers.alwaysHasBody),
    "204",
    "No content",
  );
  add(takesBody || answers.checksInput, "400", "Bad request");
  add(answers.checksCaller, "401", "Unauthorized");
  add(answers.checksCaller, "403", "Forbidden");
  add(takesBody, "413", "Content too large");
  add(answers.limitsRate, "429", "Too many requests");
  add(true, "4XX", "The request was refused");
  add(true, "500", "Internal server error");
  for (const [status, { description }] of Object.entries(
    entry.responses ?? {},
  )) {
    add(true, status, description);
  }
  return responses;
}

/**
 * Convert a routecraft pattern (`:param`, `*rest`) into the OpenAPI form
 * (`{param}`). OpenAPI has no multi-segment parameter, so a rest segment
 * becomes an ordinary one whose description says it spans segments.
 * Trailing slashes are preserved as-is since OpenAPI treats `/x` and `/x/`
 * as distinct paths.
 */
function patternToOpenApi(pattern: string): string {
  // Match any non-empty param name that doesn't contain `/` or `{}`; this
  // covers all names the path-matcher accepts (including hyphens etc.).
  return pattern.replace(/[:*]([^/{}]+)/g, "{$1}");
}

/**
 * Re-export for ergonomic typing inside the tests.
 */
export type { HttpRouteEntry, HttpRouteRegistry };
