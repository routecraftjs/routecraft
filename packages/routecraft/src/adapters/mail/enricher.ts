import type { Enricher } from "../../operations/enrich.ts";
import type { Exchange } from "../../exchange.ts";
import type { MailFetchResult, MailServerOptions } from "./types.ts";
import {
  clientManagerOf,
  createImapClient,
  fetchMessages,
  markMessagesSeen,
  marksSeen,
  openMailbox,
  throwMailConnectionError,
  type MailLogger,
} from "./shared.ts";

/**
 * Enricher adapter that fetches email messages from IMAP (a pull-in, so it
 * implements the fetch role). Designed for use with `.enrich()` to pull
 * messages into the exchange body.
 *
 * When a MailClientManager is available (via context mail config), uses pooled
 * connections. Otherwise falls back to standalone connections.
 *
 * @example
 * ```typescript
 * craft()
 *   .from(cron('0 0/5 * * * *'))
 *   .enrich(mail('INBOX'))
 *   .to(processMessages())
 * ```
 */
export class MailEnricherAdapter implements Enricher<unknown, MailFetchResult> {
  readonly adapterId = "routecraft.adapter.mail";
  private readonly adapterOptions: MailServerOptions;

  constructor(options: MailServerOptions) {
    this.adapterOptions = options;
  }

  fetch = async (exchange: Exchange<unknown>): Promise<MailFetchResult> => {
    const manager = clientManagerOf(exchange);
    const account = this.adapterOptions.account;

    // Resolve options
    const resolved: MailServerOptions = manager
      ? manager.resolveImapOptions(account, this.adapterOptions)
      : (this.adapterOptions as MailServerOptions);

    const folder = resolved.folder ?? "INBOX";
    const hasConnectionOverride =
      this.adapterOptions.host !== undefined ||
      this.adapterOptions.port !== undefined ||
      this.adapterOptions.secure !== undefined ||
      this.adapterOptions.requireTLS !== undefined ||
      this.adapterOptions.auth !== undefined;
    const usePool = !!manager && !hasConnectionOverride;

    let client: InstanceType<typeof import("imapflow").ImapFlow>;

    if (usePool) {
      client = await manager!.acquireImap(account, folder);
    } else {
      client = await createImapClient(resolved);
      try {
        await client.connect();
      } catch (error) {
        try {
          client.close();
        } catch {
          // Ignore cleanup errors
        }
        throwMailConnectionError(error, "IMAP");
      }
    }

    try {
      await openMailbox(client, folder, resolved);
      if (usePool) manager!.trackMailbox(account, client, folder);
      const logger: MailLogger | undefined = exchange.logger;
      const messages = await fetchMessages(client, resolved, folder, logger);

      // The fetch role has no post-commit hook, so mark Seen here.
      // Best-effort: a flag failure must not fail the enrichment since
      // messages have already been fetched.
      if (marksSeen(resolved) && messages.length > 0) {
        await markMessagesSeen(
          client,
          messages.map((m) => m.uid),
          logger,
        );
      }

      return messages;
    } finally {
      if (usePool) {
        manager!.releaseImap(account, client);
      } else {
        await client.logout().catch(() => {});
      }
    }
  };

  /**
   * Extract metadata from fetch result for observability.
   */
  getMetadata(result: unknown): Record<string, unknown> {
    const messages = result as MailFetchResult;
    return {
      folder: this.adapterOptions.folder ?? "INBOX",
      messageCount: messages.length,
      uids: messages.map((m) => m.uid),
    };
  }
}
