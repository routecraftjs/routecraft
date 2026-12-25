/**
 * localhost, 127.0.0.0/8 and ::1, as `URL.hostname` renders them.
 *
 * The one place a bearer may travel over plain `http:`: the bytes never
 * leave the machine. Every caller that refuses clear-text bearers decides
 * with this predicate so the exception cannot drift between them.
 */
export function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return (
    host === "localhost" || host === "::1" || /^127(?:\.\d{1,3}){3}$/.test(host)
  );
}
