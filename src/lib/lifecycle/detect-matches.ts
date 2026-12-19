import { prisma } from "@/lib/db";
import { compareIds } from "@/lib/conditions/compare-ids";
import { findInChunks, inChunks } from "@/lib/conditions/in-chunks";
import { versionMatchingApplies, versionMatchingNeeded } from "@/lib/lifecycle/version-match";
import { evaluateLifecycleRules, evaluateSeriesScope, evaluateMusicScope, hasArrRules, hasSeerrRules, hasAnyActiveRules, hasWatchedByUserRules, hasSeriesAggregateRules, hasEpisodeLevelRules, groupSeriesResults, getMatchedCriteriaForItems, getActualValuesForAllRules } from "@/lib/rules/lifecycle-engine";
import type { ArrDataMap, SeerrDataMap } from "@/lib/rules/lifecycle-engine";
import type { LifecycleRule, LifecycleRuleGroup } from "@/lib/rules/types";
import { createRunMetadata } from "@/lib/lifecycle/run-metadata";
import { checkLifecycleRuleEvaluability } from "@/lib/lifecycle/evaluability";
import { COMPLETED_PLAY_FILTER } from "@/lib/media/watch-completion";
import { logger } from "@/lib/logger";
import { syncCollectionById, syncAllCollections } from "@/lib/lifecycle/collections";
import { CollectionSyncCache } from "@/lib/lifecycle/collection-sync-cache";
import { loadStoredMatches } from "@/lib/lifecycle/match-snapshot";
import { describePlexError } from "@/lib/plex/errors";
import { findExceptedItemIds, findExceptionProtectedGroups, isGroupProtected, type ProtectionTarget } from "@/lib/lifecycle/exception-guard";
import type { Prisma } from "@/generated/prisma/client";
import { arrExternalIdsOf, arrIdSourceFor, copyIdsOf, copyRank, crossServerCopyKeys, groupsTracksByArtist } from "@/lib/lifecycle/cross-server-copies";
import { identityFingerprint } from "@/lib/lifecycle/match-identity";
import { lockRuleSetAtVersion, ruleSetVersion } from "@/lib/lifecycle/rule-set-matching";
import { ruleSetRef } from "@/lib/lifecycle/rule-set-ref";

interface RuleSetConfig {
  id: string;
  name: string;
  userId: string;
  type: "MOVIE" | "SERIES" | "MUSIC";
  rules: unknown;
  seriesScope: boolean;
  serverIds: string[];
  actionEnabled: boolean;
  actionType: string | null;
  actionDelayDays: number;
  arrInstanceId: string | null;
  addImportExclusion: boolean;
  addArrTags: string[];
  removeArrTags: string[];
  /** Read by the group-scope gate: Lidarr's search after a file delete searches the whole artist. */
  searchAfterAction?: boolean;
  stickyMatches: boolean;
  /**
   * `RuleSet.actionsHeldSince`, read in the same row as `rules`. Evaluating
   * the rule set releases the hold (`releaseHeldActions`), and only this
   * stamp: a save landing while the run evaluates older rules sets a newer one,
   * which stays. Left out, the run releases nothing (the safe default).
   */
  actionsHeldSince?: Date | null;
  /**
   * `ruleSetVersion` of the row the caller read the rest of this from. The
   * matches are written, and the hold released, only while the rule set is
   * still at it (`lockRuleSetAtVersion`): a save landing while the run
   * evaluated — and a run of the newer rules releasing its hold — must never
   * be followed by this run's matches of the older rules. Every caller that
   * read the rule set passes it (`processLifecycleRules`, `runDetection`);
   * without it the write is unconditional.
   */
  version?: string;
}

/**
 * Thrown inside the write transaction when the rule set is no longer at the
 * version the run evaluated: rolls the transaction back.
 */
class RuleSetChangedDuringRun extends Error {}

/** Interactive write transactions here can hold many thousand matches. */
const DETECTION_WRITE_TIMEOUT_MS = 10 * 60_000;

/**
 * Run `writes` (when there are any) and release the edit hold in one
 * transaction, under a lock on the rule set's row taken first — and only
 * while it is still at the version the run evaluated (`ruleSet.version`).
 * False when it is not: nothing was written, and the run's result is to be
 * discarded.
 */
async function commitDetection(
  ruleSet: RuleSetConfig,
  writes: ((tx: Prisma.TransactionClient) => Promise<void>) | null,
): Promise<boolean> {
  try {
    await prisma.$transaction(async (tx) => {
      if (ruleSet.version && !(await lockRuleSetAtVersion(tx, ruleSet.id, ruleSet.version))) {
        throw new RuleSetChangedDuringRun();
      }
      if (writes) await writes(tx);
      await releaseHeldActions(tx, ruleSet);
    }, { timeout: DETECTION_WRITE_TIMEOUT_MS });
    return true;
  } catch (error) {
    if (!(error instanceof RuleSetChangedDuringRun)) throw error;
    logger.info(
      "Lifecycle",
      `Discarded this run's matches for rule set ${ruleSetRef(ruleSet)} — it was edited (or detection ran it under newer rules) while this run evaluated it; the next run evaluates it as it is now`,
    );
    return false;
  }
}

/**
 * Release the settled actions of items whose match this run drops: they
 * stopped matching, so when one matches again it is a new match, and the
 * same non-destructive action is scheduled for it again (scheduling skips an
 * item only for an unreleased COMPLETED/FAILED action with the same config —
 * `releasedAt`). A grouped match's dropped members release the actions that
 * acted on them too, since episode coverage reads every settled action of the
 * rule set, wherever it is stored.
 *
 * A dropped row is not always an item that stopped matching: a show's match
 * moves to another representative episode when its own is excepted. So an
 * action stays unreleased while its item or any member it acted on is still
 * matched (`stillMatchedIds`: every current match, its members and its
 * folded copies) — its
 * coverage still holds. Written in the detection transaction, as one
 * statement with each id list a single array parameter.
 */
async function releaseSettledActions(
  tx: Prisma.TransactionClient,
  ruleSetId: string,
  droppedIds: string[],
  droppedMemberIds: string[],
  stillMatchedIds: string[],
  now: Date,
): Promise<void> {
  if (droppedIds.length === 0 && droppedMemberIds.length === 0) return;
  await tx.$executeRaw`
    UPDATE "LifecycleAction" SET "releasedAt" = ${now}, "updatedAt" = ${now}
     WHERE "ruleSetId" = ${ruleSetId}
       AND status IN ('COMPLETED', 'FAILED')
       AND "releasedAt" IS NULL
       AND ("mediaItemId" = ANY(${droppedIds}::text[]) OR "matchedMediaItemIds" && ${droppedMemberIds}::text[])
       AND ("mediaItemId" IS NULL OR NOT ("mediaItemId" = ANY(${stillMatchedIds}::text[])))
       AND NOT ("matchedMediaItemIds" && ${stillMatchedIds}::text[])`;
}

/** The member ids a stored match lists. */
function storedMemberIdsOf(itemData: unknown): string[] {
  const members = (itemData as Record<string, unknown> | null)?.memberIds;
  return Array.isArray(members) ? members.filter((x): x is string => typeof x === "string") : [];
}

/**
 * Release a rule set's actions held since a save changed what it matches
 * (`RuleSet.actionsHeldSince`): this run has just re-evaluated it under the
 * rules that save wrote, and its matches now say which items they still
 * select. Its pending actions keep their dates — the executor cancels any
 * whose item the rules dropped (the match is gone, or its member is) and
 * scheduling cancels them too. Conditional on the stamp the run read with
 * its rules, so a later save's hold survives a run of the older rules; and
 * written in the same transaction as the matches, under the version check.
 */
async function releaseHeldActions(tx: Prisma.TransactionClient, ruleSet: RuleSetConfig): Promise<void> {
  if (!ruleSet.actionsHeldSince) return;
  const released = await tx.ruleSet.updateMany({
    where: { id: ruleSet.id, actionsHeldSince: ruleSet.actionsHeldSince },
    data: { actionsHeldSince: null },
  });
  if (released.count > 0) {
    logger.info("Lifecycle", `Rule set ${ruleSetRef(ruleSet)} re-checked under its edited rules — its pending actions are no longer held`);
  }
}

/** Format matched criteria into a readable string like "Resolution = 4K, Year > 2020" */
function formatCriteria(criteria: Array<{ field: string; operator: string; value: unknown; negate?: boolean }>): string {
  return criteria.map(c => `${c.negate ? "NOT " : ""}${c.field} ${c.operator} ${c.value}`).join(", ");
}

// BigInt-safe JSON serializer for Prisma Json columns
/** Refreshed match snapshots per UPDATE (~2 KB each). */
const REFRESH_CHUNK = 500;

function jsonSafe(value: unknown): string | number | boolean | object {
  return JSON.parse(JSON.stringify(value, (_, v) =>
    typeof v === "bigint" ? v.toString() : v,
  ));
}

/**
 * The PENDING action updates that move a held title from the copy it was
 * matched on to the copy that carries it now (see the carry-over in
 * `detectAndSaveMatches`). A member-scoped action keeps the same episodes /
 * tracks, re-expressed as the new copy's members of the same `dedupKey`;
 * `mediaItemTitle` and `mediaItemYear` follow the new copy, exactly as a
 * freshly scheduled action would record them. `mediaItemExternalId` stays as
 * scheduled: copies are collapsed ON that id, so the new copy shares it —
 * unless the copy has since been re-identified, and then the recorded id is
 * what makes the executor refuse the action.
 */
async function planActionCarryOver(
  ruleSetId: string,
  carried: Map<string, Record<string, unknown>>,
): Promise<Array<{ id: string; data: Prisma.LifecycleActionUncheckedUpdateManyInput }>> {
  if (carried.size === 0) return [];
  const actions = await findInChunks([...carried.keys()], (ids) =>
    prisma.lifecycleAction.findMany({
      where: { ruleSetId, status: "PENDING", mediaItemId: { in: ids } },
      select: { id: true, mediaItemId: true, matchedMediaItemIds: true },
    }),
  );
  if (actions.length === 0) return [];

  const memberIds = new Set<string>();
  for (const a of actions) {
    for (const m of a.matchedMediaItemIds ?? []) memberIds.add(m);
    const to = carried.get(a.mediaItemId!);
    for (const m of (to?.memberIds as string[] | undefined) ?? []) memberIds.add(m);
  }
  const keyOf = new Map<string, string | null>();
  if (memberIds.size > 0) {
    const rows = await findInChunks([...memberIds], (ids) =>
      prisma.mediaItem.findMany({ where: { id: { in: ids } }, select: { id: true, dedupKey: true } }),
    );
    for (const r of rows) keyOf.set(r.id, r.dedupKey);
  }

  return actions.map((a) => {
    const to = carried.get(a.mediaItemId!)!;
    const scheduled = a.matchedMediaItemIds ?? [];
    let members = scheduled;
    if (scheduled.length > 0) {
      const ids = new Set(scheduled);
      const keys = new Set(scheduled.map((m) => keyOf.get(m)).filter((k): k is string => !!k));
      members = ((to.memberIds as string[] | undefined) ?? []).filter((m) => {
        const key = keyOf.get(m);
        return ids.has(m) || (!!key && keys.has(key));
      });
    }
    return {
      id: a.id,
      data: {
        mediaItemId: to.id as string,
        mediaItemTitle: (to.title as string) ?? null,
        mediaItemParentTitle: (to.parentTitle as string | null) ?? null,
        mediaItemYear: typeof to.year === "number" ? to.year : null,
        matchedMediaItemIds: members,
      },
    };
  });
}

/**
 * Collapse each group of cross-server copies of one title onto a single
 * representative, in place: afterwards `group[0]` is the copy that stays,
 * carrying every copy's server, the union of their members, and a `copies`
 * list naming the others.
 *
 * The representative is the copy already matched, else a copy a held match
 * lists in its `copies` (so the carry-over below moves that match onto it
 * rather than a newly matching third copy taking over), else the lowest id —
 * never whichever row the engine returned first. The rule diff ranks the same
 * three tiers (`copyRank`) so its preview agrees. The engine's query is
 * unordered, so its order changes whenever a sync rewrites a row, and a
 * representative that followed it would re-key the match on each swap: the
 * incremental run would delete one copy's match and create the other's,
 * cancelling the PENDING action and scheduling a new one `actionDelayDays`
 * out, while a sticky rule set would keep both matches and arm two actions
 * against one Arr record.
 *
 * `copies` exists because RuleMatch holds only the representative while some
 * consumers work per copy: a Plex collection is written per library from the
 * matches' `libraryId`/`ratingKey`, so without it a rule set that both acts
 * and feeds a collection would drop the title from every other server's
 * collection, and `matchedByRuleSet` would read false for those copies.
 *
 * Members merge as the union of distinct items: the same episode on two
 * servers (same dedupKey) is ONE file in the Arr app, and keeping both copies'
 * ids would double the size the Pending page and the deletion stats report.
 * Only a later copy's member is dropped for a key an earlier copy already
 * has — two members of one copy are never merged, even if their keys collide.
 *
 * `tracksAsMembers`: the group is an artist's matched tracks folded into one
 * match (`groupsTracksByArtist`), each track standing for itself as a member.
 */
async function collapseCopies(
  alreadyMatched: Set<string>,
  heldCopies: Set<string>,
  groups: Record<string, unknown>[][],
  episodeIdMap: Map<string, string[]>,
  tracksAsMembers = false,
): Promise<void> {
  const membersOf = (i: Record<string, unknown>): string[] =>
    (i.memberIds as string[] | undefined) ?? (tracksAsMembers ? [i.id as string] : []);

  const allMemberIds = [...new Set(groups.flat().flatMap(membersOf))];
  const memberKeys = new Map<string, string | null>();
  if (allMemberIds.length > 0) {
    const rows = await findInChunks(allMemberIds, (ids) =>
      prisma.mediaItem.findMany({ where: { id: { in: ids } }, select: { id: true, dedupKey: true } }),
    );
    for (const r of rows) memberKeys.set(r.id, r.dedupKey);
  }

  for (const group of groups) {
    group.sort((a, b) => {
      const ida = String(a.id);
      const idb = String(b.id);
      const byRank = copyRank(ida, alreadyMatched, heldCopies) - copyRank(idb, alreadyMatched, heldCopies);
      if (byRank !== 0) return byRank;
      return compareIds(ida, idb);
    });
    const [rep, ...others] = group;

    const seenServers = new Set<string>();
    rep.servers = group
      .flatMap((i) => (i.servers as unknown[] | undefined) ?? [])
      .filter((srv) => {
        const sid = (srv as { serverId?: string }).serverId;
        if (!sid) return true;
        if (seenServers.has(sid)) return false;
        seenServers.add(sid);
        return true;
      });

    rep.copies = others.map((o) => ({
      id: o.id,
      libraryId: o.libraryId,
      ratingKey: o.ratingKey,
      title: o.title,
      parentTitle: o.parentTitle ?? null,
    }));

    if (group.some((i) => membersOf(i).length > 0)) {
      const merged: string[] = [];
      const seenIds = new Set<string>();
      const earlierKeys = new Set<string>();
      for (const copy of group) {
        const keys: string[] = [];
        for (const id of membersOf(copy)) {
          if (seenIds.has(id)) continue;
          const key = memberKeys.get(id);
          if (key && earlierKeys.has(key)) continue;
          seenIds.add(id);
          merged.push(id);
          if (key) keys.push(key);
        }
        for (const k of keys) earlierKeys.add(k);
      }
      rep.memberIds = merged;
      episodeIdMap.set(rep.id as string, merged);
    }
    for (const o of others) episodeIdMap.delete(o.id as string);
  }
}

/** Order-insensitive fingerprint of the fields `collapseCopies` derives. */
/**
 * The keys of a held match's snapshot detection reads: its copies (`copyIdsOf`,
 * the carry-over), what `collapseFingerprint` and `identityFingerprint`
 * compare, and the title and criteria a stale match is logged with.
 */
const HELD_MATCH_KEYS = [
  "id",
  "title",
  "parentTitle",
  "year",
  "externalIds",
  "memberIds",
  "servers",
  "copies",
  "matchedCriteria",
] as const;

function collapseFingerprint(item: Record<string, unknown> | undefined): string {
  const members = [...((item?.memberIds as string[] | undefined) ?? [])].sort();
  const servers = ((item?.servers as Array<{ serverId?: string }> | undefined) ?? [])
    .map((srv) => srv.serverId ?? "")
    .sort();
  const copies = ((item?.copies as Array<Record<string, unknown>> | undefined) ?? [])
    .map((c) => `${c.id}|${c.libraryId}|${c.ratingKey}`)
    .sort();
  // The version a movie was judged on (version-match.ts): a match moving to
  // another version rewrites its snapshot, so its values and size follow.
  const version = typeof item?.matchedVersion === "number" ? item.matchedVersion : 0;
  return JSON.stringify([members, servers, copies, version]);
}

/** What `detectAndSaveMatches` evaluated and wrote. */
export interface DetectionResult {
  items: Record<string, unknown>[];
  count: number;
  episodeIdMap: Map<string, string[]>;
  currentItems: Record<string, unknown>[];
  /**
   * Set when the rule set left the version the run evaluated before its
   * matches were written (`RuleSetConfig.version`): nothing was written, and
   * nothing may be scheduled from `items`, which are empty.
   */
  discarded?: true;
}

const DISCARDED: DetectionResult = { items: [], count: 0, episodeIdMap: new Map(), currentItems: [], discarded: true };

/**
 * Evaluate rules for a single rule set, compute match metadata, and
 * persist the results to the RuleMatch table — only while the rule set is
 * still at the version the caller read (`RuleSetConfig.version`).
 *
 * Returns the enriched items.
 */
export async function detectAndSaveMatches(
  ruleSet: RuleSetConfig,
  serverIds: string[],
  arrData?: ArrDataMap,
  seerrData?: SeerrDataMap,
  fullReEval: boolean = false,
): Promise<DetectionResult> {
  const rules = ruleSet.rules as unknown as LifecycleRule[] | LifecycleRuleGroup[];

  // SAFETY: Refuse to evaluate if no rules are active — would match everything
  if (!hasAnyActiveRules(rules)) {
    if (fullReEval) {
      await prisma.ruleMatch.deleteMany({ where: { ruleSetId: ruleSet.id } });
      logger.info("Lifecycle", `Skipping rule set ${ruleSetRef(ruleSet)} — no active rules (cleared matches)`);
      return { items: [], count: 0, episodeIdMap: new Map(), currentItems: [] };
    }
    // Incremental: preserve existing matches, add nothing new
    const existingMatches = await prisma.ruleMatch.findMany({
      where: { ruleSetId: ruleSet.id },
      select: { itemData: true },
    });
    logger.info("Lifecycle", `Skipping rule set ${ruleSetRef(ruleSet)} — no active rules (preserving ${existingMatches.length} existing matches)`);
    return {
      items: existingMatches.map((m) => m.itemData as Record<string, unknown>),
      count: existingMatches.length,
      episodeIdMap: new Map(),
      currentItems: [],
    };
  }

  // Defense-in-depth: refuse to evaluate when the rules' Arr/Seerr instances
  // are unavailable — an empty metadata map turns "foundInArr = false" /
  // "seerrRequested = false" into a whole-library match. Callers normally
  // pre-check via the same helper (and handle permanent-case disarming); this
  // internal check is the choke point that protects any future caller.
  const evaluability = await checkLifecycleRuleEvaluability(
    ruleSet.userId,
    ruleSet.type,
    rules,
    ruleSet.serverIds,
    ruleSet.arrInstanceId,
    ruleSet.seriesScope,
    ruleSet,
  );
  // The same choke point for version matching: movies whose versions must be
  // told apart by the instance's files are never judged on their first
  // version for want of the files (version-match.ts). The callers fetch them.
  const refusal = !evaluability.evaluable
    ? evaluability.reason
    : !arrData && (await versionMatchingNeeded(ruleSet.type, rules, ruleSet.arrInstanceId, serverIds))
      ? "the library holds movies with several versions and the rule set's Radarr movie files were not read, so which version each one is judged on cannot be told"
      : null;
  if (refusal) {
    const existingMatches = await prisma.ruleMatch.findMany({
      where: { ruleSetId: ruleSet.id },
      select: { itemData: true },
    });
    logger.warn("Lifecycle", `Refusing to evaluate rule set ${ruleSetRef(ruleSet)} — ${refusal} (preserving ${existingMatches.length} existing matches)`);
    return {
      items: existingMatches.map((m) => m.itemData as Record<string, unknown>),
      count: existingMatches.length,
      episodeIdMap: new Map(),
      currentItems: [],
    };
  }

  let matched;
  const episodeIdMap = new Map<string, string[]>();
  // A SERIES rule that references a series-aggregate field (episodeCount,
  // watchedEpisodePercentage, …) MUST be evaluated at the series level even
  // when seriesScope is false — the aggregate cannot be computed per-episode,
  // and the episode path silently drops it (see hasSeriesAggregateRules). This
  // mirrors the query engine's aggregateSeriesAndFilter routing.
  const seriesUsesAggregate = ruleSet.type === "SERIES" && hasSeriesAggregateRules(rules);
  // "Has Pending Action" reads other rule sets' actions, never this one's own.
  const crossSystemOptions = { excludeRuleSetId: ruleSet.id };
  if (ruleSet.type === "SERIES" && (ruleSet.seriesScope || seriesUsesAggregate)) {
    // When seriesScope is false the series path is FORCED by an aggregate field;
    // the user still asked for per-episode scope, so restrict each matched
    // series' member episodes to those that individually satisfy the rule (a
    // member-scoped file delete then acts only on matching episodes, not the
    // whole series). With seriesScope true, every episode stays a member.
    matched = await evaluateSeriesScope(rules, serverIds, arrData, seerrData, !ruleSet.seriesScope, crossSystemOptions);
    // Build episode ID map so actions track individual episodes for file size calculation
    for (const m of matched) {
      const ids = (m as unknown as { memberIds?: string[] }).memberIds;
      if (ids && ids.length > 0) {
        episodeIdMap.set(m.id, ids);
      }
    }
  } else if (ruleSet.type === "MUSIC" && ruleSet.seriesScope) {
    matched = await evaluateMusicScope(rules, serverIds, arrData, crossSystemOptions);
    // Build track ID map so actions track individual tracks for file size calculation
    for (const m of matched) {
      const ids = (m as unknown as { memberIds?: string[] }).memberIds;
      if (ids && ids.length > 0) {
        episodeIdMap.set(m.id, ids);
      }
    }
  } else {
    const rawItems = await evaluateLifecycleRules(rules, ruleSet.type, serverIds, arrData, seerrData, crossSystemOptions, {
      matchVersions: versionMatchingApplies(ruleSet.type, rules, ruleSet.arrInstanceId) && ruleSet.arrInstanceId
        ? { arrInstanceId: ruleSet.arrInstanceId }
        : null,
    });
    if (ruleSet.type === "SERIES") {
      const grouped = groupSeriesResults(rawItems, { summarizeEpisodeFields: hasEpisodeLevelRules(rules) });
      // Build episode ID map: grouped item id → individual episode ids
      for (const g of grouped) {
        episodeIdMap.set(g.id as string, (g as unknown as { memberIds: string[] }).memberIds);
      }
      matched = grouped;
    } else {
      matched = rawItems;
    }
  }

  // Compute which rules matched and actual values for each item
  const records = matched as unknown as Array<Record<string, unknown>>;
  const criteriaMap = getMatchedCriteriaForItems(records, rules, ruleSet.type, arrData, seerrData);
  const actualValuesMap = getActualValuesForAllRules(records, rules, ruleSet.type, arrData, seerrData);

  // Build arrId lookup: resolve each item's external ID → arrData entry → arrId
  const arrIdSource = arrIdSourceFor(ruleSet.type);

  const enrichedItems: Record<string, unknown>[] = matched
    .map((item) => {
      const rec = item as Record<string, unknown>;
      const ms = rec.library as
        | { mediaServer?: { id: string; name: string; type: string } }
        | undefined;
      const itemActualValues = actualValuesMap.get(item.id);

      // Resolve internal Arr ID
      let arrId: number | null = null;
      if (arrData) {
        const externalIds = (rec.externalIds ?? []) as Array<{ source: string; externalId: string }>;
        const extId = externalIds.find((e) => e.source === arrIdSource);
        if (extId && arrData[extId.externalId]) {
          arrId = arrData[extId.externalId].arrId;
        }
      }

      return {
        ...rec,
        arrId,
        // Explicitly preserve memberIds for episode-level deletion tracking
        ...(rec.memberIds ? { memberIds: rec.memberIds } : {}),
        matchedCriteria: criteriaMap.get(item.id) ?? [],
        actualValues: itemActualValues ? Object.fromEntries(itemActualValues) : {},
        servers: ms?.mediaServer
          ? [{ serverId: ms.mediaServer.id, serverName: ms.mediaServer.name, serverType: ms.mediaServer.type }]
          : [],
      } as Record<string, unknown>;
    })
    .sort((a, b) => {
      const titleA = ((a.parentTitle ?? a.title ?? "") as string).toLowerCase();
      const titleB = ((b.parentTitle ?? b.title ?? "") as string).toLowerCase();
      return titleA.localeCompare(titleB);
    });

  // Every match records the id its Arr app resolves it by, alongside its title
  // and year: they are the identity both checks before an action runs compare
  // against (see match-identity.ts), and the engine returns `externalIds` only
  // when a rule needed them. Without it the direct-execute check cannot see
  // an id change, and a sticky rule set re-scheduling a match its rules no
  // longer select would take the id from the row as it is now, so a same-titled
  // re-identification (Battlestar Galactica 1978 → 2004) would pass both.
  const arrIds = await arrExternalIdsOf(ruleSet.type, enrichedItems);
  for (const item of enrichedItems) {
    if (Array.isArray(item.externalIds)) continue;
    const externalId = arrIds.get(item.id as string);
    item.externalIds = externalId ? [{ source: arrIdSource, externalId }] : [];
  }

  // Filter out items that have a LifecycleException for this user
  const isGroupedScope =
    (ruleSet.type === "SERIES" || ruleSet.type === "MUSIC") && ruleSet.seriesScope;

  if (isGroupedScope) {
    // For series/music scope rules, the enriched items are aggregated
    // (representative episode/track id, `title` = the series/artist name).
    // Exceptions are stored against individual episodes/tracks, so the group
    // is excluded when ANY of its episodes/tracks carries one — on any server,
    // keyed as the guard keys it (`isGroupProtected`: the series' `seriesKey`;
    // the normalized artist name, told apart from a same-named artist by its
    // MusicBrainz id). Matching the exact `parentTitle` on the rule set's
    // servers would miss an exception filed on another server's copy of the
    // show whenever the two servers title it differently ("The Office" vs
    // "The Office (US)").
    const targets = enrichedItems.map((item) => ({
      item,
      target: {
        parentTitle: (item.title as string | null) ?? null,
        seriesKey: (item.seriesKey as string | null | undefined) ?? null,
        type: ruleSet.type,
        externalIds: (item.externalIds as ProtectionTarget["externalIds"]) ?? null,
      },
    }));
    const protectedGroups = await findExceptionProtectedGroups(
      ruleSet.userId,
      targets.map((t) => t.target),
    );
    if (protectedGroups.size > 0) {
      const beforeCount = enrichedItems.length;
      const filtered = targets
        .filter(({ target }) => !isGroupProtected(protectedGroups, target))
        .map(({ item }) => item);
      if (filtered.length < beforeCount) {
        logger.info("Lifecycle", `Filtered ${beforeCount - filtered.length} excluded items from rule set ${ruleSetRef(ruleSet)}`);
        enrichedItems.length = 0;
        enrichedItems.push(...filtered);
      }
    }
  } else {
    // Individual-scope rules: check by exact mediaItemId.
    // For grouped SERIES (seriesScope=false), also check memberIds so excepted
    // episodes are removed from groups without dropping the entire series.
    const allIds = new Set<string>();
    for (const item of enrichedItems) {
      allIds.add(item.id as string);
      const members = item.memberIds as string[] | undefined;
      if (members) {
        for (const mid of members) allIds.add(mid);
      }
    }

    // An exception on ANY copy of an item (same dedupKey, any server) protects
    // this one too — the action would act on the Arr record they share.
    const excludedIds = await findExceptedItemIds(ruleSet.userId, allIds);
    if (excludedIds.size > 0) {
      const beforeCount = enrichedItems.length;
      const filtered: Record<string, unknown>[] = [];
      for (const item of enrichedItems) {
        const members = item.memberIds as string[] | undefined;
        if (members) {
          // Grouped item: remove excepted members, keep group if any remain
          const remainingMembers = members.filter((mid) => !excludedIds.has(mid));
          if (remainingMembers.length > 0) {
            const updated: Record<string, unknown> = { ...item, memberIds: remainingMembers };
            // If the representative ID itself was excepted, promote a remaining
            // member so execution-time exception checks don't cancel the action
            // for the non-excepted episodes — the LOWEST id, the same stable
            // choice `groupSeriesResults` makes. `remainingMembers[0]` follows
            // the engine's unordered row order, which a sync rewriting any
            // member changes: the match would be re-keyed, its action cancelled
            // and rescheduled `actionDelayDays` out, and a sticky rule set
            // would keep both and arm two actions against one series.
            if (excludedIds.has(item.id as string)) {
              updated.id = remainingMembers.reduce((min, id) => (compareIds(id, min) < 0 ? id : min));
            }
            filtered.push(updated);
          }
        } else if (!excludedIds.has(item.id as string)) {
          filtered.push(item);
        }
      }
      const removedCount = beforeCount - filtered.length;
      if (removedCount > 0) {
        logger.info("Lifecycle", `Filtered ${removedCount} excluded items from rule set ${ruleSetRef(ruleSet)}`);
      }
      enrichedItems.length = 0;
      enrichedItems.push(...filtered);

      // Rebuild episodeIdMap from filtered items so scheduled actions
      // only reference non-excepted episode/track IDs
      episodeIdMap.clear();
      for (const item of enrichedItems) {
        const members = item.memberIds as string[] | undefined;
        if (members && members.length > 0) {
          episodeIdMap.set(item.id as string, members);
        }
      }
    }
  }

  // Multi-server: the same logical media appears once per server, but each
  // copy resolves to the SAME Arr record (same TMDB/TVDB/MBID). Collapse those
  // duplicates so we don't schedule two destructive actions against one Arr
  // record or double-count deletedBytes. We dedupe by the resolved EXTERNAL id
  // (TMDB/TVDB/MBID), which is globally unique — NOT the internal `arrId`,
  // which is an instance-local auto-increment id that collides across two
  // different Arr instances (two unrelated series can both be id 5 on their
  // respective Sonarr instances and would wrongly collapse into one match).
  // When Arr metadata was fetched we still gate on `arrId != null`, so only
  // items that actually resolved to an Arr record are collapsed (a rule set may
  // target a server SUBSET whose dedupCanonical copy lives on a non-targeted
  // server, so we can't key on dedupCanonical). Without Arr criteria no Arr
  // metadata is fetched and every arrId is null — yet an armed action still
  // resolves its Arr record by this same external id on the rule set's one Arr
  // instance, so one action per server copy would fail its second DELETE
  // ("not found") and count the bytes and the deletion ceiling twice. In that
  // case collapse on the external id alone (only when an action is armed, so
  // collection-only rule sets keep one match per server copy), loading the id
  // for items the engine returned without external ids.
  //
  // Every match the rule set held before this run: the copy already matched
  // stays a title's representative, a title carries over to another copy when
  // the kept one stops matching (below), and the incremental write tells new,
  // stale and refreshed matches apart from it. Only the snapshot keys that
  // bookkeeping reads — unless the rule set is sticky, whose held matches are
  // returned (and scheduled from) as stored.
  const heldMatches = await loadStoredMatches([ruleSet.id], ruleSet.stickyMatches ? null : HELD_MATCH_KEYS);
  const heldIds = new Set(heldMatches.map((m) => m.mediaItemId));
  const heldCopyIds = new Set(
    heldMatches.flatMap((m) => copyIdsOf(m.itemData as Record<string, unknown>)),
  );

  // Track-scope music folds an artist's matched tracks into one match for an
  // artist-level action, on a single server too (`groupsTracksByArtist`).
  const copyOpts = {
    type: ruleSet.type,
    serverCount: ruleSet.serverIds.length,
    arrData,
    actionArmed: ruleSet.actionEnabled && !!ruleSet.actionType,
    trackScope: !ruleSet.seriesScope,
    actionType: ruleSet.actionType,
  };
  const tracksByArtist = groupsTracksByArtist(copyOpts);
  if (ruleSet.serverIds.length > 1 || tracksByArtist) {
    const copyKeys = await crossServerCopyKeys(enrichedItems, copyOpts);
    const groups = new Map<string, Record<string, unknown>[]>();
    for (const item of enrichedItems) {
      const key = copyKeys.get(item.id as string);
      if (!key) continue;
      const group = groups.get(key);
      if (group) group.push(item);
      else groups.set(key, [item]);
    }
    const duplicated = [...groups.values()].filter((g) => g.length > 1);
    if (duplicated.length > 0) {
      await collapseCopies(heldIds, heldCopyIds, duplicated, episodeIdMap, tracksByArtist);
      const kept = new Set(duplicated.map((g) => g[0]));
      const dropped = new Set(duplicated.flat().filter((i) => !kept.has(i)));
      logger.info(
        "Lifecycle",
        `Collapsed ${dropped.size} cross-server duplicate match(es) by external ID for rule set ${ruleSetRef(ruleSet)}`,
      );
      const deduped = enrichedItems.filter((i) => !dropped.has(i));
      enrichedItems.length = 0;
      enrichedItems.push(...deduped);
    }
  }

  // Carry-over. A held match whose kept copy no longer matches, while a copy
  // it had absorbed (`itemData.copies`) still does, is the SAME title still
  // matching — the collapse above only sees copies that match in this run.
  // Treated as a stale match plus a new one, it would cancel the pending action
  // and schedule a fresh one `actionDelayDays` out (restarting the countdown),
  // and a sticky rule set would keep both and arm two actions against one Arr
  // record. The match and its PENDING action move to the copy instead.
  // Not gated on the server count: a rule set narrowed to the copy's server
  // alone still holds the same title (and the diff previews it as retained).
  const carried = new Map<string, Record<string, unknown>>();
  if (heldMatches.length > 0) {
    const currentIds = new Set(enrichedItems.map((i) => i.id as string));
    const heldByCopy = new Map<string, string>();
    for (const m of heldMatches) {
      if (currentIds.has(m.mediaItemId)) continue;
      for (const copyId of copyIdsOf(m.itemData as Record<string, unknown>)) {
        if (!heldByCopy.has(copyId)) heldByCopy.set(copyId, m.mediaItemId);
      }
    }
    for (const item of enrichedItems) {
      const id = item.id as string;
      const from = heldByCopy.get(id);
      if (!from || heldIds.has(id) || carried.has(from)) continue;
      carried.set(from, item);
    }
    for (const [from, item] of carried) {
      logger.info(
        "Lifecycle",
        `Carried match "${item.parentTitle ?? item.title}" in rule set ${ruleSetRef(ruleSet)} over from item ${from} to its copy ${item.id as string}, which still matches`,
      );
    }
  }
  const actionCarryOver = await planActionCarryOver(ruleSet.id, carried);

  const now = new Date();

  // Matches this run drops: the item no longer matches (a carried match moved
  // to its copy and is not dropped). Their members no longer matching either
  // are dropped with them.
  const currentIdSet = new Set(enrichedItems.map((item) => item.id as string));
  const droppedIds = [...heldIds].filter((id) => !currentIdSet.has(id) && !carried.has(id));
  const stillMatchedMembers = new Set(enrichedItems.flatMap((item) => storedMemberIdsOf(item)));
  // Only an item this run evaluated can have stopped matching: one on a server
  // left out of the run (disabled, or removed from the rule set) was not
  // judged, and releasing its actions would re-fire them all when it returns.
  const droppedCandidates = [
    ...new Set([
      ...droppedIds,
      ...heldMatches.filter((m) => !currentIdSet.has(m.mediaItemId)).flatMap((m) => storedMemberIdsOf(m.itemData)),
    ]),
  ];
  const evaluatedIds = new Set(
    droppedCandidates.length === 0
      ? []
      : (
          await findInChunks(droppedCandidates, (ids) =>
            prisma.mediaItem.findMany({
              where: { id: { in: ids }, library: { mediaServerId: { in: serverIds } } },
              select: { id: true },
            }),
          )
        ).map((row) => row.id),
  );
  const droppedIdSet = new Set(droppedIds.filter((id) => evaluatedIds.has(id)));
  // A copy folded into another server's match still matches, through it.
  const stillMatchedIds = [
    ...new Set([...currentIdSet, ...stillMatchedMembers, ...enrichedItems.flatMap((item) => copyIdsOf(item))]),
  ];
  const droppedMemberIds = [
    ...new Set(
      heldMatches
        .filter((m) => droppedIdSet.has(m.mediaItemId))
        .flatMap((m) => storedMemberIdsOf(m.itemData))
        .filter((id) => evaluatedIds.has(id) && !stillMatchedMembers.has(id) && !currentIdSet.has(id)),
    ),
  ];
  const releasedIds = [...droppedIdSet];

  if (fullReEval) {
    // Full re-evaluation: atomic delete + recreate (clears stale matches)
    const committed = await commitDetection(ruleSet, async (tx) => {
      await tx.ruleMatch.deleteMany({ where: { ruleSetId: ruleSet.id } });

      if (enrichedItems.length > 0) {
        await tx.ruleMatch.createMany({
          data: enrichedItems.map((item) => ({
            ruleSetId: ruleSet.id,
            mediaItemId: item.id as string,
            itemData: jsonSafe(item),
            copyIds: copyIdsOf(item),
            detectedAt: now,
          })),
        });
      }
      for (const { id, data } of actionCarryOver) {
        await tx.lifecycleAction.updateMany({ where: { id, status: "PENDING" }, data });
      }
      await releaseSettledActions(tx, ruleSet.id, releasedIds, droppedMemberIds, stillMatchedIds, now);
    });
    if (!committed) return DISCARDED;

    logger.info("Lifecycle", `Detected ${enrichedItems.length} matches for rule set ${ruleSetRef(ruleSet)} (full re-evaluation)`);
    return { items: enrichedItems, count: enrichedItems.length, episodeIdMap, currentItems: enrichedItems };
  }

  // Incremental: add new matches and remove stale ones
  const existingMatches = heldMatches;
  const existingIds = heldIds;
  const existingDataMap = new Map(existingMatches.map((m) => [m.mediaItemId, m.itemData as Record<string, unknown>]));
  const currentIds = new Set(enrichedItems.map((item) => item.id as string));
  const carriedTo = new Set([...carried.values()].map((item) => item.id as string));

  const newItems = enrichedItems.filter(
    (item) => !existingIds.has(item.id as string) && !carriedTo.has(item.id as string)
  );
  const staleIds = [...existingIds].filter((id) => !currentIds.has(id) && !carried.has(id));

  // Matches this run already held whose derived members / servers / copies
  // changed — a copy appeared on another server, episodes were added or
  // dropped — or whose identity did (a re-title, a new year or external id).
  // Nothing else rewrites a row the incremental run keeps, so without this a
  // collection would never learn of a new copy, the executor would go on
  // intersecting an action against the members of the day the match was made,
  // and the direct-execute identity check would compare against a snapshot no
  // run ever refreshes (see `identityFingerprint`).
  const refreshed = enrichedItems.filter((item) => {
    const id = item.id as string;
    if (!existingIds.has(id)) return false;
    const stored = existingDataMap.get(id);
    return (
      collapseFingerprint(stored) !== collapseFingerprint(item) ||
      identityFingerprint(stored) !== identityFingerprint(item)
    );
  });

  // Atomic create + delete: a partial failure must not leave a half-updated
  // match set (e.g. new matches written but stale ones never removed).
  const removeStale = !ruleSet.stickyMatches && staleIds.length > 0;
  const hasWrites = newItems.length > 0 || removeStale || refreshed.length > 0 || carried.size > 0;
  // updateMany, not update: a row removed since `heldMatches` was read (an
  // exception filed, a manual Execute's cleanup) is simply skipped, where a
  // P2025 would roll back every new match and stale removal in the batch.
  // With nothing to write the transaction still runs: the hold is released
  // only under the version the run evaluated.
  const committed = await commitDetection(ruleSet, hasWrites ? async (tx) => {
    // The refreshed snapshots, a slice of rows per statement rather than one
    // statement per match. An UPDATE … FROM skips a row deleted since it was
    // read, as updateMany does.
    for (const chunk of inChunks(refreshed, REFRESH_CHUNK)) {
      await tx.$executeRawUnsafe(
        `UPDATE "RuleMatch" rm
            SET "itemData" = r."itemData", "copyIds" = r."copyIds"
           FROM jsonb_to_recordset($2::jsonb) AS r("mediaItemId" text, "itemData" jsonb, "copyIds" text[])
          WHERE rm."ruleSetId" = $1 AND rm."mediaItemId" = r."mediaItemId"`,
        ruleSet.id,
        JSON.stringify(
          chunk.map((item) => ({ mediaItemId: item.id as string, itemData: item, copyIds: copyIdsOf(item) })),
          (_, v) => (typeof v === "bigint" ? v.toString() : v),
        ),
      );
    }
    for (const [from, item] of carried) {
      await tx.ruleMatch.updateMany({
        where: { ruleSetId: ruleSet.id, mediaItemId: from },
        data: { mediaItemId: item.id as string, itemData: jsonSafe(item), copyIds: copyIdsOf(item) },
      });
    }
    for (const { id, data } of actionCarryOver) {
      await tx.lifecycleAction.updateMany({ where: { id, status: "PENDING" }, data });
    }
    if (newItems.length > 0) {
      await tx.ruleMatch.createMany({
        data: newItems.map((item) => ({
          ruleSetId: ruleSet.id,
          mediaItemId: item.id as string,
          itemData: jsonSafe(item),
          copyIds: copyIdsOf(item),
          detectedAt: now,
        })),
        skipDuplicates: true,
      });
    }
    if (removeStale) {
      for (const ids of inChunks(staleIds)) {
        await tx.ruleMatch.deleteMany({
          where: { ruleSetId: ruleSet.id, mediaItemId: { in: ids } },
        });
      }
      // A sticky match is kept, so its item never stopped matching here.
      await releaseSettledActions(tx, ruleSet.id, releasedIds, droppedMemberIds, stillMatchedIds, now);
    }
  } : null);
  if (!committed) return DISCARDED;

  if (removeStale) {
    // Fetch current state of stale items to determine which criteria changed.
    // Scope by the rule set's serverIds so logs can never refer to items outside
    // the rule set's intended library scope.
    const staleItems = await findInChunks(staleIds, (ids) =>
      prisma.mediaItem.findMany({
        where: {
          id: { in: ids },
          library: { mediaServerId: { in: serverIds } },
        },
        include: {
          externalIds: true,
          streams: true,
          // Re-evaluation needs per-user play history to compute accurate
          // "no longer matching" reasons for watchedByUser rules. Filtered to
          // completed plays for the same reason the engines' eager loads are:
          // this re-runs the Phase 2 evaluator over rows Phase 1 already
          // filtered, so an unfiltered load makes a partial Tracearr play look
          // like a watch here and nowhere else — the item would be reported as
          // "was matching" (i.e. dropped for some unexplained reason) when in
          // fact it dropped precisely because the abandoned play never counted.
          ...(hasWatchedByUserRules(rules)
            ? { watchHistory: { where: COMPLETED_PLAY_FILTER, select: { serverUsername: true, watchedAt: true } } }
            : {}),
          library: {
            select: {
              title: true,
              mediaServer: { select: { id: true, name: true, type: true } },
            },
          },
        },
      }),
    );
    const staleItemMap = new Map(staleItems.map((item) => [item.id, item as unknown as Record<string, unknown>]));
    // Each rule re-evaluated against the current rows of the stale matches
    // that recorded criteria — in one call, which evaluates every item on its
    // own exactly as one call per item would.
    const currentCriteriaMap = getMatchedCriteriaForItems(
      staleIds
        .filter((id) => (existingDataMap.get(id)?.matchedCriteria as unknown[] | undefined)?.length)
        .map((id) => staleItemMap.get(id))
        .filter((item): item is Record<string, unknown> => !!item),
      rules,
      ruleSet.type,
      arrData,
      seerrData,
    );

    for (const id of staleIds) {
      const oldData = existingDataMap.get(id);
      const title = (oldData?.parentTitle ?? oldData?.title ?? id) as string;
      const oldCriteria = oldData?.matchedCriteria as Array<{ ruleId: string; field: string; operator: string; value: unknown; negate?: boolean }> | undefined;

      if (!oldCriteria?.length) {
        logger.info("Lifecycle", `Removed stale match "${title}" from rule set ${ruleSetRef(ruleSet)}`);
        continue;
      }

      const currentItem = staleItemMap.get(id);
      if (!currentItem) {
        logger.info("Lifecycle", `Removed stale match "${title}" from rule set ${ruleSetRef(ruleSet)} (item no longer exists)`);
        continue;
      }

      const currentRuleIds = new Set((currentCriteriaMap.get(id) ?? []).map((c) => c.ruleId));

      // Criteria in old set but not current = the rules that caused the item to drop
      const changedCriteria = oldCriteria.filter((c) => !currentRuleIds.has(c.ruleId));

      if (changedCriteria.length > 0) {
        logger.info("Lifecycle", `Removed stale match "${title}" from rule set ${ruleSetRef(ruleSet)} (no longer matching: ${formatCriteria(changedCriteria)})`);
      } else {
        logger.info("Lifecycle", `Removed stale match "${title}" from rule set ${ruleSetRef(ruleSet)} (was matching: ${formatCriteria(oldCriteria)})`);
      }
    }
  }

  // When sticky, return all items (existing + new); otherwise return only current matches
  const refreshedById = new Map(refreshed.map((item) => [item.id as string, item]));
  const returnItems = ruleSet.stickyMatches
    ? [
        ...existingMatches.map(
          (m) =>
            carried.get(m.mediaItemId) ??
            refreshedById.get(m.mediaItemId) ??
            (m.itemData as Record<string, unknown>),
        ),
        ...newItems,
      ]
    : enrichedItems;

  // Rebuild episodeIdMap from the returned set
  const fullEpisodeIdMap = new Map<string, string[]>();
  for (const item of returnItems) {
    const id = item.id as string;
    const memberIds = item.memberIds as string[] | undefined;
    if (memberIds && memberIds.length > 0) {
      fullEpisodeIdMap.set(id, memberIds);
    } else if (episodeIdMap.has(id)) {
      fullEpisodeIdMap.set(id, episodeIdMap.get(id)!);
    }
  }

  const removedCount = ruleSet.stickyMatches ? 0 : staleIds.length;
  logger.info("Lifecycle", `Detected ${newItems.length} new matches for rule set ${ruleSetRef(ruleSet)} (${existingMatches.length - removedCount} existing, ${removedCount} removed, ${returnItems.length} total)`, {
    ruleSetId: ruleSet.id,
    type: ruleSet.type,
    stickyMatches: ruleSet.stickyMatches,
    ...(ruleSet.stickyMatches && staleIds.length > 0 ? { keptBySticky: staleIds.length } : {}),
  });
  return { items: returnItems, count: returnItems.length, episodeIdMap: fullEpisodeIdMap, currentItems: enrichedItems };
}

/** Why a run reports a rule set it evaluated but whose matches it discarded. */
const DISCARDED_REASON =
  "The rule set was edited while this run evaluated it, so its results were discarded — run detection again to evaluate it as it is now.";

/** A rule set a detection run could not evaluate because something threw, or whose result it discarded. */
export interface DetectionFailure {
  ruleSetId: string;
  name: string;
  reason: string;
}

/**
 * Run detection for one or all enabled rule sets.
 * Fetches metadata, evaluates rules, and saves matches.
 *
 * In a run over every rule set, one that throws (an unreachable Arr or Seerr
 * instance) is logged, left out of the results — its existing matches are
 * untouched — and, when `failures` is given, recorded there so the caller can
 * tell the user rather than report the run as a clean success.
 */
export async function runDetection(
  userId: string,
  ruleSetId?: string,
  fullReEval: boolean = false,
  failures?: DetectionFailure[],
) {
  const ruleSets = await prisma.ruleSet.findMany({
    where: {
      userId,
      enabled: true,
      ...(ruleSetId ? { id: ruleSetId } : {}),
    },
    include: {
      user: {
        include: { mediaServers: { where: { enabled: true }, select: { id: true } } },
      },
    },
  });

  // Lazy metadata reads shared across rule sets of the same type (and, for
  // Arr, the rule set's instance — see `resolveArrInstanceScope`). A failed
  // fetch is remembered too, so later rule sets of that type skip at once
  // instead of re-walking an instance that just failed — and never see an
  // empty placeholder map as if it were data.
  const metadata = createRunMetadata(ruleSets);

  const results: Array<{
    ruleSet: {
      id: string;
      name: string;
      type: string;
      actionEnabled: boolean;
      actionType: string | null;
      actionDelayDays: number;
      arrInstanceId: string | null;
      addImportExclusion: boolean;
      addArrTags: string[];
      removeArrTags: string[];
      collectionId: string | null;
      stickyMatches: boolean;
    };
    items: Record<string, unknown>[];
    count: number;
    /**
     * `ruleSetVersion` of the rule set as this run evaluated it: a caller
     * scheduling from `items` passes it on (`scheduleActionsForRuleSet`'s
     * `expectedVersion`), so a save since does not get the old rules' actions.
     */
    version: string;
  }> = [];

  for (const rs of ruleSets) {
    // Per-rule-set isolation, mirroring processLifecycleRules: an Arr or Seerr
    // fetch failure skips only the rule sets that need it. Without this one
    // unreachable Seerr would abort "Re-evaluate All" midway — rule sets after
    // it would never be evaluated, and the route would never schedule actions
    // or sync collections for the ones whose matches were already rewritten. A
    // single-rule-set run still surfaces the failure to its caller.
    try {
      const allServerIds = rs.user.mediaServers.map((s) => s.id);
      const serverIds = rs.serverIds.filter((id) => allServerIds.includes(id));
      if (serverIds.length === 0) continue;

      const rules = rs.rules as unknown as LifecycleRule[] | LifecycleRuleGroup[];
      if (!hasAnyActiveRules(rules)) continue;
      // The rule set as read here: its matches are written, and its actions
      // scheduled, only while it is still this.
      const version = ruleSetVersion(rs);

      // MATCH-ALL SAFETY: mirror processLifecycleRules — Arr/Seerr rules whose
      // instances are unavailable skip the rule set instead of evaluating
      // against an empty metadata map (which would make "foundInArr = false" /
      // "seerrRequested = false" match the whole library). Permanent failures
      // (Seerr on MUSIC) also disarm the rule set — see evaluability.ts.
      // `serverIds` (the rule set's targets, intersected with enabled servers
      // above) must be passed here exactly as `processLifecycleRules` passes it:
      // the watch-history check is scoped by it, so omitting it makes this
      // manual "Re-evaluate All" path refuse rule sets the scheduled path
      // happily evaluates — the same rule set, a different answer depending on
      // how it was triggered.
      const evaluability = await checkLifecycleRuleEvaluability(userId, rs.type, rules, serverIds, rs.arrInstanceId, rs.seriesScope, rs);
      if (!evaluability.evaluable) {
        logger.warn("Lifecycle", `Skipping rule set ${ruleSetRef(rs)} — ${evaluability.reason}`);
        if (evaluability.permanent) {
          const cancelled = await prisma.lifecycleAction.deleteMany({
            where: { ruleSetId: rs.id, status: "PENDING" },
          });
          const cleared = await prisma.ruleMatch.deleteMany({ where: { ruleSetId: rs.id } });
          if (cancelled.count > 0 || cleared.count > 0) {
            logger.warn("Lifecycle", `Disarmed permanently unevaluable rule set ${ruleSetRef(rs)} — cancelled ${cancelled.count} pending action(s) and cleared ${cleared.count} stale match(es)`);
          }
        }
        continue;
      }

      // Resolve Arr metadata
      let arrData: ArrDataMap | undefined;
      if (hasArrRules(rules) || (await versionMatchingNeeded(rs.type, rules, rs.arrInstanceId, serverIds))) {
        arrData = await metadata.arr(userId, rs.type, rs.arrInstanceId);
      }

      // Resolve Seerr metadata (not applicable for MUSIC)
      let seerrData: SeerrDataMap | undefined;
      if (hasSeerrRules(rules) && rs.type !== "MUSIC") {
        seerrData = await metadata.seerr(userId, rs.type === "MOVIE" ? "MOVIE" : "SERIES");
      }

      const result = await detectAndSaveMatches(
        {
          id: rs.id,
          name: rs.name,
          userId: rs.userId,
          type: rs.type,
          rules: rs.rules,
          seriesScope: rs.seriesScope,
          serverIds,
          actionEnabled: rs.actionEnabled,
          actionType: rs.actionType,
          actionDelayDays: rs.actionDelayDays,
          arrInstanceId: rs.arrInstanceId,
          addImportExclusion: rs.addImportExclusion,
          addArrTags: rs.addArrTags,
          removeArrTags: rs.removeArrTags,
          searchAfterAction: rs.searchAfterAction,
          stickyMatches: rs.stickyMatches,
          actionsHeldSince: rs.actionsHeldSince,
          version,
        },
        serverIds,
        arrData,
        seerrData,
        fullReEval,
      );
      // Edited while this run evaluated it: nothing was written. Reported
      // like a failure, so the caller neither schedules from it nor counts
      // it as evaluated.
      if (result.discarded) {
        failures?.push({ ruleSetId: rs.id, name: rs.name, reason: DISCARDED_REASON });
        continue;
      }

      results.push({
        ruleSet: {
          id: rs.id,
          name: rs.name,
          type: rs.type,
          actionEnabled: rs.actionEnabled,
          actionType: rs.actionType,
          actionDelayDays: rs.actionDelayDays,
          arrInstanceId: rs.arrInstanceId,
          addImportExclusion: rs.addImportExclusion,
          addArrTags: rs.addArrTags,
          removeArrTags: rs.removeArrTags,
          collectionId: rs.collectionId,
          stickyMatches: rs.stickyMatches,
        },
        items: result.items,
        count: result.count,
        version,
      });
    } catch (error) {
      if (ruleSetId) throw error;
      logger.error("Lifecycle", `Error detecting rule set ${ruleSetRef(rs)}`, { error: String(error) });
      failures?.push({
        ruleSetId: rs.id,
        name: rs.name,
        reason: `Detection failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  return results;
}

/**
 * Sync Plex collections after a manual detection run. Collection membership is
 * the UNION of every rule set feeding it, so this runs after detection (and,
 * when the caller processes actions, after those are scheduled — so
 * ACTION_DATE ordering reflects the freshly scheduled actions).
 *
 * For a single-rule-set run, only the collection(s) that rule set feeds are
 * synced; for a full run, every collection is synced (which also cleans up
 * orphaned collections).
 */
export async function syncCollectionsAfterDetection(
  userId: string,
  ruleSetId: string | undefined,
  results: Array<{ ruleSet: { collectionId: string | null } }>,
): Promise<void> {
  const collectionCache = new CollectionSyncCache();
  if (ruleSetId) {
    const collectionIds = [
      ...new Set(results.map((r) => r.ruleSet.collectionId).filter((id): id is string => !!id)),
    ];
    for (const id of collectionIds) {
      try {
        await syncCollectionById(id, collectionCache);
      } catch (error) {
        logger.error("Lifecycle", `Collection sync failed for collection ${id} during detection`, { error: describePlexError(error) });
      }
    }
  } else {
    await syncAllCollections(userId, collectionCache);
  }
}
