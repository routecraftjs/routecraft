import { tokenisePath } from "./path-matcher.ts";

/**
 * A URL that needs no parser to find its path: an ordinary authority, and no
 * character in the path that `URL` would rewrite (an escape, a dot segment, a
 * backslash).
 */
const PLAIN_URL = /^https?:\/\/[\w.:[\]-]+((?:\/(?!\.)[\w.~-]*)+)(\?[^#]*)?$/;

/**
 * What a request asks for, read once and passed from the listener to the
 * mount. Parsing a URL is one of the larger costs of a small request, so the
 * parts nobody needs are worked out only when read.
 *
 * @internal
 */
export class RequestTarget {
  /** The path as `new URL(url).pathname` gives it. */
  readonly pathname: string;
  /** Whether the URL holds a query with something in it. */
  readonly hasQuery: boolean;
  #parsed: URL | undefined;
  #segments: string[] | undefined;

  constructor(readonly url: string) {
    const plain = PLAIN_URL.exec(url);
    if (plain !== null) {
      this.pathname = plain[1]!;
      this.hasQuery = (plain[2]?.length ?? 0) > 1;
    } else {
      this.pathname = this.parsed.pathname;
      this.hasQuery = this.parsed.search !== "";
    }
  }

  /** The whole URL, parsed on first use. Shared: copy it before changing it. */
  get parsed(): URL {
    return (this.#parsed ??= new URL(this.url));
  }

  /** The path split by {@link tokenisePath}. */
  get segments(): readonly string[] {
    return (this.#segments ??= tokenisePath(this.pathname));
  }
}
