import type { Logger } from "../logger.ts";
import type { CredentialStore } from "./credentials.ts";

/**
 * What a login needs from whoever runs it: somewhere for the authorization
 * server to send the person back to, and a way to show them where to go.
 * `craft connect` supplies a loopback listener and the system browser.
 */
export interface CredentialLoginIO {
  /** Where the authorization server redirects once the person consents. */
  readonly redirectUrl: string;
  /** Send the person to the authorization URL. */
  openUrl(url: URL): Promise<void>;
  /** The query of the redirect, once the person comes back. */
  waitForCallback(): Promise<URLSearchParams>;
}

/**
 * A credential a person obtains by logging in. A plugin declares its logins
 * in {@link PluginTooling.logins}, so `craft connect` can run every login
 * without knowing the protocol behind it.
 */
export interface CredentialLogin {
  /** The name `craft connect <id>` takes: the client's configured name. */
  readonly id: string;
  /** The store owner the credential is kept under. */
  readonly owner: string;
  /** What is logged into, for a listing. */
  readonly description: string;
  /**
   * Set when each caller signs in for themselves through the application
   * and holds their own credential, under
   * `callerCredentialOwner(owner, caller)`, rather than one credential
   * under `owner`. `craft connect` then has nothing to log in: it lists
   * who signed in, and `craft disconnect` removes their credentials.
   */
  readonly callers?: true;
  /**
   * Other store owners this login keeps beside the credential, such as a
   * client it registered for itself. A listing does not report them as
   * left behind.
   */
  readonly keeps?: readonly string[];
  /**
   * Run the login and write the credential to `store`. With
   * {@link CredentialLogin.callers}, the credential is one person's and
   * belongs to no caller: run it only into a store nothing keeps.
   *
   * @throws when the person declines, the callback does not match the
   *   request, or the authorization server refuses the code
   */
  login(store: CredentialStore, io: CredentialLoginIO): Promise<void>;
  /**
   * End at its issuer the grant behind a credential `craft disconnect`
   * just removed, where the issuer offers that. Best effort: the credential
   * is already gone, and this never throws.
   *
   * @param remaining - The store after the removal, to tell a grant another
   *   credential still relies on
   */
  revoke?(
    value: unknown,
    remaining: CredentialStore,
  ): Promise<CredentialRevocation>;
}

/**
 * How ending a grant at its issuer went: `unsupported` when the issuer
 * offers no revocation or the value is no grant it issued, `shared` when
 * another stored credential holds the same account at the issuer and
 * ending it would end theirs, `failed` with a reason that carries no secret.
 */
export type CredentialRevocation =
  | { readonly status: "revoked" | "unsupported" | "shared" }
  | { readonly status: "failed"; readonly reason: string };

/** What a tooling command is handed when it runs. */
export interface ToolingContext {
  /** The project root: the directory holding `craft.config.ts`. */
  readonly root: string;
  /** The project's logger. A command's result goes in its return value, not here. */
  readonly logger: Logger;
  /**
   * The project's credential store, narrowed to the owners this plugin's
   * own {@link PluginTooling.logins} declare. Reading or writing any other
   * owner is refused (`RC5072`), and a listing shows only those owners. Opened on the
   * first call; the caller closes it.
   */
  credentials(): Promise<CredentialStore>;
  /**
   * Run a login in the person's browser, writing into `store`: a command
   * that needs a credential for one run, such as listing a per-caller
   * client's tools, logs in into a store it then discards. Absent where no
   * browser can be reached.
   */
  signIn?(login: CredentialLogin, store: CredentialStore): Promise<void>;
}

/** What a tooling command prints and the code the process exits with. */
export interface ToolingResult {
  /** The exit code; 0 is success. */
  readonly code: number;
  /** Printed on standard output. */
  readonly output?: string;
  /** Printed on standard error. */
  readonly error?: string;
}

/** One command a plugin adds to the command line. */
export interface ToolingCommand {
  /** One line saying what the command does, for a listing. */
  readonly summary: string;
  /** The arguments it takes, as shown after the command's name in help. */
  readonly usage?: string;
  /**
   * Run the command. It runs outside any application: nothing is bound or
   * started, so it works from the plugin's own options.
   *
   * @param args - The command line after the command's name
   * @param context - The project root, its logger and this plugin's credentials
   */
  run(args: readonly string[], context: ToolingContext): Promise<ToolingResult>;
}

/**
 * What a plugin gives the tools around an application, read from the
 * project's resolved plugin list without binding anything.
 */
export interface PluginTooling {
  /**
   * `craft <namespace> <key>`, the namespace being the plugin's own.
   * Namespaces are unique per application (`RC1102`). The command line
   * refuses a namespace equal to one of its own verbs, and a key that
   * duplicates a subcommand it ships under that namespace (`RC1117`).
   */
  readonly commands?: Readonly<Record<string, ToolingCommand>>;
  /**
   * The logins this plugin's configuration declares, for `craft connect`.
   * Pure: called by every tool that reads them, never by the application.
   */
  readonly logins?: () => readonly CredentialLogin[];
}
