import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { isTruthyFlag } from "@/lib/env-flag";
import { logAuditChange, logAuditEvent } from "@/lib/audit/prisma-audit";
import { ENCRYPTED_FIELDS, ENCRYPTED_JSON_KEYS, type EncryptedModel } from "@/lib/secrets/fields";
import { ENCRYPTION_KEY_FILE, secretEncryptionDisabled } from "@/lib/secrets/key";
import {
  StoredSecretError,
  decryptStoredSecret,
  encryptStoredSecret,
  isEncryptedSecret,
  markSecretsUnreadable,
} from "@/lib/secrets/stored-secrets";

/**
 * The startup pass over every stored credential: brings each to the state the
 * configuration asks for, and finds the ones the key in use cannot read.
 *
 * - Encryption on (the default): a plaintext value — a row from before the
 *   upgrade, one restored or written by hand — is encrypted.
 * - `DISABLE_SECRET_ENCRYPTION=true`: an encrypted value is decrypted back to
 *   plaintext (the way out before downgrading to a release without
 *   encryption).
 * - An encrypted value the key cannot open is left exactly as it is and
 *   reported. It is never replaced: the right key may come back. Only
 *   `RESET_UNREADABLE_SECRETS=true` clears those values, so the credentials
 *   can be entered again.
 *
 * Raw SQL on purpose: the Prisma extension would decrypt what this needs to
 * see as stored. Every update is conditional on the value still being the one
 * read, so a credential saved by a request meanwhile is never overwritten.
 * Safe to run any number of times.
 */
export interface StoredSecretsSummary {
  encrypted: number;
  decrypted: number;
  unreadable: number;
  cleared: number;
}

function resetRequested(): boolean {
  return isTruthyFlag(process.env.RESET_UNREADABLE_SECRETS);
}

type Outcome =
  | { kind: "keep" }
  | { kind: "unreadable" }
  | { kind: "encrypt" | "decrypt"; value: string };

/** What to do with one stored value. */
function decide(field: string, stored: string, disabled: boolean): Outcome {
  if (stored === "") return { kind: "keep" };
  if (!isEncryptedSecret(stored)) {
    if (disabled) return { kind: "keep" };
    const value = encryptStoredSecret(field, stored);
    return value === stored ? { kind: "keep" } : { kind: "encrypt", value };
  }
  try {
    const plaintext = decryptStoredSecret(field, stored);
    return disabled ? { kind: "decrypt", value: plaintext } : { kind: "keep" };
  } catch (error) {
    if (error instanceof StoredSecretError) return { kind: "unreadable" };
    throw error;
  }
}

async function nullableColumns(table: string): Promise<Set<string>> {
  const rows = await prisma.$queryRawUnsafe<{ column_name: string }[]>(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = $1 AND is_nullable = 'YES'`,
    table,
  );
  return new Set(rows.map((row) => row.column_name));
}

function count(summary: StoredSecretsSummary, kind: "encrypt" | "decrypt") {
  if (kind === "encrypt") summary.encrypted++;
  else summary.decrypted++;
}

async function passOverColumns(summary: StoredSecretsSummary, disabled: boolean, reset: boolean) {
  for (const [table, fields] of Object.entries(ENCRYPTED_FIELDS)) {
    const columns = fields.map((field) => `"${field}"`).join(", ");
    const rows = await prisma.$queryRawUnsafe<Array<Record<string, string | null>>>(
      `SELECT "id", ${columns} FROM "${table}"`,
    );
    let nullable: Set<string> | undefined;
    for (const row of rows) {
      for (const field of fields) {
        const stored = row[field];
        if (typeof stored !== "string") continue;
        const outcome = decide(field, stored, disabled);
        if (outcome.kind === "keep") continue;
        if (outcome.kind === "unreadable") {
          summary.unreadable++;
          if (!reset) continue;
          nullable ??= await nullableColumns(table);
          const changed = await prisma.$executeRawUnsafe(
            `UPDATE "${table}" SET "${field}" = ${nullable.has(field) ? "NULL" : "''"} WHERE "id" = $1 AND "${field}" = $2`,
            row.id,
            stored,
          );
          if (changed > 0) {
            summary.cleared++;
            await logAuditChange(
              table as EncryptedModel,
              `[${row.id}] ${field} cleared: it could not be decrypted and RESET_UNREADABLE_SECRETS is set`,
              { id: row.id, field },
            );
          }
          continue;
        }
        const changed = await prisma.$executeRawUnsafe(
          `UPDATE "${table}" SET "${field}" = $1 WHERE "id" = $2 AND "${field}" = $3`,
          outcome.value,
          row.id,
          stored,
        );
        if (changed > 0) count(summary, outcome.kind);
      }
    }
  }
}

async function passOverJsonColumns(summary: StoredSecretsSummary, disabled: boolean, reset: boolean) {
  for (const [table, columns] of Object.entries(ENCRYPTED_JSON_KEYS)) {
    for (const [column, keys] of Object.entries(columns)) {
      const rows = await prisma.$queryRawUnsafe<Array<{ id: string; value: unknown; stored: string }>>(
        `SELECT "id", "${column}" AS "value", "${column}"::text AS "stored" FROM "${table}"
         WHERE "${column}" IS NOT NULL AND jsonb_typeof("${column}") = 'object'`,
      );
      for (const row of rows) {
        const next = { ...(row.value as Record<string, unknown>) };
        const done: Array<"encrypt" | "decrypt"> = [];
        const clearedKeys: string[] = [];
        for (const key of keys) {
          const stored = next[key];
          if (typeof stored !== "string") continue;
          const outcome = decide(key, stored, disabled);
          if (outcome.kind === "keep") continue;
          if (outcome.kind === "unreadable") {
            summary.unreadable++;
            if (reset) {
              next[key] = null;
              clearedKeys.push(key);
            }
            continue;
          }
          next[key] = outcome.value;
          done.push(outcome.kind);
        }
        if (done.length === 0 && clearedKeys.length === 0) continue;
        const changed = await prisma.$executeRawUnsafe(
          `UPDATE "${table}" SET "${column}" = $1::jsonb WHERE "id" = $2 AND "${column}" = $3::jsonb`,
          JSON.stringify(next),
          row.id,
          row.stored,
        );
        if (changed === 0) continue;
        for (const kind of done) count(summary, kind);
        summary.cleared += clearedKeys.length;
        for (const key of clearedKeys) {
          await logAuditChange(
            table as EncryptedModel,
            `[${row.id}] ${column}.${key} cleared: it could not be decrypted and RESET_UNREADABLE_SECRETS is set`,
            { id: row.id, field: `${column}.${key}` },
          );
        }
      }
    }
  }
}

export async function prepareStoredSecrets(): Promise<StoredSecretsSummary> {
  const summary: StoredSecretsSummary = { encrypted: 0, decrypted: 0, unreadable: 0, cleared: 0 };
  const disabled = secretEncryptionDisabled();
  const reset = resetRequested();

  await passOverColumns(summary, disabled, reset);
  await passOverJsonColumns(summary, disabled, reset);

  const left = summary.unreadable - summary.cleared;
  markSecretsUnreadable(left > 0);

  if (summary.encrypted > 0) {
    await logAuditEvent(`Stored credentials encrypted at rest (${summary.encrypted} value(s))`, {
      count: summary.encrypted,
    });
  }
  if (summary.decrypted > 0) {
    await logAuditEvent(
      `Stored credentials decrypted back to plaintext (${summary.decrypted} value(s)): DISABLE_SECRET_ENCRYPTION is set`,
      { count: summary.decrypted },
    );
  }
  if (summary.cleared > 0) {
    await logger.warn(
      "Secrets",
      `Cleared ${summary.cleared} stored credential(s) that could not be decrypted (RESET_UNREADABLE_SECRETS). ` +
        "Enter them again in Settings, then remove RESET_UNREADABLE_SECRETS.",
    );
  }
  if (reset && summary.unreadable === 0) {
    await logger.warn(
      "Secrets",
      "RESET_UNREADABLE_SECRETS is set and there was nothing to clear. Remove it: while it is set, " +
        "a start with the wrong encryption key clears every stored credential instead of reporting them.",
    );
  }
  if (left > 0) {
    await logger.error(
      "Secrets",
      `${left} stored credential(s) cannot be decrypted with the encryption key in use. ` +
        `Restore the original key (the ENCRYPTION_KEY variable, or the ${ENCRYPTION_KEY_FILE} file this install first ran with) and restart. ` +
        "If the key is lost, start once with RESET_UNREADABLE_SECRETS=true to clear those credentials and enter them again in Settings.",
    );
  }
  return summary;
}
