import { ENCRYPTED_FIELDS, ENCRYPTED_JSON_KEYS, clearedSecretValue } from "@/lib/secrets/fields";
import { encryptStoredSecret, isEncryptedSecret, openForeignSecret } from "@/lib/secrets/stored-secrets";

/**
 * Stored credentials inside a backup file.
 *
 * A backup protected by a passphrase holds the credentials themselves: the
 * whole file is encrypted, and it restores anywhere the passphrase is known.
 * A backup written without one would hold them in the clear — the same
 * tokens and API keys the database encrypts — so there they are kept
 * encrypted under the install's key (`sealBackupCredentials`), exactly as the
 * database holds them. Everything else in the file stays readable.
 *
 * Such a backup restores its credentials only where that key is present. On
 * an install with another key the rest of it restores and each credential it
 * cannot read is dropped (`openBackupCredentials`), to be entered again —
 * never written as it is, which would leave the install holding values it
 * can never decrypt.
 */

type Row = Record<string, unknown>;

/** The model a backup table (a Prisma delegate name, `mediaServer`) holds. */
function modelOf(table: string): string {
  return table.charAt(0).toUpperCase() + table.slice(1);
}

function columnsOf(model: string): readonly string[] {
  return (ENCRYPTED_FIELDS as Record<string, readonly string[]>)[model] ?? [];
}

function jsonColumnsOf(model: string): Array<[string, readonly string[]]> {
  return Object.entries((ENCRYPTED_JSON_KEYS as Record<string, Record<string, readonly string[]>>)[model] ?? {});
}

function isObject(value: unknown): value is Row {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether a backup table holds any credential at all. */
export function holdsCredentials(table: string): boolean {
  const model = modelOf(table);
  return columnsOf(model).length > 0 || jsonColumnsOf(model).length > 0;
}

/**
 * `rows` as read from the database (credentials decrypted), with every
 * credential encrypted under the key in use. Copies what it changes.
 */
export function sealBackupCredentials(table: string, rows: unknown[]): unknown[] {
  if (!holdsCredentials(table)) return rows;
  const model = modelOf(table);
  return rows.map((row) => {
    if (!isObject(row)) return row;
    const out: Row = { ...row };
    for (const field of columnsOf(model)) {
      const value = out[field];
      if (typeof value === "string") out[field] = encryptStoredSecret(field, value);
    }
    for (const [column, keys] of jsonColumnsOf(model)) {
      const json = out[column];
      if (!isObject(json)) continue;
      const sealed: Row = { ...json };
      for (const key of keys) {
        const value = sealed[key];
        if (typeof value === "string") sealed[key] = encryptStoredSecret(key, value);
      }
      out[column] = sealed;
    }
    return out;
  });
}

export interface OpenedBackupRows {
  rows: unknown[];
  /** The credentials that could not be read and were dropped, as `Model.field`. */
  dropped: string[];
}

/**
 * A backup table's rows with every encrypted credential opened, ready to be
 * written through the app's client (which encrypts them under the key in
 * use). One this install's key cannot open is dropped — NULL where the
 * column allows it, an empty string where it does not — and named in
 * `dropped`. Plaintext credentials (a passphrase-protected or older backup)
 * pass through. Copies what it changes.
 */
export function openBackupCredentials(table: string, rows: unknown[]): OpenedBackupRows {
  const dropped: string[] = [];
  if (!holdsCredentials(table)) return { rows, dropped };
  const model = modelOf(table);
  const opened = rows.map((row) => {
    if (!isObject(row)) return row;
    const out: Row = { ...row };
    for (const field of columnsOf(model)) {
      const value = out[field];
      if (!isEncryptedSecret(value)) continue;
      const plaintext = openForeignSecret(field, value);
      if (plaintext === undefined) dropped.push(`${model}.${field}`);
      out[field] = plaintext ?? clearedSecretValue(model, field);
    }
    for (const [column, keys] of jsonColumnsOf(model)) {
      const json = out[column];
      if (!isObject(json)) continue;
      const copy: Row = { ...json };
      for (const key of keys) {
        const value = copy[key];
        if (!isEncryptedSecret(value)) continue;
        const plaintext = openForeignSecret(key, value);
        if (plaintext === undefined) dropped.push(`${model}.${column}.${key}`);
        copy[key] = plaintext ?? null;
      }
      out[column] = copy;
    }
    return out;
  });
  return { rows: opened, dropped };
}

/** `dropped` as a short list: `MediaServer.accessToken ×2, User.plexToken`. */
export function summarizeDroppedCredentials(dropped: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const name of dropped) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts].map(([name, count]) => (count > 1 ? `${name} ×${count}` : name)).join(", ");
}
