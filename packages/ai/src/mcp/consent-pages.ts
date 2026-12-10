/**
 * The HTML of the gateway's sign-in pages: the connections overview, the
 * single sign-in prompt, and the notices. Rendering only; every function
 * takes plain data and returns a `Response`, so the pages can be restyled
 * or replaced here without touching the sign-in flow in `./consent.ts`.
 *
 * The pages load nothing from the network: the policy below forbids it, so
 * a page that holds a personal link cannot leak it through a request.
 *
 * @internal
 */

const SECURITY_HEADERS: Record<string, string> = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https:; frame-ancestors 'none'; base-uri 'none'",
};

/** The Routecraft mark, geometry from `routecraft.svg` at the repo root. */
const LOGO = `<svg class="logo" viewBox="0 0 200 200" aria-hidden="true"><path d="M125 175H75V125L125 175ZM175 175H125V125L175 175ZM125 25C152.614 25 175 47.3858 175 75C175 102.614 152.614 125 125 125V75H75L125 125H75L25 75V25H125Z"/></svg>`;

/** Palette and type of routecraft.dev: paper, ink and cobalt. */
const STYLE = `
:root{--paper:#f5f1e8;--edge:#dad2c4;--deep:#ebe5da;--ink:#22232c;--soft:#5a5b66;--cobalt:#1247ff;--cobalt-dark:#0c39d6;--ok:#1f7a4d}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.6 "IBM Plex Sans",system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:38rem;margin:0 auto;padding:3.5rem 1.25rem}
.logo{width:2rem;height:2rem;fill:var(--ink);display:block;margin-bottom:2rem}
h1{font:600 1.75rem/1.25 Fraunces,ui-serif,Georgia,serif;margin:0 0 .75rem}
p{margin:0 0 1rem}
.small{font-size:.875rem;color:var(--soft)}
.notice{border:1px solid var(--edge);background:var(--deep);border-radius:.5rem;padding:.75rem 1rem;margin:0 0 1.5rem}
ul{list-style:none;margin:1.5rem 0;padding:0;border:1px solid var(--edge);border-radius:.5rem;background:#fff}
li{display:flex;align-items:center;gap:1rem;padding:.9rem 1rem;border-top:1px solid var(--edge)}
li:first-child{border-top:0}
.name{font-weight:600;overflow-wrap:anywhere}
.who{flex:1;min-width:0}
.state{font-size:.875rem;color:var(--soft)}
.state.on{color:var(--ok)}
form{margin:0}
button{font:inherit;font-weight:500;padding:.5rem 1rem;border-radius:.4rem;border:1px solid var(--cobalt);background:var(--cobalt);color:#fff;cursor:pointer;white-space:nowrap}
button:hover{background:var(--cobalt-dark)}
button.quiet{background:transparent;color:var(--ink);border-color:var(--edge)}
button.quiet:hover{background:var(--deep)}
a{color:var(--cobalt)}
`;

function document(status: number, title: string, body: string): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)}</title><style>${STYLE}</style></head><body><main>${LOGO}<h1>${escape(title)}</h1>${body}</main></body></html>`,
    {
      status,
      headers: {
        ...SECURITY_HEADERS,
        "content-type": "text/html; charset=utf-8",
      },
    },
  );
}

function escape(text: string): string {
  return text.replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        char
      ]!,
  );
}

/** One service on the connections page. */
export interface ConnectionRow {
  readonly serverId: string;
  /** Whose account the gateway uses there, as the page names them. */
  readonly who: string;
  /** `undefined` when the gateway could not tell, and the row offers nothing. */
  readonly connected: boolean | undefined;
  /** Where the row's button posts, path and query. */
  readonly action: string;
}

/** The connections overview: every per-caller service, its state, one button each. */
export function connectionsPage(view: {
  readonly who: string;
  readonly rows: readonly ConnectionRow[];
  readonly notice?: string;
}): Response {
  const rows = view.rows
    .map((row) => {
      const state =
        row.connected === undefined
          ? `<span class="state">Not available</span>`
          : row.connected
            ? `<span class="state on">Signed in</span>`
            : `<span class="state">Not signed in</span>`;
      const button =
        row.connected === undefined
          ? ""
          : `<form method="post" action="${escape(row.action)}"><button type="submit"${row.connected ? ' class="quiet"' : ""}>${row.connected ? "Sign out" : "Sign in"}</button></form>`;
      return `<li><div class="who"><div class="name">${escape(row.serverId)}</div><div class="small">for ${escape(row.who)}</div></div>${state}${button}</li>`;
    })
    .join("");
  return document(
    200,
    "Your connections",
    `${view.notice !== undefined ? `<p class="notice">${escape(view.notice)}</p>` : ""}<p>These services are called with your own account there. You are connecting them for <strong>${escape(view.who)}</strong>.</p>
<ul>${rows}</ul>
<p class="small">Only continue if you asked for this page. Whoever signs in here gives <strong>${escape(view.who)}</strong> the use of that account through the gateway. The page works for ten minutes.</p>`,
  );
}

/** The prompt for one service, reached from the link a refused call carries. */
export function signInPage(view: {
  readonly serverId: string;
  readonly who: string;
  readonly action: string;
}): Response {
  return document(
    200,
    `Sign in to ${view.serverId}`,
    `<p>Your calls to <strong>${escape(view.serverId)}</strong> run with your own account there. Sign in once, and the gateway keeps the credential for <strong>${escape(view.who)}</strong>.</p>
<form method="post" action="${escape(view.action)}"><button type="submit">Continue to sign in</button></form>
<p class="small" style="margin-top:1.5rem">Only continue if you asked for this. Whoever signs in here gives <strong>${escape(view.who)}</strong> the use of that account through the gateway. The link works once and expires in ten minutes.</p>`,
  );
}

/** A page with one message, and a way back to the overview when there is one. */
export function noticePage(
  status: number,
  title: string,
  text: string,
  back?: string,
): Response {
  return document(
    status,
    title,
    `<p>${escape(text)}</p>${back !== undefined ? `<p><a href="${escape(back)}">Back to your connections</a></p>` : ""}`,
  );
}

/** A redirect that carries the pages' headers, so it is never cached. */
export function redirectTo(location: string, cookie?: string): Response {
  return new Response(null, {
    status: 303,
    headers: {
      ...SECURITY_HEADERS,
      location,
      ...(cookie !== undefined ? { "set-cookie": cookie } : {}),
    },
  });
}
