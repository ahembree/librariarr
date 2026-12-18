import type { Prisma } from "@/generated/prisma/client";

/**
 * How the audit layer (`src/lib/audit/prisma-audit.ts`) treats writes to each
 * Prisma model. Every model is classified here — the `Record` over
 * `Prisma.ModelName` makes a new model a type error until it is
 * (`tests/unit/audit/models.test.ts` checks the reasons).
 *
 * - `always`: configuration and other state a person chose. Every create,
 *   update and delete is logged with the row's previous values, whoever or
 *   whatever made it (a route, a job, a startup backfill).
 * - `actor`: rows the app writes in volume on its own, but which a person can
 *   also change by hand (cancel or reschedule an action, purge media). Logged
 *   only when the write is made in a request — from the operation's own
 *   arguments and row count, without a read of the previous rows.
 * - `never`: derived or synced data (match snapshots, media rows, play
 *   history, the log itself). The subsystem that writes it logs what it did.
 */
type AuditMode = "always" | "actor" | "never";

export interface AuditPolicy {
  mode: AuditMode;
  /** Why the model is classified so — required for `actor` and `never`. */
  reason?: string;
  /** Fields whose changes are bookkeeping and never logged (`updatedAt` always is). */
  ignore?: readonly string[];
  /**
   * Timestamps the app moves forward on its own: only a change between null and
   * a value is logged (a hold set or released, a history marker withdrawn).
   */
  transitionsOnly?: readonly string[];
  /** Fields that name a row in the log line, first non-empty wins (`id` is the fallback). */
  label?: readonly string[];
  /** Fields printed beside the label, e.g. a rule set's media type. */
  qualifiers?: readonly string[];
}

const NAMED = ["name"] as const;

export const AUDIT_POLICIES: Record<Prisma.ModelName, AuditPolicy> = {
  User: { mode: "always", label: ["username", "localUsername", "email"] },
  AppSettings: {
    mode: "always",
    label: [],
    ignore: [
      "lastScheduledSync",
      "lastScheduledLifecycleDetection",
      "lastScheduledLifecycleExecution",
      "lastBackupAt",
      "lastSeenVersion",
      "dashboardLayoutRevision",
      "columnPreferencesRevision",
      "userPageLayoutRevision",
    ],
  },
  MediaServer: {
    mode: "always",
    label: NAMED,
    qualifiers: ["type"],
    transitionsOnly: ["watchHistorySyncedAt", "tracearrOldestPlayAt", "tracearrBackfillCursorAt", "tracearrForwardResumeAt"],
  },
  SonarrInstance: { mode: "always", label: NAMED },
  RadarrInstance: { mode: "always", label: NAMED },
  LidarrInstance: { mode: "always", label: NAMED },
  SeerrInstance: { mode: "always", label: NAMED },
  TracearrInstance: { mode: "always", label: NAMED },
  Library: { mode: "always", label: ["title"], qualifiers: ["type"], ignore: ["lastSyncedAt"] },
  RuleSet: { mode: "always", label: NAMED, qualifiers: ["type"], transitionsOnly: ["actionsHeldSince"] },
  Collection: { mode: "always", label: NAMED, qualifiers: ["type"] },
  LifecycleException: { mode: "always", label: ["mediaItemId"] },
  SystemConfig: { mode: "always", label: [] },
  BlackoutSchedule: { mode: "always", label: NAMED },
  PrerollPreset: { mode: "always", label: NAMED },
  PrerollSchedule: { mode: "always", label: NAMED },
  SavedQuery: { mode: "always", label: NAMED },
  ApiKey: { mode: "always", label: NAMED, qualifiers: ["prefix"], ignore: ["lastUsedAt", "lastUsedIp"] },
  TrashManagedResource: {
    mode: "always",
    label: NAMED,
    qualifiers: ["serviceType", "resourceType"],
    ignore: ["lastSyncedAt", "lastSyncHash"],
  },
  LifecycleAction: {
    mode: "actor",
    reason:
      "Scheduled, executed and cancelled by the lifecycle engine, which logs each; a person's cancel, retry, reschedule or execute is logged.",
  },
  MediaItem: {
    mode: "actor",
    reason: "Written by every sync; a purge or other change made from a request is logged.",
  },
  WatchHistory: {
    mode: "actor",
    reason: "Written by the history syncs and the Tracearr import; a change made from a request is logged.",
  },
  RuleMatch: {
    mode: "never",
    reason: "Detection output, rewritten every run; detection logs each match added and removed.",
  },
  OriginalAddedAt: { mode: "never", reason: "Derived from media rows by the sync." },
  MediaItemExternalId: { mode: "never", reason: "Synced from the media servers with their items." },
  MediaStream: { mode: "never", reason: "Synced from the media servers with their items." },
  MediaVersion: { mode: "never", reason: "Synced from the media servers with their items." },
  MediaPart: { mode: "never", reason: "Synced from the media servers with their items." },
  Person: { mode: "never", reason: "Derived by the sync from the people the media servers credit." },
  PersonSource: { mode: "never", reason: "Synced from the media servers with their items." },
  MediaItemCredit: { mode: "never", reason: "Synced from the media servers with their items." },
  SeriesCast: { mode: "never", reason: "Synced from the media servers with their shows." },
  SeriesCredit: { mode: "never", reason: "Synced from the media servers with their shows." },
  SyncJob: { mode: "never", reason: "Job bookkeeping; the sync logs each job it runs." },
  LogEntry: { mode: "never", reason: "The log itself, which these lines are written to." },
  KnownSignInAddress: {
    mode: "never",
    reason: "Rate-limiter state written on sign-in; the sign-in is logged.",
  },
};

/**
 * Field names whose values are credentials: the log says they changed, never
 * what to. Matched on the name's end, so a setting about one
 * (`discordNotifyApiKeys`) is still printed.
 */
const SECRET_FIELD = /(token|secret|password|hash|apikey|webhookurl)$/i;

export function isSecretField(field: string): boolean {
  return SECRET_FIELD.test(field);
}

/**
 * Field names holding a URL that is not itself a credential (a server's or
 * integration's address, the AI base URL): printed with any user info, query
 * and fragment masked (`redactUrl`), where a token can ride along.
 */
const URL_FIELD = /url$/i;

export function isUrlField(field: string): boolean {
  return URL_FIELD.test(field) && !isSecretField(field);
}
