import {
  CONDITION_FIELDS,
  STREAM_QUERY_FIELDS,
  getConditionField,
  type ConditionGroup,
} from "@/lib/conditions";
import { validateAllRules } from "./tree-utils";

/** `validateAllRules` bound to the condition fields shared by the rule and query builders. */
export function validateConditionGroups(groups: ConditionGroup[]): boolean {
  return validateAllRules(
    groups,
    (field) =>
      CONDITION_FIELDS.find((f) => f.value === field)?.type
      ?? STREAM_QUERY_FIELDS.find((f) => f.value === field)?.type
      ?? "text",
    (op) => op === "isNull" || op === "isNotNull",
    (field) => getConditionField(field)?.requiresUser === true,
  );
}
