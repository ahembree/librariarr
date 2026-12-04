/**
 * Tombstoning the preserved date added (`src/lib/sync/original-added-at.ts`)
 * of media a lifecycle action deletes on purpose, so a re-download counts as
 * new rather than inheriting the deleted copy's date.
 *
 * Every path that runs a destructive action calls both halves around the
 * action — the scheduled executor (`processor.ts`), the immediate runs
 * (`run-actions.ts`: Execute, Query page actions) and the single-action retry
 * (`api/lifecycle/actions/[id]`):
 *  - `captureDeletedAddedAt` BEFORE the action runs, reading the rows it will
 *    delete while they are still there (a realtime sync can remove them the
 *    moment the server drops the files);
 *  - `forgetDeletedAddedAt` right AFTER it succeeds, before a sync can hand
 *    the removed rows' dates to a replacement.
 * Neither ever throws: a delete must not fail over the date-added record.
 */
import { prisma } from "@/lib/db";
import type { Prisma } from "@/generated/prisma/client";
import { logger } from "@/lib/logger";
import { wholeRecordDeleteWhere, type DeletedItem } from "@/lib/lifecycle/deleted-bytes";
import type { ActionOutcome } from "@/lib/lifecycle/actions";
import { forgetAddedAt } from "@/lib/sync/original-added-at";

export interface DeletedAddedAtTargets {
  rows: Array<{ id: string; libraryId: string; dedupKey: string | null }>;
}

const ROW_SELECT = { id: true, libraryId: true, dedupKey: true } as const;

/**
 * The rows a destructive action is about to delete — its item, its members
 * and, for a whole show or artist, every row of the group in the item's
 * library. Null for a non-destructive action or while preservation is off.
 */
export async function captureDeletedAddedAt(
  actionType: string,
  item: DeletedItem & { id: string },
  memberIds: string[],
): Promise<DeletedAddedAtTargets | null> {
  if (!actionType.includes("DELETE")) return null;
  try {
    const settings = await prisma.appSettings.findFirst({ select: { preserveOriginalAddedAt: true } });
    if (!settings?.preserveOriginalAddedAt) return null;
    const ids = [item.id, ...memberIds];
    const group = wholeRecordDeleteWhere(actionType, item);
    const where: Prisma.MediaItemWhereInput = group ? { OR: [{ id: { in: ids } }, group] } : { id: { in: ids } };
    return { rows: await prisma.mediaItem.findMany({ where, select: ROW_SELECT }) };
  } catch (error) {
    logger.warn("Lifecycle", "Could not read the items a delete targets for the date-added record", { error: String(error) });
    return null;
  }
}

/** Tombstone the captured rows' dates once the action has succeeded. */
export async function forgetDeletedAddedAt(
  targets: DeletedAddedAtTargets | null,
  outcome?: ActionOutcome | void,
): Promise<void> {
  if (!targets) return;
  try {
    const rows = [...targets.rows];
    const known = new Set(rows.map((r) => r.id));
    // Members the action reports deleted beyond the ones it was given.
    const extra = (outcome?.deletedMemberIds ?? []).filter((id) => !known.has(id));
    if (extra.length > 0) rows.push(...(await prisma.mediaItem.findMany({ where: { id: { in: extra } }, select: ROW_SELECT })));
    if (rows.length === 0) return;
    await forgetAddedAt(rows, rows.map((r) => r.id));
  } catch (error) {
    logger.warn("Lifecycle", "Could not clear the preserved date added of deleted items", { error: String(error) });
  }
}
