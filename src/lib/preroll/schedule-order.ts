import type { Prisma } from "@/generated/prisma/client";

/**
 * The order preroll schedules are ranked in, by the enforcer (the first active
 * one plays) and the Preroll page's list: highest priority first, then the
 * newest, then by id. A total order — every schedule starts at priority 0 and
 * a recurring schedule may be open at the same time as a one-time or seasonal
 * one, so ordering by priority alone left the winner of a tie to Postgres'
 * row order, which an edit can change.
 */
export const PREROLL_SCHEDULE_ORDER = [
  { priority: "desc" },
  { createdAt: "desc" },
  { id: "asc" },
] satisfies Prisma.PrerollScheduleOrderByWithRelationInput[];
