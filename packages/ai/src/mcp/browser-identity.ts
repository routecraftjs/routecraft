import { port, rcError, type Plugin } from "@routecraft/routecraft";
import { isDevelopmentRuntime } from "@routecraft/routecraft/internal";

/**
 * The person a browser is signed in as. Its `issuer` and `subject` must be
 * the ones the MCP door admits that person's client under, or the vendor
 * account lands under another owner than the one their calls read.
 */
export interface McpBrowserPerson {
  readonly issuer: string;
  readonly subject: string;
  readonly email?: string;
  /**
   * Whether the identity provider verified `email`. A strict
   * {@link sameEmail} rule refuses a sign-in begun from a screen without it.
   */
  readonly emailVerified?: boolean;
  readonly name?: string;
  /** Read by a client's `mayConnect` rule. */
  readonly roles?: readonly string[];
}

/**
 * How a vendor sign-in, or a pasted key, ended, as the provider's result
 * screen words it. `invalid` is a key the vendor refused or no header can
 * carry.
 */
export type McpConnectStatus =
  | "connected"
  | "declined"
  | "wrong-account"
  | "not-you"
  | "expired"
  | "failed"
  | "invalid";

/** One hop of a holder: an issuer and the subject it names. */
export interface McpConnectionParty {
  readonly issuer: string;
  readonly subject: string;
  readonly email?: string;
}

/** One vendor connection as a person's connections screen shows it. */
export interface McpConnectionRow {
  /** Names the row on later calls. Opaque, and stable while the row exists. */
  readonly id: string;
  readonly serverId: string;
  /**
   * How the account is obtained: `"oauth"`, a sign-in at the vendor that
   * {@link McpConnectionSource.begin} starts, or `"secret"`, a key or token
   * the person pastes, taken by {@link McpConnectionSource.enter}. Treat any
   * other value as unknown.
   */
  readonly method: "oauth" | "secret" | (string & {});
  /** Whether an account, or a pasted key, is stored. `undefined` when the gateway cannot tell right now. */
  readonly connected: boolean | undefined;
  /** Who the vendor account is for. */
  readonly holder: McpConnectionParty;
  /** The agents the account is used through, outermost last. Empty for the holder's own. */
  readonly via: readonly McpConnectionParty[];
  /** The vendor account that is connected, as the vendor names it. */
  readonly account?: string;
  /**
   * The scopes the connected account holds, as the vendor granted them, or
   * as the sign-in asked for them when the vendor did not say.
   */
  readonly scopes?: readonly string[];
}

/** What a person chose on the confirm screen, handed to {@link McpConnectionSource.begin}. */
export interface McpSignInChoice {
  /** The scopes the person switched on. */
  readonly scopes?: readonly string[];
}

/** One scope a confirm screen offers before a person leaves for the vendor. */
export interface McpScopeChoice {
  /** The scope as the vendor names it, and as {@link McpConnectionSource.begin} takes it. */
  readonly scope: string;
  /** What the screen shows for it. */
  readonly label: string;
  /** Whether the person cannot leave it out. */
  readonly required: boolean;
  /** Whether the connection this ticket replaces holds it. */
  readonly held: boolean;
  /** Whether a call was refused for want of it, so the screen offers it switched on. */
  readonly needed: boolean;
}

/** What a confirm screen says before a person leaves for the vendor. */
export interface McpConnectView {
  readonly serverId: string;
  /** As on {@link McpConnectionRow.method}: `"secret"` asks for a pasted key instead of a sign-in. */
  readonly method: "oauth" | "secret" | (string & {});
  readonly holder: McpConnectionParty;
  readonly via: readonly McpConnectionParty[];
  /** Whether any vendor account is kept, because the client has no account rule. */
  readonly anyAccount: boolean;
  /**
   * The scopes an `"oauth"` client declares, for the person to choose among
   * the ones not `required`. Absent when the client declares none a person
   * may leave out.
   */
  readonly scopes?: readonly McpScopeChoice[];
}

/**
 * The vendor connections of an application, as a sign-in provider's screens
 * read and change them. Every method takes the person the provider proved
 * and reaches only what that person holds or may connect.
 */
export interface McpConnectionSource {
  /** The person's own connections, the ones agents hold for them, and the ones they may connect for an agent. */
  list(person: McpBrowserPerson): Promise<readonly McpConnectionRow[]>;
  /**
   * A ticket to connect a row, for the provider's confirm screen.
   *
   * @returns `undefined` when the person has no such row
   */
  ticket(person: McpBrowserPerson, rowId: string): Promise<string | undefined>;
  /** What a ticket would connect, or why it cannot be used by this person. */
  describe(
    person: McpBrowserPerson,
    ticket: string,
  ): Promise<McpConnectView | { readonly status: McpConnectStatus }>;
  /**
   * Start the vendor sign-in a ticket of an `"oauth"` row stands for. The provider answers its
   * own confirmed form with a redirect to `location` that sets `setCookie`.
   *
   * `choice.scopes` is the set the person switched on, from the ticket's
   * {@link McpConnectView.scopes}; the vendor is asked for exactly these. A
   * set that leaves out a required scope, names one the client does not
   * declare, or is empty is refused with `failed`. Left out, every declared
   * scope is asked for. Until the new sign-in is stored, the row keeps the
   * connection it had.
   */
  begin(
    person: McpBrowserPerson,
    ticket: string,
    choice?: McpSignInChoice,
  ): Promise<
    | { readonly location: URL; readonly setCookie: string }
    | { readonly status: McpConnectStatus }
  >;
  /**
   * Store the key or token a person pasted for a ticket of a `"secret"`
   * row, replacing any key the row held. The client's `account` rule runs
   * on it first, and a refused key is not stored. The key is never
   * returned by any method here, nor by an event or a log line.
   */
  enter(
    person: McpBrowserPerson,
    ticket: string,
    key: string,
  ): Promise<{ readonly status: McpConnectStatus }>;
  /**
   * Remove a row's vendor account, or its pasted key. Whether one was
   * removed. Answers once the vendor confirmed it ended the grant, refused,
   * or let five seconds pass; the removal never waits on that outcome.
   */
  disconnect(person: McpBrowserPerson, rowId: string): Promise<boolean>;
}

/**
 * What the MCP gateway needs from the plugin that signs people in: who a
 * browser is, and where that plugin's screens are. The gateway serves no
 * page of its own, so a client that keeps one vendor account per caller is
 * switched off while nothing provides this.
 *
 * The provider keeps the address a person returns to after signing in
 * inside its own sign-in record, never in a parameter the browser can
 * change, and serves every address it returns here on the gateway's origin.
 */
export interface McpBrowserIdentity {
  /** Who this browser request is signed in as, or `undefined`. */
  identify(request: Request): Promise<McpBrowserPerson | undefined>;
  /** The confirm screen for one ticket: it signs the person in when needed. */
  connectUrl(ticket: string): URL;
  /** The screen that tells a person how a sign-in ended. */
  resultUrl(outcome: {
    readonly serverId?: string;
    readonly status: McpConnectStatus;
  }): URL;
  /** The person's connections screen. Carries nothing secret. */
  readonly connectionsUrl: URL;
  /**
   * Take the connections an application offers, for the screens to show.
   *
   * @returns The function that withdraws them
   */
  addSource(source: McpConnectionSource): () => void;
}

/** The browser identity a sign-in plugin provides to the MCP gateway. */
export const MCP_BROWSER_IDENTITY = port<McpBrowserIdentity>(
  "routecraft.ai.mcp.browser-identity@1",
);

/**
 * A browser identity that names one fixed person for every request, for a
 * test or a demo on a developer's machine. It proves nothing, so it refuses
 * to start unless `NODE_ENV` is `development` or `test`.
 *
 * @throws RC5003 at bind in any other environment, an unset `NODE_ENV` included
 *
 * @param options.person - Who every browser is taken to be; a function decides per request
 * @param options.origin - The origin its screen addresses are made on
 *
 * @example
 * ```ts
 * const identity = fixedBrowserIdentity({
 *   person: { issuer: "https://idp.example", subject: "user_01" },
 *   origin: "https://gateway.example.com",
 * });
 * defineProject({ plugins: [identity.plugin, mcpPlugin({ ... })] });
 * await identity.sources[0]?.list(person);
 * ```
 */
export function fixedBrowserIdentity(options: {
  readonly person:
    | McpBrowserPerson
    | undefined
    | ((request: Request) => McpBrowserPerson | undefined);
  readonly origin: string;
}): {
  readonly plugin: Plugin;
  /** The connections the gateway registered, to call as a provider's screens would. */
  readonly sources: readonly McpConnectionSource[];
} {
  const sources: McpConnectionSource[] = [];
  const at = (path: string, query: Record<string, string | undefined>): URL => {
    const url = new URL(path, options.origin);
    for (const [name, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(name, value);
    }
    return url;
  };
  const identity: McpBrowserIdentity = {
    async identify(request) {
      return typeof options.person === "function"
        ? options.person(request)
        : options.person;
    },
    connectUrl: (ticket) => at("/sign-in/connect", { ticket }),
    resultUrl: ({ serverId, status }) =>
      at("/sign-in/result", { client: serverId, status }),
    connectionsUrl: at("/sign-in/connections", {}),
    addSource(source) {
      sources.push(source);
      return () => {
        const index = sources.indexOf(source);
        if (index !== -1) sources.splice(index, 1);
      };
    },
  };
  return {
    sources,
    plugin: {
      id: "routecraft.ai.mcp.fixed-browser-identity",
      provides: [MCP_BROWSER_IDENTITY],
      bind(c) {
        if (!isDevelopmentRuntime()) {
          throw rcError("RC5003", undefined, {
            message:
              "fixedBrowserIdentity() names one person for every browser and proves nothing.",
            suggestion:
              "Install a sign-in plugin that provides the browser identity. For local work, run with NODE_ENV=development; an unset NODE_ENV counts as production.",
          });
        }
        c.provide(MCP_BROWSER_IDENTITY, identity);
      },
    },
  };
}
