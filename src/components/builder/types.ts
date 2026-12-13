import type { LifecycleRuleCondition } from "@/lib/rules/types";

/** Constraint for any rule type (LifecycleRule & QueryRule both satisfy this) */
export interface BaseRule {
  id: string;
  field: string;
  operator: string;
  value: string | number;
  condition: LifecycleRuleCondition;
  negate?: boolean;
  enabled?: boolean;
  /** The user a per-user field compares for (`FieldDef.requiresUser`). */
  user?: string;
  /**
   * The person a people field compares for (`FieldDef.requiresPerson`): their
   * identity keys. `value` holds the person's name.
   */
  person?: { keys: string[] };
}

/** Constraint for any group type (LifecycleRuleGroup & QueryGroup both satisfy this) */
export interface BaseGroup<R extends BaseRule = BaseRule> {
  id: string;
  name?: string;
  condition: LifecycleRuleCondition;
  operator?: LifecycleRuleCondition;
  rules: R[];
  groups: BaseGroup<R>[];
  enabled?: boolean;
  /** Invert the whole group's result (NOT) */
  negate?: boolean;
  /** When set, this group is a stream query — rules apply to individual stream records */
  streamQuery?: { streamType: string; quantifier?: "any" | "none" | "all" };
}

/** Field definition (both RuleFieldDef and QueryFieldDef match this shape) */
interface FieldDef {
  value: string;
  label: string;
  type: "number" | "text" | "date" | "boolean";
  section: string;
  enumerable?: boolean;
  knownValues?: string[];
  /** The criterion also names a user (`BaseRule.user`): the row shows a user picker. */
  requiresUser?: boolean;
  /** The criterion's value is a person (`BaseRule.person`): the row shows a person picker. */
  requiresPerson?: boolean;
}

/** Operator definition */
interface OperatorDef {
  value: string;
  label: string;
  /** Optional label shown when the selected field is a date type */
  dateLabel?: string;
  types: ("number" | "text" | "date" | "boolean")[];
}

/** Section definition */
interface SectionDef {
  key: string;
  label: string;
}

/** Runtime context passed to config callbacks (integration booleans + domain extras) */
export interface FieldContext {
  arrConnected?: boolean;
  seerrConnected?: boolean;
  /** Configured-but-currently-unreachable Arr integration. Used to show a
   * per-row badge on rules that depend on Arr connectivity. */
  arrUnreachable?: boolean;
  seerrUnreachable?: boolean;
  /** Whether the user has at least one Arr instance of the appropriate type
   * (Radarr for MOVIE, Sonarr for SERIES, Lidarr for MUSIC) configured
   * globally. Used by the lifecycle rule builder to distinguish "no Arr
   * configured" from "Arr configured but not selected for this rule set" —
   * the two cases need different remediation text. */
  arrAvailableForLibrary?: boolean;
  /** Singular library type — used by the rule builder. */
  libraryType?: "MOVIE" | "SERIES" | "MUSIC";
  /** Selected media types — used by the query builder (which is multi-type). */
  mediaTypes?: ("MOVIE" | "SERIES" | "MUSIC")[];
  /** Whether the query is in episode mode (skips series grouping). */
  includeEpisodes?: boolean;
  /**
   * The rule builder's gate while a criterion of one episode or track could
   * make a whole show or artist the action's target, else null: a Series or
   * Music rule set judging whole shows or artists ("Match against entire
   * series" / "artist" on, `judgement: "group"`), or one with the scope off
   * whose action acts on the whole show or artist (`judgement: "member"`).
   * The criteria that judgement may not use (`isBlockedAtGroupScope`) and
   * stream queries are disabled, with the reason.
   */
  groupScope?: {
    type: "SERIES" | "MUSIC";
    judgement: "group" | "member";
    /** The armed action's part that acts on the whole show or artist, named; null when none. */
    wholeRecordAction: string | null;
  } | null;
  [key: string]: unknown;
}

/** Static configuration capturing all behavioral differences between builder variants */
export interface BuilderConfig<R extends BaseRule, G extends BaseGroup<R>> {
  fields: FieldDef[];
  operators: OperatorDef[];
  sections: SectionDef[];
  createRule: () => R;
  createGroup: (condition?: LifecycleRuleCondition) => G;
  isFieldDisabled: (field: string, ctx: FieldContext) => boolean;
  getDisabledTooltip: (field: string, ctx: FieldContext) => string | null;
  /**
   * Returns a tooltip string when a rule's field cannot be answered as things
   * stand — its integration is configured but currently unreachable, or the
   * rule set's scope does not allow it. The base builder renders a small
   * warning badge next to the field name when this returns non-null. Should
   * return null otherwise.
   */
  getFieldUnreachableTooltip?: (field: string, ctx: FieldContext) => string | null;
  isSectionHidden?: (sectionKey: string, ctx: FieldContext) => boolean;
  isValuelessOperator?: (op: string) => boolean;
  /**
   * Why "Add Stream Query" is not offered right now, or null: the button is
   * then shown disabled with this reason.
   */
  getStreamQueryDisabledTooltip?: (ctx: FieldContext) => string | null;
  /** Stream query support — when provided, "Add Stream Query" button appears */
  streamQueryFields?: FieldDef[];
  streamQuerySections?: SectionDef[];
  /** Returns fields applicable to the given stream type */
  getStreamQueryFieldsForType?: (streamType: string) => FieldDef[];
  createStreamQueryGroup?: (streamType: string, condition?: LifecycleRuleCondition) => G;
}

/** Props for BaseBuilder */
export interface BaseBuilderProps<R extends BaseRule, G extends BaseGroup<R>> {
  groups: G[];
  onChange: (groups: G[]) => void;
  distinctValues?: Record<string, string[]>;
  config: BuilderConfig<R, G>;
  fieldContext: FieldContext;
}
