import {
  session,
  type SessionAuthOptions,
  type SessionRequestContext,
} from "@routecraft/routecraft";

/** The origin every session fixture answers for. */
export const ORIGIN = "http://app.test";

/** The cookie every session fixture reads. */
export const COOKIE = "sid";

/** One stored session: who it is, when it ends, and its revoke switch. */
interface Stored {
  id: number;
  subject: string;
  scopes: string[];
  expiresAt: number;
  revoke: AbortController;
}

/**
 * An in-memory session provider: `mint` issues a cookie value, `revoke`
 * ends it, `contexts` records what core told `resolve` on each call.
 */
export function memorySessions(
  overrides: Partial<Omit<SessionAuthOptions, "kind">> = {},
): {
  auth: SessionAuthOptions;
  mint(
    subject: string,
    options?: { scopes?: string[]; ttlSec?: number },
  ): string;
  revoke(value: string): void;
  contexts: SessionRequestContext[];
} {
  const store = new Map<string, Stored>();
  const contexts: SessionRequestContext[] = [];
  let next = 0;
  const auth = session({
    cookie: COOKIE,
    origin: ORIGIN,
    async resolve(value, _request, context) {
      contexts.push(context);
      const found = store.get(value);
      if (found === undefined || found.revoke.signal.aborted) return null;
      return {
        principal: {
          kind: "custom",
          scheme: "custom",
          subject: found.subject,
          scopes: found.scopes,
          expiresAt: found.expiresAt,
        },
        revoked: found.revoke.signal,
        handle: `row-${found.id}`,
      };
    },
    signIn: (returnTo) => `/sign-in?next=${encodeURIComponent(returnTo)}`,
    ...overrides,
  });
  return {
    auth,
    contexts,
    mint(subject, options = {}) {
      const value = `secret-cookie-value-${++next}-abcd${next}`;
      store.set(value, {
        id: next,
        subject,
        scopes: options.scopes ?? [],
        expiresAt: Math.floor(Date.now() / 1000) + (options.ttlSec ?? 3600),
        revoke: new AbortController(),
      });
      return value;
    },
    revoke(value) {
      store.get(value)?.revoke.abort();
    },
  };
}

/** A `Cookie` header carrying the session value beside an unrelated cookie. */
export function cookie(value: string): Record<string, string> {
  return { cookie: `theme=dark; ${COOKIE}=${value}` };
}

/** Fetch Metadata of a same-origin `fetch()`. */
export const SAME_ORIGIN: Record<string, string> = {
  "sec-fetch-site": "same-origin",
  "sec-fetch-mode": "cors",
  "sec-fetch-dest": "empty",
};

/** Fetch Metadata of a cross-site `fetch()`. */
export const CROSS_SITE: Record<string, string> = {
  "sec-fetch-site": "cross-site",
  "sec-fetch-mode": "cors",
  "sec-fetch-dest": "empty",
};

/** Fetch Metadata of a page load arriving from another site. */
export const CROSS_SITE_NAVIGATE: Record<string, string> = {
  "sec-fetch-site": "cross-site",
  "sec-fetch-mode": "navigate",
  "sec-fetch-dest": "document",
  accept: "text/html",
};
