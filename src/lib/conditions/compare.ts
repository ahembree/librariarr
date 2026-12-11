/**
 * The number and date comparisons every Phase 2 evaluator shares: the item's
 * own columns, Arr and Seerr metadata, stream counts and cross-system values.
 *
 * Both return `null` for an operator they do not know. The caller must then
 * match nothing WITHOUT applying `negate` — a `false` passed through `negate`
 * becomes a match on every item.
 *
 * Neither handles `isNull` / `isNotNull` or a missing item value: what "empty"
 * means differs per field, so each caller decides that before comparing.
 */

/**
 * Compare a number with a rule value. `between` reads the value as "min,max",
 * both ends included. `scale` converts the rule's unit to the item's (minutes
 * to milliseconds for a duration).
 */
export function compareNumber(
  itemValue: number,
  operator: string,
  ruleValue: string | number,
  scale = 1,
): boolean | null {
  if (operator === "between") {
    const [min, max] = String(ruleValue).split(",");
    return itemValue >= Number(min) * scale && itemValue <= Number(max) * scale;
  }
  const value = Number(ruleValue) * scale;
  switch (operator) {
    case "equals": return itemValue === value;
    case "notEquals": return itemValue !== value;
    case "greaterThan": return itemValue > value;
    case "greaterThanOrEqual": return itemValue >= value;
    case "lessThan": return itemValue < value;
    case "lessThanOrEqual": return itemValue <= value;
    default: return null;
  }
}

/** The UTC calendar day of a date, as `YYYY-MM-DD`. */
function dayOf(date: Date): string {
  return date.toISOString().split("T")[0];
}

/**
 * Compare a valid date with a rule value. `equals`, `notEquals` and `between`
 * compare calendar days (UTC); `between` reads the value as "from,to", both
 * days included, and parses each end as a date so "2024-1-1" compares as a
 * day rather than as text. `inLastDays` / `notInLastDays` count back from now.
 */
export function compareDate(
  itemDate: Date,
  operator: string,
  ruleValue: string | number,
): boolean | null {
  switch (operator) {
    case "before": return itemDate < new Date(String(ruleValue));
    case "after": return itemDate > new Date(String(ruleValue));
    case "inLastDays":
    case "notInLastDays": {
      const cutoff = new Date();
      cutoff.setDate(cutoff.getDate() - Number(ruleValue));
      return operator === "inLastDays" ? itemDate >= cutoff : itemDate < cutoff;
    }
    case "equals": return dayOf(itemDate) === dayOf(new Date(String(ruleValue)));
    case "notEquals": return dayOf(itemDate) !== dayOf(new Date(String(ruleValue)));
    case "between": {
      const [from, to] = String(ruleValue).split(",");
      const day = dayOf(itemDate);
      return day >= dayOf(new Date(from)) && day <= dayOf(new Date(to));
    }
    default: return null;
  }
}
