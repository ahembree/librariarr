import { CronExpressionParser } from "cron-parser";
import { logger } from "@/lib/logger";

/** Known preset schedule names (used by presetToCron). */
const PRESET_SCHEDULES = new Set(["EVERY_6H", "EVERY_12H", "DAILY", "WEEKLY"]);

/**
 * Get the system's IANA timezone identifier.
 * Respects the TZ environment variable (common in Docker containers).
 * Falls back to the Node.js runtime's resolved timezone.
 */
export function getSystemTimezone(): string {
  return process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/**
 * Convert a preset schedule + time-of-day anchor into a cron expression.
 * Returns null for MANUAL or unknown presets.
 */
export function presetToCron(preset: string, timeOfDay: string): string | null {
  if (!PRESET_SCHEDULES.has(preset)) return null;

  const [hours, minutes] = timeOfDay.split(":").map(Number);

  switch (preset) {
    case "DAILY":
      return `${minutes} ${hours} * * *`;
    case "EVERY_12H":
      return `${minutes} ${hours},${(hours + 12) % 24} * * *`;
    case "EVERY_6H":
      return `${minutes} ${hours},${(hours + 6) % 24},${(hours + 12) % 24},${(hours + 18) % 24} * * *`;
    case "WEEKLY":
      return `${minutes} ${hours} * * 1`;
    default:
      return null;
  }
}

const CRON_NICKNAMES = new Set(["@yearly", "@annually", "@monthly", "@weekly", "@daily", "@midnight", "@hourly"]);
const MONTH_NAMES = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WEEKDAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
// Second, minute, hour, day of month, month, day of week (7 is Sunday again).
const CRON_FIELD_BOUNDS = [[0, 59], [0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
const DAY_OF_MONTH = 3;
const MONTH = 4;
const DAY_OF_WEEK = 5;

/**
 * What one cron field names: its numbers, plus the day-of-month and
 * day-of-week tokens that are not a number (`L`, `L-3`, `15W`, `5L`, `5#3`).
 * Null when any part of the field is not cron.
 */
function cronFieldValues(field: string, index: number): (number | string)[] | null {
  const [min, max] = CRON_FIELD_BOUNDS[index];
  const wildcardMax = index === DAY_OF_WEEK ? 6 : max;
  const names = index === MONTH ? MONTH_NAMES : index === DAY_OF_WEEK ? WEEKDAY_NAMES : null;
  const values: (number | string)[] = [];
  for (const part of field.split(",")) {
    let token = part.toLowerCase();
    names?.forEach((name, i) => {
      token = token.replaceAll(name, String(index === MONTH ? i + 1 : i));
    });
    const everyDay = token === "?" && field === "?" && (index === DAY_OF_MONTH || index === DAY_OF_WEEK);
    if (token === "*" || everyDay) token = `${min}-${wildcardMax}`;
    else if (/^\*\/\d+$/.test(token)) token = `${min}-${wildcardMax}${token.slice(1)}`;

    const range = /^(\d+)-(\d+)(?:\/(\d+))?$/.exec(token);
    if (range) {
      const first = Number(range[1]);
      const last = Number(range[2]);
      const step = Number(range[3] ?? 1);
      // A range that wraps around (22-2) is refused here: cron-parser cannot run it.
      if (step < 1 || first > last || first < min || last > max) return null;
      for (let n = first; n <= last; n += step) values.push(n);
    } else if (/^\d+$/.test(token)) {
      const n = Number(token);
      if (n < min || n > max) return null;
      values.push(n);
    } else if (index === DAY_OF_MONTH && /^(l|lw|l-\d{1,2}|\d{1,2}w)$/.test(token)) {
      const n = /\d+/.exec(token);
      if (n && (Number(n[0]) < 1 || Number(n[0]) > (token.endsWith("w") ? 31 : 30))) return null;
      values.push(token);
    } else if (index === DAY_OF_WEEK && /^[0-7](l|#[1-5])$/.test(token)) {
      values.push(token);
    } else {
      return null;
    }
  }
  return values;
}

/**
 * Whether `value` is written as cron: a nickname (`@daily`), or five or six
 * fields of numbers, names, `*`, lists, ranges and steps over a range, within
 * each field's bounds, naming a day that exists in one of its months.
 */
function isCronSyntax(value: string): boolean {
  if (CRON_NICKNAMES.has(value.trim().toLowerCase())) return true;
  if (!/^[a-zA-Z0-9\-*/,#? ]+$/.test(value)) return false;
  const fields = value.trim().split(/ +/);
  if (fields.length === 5) fields.unshift("0");
  if (fields.length !== 6) return false;
  const parsed: (number | string)[][] = [];
  for (const [index, field] of fields.entries()) {
    const values = cronFieldValues(field, index);
    if (!values) return false;
    parsed.push(values);
  }
  const days = parsed[DAY_OF_MONTH];
  if (days.every((day) => typeof day === "number")) {
    return parsed[MONTH].some((month) => days.some((day) => (day as number) <= DAYS_IN_MONTH[(month as number) - 1]));
  }
  return true;
}

/**
 * Whether a schedule setting may be saved: MANUAL, a preset, or a cron
 * expression the dispatcher can actually run.
 *
 * `isScheduleDue` evaluates with cron-parser, so the expression must parse
 * with it: a wrap-around range ("0 22-2 * * *", "FRI-MON") or `W` it refuses
 * would save without complaint and then never run. `isCronSyntax` is a second
 * gate because cron-parser alone accepts things no cron means: `H` (a value
 * drawn at random on every parse, so the time would move every minute), an
 * empty expression (every minute), a step from a bare number ("5/15"), a `?`
 * outside the day fields and a day its month never has ("0 0 31 2 1"). The
 * two together accept exactly what node-cron's `validate` and cron-parser
 * accept together, the gate stored schedules were saved under.
 */
export function isValidSchedule(value: string): boolean {
  if (value === "MANUAL" || PRESET_SCHEDULES.has(value)) return true;
  if (!isCronSyntax(value)) return false;
  try {
    CronExpressionParser.parse(value, { tz: "UTC" }).prev();
    return true;
  } catch {
    return false;
  }
}

/**
 * The wall-clock time `date` shows in `tz`, as a Date whose UTC fields hold
 * it (so 01:30 local reads back as 01:30Z). Throws for an unknown timezone.
 */
function localWallClock(date: Date, tz: string): Date {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === type)?.value);
  return new Date(
    Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"), part("second"), date.getUTCMilliseconds()),
  );
}

// Schedules already reported as unrunnable, so a broken one logs once per
// process rather than on every dispatcher tick (each log line is a DB row).
const reportedUnrunnable = new Set<string>();

/**
 * Check if a schedule is due based on its cron expression (preset or custom).
 *
 * Returns true when the most recent scheduled fire time is more recent than the
 * last recorded run. The dispatcher records "last run" as the moment it
 * enqueued the work, so a restart cannot re-trigger the same window.
 *
 * A schedule naming fixed hours (every preset) is compared on the server's
 * local WALL CLOCK rather than on instants, which is what makes a daylight
 * saving change behave: on the night the clocks go back, 01:30 happens twice
 * and an instant-based check runs a 01:30 job at both; on the night they go
 * forward, 02:30 never happens and an instant-based check skips that day's
 * run. On the wall clock the repeated 01:30 is the one already run, and the
 * missing 02:30 is due as soon as the clock jumps past it. A schedule whose
 * hour field names every hour (`*`, a step of 1, `0-23`) fires every hour anyway,
 * so it keeps real time — on the wall clock it would sit out the repeated hour.
 */
export function isScheduleDue(
  schedule: string,
  lastRun: Date | null,
  now: Date,
  scheduledJobTime: string,
): boolean {
  if (schedule === "MANUAL") return false;

  // Convert preset schedules to cron using the user's configured time anchor
  const cronExpr = presetToCron(schedule, scheduledJobTime) ?? schedule;
  const tz = getSystemTimezone();

  try {
    // Every hour however it is spelled: `*/1` and `0-23` are not reported as
    // a wildcard, and on the wall clock they would sit out the repeated hour.
    const everyHour = CronExpressionParser.parse(cronExpr, { tz: "UTC" }).fields.hour.values.length === 24;
    if (everyHour) {
      const prevRun = CronExpressionParser.parse(cronExpr, { currentDate: now, tz }).prev().toDate();
      return !lastRun || prevRun.getTime() > lastRun.getTime();
    }
    const prevRun = CronExpressionParser.parse(cronExpr, {
      currentDate: localWallClock(now, tz),
      tz: "UTC",
    }).prev().toDate();
    return !lastRun || prevRun.getTime() > localWallClock(lastRun, tz).getTime();
  } catch (error) {
    // Never silently: a schedule that cannot be evaluated never runs, and
    // nothing else would say so (an unparseable stored expression, or a TZ
    // that is not an IANA name, such as a POSIX rule string).
    const reason = error instanceof Error ? error.message : String(error);
    const key = `${cronExpr}\n${tz}\n${reason}`;
    if (!reportedUnrunnable.has(key)) {
      if (reportedUnrunnable.size >= 100) reportedUnrunnable.clear();
      reportedUnrunnable.add(key);
      logger.error(
        "Jobs",
        `Schedule "${schedule}" cannot be evaluated in timezone "${tz}" and will not run until it is changed: ${reason}`,
      );
    }
    return false;
  }
}
