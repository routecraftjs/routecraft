import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { rcError } from "../../error";
import type { Source, Subscription } from "../../operations/from";
import type { ExchangeHeaders } from "../../exchange";
import { SOURCE_TRAITS, type SourceTraits } from "../../dsl-symbol.ts";
import type {
  HttpResponder,
  HttpResponseDescriptor,
  HttpResponseHeaders,
} from "../http/types";
import { subscribeHttpEntry } from "../http/source";
import type { HttpMountRuntime } from "../../plugins/http/registry";
import { isDocumentRequestParts } from "../../plugins/http/document";
import { foldResponseHeaders } from "../../plugins/http/response";
import {
  compileGlob,
  diskStore,
  htmlFiles,
  loadIntoMemory,
  isExcluded,
  resolveRoot,
  type SiteEncoding,
  type SiteFile,
  type SiteFileRules,
  type SiteStore,
  type SiteVariant,
} from "./files";
import type { SiteAsset, SiteCsp, SiteOptions } from "./types";
import { SITE_TAG } from "./tag";

const DEFAULT_EXCLUDE = [".*", "**/.*", "**/*.map"] as const;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const YEAR_SECONDS = 31_536_000;

/** The default Content-Security-Policy every HTML response carries. */
const DEFAULT_CSP: SiteCsp = {
  "default-src": ["'none'"],
  "script-src": ["'self'"],
  "style-src": ["'self'"],
  "img-src": ["'self'", "data:"],
  "font-src": ["'self'"],
  "connect-src": ["'self'"],
  "manifest-src": ["'self'"],
  "base-uri": ["'none'"],
  "form-action": ["'self'"],
  "frame-ancestors": ["'none'"],
  "object-src": ["'none'"],
};

/** CSP for a file a browser could open as a page of its own: no script, no framing. */
const SANDBOX_CSP = "default-src 'none'; frame-ancestors 'none'; sandbox";

/**
 * Content types a browser renders as a page when opened directly. Each gets
 * the sandbox policy, so an SVG or XML file cannot run script. Scripts,
 * styles, fonts, WebAssembly and raster images get no CSP of their own: a
 * worker's policy comes from its script response.
 */
const RENDERABLE = [
  "image/svg+xml",
  "application/xml",
  "text/xml",
  "application/pdf",
  "text/plain",
  "application/json",
  "application/octet-stream",
];

/**
 * Marks a body as this source's own answer and carries what was decided.
 * The responder serves only the decision, never the visible fields, so a
 * step that edits a copy cannot pick another file. A spread copy keeps the
 * decision; a value from another site, or a `structuredClone` copy (which
 * drops symbol keys), does not match.
 */
const SITE_ASSET: unique symbol = Symbol("routecraft.site.asset");

/** The answer `decide()` settled on, read back by the responder. */
interface Decision {
  readonly token: object;
  readonly status: 200 | 304 | 404;
  readonly file: SiteFile | undefined;
  readonly variant: SiteVariant | undefined;
  readonly encoding: SiteEncoding | undefined;
  /** Whether the answer depended on the document-request rule. */
  readonly byDocument: boolean;
}

type BrandedAsset = SiteAsset & { readonly [SITE_ASSET]: Decision };

/** Everything decided once at start that every request reads. */
interface SitePlan {
  readonly store: SiteStore;
  readonly index: string | false;
  readonly spa: string | false;
  readonly notFound: string | undefined;
  readonly exclude: readonly RegExp[];
  readonly immutable: readonly RegExp[];
  readonly maxAge: number;
  readonly private: boolean;
  readonly csp: string | undefined;
  readonly headers: HttpResponseHeaders | undefined;
  /** Full request path of the site's root (`/console`, `/`). */
  readonly base: string;
  readonly token: object;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function siteError(message: string): Error {
  return rcError("RC5003", undefined, { message: `site(): ${message}` });
}

/** Validate the options at construction; every fault is `RC5003`. */
function validateOptions(options: SiteOptions): void {
  if (!isPlainObject(options)) throw siteError("options must be an object");
  if ((options as { respond?: unknown }).respond !== undefined) {
    throw siteError(
      "respond is not an option: the site answers with its own files. Use http() for a route that chooses its own response.",
    );
  }
  const { dir } = options;
  if (typeof dir === "string") {
    if (dir.length === 0) throw siteError("dir must not be empty");
  } else if (!(dir instanceof URL) || dir.protocol !== "file:") {
    throw siteError(
      'dir must be a path string or a file: URL, e.g. new URL("../dist/client/", import.meta.url)',
    );
  }
  if (options.path !== undefined) {
    if (typeof options.path !== "string")
      throw siteError("path must be a string");
    if (
      options.path.split("/").some((s) => s.startsWith(":") || s.includes("*"))
    ) {
      throw siteError(
        `path "${options.path}" must hold literal segments only: the site already matches every path below it`,
      );
    }
  }
  if (options.mount !== undefined && options.mount.length === 0) {
    throw siteError("mount name must not be empty");
  }
  if (
    options.maxBytes !== undefined &&
    (!Number.isSafeInteger(options.maxBytes) || options.maxBytes <= 0)
  ) {
    throw siteError(
      `maxBytes must be a positive integer, got ${String(options.maxBytes)}`,
    );
  }
  const maxAge = options.cache?.maxAge;
  if (
    maxAge !== undefined &&
    (typeof maxAge !== "number" || !Number.isFinite(maxAge) || maxAge < 0)
  ) {
    throw siteError(
      `cache.maxAge must be a number of seconds, 0 or more, got ${String(maxAge)}`,
    );
  }
  if (
    options.load !== undefined &&
    options.load !== "start" &&
    options.load !== "request"
  ) {
    throw siteError(
      `load must be "start" or "request", got ${JSON.stringify(options.load)}`,
    );
  }
  for (const [name, globs] of [
    ["exclude", options.exclude],
    ["cache.immutable", options.cache?.immutable],
  ] as const) {
    if (globs === undefined) continue;
    if (!Array.isArray(globs))
      throw siteError(`${name} must be a list of globs`);
    for (const glob of globs) {
      if (typeof glob !== "string" || glob.split("/").includes("..")) {
        throw siteError(
          `${name} glob ${JSON.stringify(glob)} must be a relative glob without ".."`,
        );
      }
    }
  }
  for (const [name, file] of [
    ["index", options.index],
    ["spa", options.spa],
    ["notFound", options.notFound],
  ] as const) {
    if (file === undefined || file === false) continue;
    if (
      typeof file !== "string" ||
      file.length === 0 ||
      file.split("/").includes("..")
    ) {
      throw siteError(
        `${name} must be a file name inside dir, got ${JSON.stringify(file)}`,
      );
    }
  }
}

/** Serialise a CSP: the default with `csp` merged per directive. */
function cspHeader(csp: SiteCsp | false | undefined): string | undefined {
  if (csp === false) return undefined;
  const merged: Record<string, readonly string[] | false> = {
    ...DEFAULT_CSP,
    ...(csp ?? {}),
  };
  return Object.entries(merged)
    .filter((entry): entry is [string, readonly string[]] => entry[1] !== false)
    .map(([name, values]) => [name, ...values].join(" "))
    .join("; ");
}

/**
 * Whether the effective policy lets inline script run, so the start-time
 * scan stays quiet for an author who allowed it on purpose.
 */
function allowsInlineScript(csp: string | undefined): boolean {
  if (csp === undefined) return true;
  const directive =
    csp
      .split(";")
      .map((d) => d.trim())
      .find((d) => d.startsWith("script-src ")) ??
    csp
      .split(";")
      .map((d) => d.trim())
      .find((d) => d.startsWith("default-src "));
  if (directive === undefined) return true;
  return /'unsafe-inline'|'sha(256|384|512)-|'nonce-/.test(directive);
}

const INLINE_SCRIPT =
  /<script\b(?![^>]*\bsrc\s*=)(?![^>]*\btype\s*=\s*["']?(?:application\/(?:ld\+)?json|importmap|text\/template)\b)[^>]*>\s*\S/i;
const INLINE_HANDLER = /<[a-z][^>]*\son[a-z]+\s*=/i;

/** The `Accept-Encoding` codings the request allows, `br` preferred. */
function acceptedEncodings(header: string | undefined): SiteEncoding[] {
  if (header === undefined) return [];
  const allowed = new Map<string, number>();
  for (const part of header.split(",")) {
    const [name, ...params] = part.trim().toLowerCase().split(";");
    const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    allowed.set(name!, q === undefined ? 1 : Number(q.slice(2)));
  }
  const ok = (name: string): boolean => {
    const q = allowed.get(name) ?? allowed.get("*");
    return q !== undefined && q > 0;
  };
  return (["br", "gzip"] as const).filter(ok);
}

/** RFC 9110 weak comparison of `If-None-Match` against one ETag. */
function noneMatch(header: string | undefined, etag: string): boolean {
  if (header === undefined) return false;
  const opaque = (tag: string): string => tag.trim().replace(/^W\//, "");
  const target = opaque(etag);
  return header.split(",").some((tag) => {
    const value = tag.trim();
    return value === "*" || opaque(value) === target;
  });
}

/** Headers of a request, read from the exchange the http source built. */
function header(headers: ExchangeHeaders, name: string): string | undefined {
  const raw = headers["routecraft.http.rawHeaders"] as
    Readonly<Record<string, string>> | undefined;
  return raw?.[name];
}

/**
 * Serve a built web app from one route. See {@link site} for the public
 * factory; this is the adapter it returns.
 */
export class SiteSourceAdapter implements Source<SiteAsset> {
  readonly adapterId = "routecraft.adapter.site.source";
  readonly [SOURCE_TRAITS]: SourceTraits = {
    tags: [SITE_TAG],
    sole: true,
    routeCache: false,
    routeCacheRefusal:
      "A site already serves from memory with ETag and 304; a cached copy loses the site answer.",
  };
  private readonly token = {};

  constructor(private readonly options: SiteOptions) {
    validateOptions(options);
  }

  async subscribe(sub: Subscription<SiteAsset>): Promise<void> {
    const options = this.options;
    const token = this.token;
    let plan: SitePlan | undefined;
    const respond: HttpResponder = async ({ finished }) => {
      const exchange = await finished.then(
        (result) => result,
        () => undefined,
      );
      if (exchange === undefined || plan === undefined) return undefined;
      const body = exchange.body as Partial<BrandedAsset> | null | undefined;
      if (
        typeof body !== "object" ||
        body === null ||
        body[SITE_ASSET]?.token !== token
      ) {
        return undefined;
      }
      return answer(
        plan,
        body[SITE_ASSET],
        exchange.headers["routecraft.http.response.headers"] as
          HttpResponseHeaders | undefined,
      );
    };

    await subscribeHttpEntry(sub, {
      label: "site()",
      method: "GET",
      path: `${(options.path ?? "/").replace(/\/+$/, "")}/*rest`,
      mount: options.mount,
      rawBody: false,
      signature: undefined,
      respond,
      document: true,
      batchRefusal:
        "site(): a site route cannot batch. Each request is answered from the route's own run, and a batched message waits in the buffer instead. Drop .batch() from this route.",
      prepare: async ({ mount, matcher, requiresPrincipal, emit }) => {
        plan = await buildPlan(
          options,
          mount,
          requiresPrincipal,
          token,
          matcher.pattern,
          sub,
        );
        const ready = plan;
        return async (_body, headers) => {
          const asset = await decide(ready, headers, sub);
          return emit(asset, headers);
        };
      },
    });
  }
}

/** Read `dir` and settle every option into what requests read. */
async function buildPlan(
  options: SiteOptions,
  mount: HttpMountRuntime,
  requiresPrincipal: boolean,
  token: object,
  pattern: string,
  sub: Subscription<SiteAsset>,
): Promise<SitePlan> {
  const dir =
    typeof options.dir === "string" ? options.dir : fileURLToPath(options.dir);
  const root = await resolveRoot(dir);
  const rules: SiteFileRules = {
    exclude: (options.exclude ?? DEFAULT_EXCLUDE).map(compileGlob),
    precompressed: options.precompressed ?? true,
    types: Object.fromEntries(
      Object.entries(options.types ?? {}).map(([ext, type]) => [
        ext.toLowerCase(),
        type,
      ]),
    ),
  };
  const store =
    (options.load ?? "start") === "start"
      ? await loadIntoMemory(root, rules, options.maxBytes ?? DEFAULT_MAX_BYTES)
      : diskStore(root, rules);

  const index = options.index ?? "index.html";
  const spa = options.spa ?? index;
  for (const [name, file] of [
    ["index", index],
    ["spa", spa],
    ["notFound", options.notFound],
  ] as const) {
    if (file === undefined || file === false) continue;
    if (
      isExcluded(file, rules.exclude) ||
      (await store.file(file)) === undefined
    ) {
      throw rcError("RC5073", undefined, {
        message: `site(): ${name} file "${file}" is not in ${dir}. Run the client build, set ${name}: false, or name a file the build emits.`,
      });
    }
  }

  const csp = cspHeader(options.csp);
  if (!allowsInlineScript(csp)) {
    for (const { file, absPath } of await htmlFiles(root, rules)) {
      const html = await readFile(absPath, "utf8");
      if (INLINE_SCRIPT.test(html) || INLINE_HANDLER.test(html)) {
        sub.context.logger.warn(
          { routeId: sub.meta?.routeId, file },
          "site(): this page has inline script, which its own Content-Security-Policy blocks. Move the script to a file, or allow it through the csp option.",
        );
      }
    }
  }

  const base = pattern.replace(/\/\*[^/]*$/, "") || "/";
  return {
    store,
    index,
    spa,
    notFound: options.notFound,
    exclude: rules.exclude,
    immutable: (options.cache?.immutable ?? []).map(compileGlob),
    maxAge: options.cache?.maxAge ?? 0,
    private: requiresPrincipal || mount.walled,
    csp,
    headers: options.headers,
    base,
    token,
  };
}

/** The request path relative to the site, or `undefined` when it must answer as missing. */
function relativePath(
  plan: SitePlan,
  url: string,
): { rel: string; directory: boolean } | undefined {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return undefined;
  }
  const prefix = plan.base === "/" ? "" : plan.base;
  if (
    prefix !== "" &&
    pathname !== prefix &&
    !pathname.startsWith(`${prefix}/`)
  ) {
    return undefined;
  }
  const raw = pathname.slice(prefix.length);
  // Refused before decoding: an encoded separator or NUL would otherwise
  // reappear as a real one after the per-segment decode.
  if (/%2f|%5c|%00/i.test(raw)) return undefined;
  const trimmed = raw.replace(/^\//, "");
  const directory = trimmed === "" || trimmed.endsWith("/");
  const segments = (directory ? trimmed.slice(0, -1) : trimmed).split("/");
  if (trimmed === "") return { rel: "", directory: true };
  const decoded: string[] = [];
  for (const segment of segments) {
    let value: string;
    try {
      value = decodeURIComponent(segment);
    } catch {
      return undefined;
    }
    if (
      value === "" ||
      value === "." ||
      value === ".." ||
      value.includes("/") ||
      value.includes("\\") ||
      value.includes("\0")
    ) {
      return undefined;
    }
    decoded.push(value);
  }
  return { rel: decoded.join("/"), directory };
}

/** Decide the answer for one request, before the route's chain runs. */
async function decide(
  plan: SitePlan,
  headers: ExchangeHeaders,
  sub: Subscription<SiteAsset>,
): Promise<BrandedAsset> {
  const url = headers["routecraft.http.url"] as string;
  const method = headers["routecraft.http.method"] as string;
  const document = isDocumentRequestParts(
    method,
    (name) => header(headers, name),
    new URL(url).pathname,
  );
  const target = relativePath(plan, url);
  const requestPath =
    target?.rel ??
    new URL(url).pathname.slice(plan.base.length).replace(/^\//, "");
  if (target === undefined) {
    sub.context.logger.debug(
      { routeId: sub.meta?.routeId, path: requestPath.slice(0, 200) },
      "site(): refused a path that leaves the site or encodes a separator",
    );
  }

  let found: SiteFile | undefined;
  let kind: SiteAsset["kind"] = "file";
  if (target !== undefined && !isExcluded(target.rel, plan.exclude)) {
    if (target.directory || (await plan.store.isDirectory(target.rel))) {
      if (plan.index !== false) {
        const indexPath =
          target.rel === "" ? plan.index : `${target.rel}/${plan.index}`;
        if (!isExcluded(indexPath, plan.exclude)) {
          found = await plan.store.file(indexPath);
          kind = "index";
        }
      }
    } else {
      found = await plan.store.file(target.rel);
    }
  }

  const byDocument = found === undefined;
  let status: 200 | 404 = 200;
  if (found === undefined && document) {
    if (plan.spa !== false) {
      found = await plan.store.file(plan.spa);
      kind = "spa";
    } else if (plan.notFound !== undefined) {
      found = await plan.store.file(plan.notFound);
      kind = "not-found";
      status = 404;
    }
  }
  if (found === undefined) {
    return brand(
      plan,
      {
        path: requestPath,
        file: undefined,
        status: 404,
        kind: "not-found",
        contentType: "text/plain; charset=utf-8",
        size: undefined,
        etag: undefined,
        encoding: undefined,
      },
      {
        status: 404,
        file: undefined,
        variant: undefined,
        encoding: undefined,
        byDocument,
      },
    );
  }

  const encoding = acceptedEncodings(header(headers, "accept-encoding")).find(
    (name) => found.encodings[name] !== undefined,
  );
  const variant =
    encoding === undefined ? found.identity : found.encodings[encoding]!;
  const notModified =
    status === 200 && noneMatch(header(headers, "if-none-match"), variant.etag);
  const decided = notModified ? 304 : status;
  return brand(
    plan,
    {
      path: requestPath,
      file: found.file,
      status: decided,
      kind,
      contentType: notModified ? undefined : found.contentType,
      size: notModified ? undefined : variant.size,
      etag: variant.etag,
      encoding,
    },
    { status: decided, file: found, variant, encoding, byDocument },
  );
}

function brand(
  plan: SitePlan,
  asset: SiteAsset,
  decision: Omit<Decision, "token">,
): BrandedAsset {
  return { ...asset, [SITE_ASSET]: { ...decision, token: plan.token } };
}

/** The cache-control value for one answer. */
function cacheControl(
  plan: SitePlan,
  file: SiteFile | undefined,
  html: boolean,
): string {
  if (file === undefined) return "no-store";
  if (html) return plan.private ? "private, no-store" : "no-cache";
  const scope = plan.private ? "private" : "public";
  if (plan.immutable.some((glob) => glob.test(file.file))) {
    return `${scope}, max-age=${YEAR_SECONDS}, immutable`;
  }
  const policy =
    plan.maxAge > 0 ? `max-age=${Math.floor(plan.maxAge)}` : "no-cache";
  return plan.private ? `private, ${policy}` : policy;
}

/** Turn a decision into the response descriptor, reading its bytes. */
async function answer(
  plan: SitePlan,
  decision: Decision,
  routeHeaders: HttpResponseHeaders | undefined,
): Promise<HttpResponseDescriptor> {
  const { file, variant } = decision;
  const contentType = file?.contentType ?? "text/plain; charset=utf-8";
  const html = contentType.startsWith("text/html");

  const own: Record<string, string> = {
    "x-content-type-options": "nosniff",
    "cache-control": cacheControl(plan, file, html),
  };
  if (decision.status !== 304) own["content-type"] = contentType;
  if (variant !== undefined) {
    own["etag"] = variant.etag;
    own["accept-ranges"] = "none";
  }
  const vary: string[] = [];
  if (file !== undefined && Object.keys(file.encodings).length > 0) {
    vary.push("accept-encoding");
  }
  if (decision.byDocument) vary.push("sec-fetch-dest", "accept");
  if (vary.length > 0) own["vary"] = vary.join(", ");
  if (decision.encoding !== undefined) {
    own["content-encoding"] = decision.encoding;
  }
  if (html) {
    if (plan.csp !== undefined) own["content-security-policy"] = plan.csp;
    own["referrer-policy"] = "same-origin";
    own["x-frame-options"] = "DENY";
    own["cross-origin-opener-policy"] = "same-origin";
  } else if (RENDERABLE.some((type) => contentType.startsWith(type))) {
    own["content-security-policy"] = SANDBOX_CSP;
  }

  const merged = new Map<string, string[]>();
  for (const layer of [own, plan.headers, routeHeaders]) {
    foldResponseHeaders(merged, layer);
  }
  const headers = Object.fromEntries(merged);
  if (decision.status === 304) return { status: 304, headers };
  if (variant === undefined) {
    return { status: 404, headers, body: "not found" };
  }
  return {
    status: decision.status,
    headers,
    body: await plan.store.read(variant),
  };
}
