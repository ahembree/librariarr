import { createHmac } from "node:crypto";
import { getEncryptionKey, secretEncryptionDisabled } from "@/lib/secrets/key";
import { StoredSecretError, isEncryptedSecret, openSecret, sealSecret } from "@/lib/secrets/secret-box";

export { StoredSecretError, isEncryptedSecret } from "@/lib/secrets/secret-box";

// Pinned: read by the routes (the shell banner, System info) and written by
// whichever copy of this module — the worker's or the routes' — meets an
// unreadable value.
const globalForStatus = globalThis as unknown as { __librariarrSecretStatus?: { unreadable: boolean } };
const status = (globalForStatus.__librariarrSecretStatus ??= { unreadable: false });

/**
 * The value to store for a credential: encrypted under the key in use, or as
 * given while encryption is off or no key is available. An empty string says
 * "not set" and stays one.
 */
export function encryptStoredSecret(field: string, plaintext: string): string {
  if (plaintext === "") return plaintext;
  const key = secretEncryptionDisabled() ? null : getEncryptionKey();
  if (key?.status === "ready") return sealSecret(key.key, field, plaintext);
  // Stored as given, such a value would be read back as an encrypted one and refused.
  if (isEncryptedSecret(plaintext)) {
    throw new Error(`A ${field} cannot start with "enc:v1:" while credential encryption is off`);
  }
  return plaintext;
}

/**
 * The credential a stored value holds. Plaintext (a row written before
 * encryption, or while it is off) is returned as it is. An encrypted value
 * the key in use cannot open throws `StoredSecretError` — never the
 * ciphertext, which would be sent to a server as if it were the credential,
 * and never "not set", which would quietly change what the credential is for:
 * no backup password writes backups without one, and no OIDC client secret
 * answers the identity provider as a public client.
 */
export function decryptStoredSecret<T extends string | null | undefined>(field: string, stored: T): T {
  if (!isEncryptedSecret(stored)) return stored;
  try {
    const key = getEncryptionKey();
    if (key.status !== "ready") throw new StoredSecretError(field, "no-key", key.reason);
    return openSecret(key.key, field, stored) as T;
  } catch (error) {
    if (error instanceof StoredSecretError) status.unreadable = true;
    throw error;
  }
}

/**
 * The credential an encrypted value holds, or `undefined` when the key in use
 * cannot open it — for a value that came from somewhere else (a backup made
 * on another install), where that is an answer rather than a fault, so it
 * does not raise the unreadable status.
 */
export function openForeignSecret(field: string, stored: string): string | undefined {
  if (!isEncryptedSecret(stored)) return stored;
  const key = getEncryptionKey();
  if (key.status !== "ready") return undefined;
  try {
    return openSecret(key.key, field, stored);
  } catch (error) {
    if (error instanceof StoredSecretError) return undefined;
    throw error;
  }
}

/**
 * A short public name for the key this install can decrypt with, or null
 * when it has none. An HMAC of a constant: it identifies the key and gives
 * nothing of it away. A backup whose credentials are kept encrypted records
 * it, so a listing can say whether this install can restore them.
 */
export function readableKeyId(): string | null {
  let key;
  try {
    key = getEncryptionKey();
  } catch {
    return null;
  }
  if (key.status !== "ready") return null;
  return createHmac("sha256", key.key).update("librariarr encryption key id").digest("hex").slice(0, 16);
}

/** The id of the key credentials are being encrypted with, or null while they are not (encryption off, or no key). */
export function encryptionKeyId(): string | null {
  return secretEncryptionDisabled() ? null : readableKeyId();
}

export type SecretEncryptionMode = "active" | "disabled" | "unavailable";

export interface SecretEncryptionStatus {
  mode: SecretEncryptionMode;
  /** A stored credential could not be decrypted with the key in use. */
  unreadable: boolean;
}

export function markSecretsUnreadable(unreadable: boolean) {
  status.unreadable = unreadable;
}

export function secretEncryptionStatus(): SecretEncryptionStatus {
  let mode: SecretEncryptionMode = "disabled";
  if (!secretEncryptionDisabled()) {
    try {
      mode = getEncryptionKey().status === "ready" ? "active" : "unavailable";
    } catch {
      // An ENCRYPTION_KEY that is too short: nothing can be encrypted with it.
      mode = "unavailable";
    }
  }
  return { mode, unreadable: status.unreadable };
}

/**
 * A row read with raw SQL, with the named credential columns decrypted. The
 * Prisma extension never sees a raw read; every one that selects an
 * encrypted column passes its rows through here.
 */
export function decryptRawRow<T extends object>(row: T, fields: ReadonlyArray<keyof T & string>): T {
  const out = { ...row };
  for (const field of fields) {
    const stored = out[field];
    if (typeof stored === "string") out[field] = decryptStoredSecret(field, stored) as T[typeof field];
  }
  return out;
}
