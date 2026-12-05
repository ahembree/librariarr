/**
 * Whether a blackout or preroll schedule's window is open at a given moment.
 *
 * The ONE definition, shared by the enforcer (which acts on it) and the Preroll
 * page (whose "Active" badge reports it). Client-safe — no server imports — so
 * both read the same rules. The page used to keep its own copy, which compared
 * a seasonal schedule's dates including the year (the enforcer repeats it
 * every year) and checked an overnight window against today's weekday only
 * (the enforcer counts the hours after midnight towards the day it started),
 * so the badge and what actually played disagreed.
 *
 * Times are compared in the local timezone of whoever calls it: the server's
 * for the enforcer, the browser's for the page.
 */

export interface ScheduleWindow {
  scheduleType: string;
  /** A Date on the server, its ISO string once it has been through JSON. */
  startDate: Date | string | null;
  endDate: Date | string | null;
  daysOfWeek: unknown;
  startTime: string | null;
  endTime: string | null;
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

/** One-time and recurring windows — the schedule types blackouts have. */
export function isBlackoutWindowActive(schedule: ScheduleWindow, now: Date = new Date()): boolean {
  if (schedule.scheduleType === "one_time") {
    if (!schedule.startDate || !schedule.endDate) return false;
    return now >= toDate(schedule.startDate) && now <= toDate(schedule.endDate);
  }

  if (schedule.scheduleType === "recurring") {
    const days = schedule.daysOfWeek as number[] | null;
    if (!Array.isArray(days) || !schedule.startTime || !schedule.endTime) return false;

    const [startH, startM] = schedule.startTime.split(":").map(Number);
    const [endH, endM] = schedule.endTime.split(":").map(Number);
    const currentMin = now.getHours() * 60 + now.getMinutes();
    const startMin = startH * 60 + startM;
    const endMin = endH * 60 + endM;

    const today = now.getDay();

    // Overnight spans (e.g. 22:00 to 06:00) run past midnight into the NEXT
    // calendar day, so the selected day identifies when the window *starts*.
    // Testing the day against `now` alone both truncated the window at
    // midnight and made it spuriously active in the small hours of the
    // start day itself.
    if (endMin <= startMin) {
      const yesterday = (today + 6) % 7;
      return (
        (days.includes(today) && currentMin >= startMin) ||
        (days.includes(yesterday) && currentMin <= endMin)
      );
    }

    return days.includes(today) && currentMin >= startMin && currentMin <= endMin;
  }

  return false;
}

/**
 * A seasonal schedule's date as the calendar day it names, `YYYY-MM-DD`.
 *
 * The page saves a seasonal date as a calendar day: `YYYY-MM-DD`, which is
 * stored as UTC midnight, and read back here in UTC. It used to send the
 * browser's local midnight as an instant, which was then read in the server's
 * timezone, so a browser and a server in different timezones put the season a
 * day early or a day late. An older row (any instant other than UTC midnight)
 * is still read in local time, as it always was, until it is saved again.
 */
export function seasonalDateString(value: Date | string): string {
  const date = toDate(value);
  const utcMidnight =
    date.getUTCHours() === 0 &&
    date.getUTCMinutes() === 0 &&
    date.getUTCSeconds() === 0 &&
    date.getUTCMilliseconds() === 0;
  const [y, m, d] = utcMidnight
    ? [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate()]
    : [date.getFullYear(), date.getMonth() + 1, date.getDate()];
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** A seasonal date's month and day as one comparable number (Dec 25 → 1225). */
export function seasonalMonthDay(value: Date | string): number {
  const [, m, d] = seasonalDateString(value).split("-").map(Number);
  return m * 100 + d;
}

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/**
 * A seasonal schedule's month/days as inclusive ranges for a year: the year
 * it was saved in is ignored, and a range whose end comes before its start
 * wraps the new year. In a year without Feb 29, an end or start on Feb 29
 * counts as Feb 28 — a season starting or ending on it used to vanish (or,
 * Feb 29 alone, never play) three years in four.
 */
export function seasonalRanges(
  startDate: Date | string,
  endDate: Date | string,
  leapYear: boolean,
): [number, number][] {
  const clamp = (md: number) => (!leapYear && md === 229 ? 228 : md);
  const s = clamp(seasonalMonthDay(startDate));
  const e = clamp(seasonalMonthDay(endDate));
  return e < s ? [[s, 1231], [101, e]] : [[s, e]];
}

/** Whether a seasonal schedule is open on `day`'s local calendar day. */
export function seasonalIncludes(startDate: Date | string, endDate: Date | string, day: Date): boolean {
  const md = (day.getMonth() + 1) * 100 + day.getDate();
  return seasonalRanges(startDate, endDate, isLeapYear(day.getFullYear())).some(([s, e]) => md >= s && md <= e);
}

/**
 * Preroll windows: the blackout types plus seasonal — an annually-recurring
 * date range (month/day compared, year ignored). Seasonal is not a blackout
 * type, so without this branch it fell through to `false` and never activated.
 */
export function isPrerollWindowActive(schedule: ScheduleWindow, now: Date = new Date()): boolean {
  if (schedule.scheduleType === "seasonal") {
    if (!schedule.startDate || !schedule.endDate) return false;
    return seasonalIncludes(schedule.startDate, schedule.endDate, now);
  }
  return isBlackoutWindowActive(schedule, now);
}
