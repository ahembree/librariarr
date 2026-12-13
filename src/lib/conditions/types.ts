/**
 * Shared condition / criterion types used by both the lifecycle rule builder
 * and the query builder. Both systems build nested AND/OR trees over media
 * items; the engines that evaluate them differ, but the shapes are identical.
 */

export type ConditionOperator =
  | "equals"
  | "notEquals"
  | "greaterThan"
  | "greaterThanOrEqual"
  | "lessThan"
  | "lessThanOrEqual"
  | "contains"
  | "notContains"
  | "matchesWildcard"
  | "notMatchesWildcard"
  | "before"
  | "after"
  | "inLastDays"
  | "notInLastDays"
  | "isNull"
  | "isNotNull"
  | "between";

export type ConditionLogic = "AND" | "OR";

export type ConditionFieldType = "number" | "text" | "date" | "boolean";

export type LibraryType = "MOVIE" | "SERIES" | "MUSIC";

export type StreamQueryStreamType = "audio" | "video" | "subtitle";

export interface Condition {
  id: string;
  field: string;
  operator: string;
  value: string | number;
  condition: ConditionLogic;
  negate?: boolean;
  enabled?: boolean;
  /**
   * The user a per-user field compares for (`requiresUser` in the registry —
   * User Last Played): the server username whose plays are read. A rule on
   * such a field without one is dead (matches nothing, `negate` aside).
   */
  user?: string;
  /**
   * The person a people criterion compares for (`requiresPerson` in the
   * registry — Cast, Director, Writer, Series Cast): the identity keys the
   * media servers give them (`PersonSource.key`). `value` holds their name,
   * for display. A comparison naming nobody is dead (matches nothing,
   * `negate` aside). See credit-fields.ts.
   */
  person?: { keys: string[] };
}

export interface ConditionGroup {
  id: string;
  name?: string;
  condition: ConditionLogic;
  /** Deprecated — per-rule conditions are used instead */
  operator?: ConditionLogic;
  rules: Condition[];
  groups: ConditionGroup[];
  enabled?: boolean;
  /** Invert the whole group's result. Normalized away before evaluation by
   *  pushDownGroupNegation (negation.ts) — neither engine phase sees it. */
  negate?: boolean;
  /** When set, this group is a stream query — rules apply to individual stream records */
  streamQuery?: {
    streamType: StreamQueryStreamType;
    /** "any" (default/EXISTS), "none" (NOT EXISTS), "all" (FORALL) */
    quantifier?: "any" | "none" | "all";
  };
}

type ConditionSection =
  | "content"
  | "activity"
  | "video"
  | "audio"
  | "streams"
  | "file"
  | "cross"
  | "external"
  | "arrStatus"
  | "arrMedia"
  | "arrEpisodes"
  | "seerr"
  | "episode"
  | "series"
  | "streamQuery";

export interface ConditionField {
  value: string;
  label: string;
  type: ConditionFieldType;
  section: ConditionSection;
  enumerable?: boolean;
  knownValues?: string[];
  /** Field requires an Arr (Sonarr/Radarr/Lidarr) connection. */
  requiresArr?: boolean;
  /** Field requires a Seerr (Overseerr/Jellyseerr) connection. */
  requiresSeerr?: boolean;
  /** Field aggregates across child episodes (only meaningful with SERIES context). */
  isSeriesAggregate?: boolean;
  /**
   * Field is a property of one episode (its season or episode number, or where
   * its season sits relative to the show's newest one). Judged per episode,
   * never against a series aggregate, and never allowed to decide for a whole
   * show: the group-scope gate blocks it at series scope and under an action
   * on the whole series (`GROUP_SCOPE_BLOCKED_FIELDS`, group-scope.ts). See
   * `src/lib/conditions/episode-fields.ts`.
   */
  episodeLevel?: boolean;
  /** Library types for which this field is invalid. */
  invalidForLibraryType?: LibraryType[];
  /**
   * Field's value is derived from stored `WatchHistory` — either read from the
   * relation directly (`watchedByUser`) or through the denormalized
   * `MediaItem.playCount` / `lastPlayedAt` that `watch-reconcile.ts` maintains,
   * including the series aggregates built on those.
   *
   * Marks the field as answerable ONLY where play history has actually been
   * established. An empty `WatchHistory` is indistinguishable from "nobody
   * watched anything", and the negative form of every one of these fields is
   * then vacuously true for the entire library — `playCount = 0`,
   * `lastPlayedAt is null`, `watchedByUser is not alice`. On a DELETE rule set
   * that is the whole library, so `checkWatchHistoryCompleteness` refuses to
   * evaluate any rule carrying one of these until the servers it reads have
   * established history.
   *
   * Declared here rather than as a hardcoded Set so a new play-derived field
   * has to make the decision explicitly instead of silently defaulting to
   * ungated.
   */
  readsPlayActivity?: boolean;
  /**
   * A calendar day rather than an instant (release, premiere and air dates):
   * stored as that day's UTC midnight, so it must be displayed in UTC — read in
   * local time it shows the day before anywhere west of UTC.
   */
  dateOnly?: boolean;
  /**
   * The criterion compares for one named user (`Condition.user`) as well as
   * its operator and value — User Last Played. The builder shows a user
   * picker, and a rule without a user is invalid (`ruleUserOf`).
   */
  requiresUser?: boolean;
  /**
   * The criterion compares for one PERSON (`Condition.person`): the builder
   * shows a person picker in place of a value, and the field takes only Is,
   * Is Not, Is Empty and Is Not Empty (`CREDIT_FIELD_OPERATORS`).
   */
  requiresPerson?: boolean;
}

export interface ConditionOperatorDef {
  value: ConditionOperator;
  label: string;
  /** Optional alternate label shown when the field is a date type */
  dateLabel?: string;
  types: ConditionFieldType[];
}

export interface ConditionSectionDef {
  key: ConditionSection;
  label: string;
}
