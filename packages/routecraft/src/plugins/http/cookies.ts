/**
 * A request's `Cookie` header as a map by name, parsed once so no route
 * hand-rolls the split.
 *
 * Each `;`-separated pair splits on its first `=` only, because a value may
 * hold `=` (base64 padding, a nested query). Names and values are trimmed of
 * the whitespace around them, and the value is kept exactly as sent: neither
 * percent-decoded nor unquoted, since a cookie's value is the issuer's to
 * interpret. A pair with no `=` or an empty name carries no name to read and
 * is skipped. A name sent twice keeps its first value: browsers order the
 * cookies of overlapping paths most specific first, and the most specific is
 * the one the issuer meant for this path.
 *
 * A prototype-free object, so a name nobody sent (`constructor`, `toString`)
 * reads as `undefined` rather than as an inherited function, and `__proto__`
 * is an ordinary name. Frozen, as `rawHeaders` is.
 */
export function parseCookies(
  header: string | null,
): Readonly<Record<string, string>> {
  const cookies: Record<string, string> = Object.create(null) as Record<
    string,
    string
  >;
  if (header !== null) {
    for (const pair of header.split(";")) {
      const at = pair.indexOf("=");
      if (at === -1) continue;
      const name = pair.slice(0, at).trim();
      if (name === "" || Object.hasOwn(cookies, name)) continue;
      cookies[name] = pair.slice(at + 1).trim();
    }
  }
  return Object.freeze(cookies);
}

/**
 * A `Cookie` header without the pairs named `name`, or `null` when nothing
 * is left. Every other pair keeps its text, trimmed of the whitespace
 * around it, in its order, rejoined with `; `.
 *
 * @internal
 */
export function withoutCookie(header: string, name: string): string | null {
  const kept = header
    .split(";")
    .filter((pair) => {
      const at = pair.indexOf("=");
      return at === -1 || pair.slice(0, at).trim() !== name;
    })
    .map((pair) => pair.trim())
    .filter((pair) => pair !== "");
  return kept.length === 0 ? null : kept.join("; ");
}
