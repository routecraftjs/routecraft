/**
 * Whether a request is a browser loading a page, as opposed to a fetch, an
 * image, a script or a frame.
 *
 * `GET` or `HEAD`, and either `Sec-Fetch-Dest: document`, which decides
 * alone (so a dotted deep link such as `/console/routes/ops.queues.list`
 * reloads into the app), or, for a client that sends no Fetch Metadata, an
 * `Accept` header containing `text/html` and a last path segment without a
 * `.`. Any other `Sec-Fetch-Dest` (`iframe`, `embed`, `object`, `script`,
 * `empty`) is never a document request, so a mistyped asset URL is never
 * answered with a page.
 *
 * One helper for `site()`, the http dispatcher and the session credential,
 * so the three cannot disagree on what a page load is.
 *
 * @internal
 */
export function isDocumentRequest(request: Request): boolean {
  return isDocumentRequestParts(
    request.method,
    (name) => request.headers.get(name),
    new URL(request.url).pathname,
  );
}

/**
 * {@link isDocumentRequest} over the parts of a request, for a caller that
 * holds the method, a header reader and the pathname rather than a
 * `Request`.
 *
 * @internal
 */
export function isDocumentRequestParts(
  method: string,
  header: (name: string) => string | null | undefined,
  pathname: string,
): boolean {
  const upper = method.toUpperCase();
  if (upper !== "GET" && upper !== "HEAD") return false;
  const dest = header("sec-fetch-dest");
  if (dest !== null && dest !== undefined) {
    return dest.toLowerCase() === "document";
  }
  const accept = header("accept");
  if (
    accept === null ||
    accept === undefined ||
    !accept.toLowerCase().includes("text/html")
  ) {
    return false;
  }
  const last = pathname.slice(pathname.lastIndexOf("/") + 1);
  return !last.includes(".");
}
