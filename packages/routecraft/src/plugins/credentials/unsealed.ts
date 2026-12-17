import type { CredentialStore } from "../../kernel/credentials.ts";

/** Keyed by a registered symbol: `/internal` and the main entry are separate bundles. */
export const STORES_UNSEALED = Symbol.for("routecraft.credentials.unsealed");

/**
 * Whether `store` is the shipped file store opened without
 * `ROUTECRAFT_CREDENTIALS_KEY`, so it writes every value in plain JSON.
 * A store of the application's own, or the in-memory one, answers `false`.
 *
 * Kept apart from the plugin so `/internal` does not bundle the store.
 *
 * @internal
 */
export function storesUnsealed(store: CredentialStore): boolean {
  return (
    (store as unknown as Record<symbol, unknown>)[STORES_UNSEALED] === true
  );
}
