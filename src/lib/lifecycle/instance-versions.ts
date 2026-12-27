/**
 * Which version of each title a rule set's file criteria are judged on.
 *
 * A rule set's action runs against its own Radarr or Sonarr instance and
 * deletes the file THAT instance manages. With a title held in several files —
 * a 1080p and a 4K one, merged by the media server into one item or listed as
 * items of their own — the item's own columns describe its main version, which
 * may be the other instance's file: "Resolution = 1080P" on the 1080p Radarr
 * would miss a movie whose main version is 4K, and on the 4K Radarr could
 * delete the 4K file for what the 1080p one is.
 *
 * So for a title with several different files, the instance's file is looked up
 * among all of its copies' versions, and:
 *
 * - an item holding it is judged on that version;
 * - an item not holding it answers no file criterion, and neither does any item
 *   of a title whose instance file cannot be told (`null`, see
 *   `InstanceVersions`): judging it on another file is how the wrong one goes.
 *
 * A title with one file, or one the instance has no record of (its action finds
 * nothing to act on), is judged on the item's own columns, as is every title of
 * a rule set with no instance, and music, whose tracks Lidarr files one by one.
 */
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { createArrFileReader, fileNameOf, type ArrFile, type ArrFileReader } from "@/lib/arr/instance-files";
import { VERSION_FILE_COLUMNS, type InstanceVersions, type VersionFile } from "@/lib/conditions/instance-file";
import { hasAnyActiveRules, hasFileRules, hasStreamRules } from "@/lib/rules/lifecycle-engine";
import type { LifecycleRule, LifecycleRuleGroup } from "@/lib/rules/types";
import { arrFamilyLabel, resolveArrInstanceScope } from "@/lib/lifecycle/fetch-arr-metadata";
import { findInChunks, inChunks } from "@/lib/conditions/in-chunks";
import { isPreservableKey, preservableKeySql } from "@/lib/sync/original-added-at";

type LibraryType = "MOVIE" | "SERIES" | "MUSIC";

/** The instance a rule set's file criteria follow, or null when they read each item's own columns. */
export async function fileInstanceOf(
  userId: string,
  type: LibraryType,
  rules: LifecycleRule[] | LifecycleRuleGroup[],
  arrInstanceId: string | null | undefined,
): Promise<{ id: string; name: string; enabled: boolean } | null> {
  if (type === "MUSIC" || !arrInstanceId || !hasAnyActiveRules(rules) || !hasFileRules(rules)) return null;
  return resolveArrInstanceScope(userId, type, arrInstanceId);
}

/**
 * The items of every title held in several different files, across the user's
 * enabled servers — not only the rule set's: the instance's file may be on
 * another one. Copies are one title by `dedupKey`; the fallback keys unrelated
 * items share (`isPreservableKey`) join nothing. A copy whose versions no sync
 * has read may hold another file, so it counts as several: evaluation waits for
 * the enabled libraries' (`checkVersionsCompleteness`), but a disabled one's
 * are never read.
 */
async function severalFileItemIds(userId: string, type: LibraryType): Promise<string[]> {
  const rows = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
    `WITH scoped AS (
       SELECT mi."id", mi."fileSize",
              CASE WHEN ${preservableKeySql(`mi."dedupKey"`)} THEN mi."dedupKey" ELSE mi."id" END AS "title",
              regexp_replace(mi."filePath", '^.*[/\\\\]', '') AS "name",
              v."mediaItemId" IS NOT NULL OR mi."versionCount" IS NULL AS "several"
         FROM "MediaItem" mi
         JOIN "Library" l ON l."id" = mi."libraryId"
         JOIN "MediaServer" s ON s."id" = l."mediaServerId"
         LEFT JOIN (SELECT DISTINCT "mediaItemId" FROM "MediaItemVersion") v ON v."mediaItemId" = mi."id"
        WHERE s."userId" = $1 AND s."enabled" AND mi."type"::text = $2
     ), titles AS (
       SELECT "title" FROM scoped GROUP BY "title"
       HAVING bool_or("several") OR MIN("name") <> MAX("name") OR MIN("fileSize") <> MAX("fileSize")
     )
     SELECT scoped."id" FROM scoped JOIN titles USING ("title")`,
    userId,
    type,
  );
  return rows.map((r) => r.id);
}

/** Whether a rule set following an instance would have to ask it which file is its own. */
export async function hasSeveralFileTitles(userId: string, type: LibraryType): Promise<boolean> {
  return (await severalFileItemIds(userId, type)).length > 0;
}

interface Candidate {
  itemId: string;
  /** 0 is the main version, which the item's own columns describe. */
  position: number;
  name: string | null;
  size: number | null;
  version: VersionFile | null;
}

/**
 * The versions that are `file`, one per item at most, or null when that cannot
 * be told. The strongest evidence any version of the title offers decides for
 * all of them: the same name and size, then the name (an app that has not
 * noticed a rewritten file), then the size (a server that sees the file under
 * another name).
 */
export function identifyFile<T extends { itemId: string; name: string | null; size: number | null }>(
  file: ArrFile,
  versions: readonly T[],
): T[] | null {
  const sameName = (v: T) => file.name !== null && v.name === file.name;
  const sameSize = (v: T) => file.size !== null && file.size > 0 && v.size === file.size;
  for (const test of [(v: T) => sameName(v) && sameSize(v), sameName, sameSize]) {
    const found = versions.filter(test);
    if (found.length === 0) continue;
    // Two different files answering alike: either could be the instance's.
    const distinct = (values: Array<string | number | null>) => new Set(values.filter((v) => v !== null)).size;
    const oneFile = distinct(found.map((v) => v.name)) <= 1 && distinct(found.map((v) => v.size)) <= 1;
    const onePerItem = distinct(found.map((v) => v.itemId)) === found.length;
    return oneFile && onePerItem ? found : null;
  }
  return null;
}

/** How many titles the log line names. */
const NAMED = 5;

export interface InstanceVersionsInput {
  userId: string;
  type: LibraryType;
  rules: LifecycleRule[] | LifecycleRuleGroup[];
  arrInstanceId: string | null | undefined;
  /** Shared by a run's rule sets; a fresh one otherwise. */
  files?: ArrFileReader;
  /** Only the titles of these items (Test Media), else every title. */
  itemIds?: readonly string[];
}

/**
 * Loads the versions above. `undefined`: nothing to judge differently. Throws
 * when the instance cannot be read, as `fetchArrMetadata` does, so a detection
 * run skips the rule set and leaves its matches alone.
 */
export async function loadInstanceVersions(input: InstanceVersionsInput): Promise<InstanceVersions | undefined> {
  const { userId, type, rules } = input;
  const instance = await fileInstanceOf(userId, type, rules, input.arrInstanceId);
  if (!instance) return undefined;
  let ids = await severalFileItemIds(userId, type);
  if (input.itemIds && ids.length > 0) ids = await copiesAmong(ids, input.itemIds);
  if (ids.length === 0) return undefined;
  if (!instance.enabled) throw new Error(disabledInstanceReason(type, instance.name));

  const withStreams = hasStreamRules(rules);
  const items = await findInChunks(ids, (chunk) =>
    prisma.mediaItem.findMany({
      where: { id: { in: chunk } },
      select: {
        id: true, dedupKey: true, title: true, parentTitle: true, seasonNumber: true, episodeNumber: true,
        filePath: true, fileSize: true,
        externalIds: { where: { source: type === "MOVIE" ? "TMDB" : "TVDB" }, select: { externalId: true } },
        versions: { omit: withStreams ? {} : { streams: true }, orderBy: { position: "asc" } },
      },
    }),
  );

  const titles = new Map<string, typeof items>();
  for (const item of items) {
    const key = isPreservableKey(item.dedupKey) ? item.dedupKey : item.id;
    const copies = titles.get(key);
    if (copies) copies.push(item);
    else titles.set(key, [item]);
  }

  const arrIdOf = (copies: typeof items) => copies.find((c) => c.externalIds.length > 0)?.externalIds[0].externalId;
  const files = input.files ?? createArrFileReader();
  const arrIds = [...titles.values()].map(arrIdOf).filter((id): id is string => id !== undefined);
  const movies = type === "MOVIE" && arrIds.length > 0 ? await files.movies(instance.id) : null;
  const shows = type === "SERIES" ? await files.shows(instance.id, arrIds) : null;

  const out = new Map<string, VersionFile | null>();
  const untold: string[] = [];
  for (const copies of titles.values()) {
    const arrId = arrIdOf(copies);
    if (arrId === undefined) continue;
    let file: ArrFile | null | undefined;
    if (movies) {
      file = movies.get(arrId);
      if (file === undefined) continue; // Radarr does not have the movie
    } else {
      const show = shows!.get(arrId);
      if (!show) continue; // Sonarr does not have the show
      // By the numbers the action itself resolves an episode by.
      const { seasonNumber, episodeNumber } = copies[0];
      file = show.get(`${seasonNumber}:${episodeNumber}`);
    }

    const versions: Candidate[] = copies.flatMap((copy): Candidate[] =>
      copy.versions.length > 0
        ? copy.versions.map((v) => ({
            itemId: copy.id,
            position: v.position,
            name: fileNameOf(v.filePath),
            size: v.fileSize === null ? null : Number(v.fileSize),
            version: versionFileOf(v),
          }))
        : [{
            itemId: copy.id,
            position: 0,
            name: fileNameOf(copy.filePath),
            size: copy.fileSize === null ? null : Number(copy.fileSize),
            version: null,
          }],
    );
    const found = file ? identifyFile(file, versions) : [];
    if (found === null || file === undefined) untold.push(titleOf(copies[0]));
    const heldBy = new Map((found ?? []).map((v) => [v.itemId, v]));
    for (const copy of copies) {
      const held = heldBy.get(copy.id);
      if (!held) out.set(copy.id, null);
      else if (held.position > 0) out.set(copy.id, held.version);
    }
  }

  if (untold.length > 0) {
    logger.info(
      "Lifecycle",
      `${untold.length} title(s) with several versions have none that can be told to be the file ${arrFamilyLabel(type)} instance "${instance.name}" manages, ` +
        `so criteria on the file match nothing on them: ${untold.slice(0, NAMED).join("; ")}${untold.length > NAMED ? `; and ${untold.length - NAMED} more` : ""}`,
    );
  }
  return out.size > 0 ? out : undefined;
}

export function disabledInstanceReason(type: LibraryType, name: string): string {
  return (
    `Rules read a file's details but the rule set's ${arrFamilyLabel(type)} instance "${name}" is disabled — ` +
    `it cannot say which version of a title with several is its own`
  );
}

function versionFileOf(row: Record<string, unknown>): VersionFile {
  const file = Object.fromEntries(VERSION_FILE_COLUMNS.map((column) => [column, row[column]])) as VersionFile;
  file.streams = Array.isArray(row.streams) ? row.streams : null;
  return file;
}

function titleOf(item: { title: string; parentTitle: string | null; seasonNumber: number | null; episodeNumber: number | null }): string {
  return item.parentTitle ? `"${item.parentTitle}" ${item.seasonNumber ?? "?"}x${item.episodeNumber ?? "?"}` : `"${item.title}"`;
}

/** The ids among `ids` that are copies of the titles of `itemIds`. */
async function copiesAmong(ids: string[], itemIds: readonly string[]): Promise<string[]> {
  const wanted = await findInChunks(itemIds, (chunk) =>
    prisma.mediaItem.findMany({ where: { id: { in: chunk } }, select: { id: true, dedupKey: true } }),
  );
  const keep = new Set(wanted.map((w) => w.id));
  const keys = [...new Set(wanted.map((w) => w.dedupKey).filter(isPreservableKey))];
  for (const chunk of inChunks(keys)) {
    const copies = await prisma.mediaItem.findMany({ where: { dedupKey: { in: chunk } }, select: { id: true } });
    for (const copy of copies) keep.add(copy.id);
  }
  return ids.filter((id) => keep.has(id));
}
