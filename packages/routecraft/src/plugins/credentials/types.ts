import { port } from "../../kernel/port.ts";

import type {
  CredentialRecord,
  CredentialStore,
  CredentialWrite,
  StoredCredential,
} from "../../kernel/credentials.ts";

export type {
  CredentialRecord,
  CredentialStore,
  CredentialWrite,
  StoredCredential,
};

/**
 * The credential store, provided by the shipped credentials plugin and
 * replaceable by a plugin backed by a vault or a shared database.
 */
export const CREDENTIALS = port<CredentialStore>("routecraft.credentials@2");
