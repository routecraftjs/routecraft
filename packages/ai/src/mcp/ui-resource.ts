import { createHash } from "node:crypto";
import type { ReadResourceResult } from "@modelcontextprotocol/server";
import type { McpRemoteResource, McpUiOptions } from "./types.ts";

/** MIME type the MCP Apps extension requires on a view resource. */
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";

/**
 * The `ui://` URI a tool's view is served at. Derived from the server and
 * route identities rather than configured, so it cannot collide with
 * another route's view or drift from the tool that advertises it.
 *
 * Hosts cache a view by its URI, so the `version` makes a changed view a
 * new resource to them. Without one, the view's HTML is not known yet.
 */
export function uiResourceUri(
  serverName: string,
  endpoint: string,
  version?: string,
): string {
  const uri = `ui://${encodeURIComponent(serverName)}/${endpoint}`;
  return version === undefined ? uri : `${uri}?v=${version}`;
}

const VERSION_SUFFIX = /\?v=[0-9a-f]{12}$/;

/** A view's URI without its version: what names the view across changes. */
export function unversionedUri(uri: string): string {
  return uri.replace(VERSION_SUFFIX, "");
}

/** The version a view's content is listed under: equal content, equal version. */
export function viewVersion(...content: readonly unknown[]): string {
  return createHash("sha256")
    .update(JSON.stringify(content))
    .digest("hex")
    .slice(0, 12);
}

/**
 * Resolve a view's HTML: the string as given, or what its loader returns.
 * Throws when the loader throws or resolves to anything but a string.
 */
export async function loadUiHtml(ui: McpUiOptions): Promise<string> {
  const html = typeof ui.html === "string" ? ui.html : await ui.html();
  if (typeof html !== "string") {
    throw new TypeError(
      `ui.html resolved to ${typeof html}, expected an HTML string`,
    );
  }
  return html;
}

/** How long a listing waits for a view's loader before it goes out without it. */
const LISTING_WAIT_MS = 1_000;

/** Waits after which a loader that has not answered is started again. */
const ABANDON_AFTER_WAITS = 10;

/** One run of a view's loader. */
interface LoaderRun {
  readonly startedAt: number;
  done?: Promise<void>;
}

/**
 * The versions a server lists its own routes' views under.
 *
 * A listing is answered from what is known, so a loader that fails or hangs
 * costs its view a fresh version and never the tools.
 */
export class ViewVersions {
  private readonly known = new WeakMap<McpUiOptions, string>();
  private readonly loading = new WeakMap<McpUiOptions, LoaderRun>();

  constructor(private readonly waitMs: number = LISTING_WAIT_MS) {}

  /** The version last seen; `undefined` for a loader that never answered. */
  of(ui: McpUiOptions): string | undefined {
    const known = this.known.get(ui);
    if (known !== undefined || typeof ui.html !== "string") return known;
    return this.remember(ui, ui.html);
  }

  /** Load the views whose HTML can change, all at once, within the wait. */
  async refresh(views: readonly McpUiOptions[]): Promise<void> {
    await Promise.all(
      views
        .filter((ui) => typeof ui.html !== "string")
        .map((ui) => this.reload(ui)),
    );
  }

  /**
   * Listings that arrive while a loader runs share that one run. A run that
   * never answers is given up in time, or its view would keep one URI until
   * a restart.
   */
  private async reload(ui: McpUiOptions): Promise<void> {
    let run = this.loading.get(ui);
    if (
      run === undefined ||
      performance.now() - run.startedAt >= this.waitMs * ABANDON_AFTER_WAITS
    ) {
      run = this.start(ui);
    }
    const left = run.startedAt + this.waitMs - performance.now();
    if (left <= 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      run.done,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, left);
      }),
    ]);
    clearTimeout(timer);
  }

  private start(ui: McpUiOptions): LoaderRun {
    const run: LoaderRun = { startedAt: performance.now() };
    this.loading.set(ui, run);
    const current = (): boolean => this.loading.get(ui) === run;
    run.done = loadUiHtml(ui)
      .then(
        (html) => {
          if (current()) this.remember(ui, html);
        },
        // The read reports a failing loader; a listing keeps what it knew.
        () => undefined,
      )
      .finally(() => {
        if (current()) this.loading.delete(ui);
      });
    return run;
  }

  private remember(ui: McpUiOptions, html: string): string {
    const version = viewVersion(html, ui.csp ?? null, ui.prefersBorder ?? null);
    this.known.set(ui, version);
    return version;
  }
}

/**
 * The `resources/read` result for a loaded view, carrying `csp` and
 * `prefersBorder` under `_meta.ui` where the MCP Apps extension reads them.
 */
export function uiReadResult(
  uri: string,
  ui: McpUiOptions,
  html: string,
): ReadResourceResult {
  const meta: Record<string, unknown> = {};
  if (ui.csp !== undefined) meta["csp"] = ui.csp;
  if (ui.prefersBorder !== undefined) meta["prefersBorder"] = ui.prefersBorder;
  return {
    contents: [
      {
        uri,
        mimeType: MCP_APP_MIME_TYPE,
        text: html,
        ...(Object.keys(meta).length > 0 ? { _meta: { ui: meta } } : {}),
      },
    ],
  };
}

/**
 * A proxied tool's view as its client served it, relayed under the URI
 * this server lists it by. Its HTML and its `_meta` (`csp`, `permissions`,
 * `domain`, `prefersBorder`) pass unchanged: they are the vendor's.
 */
export function relayedView(
  uri: string,
  read: McpRemoteResource,
): ReadResourceResult {
  return {
    ...read,
    contents: read.contents.map((content) => ({ ...content, uri })),
  } as ReadResourceResult;
}
