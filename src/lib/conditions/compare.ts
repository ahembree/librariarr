/**
 * The number and date comparisons every Phase 2 evaluator shares: the item's
 * own columns, Arr and Seerr metadata, stream counts and cross-system values.
 *
 * Both return `null` when they cannot compare: an operator they do not know,
 * or a rule value that is not a number (or not a date). The caller must then
 * match nothing WITHOUT applying `negate` — a `false` passed through `negate`
 * becomes a match on every item. Blank counts as not a number: `Number("")`
 * is 0, and a blank rule must never match the items whose value is zero.
 *
 * Neither handles `isNull` / `isNotNull` or a missing item value: what "empty"
 * means differs per field, so each caller decides that before comparing.
 */

/** A rule value as a number, or `null` when it is blank or not finite. */
function numberOf(value: string | number | undefined): number | null {
  if (value === undefined || String(value).trim() === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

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
    const parts = String(ruleValue).split(",");
    const min = numberOf(parts[0]);
    const max = numberOf(parts[1]);
    if (parts.length !== 2 || min === null || max === null) return null;
    return itemValue >= min * scale && itemValue <= max * scale;
  }
  const number = numberOf(ruleValue);
  if (number === null) return null;
  const value = number * scale;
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

/** A rule value as a date, or `null` when it is blank or does not parse. */
function dateOf(value: string | number | undefined): Date | null {
  if (value === undefined || String(value).trim() === "") return null;
  const date = new Date(String(value));
  return isNaN(date.getTime()) ? null : date;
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
    case "inLastDays":
    case "notInLastDays": {
      const days = numberOf(ruleValue);
      if (days === null) return null;
      const cutoff = new Date();
      cutoff.setDate(cutoff.getDate() - days);
      return operator === "inLastDays" ? itemDate >= cutoff : itemDate < cutoff;
    }
    case "between": {
      const parts = String(ruleValue).split(",");
      const from = dateOf(parts[0]);
      const to = dateOf(parts[1]);
      if (parts.length !== 2 || from === null || to === null) return null;
      const day = dayOf(itemDate);
      return day >= dayOf(from) && day <= dayOf(to);
    }
    case "before":
    case "after":
    case "equals":
    case "notEquals": {
      const date = dateOf(ruleValue);
      if (date === null) return null;
      if (operator === "before") return itemDate < date;
      if (operator === "after") return itemDate > date;
      return (dayOf(itemDate) === dayOf(date)) === (operator === "equals");
    }
    default: return null;
  }
}
