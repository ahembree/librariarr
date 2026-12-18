import { NextRequest, NextResponse } from "next/server";
import { judgesMoviesPerVersion } from "@/lib/conditions/version-fields";
import { withSession } from "@/lib/auth/with-session";
import { prisma } from "@/lib/db";
import { syncCollectionById } from "@/lib/lifecycle/collections";
import { cleanupArrTags } from "@/lib/lifecycle/actions";
import { validateRequest, ruleSetUpdateSchema, ruleSetScopeError } from "@/lib/validation";
import { findFieldsInvalidForType } from "@/lib/conditions";
import { validateActionConfig } from "@/lib/lifecycle/action-config";
import { invalidateRuleSetNameCaches } from "@/lib/cache/invalidate";
import { hasArrRules } from "@/lib/rules/lifecycle-engine";
import { releasesStoredMatches, rulesChanged, serverIdsChanged } from "@/lib/lifecycle/rule-set-matching";
import { tagListsDisjoint } from "@/lib/lifecycle/arr-tag-lists";
import type { LifecycleRule, LifecycleRuleGroup } from "@/lib/rules/types";

export const PUT = withSession(async (
  session,
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) => {
  const { id } = await params;
  const { data, error } = await validateRequest(request, ruleSetUpdateSchema);
  if (error) return error;

  const {
    name, rules, seriesScope,
    enabled, actionEnabled, actionType, actionDelayDays, arrInstanceId, targetQualityProfileId, addImportExclusion, searchAfterAction,
    addArrTags, removeArrTags,
    collectionId,
    discordNotifyOnAction,
    discordNotifyOnMatch,
    stickyMatches,
    serverIds,
  } = data;

  // The rule set's type is fixed at creation and needed for both the duplicate-
  // name check and the field-validity guard below. Fetch it once when either is
  // relevant rather than twice.
  let currentType: "MOVIE" | "SERIES" | "MUSIC" | undefined;
  if (name !== undefined || rules !== undefined) {
    const current = await prisma.ruleSet.findFirst({
      where: { id, userId: session.userId },
      select: { type: true },
    });
    if (!current) {
      return NextResponse.json({ error: "Rule set not found" }, { status: 404 });
    }
    currentType = current.type;
  }

  // The schema checks the two tag lists against each other only when both are
  // sent; a body carrying one is checked against the stored other.
  if ((addArrTags === undefined) !== (removeArrTags === undefined)) {
    const stored = await prisma.ruleSet.findFirst({
      where: { id, userId: session.userId },
      select: { addArrTags: true, removeArrTags: true },
    });
    if (!stored) {
      return NextResponse.json({ error: "Rule set not found" }, { status: 404 });
    }
    const lists = {
      addArrTags: addArrTags ?? stored.addArrTags,
      removeArrTags: removeArrTags ?? stored.removeArrTags,
    };
    if (!tagListsDisjoint(lists)) {
      const field = addArrTags !== undefined ? "addArrTags" : "removeArrTags";
      return NextResponse.json(
        {
          error: "Validation failed",
          details: [`${field}: A tag cannot be both added and removed`],
        },
        { status: 400 }
      );
    }
  }

  if (name !== undefined) {
    const existing = await prisma.ruleSet.findFirst({
      where: { userId: session.userId, name, type: currentType!, id: { not: id } },
    });
    if (existing) {
      return NextResponse.json(
        { error: "A rule set with this name already exists" },
        { status: 409 }
      );
    }
  }

  // Reject fields invalid for this rule set's library type (see POST handler
  // for rationale). Only relevant when the update actually carries new rules.
  if (rules !== undefined && currentType) {
    const invalidFields = findFieldsInvalidForType(rules, currentType);
    if (invalidFields.length > 0) {
      return NextResponse.json(
        {
          error: `These criteria are not valid for ${currentType.toLowerCase()} rules: ${invalidFields.join(", ")}`,
        },
        { status: 400 }
      );
    }
  }

  // A criterion that describes one episode or track may never make a whole
  // show or artist an action's target (`ruleSetScopeError`): new rules under
  // the stored scope and action, the scope turned on over the stored rules,
  // and an action that acts on the whole show or artist armed over per-episode
  // rules with the scope off — a new action type, its Arr tags or search after,
  // or the action switched on — are all refused as a create would be. A save
  // changing none of these (a rename, enabling or disabling it), or changing
  // only an action already invalid for its scope's sake, cannot make it so and
  // stays allowed on one saved before the rule existed — whose detection is
  // skipped and whose actions are held until it is edited — so it can still be
  // turned off.
  const scopeFields = { rules, seriesScope, actionType, actionEnabled, addArrTags, removeArrTags, searchAfterAction };
  const changedScopeField = Object.entries(scopeFields).find(([, value]) => value !== undefined)?.[0];
  if (changedScopeField) {
    const current = await prisma.ruleSet.findFirst({
      where: { id, userId: session.userId },
      select: {
        type: true, seriesScope: true, rules: true,
        actionEnabled: true, actionType: true, addArrTags: true, removeArrTags: true, searchAfterAction: true,
      },
    });
    if (!current) {
      return NextResponse.json({ error: "Rule set not found" }, { status: 404 });
    }
    const scopeError = ruleSetScopeError(
      {
        type: current.type,
        seriesScope: seriesScope ?? current.seriesScope,
        rules: rules ?? current.rules,
        actionEnabled: actionEnabled ?? current.actionEnabled,
        actionType: actionType !== undefined ? actionType : current.actionType,
        addArrTags: addArrTags ?? current.addArrTags,
        removeArrTags: removeArrTags ?? current.removeArrTags,
        searchAfterAction: searchAfterAction ?? current.searchAfterAction,
      },
      changedScopeField,
      { actionCausedOnly: rules === undefined && seriesScope === undefined },
    );
    if (scopeError) return scopeError;
  }

  // If the merged state would be an enabled CHANGE_QUALITY_PROFILE_* action
  // with no target profile, refuse the write. Have to merge with the current
  // record because PUT only sends changed fields.
  if (actionEnabled !== undefined || actionType !== undefined || targetQualityProfileId !== undefined) {
    const current = await prisma.ruleSet.findFirst({
      where: { id, userId: session.userId },
      select: { actionEnabled: true, actionType: true, targetQualityProfileId: true },
    });
    if (current) {
      const nextActionEnabled = actionEnabled ?? current.actionEnabled;
      const nextActionType = actionType !== undefined ? actionType : current.actionType;
      const nextTargetId = targetQualityProfileId !== undefined
        ? targetQualityProfileId
        : current.targetQualityProfileId;
      if (
        nextActionEnabled &&
        nextActionType &&
        nextActionType.startsWith("CHANGE_QUALITY_PROFILE_") &&
        nextTargetId == null
      ) {
        return NextResponse.json(
          { error: "Change Quality Profile actions require a target quality profile" },
          { status: 400 }
        );
      }
    }
  }

  // Validate the MERGED action configuration (PUT only sends changed
  // fields): family of actionType must match the library type, and a
  // referenced instance must exist in that family for this user.
  let arrScopeChanged = false;
  if (actionType !== undefined || arrInstanceId !== undefined) {
    const current = await prisma.ruleSet.findFirst({
      where: { id, userId: session.userId },
      select: { type: true, actionType: true, arrInstanceId: true, rules: true },
    });
    if (current) {
      const actionConfigError = await validateActionConfig({
        userId: session.userId,
        libraryType: current.type,
        actionType: actionType !== undefined ? actionType : current.actionType,
        arrInstanceId: arrInstanceId !== undefined ? arrInstanceId : current.arrInstanceId,
      });
      if (actionConfigError) {
        return NextResponse.json({ error: actionConfigError }, { status: 400 });
      }
      // A rule set's Arr criteria are read from its own instance
      // (`resolveArrInstanceScope`), so with Arr criteria a new instance is a
      // rule change, not configuration: the matches were judged on the old
      // instance's tags, monitoring and quality, and kept they would arm the
      // re-pointed actions against copies nothing ever checked.
      // So with movies judged on the instance's version (version-match.ts):
      // another instance holds other files.
      arrScopeChanged =
        arrInstanceId !== undefined &&
        arrInstanceId !== current.arrInstanceId &&
        (hasArrRules((rules ?? current.rules) as unknown as LifecycleRule[] | LifecycleRuleGroup[]) ||
          judgesMoviesPerVersion(current.type, rules ?? current.rules));
    }
  }

  // Series scope decides what a stored match and its pending action act on
  // (the whole show, or only the matched episodes), and the executor reads it
  // when the action runs: kept across a change, a pending episode Unmonitor or
  // Search would run against the whole series nothing evaluated.
  let seriesScopeChanged = false;
  if (seriesScope !== undefined) {
    const current = await prisma.ruleSet.findFirst({
      where: { id, userId: session.userId },
      select: { seriesScope: true },
    });
    seriesScopeChanged = current !== null && current.seriesScope !== seriesScope;
  }

  // Whether this save changes what the rule set matches. The editor sends its
  // rules and servers with every save, so they are compared with what is
  // stored (`rule-set-matching.ts`), not taken as changed for being present.
  let matchesChanged = arrScopeChanged || seriesScopeChanged;
  if (!matchesChanged && (rules !== undefined || serverIds !== undefined)) {
    const current = await prisma.ruleSet.findFirst({
      where: { id, userId: session.userId },
      select: { rules: true, serverIds: true },
    });
    matchesChanged =
      current !== null &&
      ((rules !== undefined && rulesChanged(current.rules, rules)) ||
        (serverIds !== undefined && serverIdsChanged(current.serverIds, serverIds)));
  }
  // The same rules can still let stored matches run that detection has not
  // re-checked (`releasesStoredMatches`): sticky matches turned off — the
  // matches the rules no longer select were kept only by stickiness — or a
  // disabled rule set enabled again, whose matches detection left frozen
  // while it was off. Held the same way until detection re-checks them.
  if (!matchesChanged && (stickyMatches === false || enabled === true)) {
    const current = await prisma.ruleSet.findFirst({
      where: { id, userId: session.userId },
      select: { stickyMatches: true, enabled: true },
    });
    matchesChanged = current !== null && releasesStoredMatches(current, { stickyMatches, enabled });
  }

  // A referenced collection must exist, belong to the user, and target the same
  // library type as this rule set.
  if (collectionId) {
    const [collection, ruleSetRow] = await Promise.all([
      prisma.collection.findFirst({
        where: { id: collectionId, userId: session.userId },
        select: { type: true },
      }),
      prisma.ruleSet.findFirst({ where: { id, userId: session.userId }, select: { type: true } }),
    ]);
    if (!collection) {
      return NextResponse.json({ error: "Collection not found" }, { status: 400 });
    }
    if (ruleSetRow && collection.type !== ruleSetRow.type) {
      return NextResponse.json(
        { error: "Collection type does not match the rule set type" },
        { status: 400 }
      );
    }
  }

  const updateData: Record<string, unknown> = {};
  if (name !== undefined) updateData.name = name;
  if (rules !== undefined) updateData.rules = rules;
  if (seriesScope !== undefined) updateData.seriesScope = seriesScope;
  if (actionEnabled !== undefined) updateData.actionEnabled = actionEnabled;
  if (actionType !== undefined) updateData.actionType = actionType;
  if (actionDelayDays !== undefined) updateData.actionDelayDays = actionDelayDays;
  if (arrInstanceId !== undefined) updateData.arrInstanceId = arrInstanceId;
  if (targetQualityProfileId !== undefined) updateData.targetQualityProfileId = targetQualityProfileId;
  if (addImportExclusion !== undefined) updateData.addImportExclusion = addImportExclusion;
  if (searchAfterAction !== undefined) updateData.searchAfterAction = searchAfterAction;
  if (addArrTags !== undefined) updateData.addArrTags = addArrTags;
  if (removeArrTags !== undefined) updateData.removeArrTags = removeArrTags;
  if (enabled !== undefined) updateData.enabled = enabled;
  if (collectionId !== undefined) updateData.collectionId = collectionId;
  if (discordNotifyOnAction !== undefined) updateData.discordNotifyOnAction = discordNotifyOnAction;
  if (discordNotifyOnMatch !== undefined) updateData.discordNotifyOnMatch = discordNotifyOnMatch;
  if (stickyMatches !== undefined) updateData.stickyMatches = stickyMatches;
  if (serverIds !== undefined) updateData.serverIds = serverIds;
  // HOLD the rule set's actions until detection has re-checked its matches
  // under what was just saved. The executor acts on a PENDING action as long
  // as its RuleMatch row exists, and detection and execution run on separate
  // schedules: with the matches kept ("Save only"), an action whose item the
  // edited rules no longer select would run before the next detection drops
  // it — from the schedule, or from Execute on the Pending page. Set when the
  // matches are cleared too: a detection run already under way read the old
  // rules, and the matches it writes must not arm actions either. The next
  // detection that evaluates the rule set under these rules releases it
  // (`releaseHeldActions` in detect-matches.ts), keeping each still-matching
  // action's date; the ones no longer matching are cancelled as usual.
  // Turning sticky matches off and re-enabling the rule set count (above).
  if (matchesChanged) updateData.actionsHeldSince = new Date();

  // clearMatches=false preserves existing matches and pending actions (e.g. when user
  // wants to keep matches intact after a config-only change). Defaults to true for
  // backwards compatibility and safety. A change of the instance the Arr
  // criteria are read from, or of series scope, always clears (see
  // `arrScopeChanged`, `seriesScopeChanged`). Kept across a change of the
  // rules or servers, sticky matches turned off or the rule set enabled again,
  // the pending actions are held (`actionsHeldSince` above).
  const clearMatches =
    request.nextUrl.searchParams.get("clearMatches") !== "false" || arrScopeChanged || seriesScopeChanged;

  // Wrap update + cleanup + read in a single transaction so the returned
  // record reflects exactly the values we just wrote and isn't clobbered
  // by a concurrent update between commit and read.
  const updated = await prisma.$transaction(async (tx) => {
    const result = await tx.ruleSet.updateMany({
      where: { id, userId: session.userId },
      data: updateData,
    });
    if (result.count === 0) return null;

    if (clearMatches) {
      await tx.ruleMatch.deleteMany({ where: { ruleSetId: id } });
      await tx.lifecycleAction.deleteMany({
        where: { ruleSetId: id, status: "PENDING" },
      });
    } else if (actionEnabled === false || enabled === false || actionType === null) {
      // Disabling the rule set (or just its action), or clearing the action
      // type entirely, must cancel armed PENDING actions — there's nothing
      // valid left to execute. The execution-side enabled filter is the
      // backstop, but cancelling here keeps the Pending page honest and
      // prevents the actions lingering until the next detection run.
      await tx.lifecycleAction.deleteMany({
        where: { ruleSetId: id, status: "PENDING" },
      });
    } else {
      // Matches are preserved and the rule remains actionable. PENDING actions
      // snapshot the rule set's action config when they're scheduled, and BOTH
      // the Pending page and the scheduled executor read that snapshot — not the
      // live rule. So when the action config changes here, re-snapshot it onto
      // the existing PENDING actions; otherwise they'd display (and execute) the
      // value captured when they were first scheduled.
      const actionConfigUpdate: Record<string, unknown> = {};
      if (actionType !== undefined) actionConfigUpdate.actionType = actionType;
      if (arrInstanceId !== undefined) actionConfigUpdate.arrInstanceId = arrInstanceId;
      if (targetQualityProfileId !== undefined) actionConfigUpdate.targetQualityProfileId = targetQualityProfileId;
      if (addImportExclusion !== undefined) actionConfigUpdate.addImportExclusion = addImportExclusion;
      if (searchAfterAction !== undefined) actionConfigUpdate.searchAfterAction = searchAfterAction;
      if (addArrTags !== undefined) actionConfigUpdate.addArrTags = addArrTags;
      if (removeArrTags !== undefined) actionConfigUpdate.removeArrTags = removeArrTags;
      if (Object.keys(actionConfigUpdate).length > 0) {
        await tx.lifecycleAction.updateMany({
          where: { ruleSetId: id, status: "PENDING" },
          data: actionConfigUpdate,
        });
      }
    }

    return tx.ruleSet.findUnique({ where: { id } });
  });

  if (!updated) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  // A rename changes "Matched By Rule Set" in the cached dropdowns.
  if (name !== undefined) invalidateRuleSetNameCaches();

  return NextResponse.json({ ruleSet: updated });
});

export const DELETE = withSession(async (
  session,
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) => {
  const { id } = await params;
  const cleanupTags = request.nextUrl.searchParams.get("cleanupTags") === "true";

  // Fetch the rule set to check for collection/tag config before deleting
  const ruleSet = await prisma.ruleSet.findFirst({
    where: { id, userId: session.userId },
  });

  if (!ruleSet) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  // Clean up Arr tags if requested and rule set has addArrTags configured
  if (cleanupTags && ruleSet.addArrTags.length > 0 && ruleSet.arrInstanceId) {
    try {
      await cleanupArrTags(ruleSet.arrInstanceId, ruleSet.type, ruleSet.addArrTags);
    } catch {
      // Best-effort cleanup — don't block deletion if Arr is unreachable
    }
  }

  // Delete PENDING actions (no longer relevant).
  // COMPLETED and FAILED actions are preserved — SetNull will clear their ruleSetId
  // while the denormalized ruleSetName/ruleSetType fields retain display info.
  await prisma.lifecycleAction.deleteMany({
    where: { ruleSetId: id, status: "PENDING" },
  });

  const collectionId = ruleSet.collectionId;

  await prisma.ruleSet.delete({ where: { id } });
  // Its name leaves "Matched By Rule Set" in the cached dropdowns.
  invalidateRuleSetNameCaches();

  // Re-sync the collection this rule set fed (if any). The collection is NOT
  // removed wholesale — other rule sets may still feed it. After this rule set's
  // matches are gone, the sync recomputes membership as the union of the
  // remaining rule sets (removing the collection only if it's now empty).
  if (collectionId && session.userId) {
    try {
      await syncCollectionById(collectionId);
    } catch {
      // Best-effort — don't block deletion if Plex is unreachable
    }
  }

  return NextResponse.json({ success: true });
});
