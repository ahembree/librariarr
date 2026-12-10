import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * The envelope a stored credential is kept in: `enc:v1:` followed by
 * base64url of `iv (12) | tag (16) | ciphertext`, AES-256-GCM. A stored value
 * without the prefix is plaintext — a row written before encryption existed,
 * or while it is off — so the two coexist and an upgrade needs no schema
 * change.
 *
 * The field's name is the additional authenticated data: a ciphertext moved
 * to another column (an API key copied into a field the UI shows) fails to
 * open instead of decrypting there.
 */
export const ENCRYPTED_PREFIX = "enc:v1:";

const IV_LENGTH = 12;
const TAG_LENGTH = 16;

export type SecretFailure = "no-key" | "wrong-key" | "malformed";

/**
 * A stored credential could not be read. The message names the field and the
 * cause, never the stored value.
 */
export class StoredSecretError extends Error {
  readonly field: string;
  readonly reason: SecretFailure;
  /**
   * Set when the value was met in the row a write returned: the write itself
   * went through (and stays, outside a transaction). The audit trail reads it
   * to record a change whose result never reached it.
   */
  afterWrite = false;

  constructor(field: string, reason: SecretFailure, detail: string) {
    super(`The stored ${field} could not be decrypted: ${detail}`);
    this.name = "StoredSecretError";
    this.field = field;
    this.reason = reason;
  }
}

export function isEncryptedSecret(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(ENCRYPTED_PREFIX);
}

export function sealSecret(key: Buffer, field: string, plaintext: string): string {
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_LENGTH });
  cipher.setAAD(Buffer.from(field, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return ENCRYPTED_PREFIX + Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url");
}

export function openSecret(key: Buffer, field: string, stored: string): string {
  const body = stored.slice(ENCRYPTED_PREFIX.length);
  const data = /^[A-Za-z0-9_-]+$/.test(body) ? Buffer.from(body, "base64url") : null;
  if (!data || data.length < IV_LENGTH + TAG_LENGTH) {
    throw new StoredSecretError(field, "malformed", "the stored value is not a complete encrypted value");
  }
  const decipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, IV_LENGTH), { authTagLength: TAG_LENGTH });
  decipher.setAAD(Buffer.from(field, "utf8"));
  decipher.setAuthTag(data.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH));
  try {
    return Buffer.concat([decipher.update(data.subarray(IV_LENGTH + TAG_LENGTH)), decipher.final()]).toString("utf8");
  } catch {
    throw new StoredSecretError(
      field,
      "wrong-key",
      "it was encrypted with a different key than the one in use (ENCRYPTION_KEY or /config/.encryption-key)",
    );
  }
}
