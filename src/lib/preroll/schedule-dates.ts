import { seasonalDateString } from "@/lib/maintenance/schedule-activity";

/**
 * The order rule for a preroll schedule's date range, shared by the create and
 * update routes. A one-time window is a span of time, so its start must come
 * before its end. A seasonal one is a span of whole calendar days (read as
 * `seasonalDateString` reads them), so a single day — start and end on the same
 * date, as the New Year's Eve holiday saves — is allowed.
 */
export function scheduleDateOrderError(scheduleType: string, startDate: string, endDate: string): string | null {
  if (scheduleType === "seasonal") {
    return seasonalDateString(startDate) > seasonalDateString(endDate)
      ? "Start date must not be after end date"
      : null;
  }
  return new Date(startDate) >= new Date(endDate) ? "Start date must be before end date" : null;
}
