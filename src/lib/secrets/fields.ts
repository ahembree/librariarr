import type { Prisma } from "@/generated/prisma/client";

/**
 * The stored credentials Librariarr encrypts at rest: every column whose
 * value the app must present again to another service, so it cannot be
 * hashed. `withStoredSecrets` (`./prisma-secrets.ts`) encrypts them on every
 * Prisma write and decrypts them on every Prisma read; raw SQL that selects
 * one decrypts it itself with `decryptStoredSecret`
 * (`tests/unit/secrets/raw-sql-readers.test.ts`).
 *
 * Every column that names a credential is classified — here or in
 * `UNENCRYPTED_FIELDS` — and `tests/unit/secrets/fields.test.ts` fails on a new
 * one that is in neither.
 */
export const ENCRYPTED_FIELDS = {
  User: ["plexToken"],
  AppSettings: ["oidcClientSecret", "aiApiKey", "backupEncryptionPassword", "discordWebhookUrl"],
  MediaServer: ["accessToken"],
  SonarrInstance: ["apiKey"],
  RadarrInstance: ["apiKey"],
  LidarrInstance: ["apiKey"],
  SeerrInstance: ["apiKey"],
  TracearrInstance: ["apiKey"],
} as const satisfies Partial<Record<Prisma.ModelName, readonly string[]>>;

/**
 * Credentials kept inside a JSON column: the keys of the top-level object
 * that are encrypted like a column of the same name. `previousSsoConfig` is
 * the one-step undo of the SSO settings and holds the OIDC client secret it
 * would put back.
 */
export const ENCRYPTED_JSON_KEYS = {
  AppSettings: { previousSsoConfig: ["oidcClientSecret"] },
} as const satisfies Partial<Record<Prisma.ModelName, Record<string, readonly string[]>>>;

/**
 * Columns whose name reads like a credential (`isSecretField`) and that are
 * not encrypted, with the reason: the app only ever compares against them, or
 * they are no credential at all.
 */
export const UNENCRYPTED_FIELDS: Record<string, string> = {
  "User.passwordHash": "bcrypt hash of the local password; never read back as a password",
  "ApiKey.keyHash": "salted scrypt hash of the API key; the key itself is shown once and not stored",
  "TrashManagedResource.lastSyncHash": "hash of the last synced TRaSH resource, to skip unchanged ones; not a credential",
};

/**
 * The encrypted columns that may be NULL (`tests/unit/secrets/fields.test.ts`
 * pins this to the schema). A credential that has to be dropped — one the key
 * in use cannot read — becomes NULL in these and an empty string in the rest.
 */
export const NULLABLE_ENCRYPTED_FIELDS: ReadonlySet<string> = new Set([
  "User.plexToken",
  "AppSettings.oidcClientSecret",
  "AppSettings.aiApiKey",
  "AppSettings.backupEncryptionPassword",
  "AppSettings.discordWebhookUrl",
]);

/** What "no credential" is in a column: NULL where it may be, an empty string where it is required. */
export function clearedSecretValue(model: string, field: string): null | "" {
  return NULLABLE_ENCRYPTED_FIELDS.has(`${model}.${field}`) ? null : "";
}

export type EncryptedModel = keyof typeof ENCRYPTED_FIELDS;

/** Every encrypted column and JSON key, by name. */
export const ENCRYPTED_FIELD_NAMES: ReadonlySet<string> = new Set([
  ...Object.values(ENCRYPTED_FIELDS).flat(),
  ...Object.values(ENCRYPTED_JSON_KEYS).flatMap((columns) => Object.values(columns).flat()),
]);
