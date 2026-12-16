import type { HttpResponseHeaders } from "../http/types";

/**
 * Options for `site()`, a source that serves a built web app from a
 * directory: documents, scripts, styles, fonts, images. One route answers
 * every path at and below `path` on its mount.
 */
export interface SiteOptions {
  /**
   * Directory holding the built app. A string resolves against the process
   * working directory when the route starts; a `URL` must be a `file:` URL,
   * which is how a package points at its own build:
   * `new URL("../dist/client/", import.meta.url)`. Required.
   * Missing or unreadable, or without a file the options name (`index` when
   * not `false`, `spa` when not `false`, `notFound` when set): `RC5073` at
   * start.
   */
  readonly dir: string | URL;
  /**
   * Path the site answers at and below, relative to the mount prefix, as in
   * `http({ path })`. Default `"/"`. Literal segments only: a `:param` or
   * `*rest` segment is refused with `RC5003`. The route matches `path`
   * itself and every path below it.
   */
  readonly path?: string;
  /**
   * Named http mount the site serves on, as `http({ mount })`. Omitted: the
   * mount literally named `default`; no such mount fails at subscribe
   * (`RC5003`), exactly as `http()` does.
   */
  readonly mount?: string;
  /**
   * File served for a request that names a directory (`/`, `/docs/`) and
   * for `path` itself. Default `"index.html"`. `false`: an asset-only site
   * (fonts, a stylesheet, a logo); a directory request and `path` itself
   * answer as a missing file, and no index file is required at start.
   */
  readonly index?: string | false;
  /**
   * File served with status 200 for a document request that no file
   * matches: the client-side router's deep links. Default: the `index`
   * value, so `"index.html"` normally and `false` when `index` is `false`.
   * `false` turns it off, so such a request gets the `notFound` answer.
   */
  readonly spa?: string | false;
  /**
   * File served with status 404 for a document request that nothing else
   * answers. Default: none, a plain-text 404. Must exist at start
   * (`RC5073`).
   */
  readonly notFound?: string;
  /**
   * Files never served, as globs relative to `dir` (`*` within a segment,
   * `**` across segments). Checked before anything else; an excluded file
   * answers exactly as a missing one, and a directory that matches excludes
   * everything below it. Default `[".*", "**\/.*", "**\/*.map"]` (dotfiles,
   * dot directories and source maps). A list replaces the default; include
   * the defaults to keep them.
   */
  readonly exclude?: readonly string[];
  /** Cache policy. See {@link SiteCacheOptions}. */
  readonly cache?: SiteCacheOptions;
  /**
   * Serve a precompressed sibling (`<file>.br`, `<file>.gz`) when it exists
   * and the request's `Accept-Encoding` allows it, preferring `br`. The
   * siblings themselves are never served by name. Default `true`.
   */
  readonly precompressed?: boolean;
  /**
   * Content-Security-Policy for HTML responses, as directives merged over
   * the default: a directive given replaces the default's value, `false`
   * removes it. `false` for the whole option sends no CSP on HTML.
   */
  readonly csp?: SiteCsp | false;
  /**
   * Extra response headers on every response of this site, documents and
   * assets, applied after the site's own. Same rules as
   * {@link HttpResponseHeaders}: a name replaces the site's own header
   * case-insensitively, an empty array removes it.
   */
  readonly headers?: HttpResponseHeaders;
  /**
   * Content types by extension (lower case, with the dot: `".avif"`),
   * merged over the built-in table.
   */
  readonly types?: Readonly<Record<string, string>>;
  /**
   * When files are read. `"start"` (default): the directory is read once
   * when the route starts and served from memory, so a deploy is atomic and
   * a request never touches the disk. `"request"`: each request stats and
   * reads the file, for a directory rewritten while the app runs
   * (`vite build --watch`).
   */
  readonly load?: "start" | "request";
  /**
   * Upper bound on the bytes `load: "start"` holds, precompressed siblings
   * included. Default 64 MiB. Above it: `RC5073` at start, naming the
   * largest files.
   */
  readonly maxBytes?: number;
}

/** Cache headers a site sends. */
export interface SiteCacheOptions {
  /**
   * Files whose content never changes at their URL (content-hashed names),
   * as globs relative to `dir`, such as `["assets/**"]` for a Vite build.
   * Answered `max-age=31536000, immutable`. Default `[]`: nothing is
   * immutable unless the author says so, because a name that only looks
   * hashed would pin a stale file in browsers for a year.
   */
  readonly immutable?: readonly string[];
  /**
   * `max-age` in seconds for every other non-HTML file. Default `0`, sent
   * as `no-cache`, so the browser revalidates with the ETag and gets a 304.
   */
  readonly maxAge?: number;
}

/** CSP directives by name, each a list of source expressions, or `false` to drop it. */
export type SiteCsp = Readonly<Record<string, readonly string[] | false>>;

/**
 * What a site route's exchange carries as its body: a description of the
 * answer, never the bytes, so a snapshot or log of the exchange stays small.
 * Steps after `.from(site())` may read it. A step that replaces the body
 * with anything else takes the ordinary `http()` serialisation instead.
 */
export interface SiteAsset {
  /** Request path relative to the site, without a leading slash (`"live"`, `"assets/index-B3x9.js"`). */
  readonly path: string;
  /** File answered, relative to `dir`; `undefined` for a 404 or 304 without a file. */
  readonly file: string | undefined;
  /** Status the response will carry: 200, 304 or 404. */
  readonly status: 200 | 304 | 404;
  /** What the site decided the request is. */
  readonly kind: "file" | "index" | "spa" | "not-found";
  /** Content type of the answer, `undefined` for a 304. */
  readonly contentType: string | undefined;
  /** Bytes in the answer's body, `undefined` for a 304. */
  readonly size: number | undefined;
  /** Strong ETag of the bytes sent (per encoding); weak under `load: "request"`. */
  readonly etag: string | undefined;
  /** Content coding of a precompressed sibling, when one is sent. */
  readonly encoding: "br" | "gzip" | undefined;
}
