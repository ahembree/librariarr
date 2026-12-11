import { prisma } from "@/lib/db";
import { createMediaServerClient } from "@/lib/media-server/factory";
import { isHardwareTranscode } from "@/lib/media-server/hardware-transcode";
import { formatSessionMediaTitle } from "@/lib/media-server/session-title";
import {
  logTermination,
  terminationFailureMessage,
  TERMINATION_SOURCE,
} from "@/lib/media-server/termination-log";
import { normalizeResolutionFromDimensions, normalizeResolutionLabel } from "@/lib/resolution";
import {
  isBlackoutWindowActive,
  isPrerollWindowActive,
  type ScheduleWindow,
} from "./schedule-activity";
import { logger } from "@/lib/logger";
import { PREROLL_SCHEDULE_ORDER } from "@/lib/preroll/schedule-order";
import type { MediaSession } from "@/lib/media-server/types";
import type { MediaServerType } from "@/generated/prisma/client";

let initialized = false;
let isRunning = false;
// A realtime `session-changed` tick asked for while a pass runs. That pass may
// already have read its sessions, so the request is remembered and answered by
// one more pass when it ends — never by overlapping it, and however many
// requests arrive meanwhile, by one pass. The 30 s interval's tick does not
// set it: a pass slower than the interval would otherwise run the next one
// back to back, polling every media server continuously.
let tickRequested = false;
let prerollRunning = false;

// Tracks when a session was first seen for pending termination.
// Keys are namespaced per subsystem so the maintenance/transcode loop and the
// blackout warn_then_terminate loop can't read each other's pending entries
// (which would apply the wrong delay):
//   maintenance/transcode → "maint:userId:serverId:sessionId:trigger"
//   blackout              → "blackout:scheduleId:userId:serverId:sessionId"
// Maintenance mode and the transcode manager each keep their own timer for a
// session ("maintenance" / "transcode"): with one shared timer, a stream that
// had sat out most of one feature's grace period would be stopped with no
// grace at all the moment the other feature matched it instead.
const pendingTerminations = new Map<string, number>();

// For "block_new_only" blackout: tracks session IDs that existed when the
// blackout started. Keyed PER SERVER (`${userId}-${scheduleId}:${serverId}`)
// because session IDs are only meaningful to the server that issued them —
// a schedule-level key would let whichever server answered first write the
// snapshot, after which every other server's pre-existing sessions would look
// "new" and be terminated on the very first tick.
const knownBlackoutSessions = new Map<string, Set<string>>();

/** Snapshot key for one server under one blackout schedule. */
function blackoutSnapshotKey(blackoutKey: string, serverId: string): string {
  return `${blackoutKey}:${serverId}`;
}

/** Drops every per-server snapshot belonging to a blackout schedule. */
function clearBlackoutSnapshots(blackoutKey: string) {
  const prefix = `${blackoutKey}:`;
  for (const key of knownBlackoutSessions.keys()) {
    if (key.startsWith(prefix)) knownBlackoutSessions.delete(key);
  }
}

/**
 * Grandfather identity for block_new_only. On Plex the sessionId is unique per
 * playback, but on Jellyfin/Emby it is an MD5 of the DEVICE — stable across
 * playbacks — so a device that was playing when the window opened would be
 * grandfathered forever and could start unlimited new streams. Pairing the
 * session with the item being played means a device that switches to a
 * different title is no longer in the snapshot and gets blocked. (On Plex this
 * is simply stricter and harmless, since the sessionId already differs.)
 */
function blockNewIdentity(session: MediaSession): string {
  return `${session.sessionId}::${session.ratingKey ?? ""}`;
}

interface TranscodeManagerCriteria {
  anyTranscoding: boolean;
  videoTranscoding: boolean;
  audioTranscoding: boolean;
  fourKTranscoding: boolean;
  remoteTranscoding: boolean;
}

/** Exported for direct unit testing. */
export function sessionMatchesCriteria(
  session: MediaSession,
  criteria: TranscodeManagerCriteria,
  /** Source resolution from the synced library item, when it could be resolved. */
  sourceResolution?: string
): boolean {
  const t = session.transcoding;
  const isVideoTranscode = !!(t && t.videoDecision === "transcode");
  const isAudioTranscode = !!(t && t.audioDecision === "transcode");
  const isAnyTranscode = isVideoTranscode || isAudioTranscode;
  // Plex's session `Media` element describes the stream being DELIVERED, not
  // the source file: a 4K movie transcoded down to SD reports 568x320 here, so
  // reading the session alone would make "4K Transcoding" miss every
  // downscale — the exact case it exists to catch. Prefer the synced library
  // item's resolution, which is the source. Jellyfin/Emby report the library
  // item's own dimensions, so their session values are already the source and
  // the fallback stays correct for them (and for anything not synced yet).
  // The fallback classifies with the sync's own tiers, so an unsynced item is
  // 4K exactly when its synced row would be.
  const is4K = sourceResolution
    ? normalizeResolutionLabel(sourceResolution) === "4K"
    : normalizeResolutionFromDimensions(session.mediaWidth, session.mediaHeight) === "4k";
  const isRemote = !session.player.local;

  if (criteria.anyTranscoding && isAnyTranscode) return true;
  if (criteria.videoTranscoding && isVideoTranscode) return true;
  if (criteria.audioTranscoding && isAudioTranscode) return true;
  // "4K Transcoding" targets the expensive case: 4K *video* being re-encoded.
  // A 4K file whose audio alone is transcoded direct-streams the video and
  // costs the server almost nothing, so it must not match here: that would
  // silently kill cheap streams. Users who do want those caught pick
  // "Audio Transcoding" or "Any Transcoding".
  if (criteria.fourKTranscoding && isVideoTranscode && is4K) return true;
  if (criteria.remoteTranscoding && isAnyTranscode && isRemote) return true;

  return false;
}

/**
 * Exported for direct unit testing. The rules live in `schedule-activity.ts`,
 * shared with the Preroll page's "Active" badge so the two cannot drift.
 */
export function isBlackoutActive(schedule: ScheduleWindow): boolean {
  return isBlackoutWindowActive(schedule);
}

// The preroll path the enforcer last applied to each Plex server ("" once it
// cleared it), keyed by server id, to avoid redundant Plex API calls. Per
// server, not per user: keyed by user, a Plex server added or re-enabled while
// a schedule is active would be skipped as "already applied" until the desired
// path next changed. `userId` is the server's owner, for the cleanup once that
// user has no enabled schedule left.
//
// `serverValue` is what the server reported holding right after the enforcer
// set `path` — the value a later read is compared with, so a server that
// stores the path in another form is not rewritten every tick.
const lastPrerollPath = new Map<string, { userId: string; path: string; serverValue?: string }>();

/**
 * Clear a server's preroll only when it is one the enforcer would have set:
 * a path it applied (`ownPaths` — the cached one and every schedule's path).
 * A preroll set by hand in Plex, or by a preset's Apply, is left alone. The
 * cache is in memory, so after a restart it is empty and the enforcer cannot
 * know what it set; unconditionally clearing would then wipe a manual preroll
 * on every Plex server the moment no schedule is active.
 */
async function clearPrerollIfOurs(
  client: { getPrerollSetting?(): Promise<string>; clearPreroll?(): Promise<void> },
  ownPaths: ReadonlySet<string>,
): Promise<boolean> {
  if (!client.getPrerollSetting || !client.clearPreroll) return false;
  const current = await client.getPrerollSetting();
  if (!current || !ownPaths.has(current)) return false;
  await client.clearPreroll();
  return true;
}

/**
 * The value a server reports right after the enforcer set a path, kept as
 * that path's stored form. A read that fails, or reports nothing usable, is
 * not kept: the path itself is then the only value taken as correct.
 */
async function readBack(client: { getPrerollSetting?(): Promise<string> }): Promise<string | undefined> {
  try {
    const value = await client.getPrerollSetting?.();
    return value && value !== "undefined" && value !== "null" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Exported for direct testing. */
export async function processPrerollSchedules() {
  // Re-entrancy guard: a slow Plex call must not let one tick overlap the next.
  if (prerollRunning) return;
  prerollRunning = true;
  try {
    const schedules = await prisma.prerollSchedule.findMany({
      where: { enabled: true },
      // A total order (PREROLL_SCHEDULE_ORDER): every schedule starts at
      // priority 0 and a recurring one may overlap a dated one, so ordering by
      // priority alone would let Postgres' row order pick the winner of a tie.
      orderBy: PREROLL_SCHEDULE_ORDER,
      include: {
        user: {
          select: {
            id: true,
            mediaServers: {
              where: { type: "PLEX", enabled: true },
              select: { id: true, type: true, url: true, accessToken: true, tlsSkipVerify: true },
            },
          },
        },
      },
    });

    // No early return when there are no schedules: the cleanup below, which
    // clears a preroll the enforcer set for a user who has no enabled schedule
    // left, has to run then too. Returning here would skip it exactly when the
    // last schedule is deleted or disabled, so its preroll would stay on Plex
    // for good.

    // Group by user
    const byUser = new Map<string, { servers: typeof schedules[0]["user"]["mediaServers"]; schedules: typeof schedules }>();
    for (const schedule of schedules) {
      if (!byUser.has(schedule.userId)) {
        byUser.set(schedule.userId, { servers: schedule.user.mediaServers, schedules: [] });
      }
      byUser.get(schedule.userId)!.schedules.push(schedule);
    }

    // Also handle users who have NO active schedules but previously had preroll set
    // We need to clear for them. Track which users and servers were processed.
    const processedUserIds = new Set<string>();
    const visitedServerIds = new Set<string>();

    for (const [userId, { servers, schedules: userSchedules }] of byUser) {
      processedUserIds.add(userId);

      // Find highest-priority active schedule
      const activeSchedule = userSchedules.find((s) => isPrerollWindowActive(s));
      const desiredPath = activeSchedule?.prerollPath ?? "";

      // The paths this user's schedules set — the only ones a clear may remove.
      const schedulePaths = userSchedules.map((s) => s.prerollPath).filter(Boolean);

      for (const server of servers) visitedServerIds.add(server.id);
      // A server whose cached path differs needs the change. While a schedule
      // is active, a server the cache says already has it is checked too: the
      // cache only records what the enforcer sent, so a value Plex changed on
      // its own (it has been seen to replace the path with "undefined") would
      // stay wrong for the rest of the window. Clearing stays cache-only.
      const outdated = servers.filter(
        (server) => desiredPath !== "" || lastPrerollPath.get(server.id)?.path !== desiredPath,
      );

      const outcomes = await Promise.allSettled(
        outdated.map(async (server) => {
          const client = createMediaServerClient(server.type, server.url, server.accessToken, {
            skipTlsVerify: server.tlsSkipVerify,
          });

          if (desiredPath) {
            const cachedEntry = lastPrerollPath.get(server.id);
            if (cachedEntry?.path === desiredPath) {
              if (!client.getPrerollSetting) return;
              let current: string;
              try {
                current = await client.getPrerollSetting();
              } catch (error) {
                // Unreachable: nothing to correct now; the next tick checks again.
                logger.debug("Enforcer", "Preroll: could not read server's value", { error: String(error) });
                return;
              }
              if (current === desiredPath || current === cachedEntry.serverValue) return;
              logger.warn(
                "Enforcer",
                `Preroll: server's value "${current}" differs from schedule "${activeSchedule!.name}"; re-applying`,
              );
            }
            await client.setPrerollPath?.(desiredPath);
            logger.info("Enforcer", `Preroll: set to "${desiredPath}" for schedule "${activeSchedule!.name}"`);
            // Recorded only once this server took it. Caching a path a server
            // did not take would suppress its retries for the rest of the
            // schedule window; a failed server is retried next tick.
            lastPrerollPath.set(server.id, { userId, path: desiredPath, serverValue: await readBack(client) });
            return;
          }

          const ownPaths = new Set(schedulePaths);
          const cachedEntry = lastPrerollPath.get(server.id);
          if (cachedEntry?.path) ownPaths.add(cachedEntry.path);
          if (cachedEntry?.serverValue) ownPaths.add(cachedEntry.serverValue);
          if (await clearPrerollIfOurs(client, ownPaths)) {
            logger.info("Enforcer", "Preroll: cleared (no active schedule)");
          }
          lastPrerollPath.set(server.id, { userId, path: desiredPath });
        }),
      );

      for (const o of outcomes) {
        if (o.status === "rejected") {
          logger.error("Enforcer", "Preroll: could not update server", { error: String(o.reason) });
        }
      }
    }

    // Servers that were given a path but not visited this run. A server
    // disabled, removed or no longer Plex while its user's schedules still run
    // is forgotten (never contacted), so it gets the path afresh if it comes
    // back. One whose user has no enabled schedule left has the preroll the
    // enforcer set cleared.
    const toClear = new Map<string, Map<string, string[]>>(); // userId → serverId → its paths
    for (const [serverId, { userId, path, serverValue }] of lastPrerollPath) {
      if (visitedServerIds.has(serverId)) continue;
      lastPrerollPath.delete(serverId);
      if (processedUserIds.has(userId) || !path) continue;
      if (!toClear.has(userId)) toClear.set(userId, new Map());
      toClear.get(userId)!.set(serverId, serverValue ? [path, serverValue] : [path]);
    }

    // Clear for users with no enabled schedules
    for (const [userId, paths] of toClear) {
      // Need to look up their servers
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: {
          mediaServers: {
            where: { type: "PLEX", enabled: true },
            select: { id: true, type: true, url: true, accessToken: true, tlsSkipVerify: true },
          },
        },
      });
      if (!user) continue;
      await Promise.allSettled(
        user.mediaServers
          .filter((server) => paths.has(server.id))
          .map(async (server) => {
            try {
              const client = createMediaServerClient(server.type, server.url, server.accessToken, {
                skipTlsVerify: server.tlsSkipVerify,
              });
              if (await clearPrerollIfOurs(client, new Set(paths.get(server.id)!))) {
                logger.info("Enforcer", "Preroll: cleared (no more enabled schedules)");
              }
            } catch (error) {
              logger.debug("Enforcer", "Preroll: could not clear on server", { error: String(error) });
            }
          }),
      );
    }
  } catch (error) {
    logger.error("Enforcer", "Error processing preroll schedules", { error: String(error) });
  } finally {
    prerollRunning = false;
  }
}

interface EnforcedServer {
  id: string;
  type: MediaServerType;
  url: string;
  accessToken: string;
  tlsSkipVerify: boolean;
}

/**
 * One tick's view of each server's sessions: fetched once, shared by the
 * maintenance/transcode loop and every active blackout schedule. With each
 * calling `getSessions()` itself, a server under maintenance with two blackout
 * windows open would be asked three times a tick — and on a session-changed
 * push the tick runs every couple of seconds.
 *
 * A session terminated earlier in the tick is left out of what later loops
 * see, so a second loop never stops it again (logging a failure, or a second
 * termination, for a stream that has already gone) and a block_new_only
 * snapshot taken this tick does not grandfather it.
 */
function createTickSessions() {
  const clients = new Map<string, ReturnType<typeof createMediaServerClient>>();
  const sessions = new Map<string, Promise<MediaSession[]>>();
  const terminated = new Set<string>();

  const clientFor = (server: EnforcedServer) => {
    let client = clients.get(server.id);
    if (!client) {
      client = createMediaServerClient(server.type, server.url, server.accessToken, {
        skipTlsVerify: server.tlsSkipVerify,
      });
      clients.set(server.id, client);
    }
    return client;
  };

  return {
    clientFor,
    /** The server's sessions this tick, less those already terminated. Rejects if the server could not be asked. */
    async sessionsFor(server: EnforcedServer): Promise<MediaSession[]> {
      let pending = sessions.get(server.id);
      if (!pending) {
        pending = clientFor(server).getSessions();
        // Observed here so a rejection no loop reaches is not "unhandled".
        pending.catch(() => {});
        sessions.set(server.id, pending);
      }
      const all = await pending;
      return all.filter((session) => !terminated.has(`${server.id}:${session.sessionId}`));
    },
    recordTerminated(serverId: string, sessionId: string): void {
      terminated.add(`${serverId}:${sessionId}`);
    },
  };
}

/**
 * Single enforcement tick — exported for direct testing. A realtime tick
 * requested while one runs is not dropped: a stream that started after the
 * running pass read its sessions would otherwise play on until the next 30 s
 * pass (a blackout's `terminate_immediate`, a maintenance grace period starting
 * late). It runs as one coalesced catch-up pass, like the realtime manager's
 * `reconcile()`. The interval's own tick passes `catchUp: false` and is simply
 * skipped while a pass runs.
 */
export async function runEnforcerTick({ catchUp = true }: { catchUp?: boolean } = {}) {
  if (isRunning) {
    if (catchUp) tickRequested = true;
    return;
  }
  isRunning = true;
  try {
    do {
      tickRequested = false;
      await runEnforcerPass();
    } while (tickRequested);
  } finally {
    isRunning = false;
  }
}

/** One pass over every enforcer, with a fresh read of each server's sessions. */
async function runEnforcerPass() {
  const tick = createTickSessions();

  try {
      const allSettings = await prisma.appSettings.findMany({
        where: {
          OR: [
            { maintenanceMode: true },
            { transcodeManagerEnabled: true },
          ],
        },
        include: {
          user: {
            include: {
              mediaServers: {
                where: { enabled: true },
                select: { id: true, type: true, name: true, url: true, accessToken: true, tlsSkipVerify: true },
              },
            },
          },
        },
      });

      if (allSettings.length === 0) {
        // No maintenance/transcode rules — drop only this subsystem's pending
        // entries, leaving blackout entries untouched.
        for (const key of pendingTerminations.keys()) {
          if (key.startsWith("maint:")) pendingTerminations.delete(key);
        }
      } else {
        const now = Date.now();
        const activeSessionKeys = new Set<string>();
        // Servers whose session list we actually retrieved this tick. A server
        // that was unreachable contributes no keys, so pruning purely on
        // `activeSessionKeys` would forget its pending entries and restart
        // every grace period from zero on the next successful poll.
        const polledServerIds = new Set<string>();
        const enforcedUserIds = new Set(allSettings.map((s) => s.userId));
        const knownServerIds = new Set(
          allSettings.flatMap((s) => s.user.mediaServers.map((server) => server.id))
        );

        for (const settings of allSettings) {
          const maintenanceEnabled = settings.maintenanceMode;
          const maintenanceDelayMs = (settings.maintenanceDelay ?? 30) * 1000;
          const maintenanceMsg = settings.maintenanceMessage || "Server is in maintenance mode.";

          const transcodeEnabled = settings.transcodeManagerEnabled;
          const transcodeDelayMs = (settings.transcodeManagerDelay ?? 30) * 1000;
          const transcodeMsg = settings.transcodeManagerMessage || "This stream has been terminated.";
          const exemptHardware = settings.transcodeManagerExemptHardware ?? false;
          const criteria = (settings.transcodeManagerCriteria as TranscodeManagerCriteria | null) ?? {
            anyTranscoding: false,
            videoTranscoding: false,
            audioTranscoding: false,
            fourKTranscoding: false,
            remoteTranscoding: false,
          };

          await Promise.allSettled(settings.user.mediaServers.map(async (server) => {
            try {
              const client = tick.clientFor(server);
              const sessions = await tick.sessionsFor(server);
              polledServerIds.add(server.id);

              // The 4K criterion needs the SOURCE resolution, which a Plex
              // session doesn't carry (see sessionMatchesCriteria). Resolve it
              // from the synced library items — one query per server per tick,
              // rather than a metadata fetch per session.
              const sourceResolutions = new Map<string, string>();
              // Per-version resolution cache for multi-version Plex items,
              // populated lazily below (one metadata fetch per distinct
              // ratingKey per tick).
              const perVersionCache = new Map<string, Map<string, string>>();
              if (transcodeEnabled && criteria.fourKTranscoding) {
                const ratingKeys = sessions
                  .map((s) => s.ratingKey)
                  .filter((key): key is string => !!key);
                if (ratingKeys.length > 0) {
                  const items = await prisma.mediaItem.findMany({
                    where: {
                      ratingKey: { in: ratingKeys },
                      library: { mediaServerId: server.id },
                    },
                    select: { ratingKey: true, resolution: true },
                  });
                  for (const item of items) {
                    if (item.resolution) sourceResolutions.set(item.ratingKey, item.resolution);
                  }
                }
              }

              for (const session of sessions) {
                // A session with no id can't be tracked or terminated, and an
                // empty id would collide multiple sessions onto one pending key
                // and issue a futile terminate(""). Plex falls back to the
                // item sessionKey, so this is defensive.
                if (!session.sessionId) continue;
                const sessionKey = `maint:${settings.userId}:${server.id}:${session.sessionId}`;

                // Each feature that matches the session runs its own grace
                // period (see pendingTerminations); the first to run out
                // stops the stream, with that feature's message.
                const matches: { trigger: string; delay: number; message: string; key: string }[] = [];

                if (maintenanceEnabled && !settings.maintenanceExcludedUsers.includes(session.username)) {
                  matches.push({
                    trigger: "maintenance mode",
                    delay: maintenanceDelayMs,
                    message: maintenanceMsg,
                    key: `${sessionKey}:maintenance`,
                  });
                }

                // A hardware encode costs the CPU little, so the admin can opt
                // to leave those alone. Note this says nothing about whether
                // the transcode is keeping up — a saturated GPU still reports
                // hardware acceleration while running below realtime.
                const hardwareExempt = exemptHardware && isHardwareTranscode(session);

                let sourceResolution = session.ratingKey
                  ? sourceResolutions.get(session.ratingKey)
                  : undefined;

                // Multi-version Plex accuracy: the DB stores one resolution per
                // item, but a Plex item can hold several versions at different
                // resolutions. When we know the exact version being played,
                // resolve ITS source resolution so we neither terminate the
                // 1080p copy of a 4K title nor miss the 4K copy of an item
                // synced as 1080p. Guarded and best-effort — any failure falls
                // back to the item-level value.
                if (
                  transcodeEnabled &&
                  criteria.fourKTranscoding &&
                  session.ratingKey &&
                  session.mediaId &&
                  session.transcoding?.videoDecision === "transcode" &&
                  client.getItemMediaResolutions
                ) {
                  try {
                    let versions = perVersionCache.get(session.ratingKey);
                    if (!versions) {
                      versions = await client.getItemMediaResolutions(session.ratingKey);
                      perVersionCache.set(session.ratingKey, versions);
                    }
                    const versionResolution = versions.get(session.mediaId);
                    if (versionResolution) sourceResolution = versionResolution;
                  } catch (error) {
                    logger.debug("Enforcer", "Could not resolve per-version resolution", {
                      error: String(error),
                    });
                  }
                }

                if (transcodeEnabled && !hardwareExempt && !settings.transcodeManagerExcludedUsers.includes(session.username) && sessionMatchesCriteria(session, criteria, sourceResolution)) {
                  matches.push({
                    trigger: "transcode manager",
                    delay: transcodeDelayMs,
                    message: transcodeMsg,
                    key: `${sessionKey}:transcode`,
                  });
                }

                // A feature that no longer matches (stopped transcoding, user
                // just excluded, settings changed) drops its entry, so a later
                // re-match starts a FRESH grace period instead of firing off a
                // stale first-seen timestamp. (The end-of-tick prune only
                // removes sessions that vanished entirely.)
                for (const suffix of ["maintenance", "transcode"]) {
                  const key = `${sessionKey}:${suffix}`;
                  if (!matches.some((m) => m.key === key)) pendingTerminations.delete(key);
                }
                if (matches.length === 0) continue;

                for (const match of matches) {
                  activeSessionKeys.add(match.key);
                  if (!pendingTerminations.has(match.key)) {
                    pendingTerminations.set(match.key, now);
                    logger.info(
                      "Enforcer",
                      `Session "${session.username}" on "${server.name}" (${formatSessionMediaTitle(session)}) pending termination by ${match.trigger} (delay: ${match.delay / 1000}s)`
                    );
                  }
                }

                // Of the features whose grace has run out, the shorter delay's
                // message wins (as when both match on the same tick).
                const due = matches
                  .filter((m) => now - pendingTerminations.get(m.key)! >= m.delay)
                  .sort((a, b) => a.delay - b.delay)[0];
                if (due) {
                  const termination = {
                    serverId: server.id,
                    serverName: server.name,
                    sessionId: session.sessionId,
                    trigger: due.trigger,
                    reason: due.message,
                    session,
                  };
                  try {
                    await client.terminateSession(session.sessionId, due.message);
                    tick.recordTerminated(server.id, session.sessionId);
                    logTermination(termination);
                    for (const m of matches) pendingTerminations.delete(m.key);
                  } catch (error) {
                    logger.error(TERMINATION_SOURCE, terminationFailureMessage(termination, String(error)), {
                      error: String(error),
                    });
                  }
                }
              }
            } catch (error) {
              logger.debug(
                "Enforcer",
                `Could not reach server "${server.name}"`,
                { error: String(error) }
              );
            }
          }));
        }

        // Prune maintenance/transcode entries for sessions that no longer
        // exist. Only touch "maint:" keys — blackout entries are pruned in
        // their own loop below.
        for (const key of pendingTerminations.keys()) {
          if (!key.startsWith("maint:")) continue;
          // "maint:<userId>:<serverId>:<sessionId>:<trigger>" — ids never contain ":".
          const [, userId, serverId] = key.split(":");

          // No longer enforced for this user, or the server was removed or
          // disabled: the entry can never be matched again, so drop it.
          if (!enforcedUserIds.has(userId) || !knownServerIds.has(serverId)) {
            pendingTerminations.delete(key);
            continue;
          }

          // Server exists but was unreachable this tick — say nothing about
          // its sessions rather than resetting their grace periods.
          if (!polledServerIds.has(serverId)) continue;

          if (!activeSessionKeys.has(key)) pendingTerminations.delete(key);
        }
      }

      // --- Blackout Schedule Processing ---
      const blackoutSchedules = await prisma.blackoutSchedule.findMany({
        where: { enabled: true },
        include: {
          user: {
            select: {
              mediaServers: { where: { enabled: true }, select: { id: true, type: true, name: true, url: true, accessToken: true, tlsSkipVerify: true } },
            },
          },
        },
      });

      const activeBlackoutKeys = new Set<string>();
      // Pending-termination keys for warn_then_terminate sessions observed this
      // tick, used to prune stale "blackout:" entries below.
      const activeBlackoutSessionKeys = new Set<string>();
      // Schedules currently inside their window, and the "<scheduleId>:<serverId>"
      // pairs we actually reached — same reasoning as polledServerIds above.
      const activeBlackoutScheduleIds = new Set<string>();
      const polledBlackoutServers = new Set<string>();

      for (const schedule of blackoutSchedules) {
        const blackoutKey = `${schedule.userId}-${schedule.id}`;
        activeBlackoutKeys.add(blackoutKey);

        try {
          const active = isBlackoutActive(schedule);

          if (active) {
            activeBlackoutScheduleIds.add(schedule.id);
            const blackoutMsg = schedule.message || "Stream terminated due to scheduled blackout period.";

            await Promise.allSettled(schedule.user.mediaServers.map(async (server) => {
              try {
                const client = tick.clientFor(server);
                const sessions = await tick.sessionsFor(server);
                polledBlackoutServers.add(`${schedule.id}:${server.id}`);

                const blackoutExcluded = schedule.excludedUsers ?? [];

                if (schedule.action === "terminate_immediate") {
                  for (const session of sessions) {
                    // No id: nothing to terminate (see the maintenance loop).
                    if (!session.sessionId) continue;
                    if (blackoutExcluded.includes(session.username)) continue;
                    const termination = {
                      serverId: server.id,
                      serverName: server.name,
                      sessionId: session.sessionId,
                      trigger: `blackout "${schedule.name}"`,
                      reason: blackoutMsg,
                      session,
                    };
                    try {
                      await client.terminateSession(session.sessionId, blackoutMsg);
                      tick.recordTerminated(server.id, session.sessionId);
                      logTermination(termination);
                    } catch (error) {
                      logger.error(TERMINATION_SOURCE, terminationFailureMessage(termination, String(error)), {
                        error: String(error),
                      });
                    }
                  }
                } else if (schedule.action === "warn_then_terminate") {
                  const blackoutDelayMs = (schedule.delay ?? 30) * 1000;
                  const blackoutNow = Date.now();

                  for (const session of sessions) {
                    // No id: it would share one pending key with every other
                    // id-less session, and there is nothing to terminate.
                    if (!session.sessionId) continue;
                    if (blackoutExcluded.includes(session.username)) continue;
                    const sessionKey = `blackout:${schedule.id}:${schedule.userId}:${server.id}:${session.sessionId}`;
                    activeBlackoutSessionKeys.add(sessionKey);

                    if (!pendingTerminations.has(sessionKey)) {
                      pendingTerminations.set(sessionKey, blackoutNow);
                      logger.info(
                        "Enforcer",
                        `Blackout "${schedule.name}": session "${session.username}" (${formatSessionMediaTitle(session)}) pending termination (delay: ${blackoutDelayMs / 1000}s)`
                      );
                      // Deliver the actual warning where the server can show one
                      // (Jellyfin/Emby). Without this, warn_then_terminate would
                      // never warn — the viewer's first and only signal would
                      // be the stream stopping. On Plex notifySession is
                      // undefined and the grace delay is the only "warning"
                      // possible.
                      if (client.notifySession) {
                        client
                          .notifySession(session.sessionId, blackoutMsg)
                          .catch((error) =>
                            logger.debug("Enforcer", `Blackout "${schedule.name}": could not send warning`, {
                              error: String(error),
                            })
                          );
                      }
                    }

                    const firstSeen = pendingTerminations.get(sessionKey)!;
                    if (blackoutNow - firstSeen >= blackoutDelayMs) {
                      const termination = {
                        serverId: server.id,
                        serverName: server.name,
                        sessionId: session.sessionId,
                        trigger: `blackout "${schedule.name}"`,
                        reason: blackoutMsg,
                        session,
                      };
                      try {
                        await client.terminateSession(session.sessionId, blackoutMsg);
                        tick.recordTerminated(server.id, session.sessionId);
                        logTermination(termination);
                        pendingTerminations.delete(sessionKey);
                      } catch (error) {
                        logger.error(TERMINATION_SOURCE, terminationFailureMessage(termination, String(error)), {
                          error: String(error),
                        });
                      }
                    }
                  }
                } else if (schedule.action === "block_new_only") {
                  const snapshotKey = blackoutSnapshotKey(blackoutKey, server.id);
                  if (!knownBlackoutSessions.has(snapshotKey)) {
                    // First time seeing this active blackout on this server —
                    // snapshot its current (session, item) identities. Only
                    // reached after a successful getSessions(), so an
                    // unreachable server never snapshots an empty set.
                    const currentSessionIds = new Set(sessions.map(blockNewIdentity));
                    knownBlackoutSessions.set(snapshotKey, currentSessionIds);
                    logger.info(
                      "Enforcer",
                      `Blackout "${schedule.name}": started block_new_only on "${server.name}", snapshotted ${currentSessionIds.size} existing sessions`
                    );
                  } else {
                    // Blackout already active — terminate any sessions not in the known set
                    const knownIds = knownBlackoutSessions.get(snapshotKey)!;
                    for (const session of sessions) {
                      if (!session.sessionId) continue;
                      if (blackoutExcluded.includes(session.username)) continue;
                      if (!knownIds.has(blockNewIdentity(session))) {
                        const termination = {
                          serverId: server.id,
                          serverName: server.name,
                          sessionId: session.sessionId,
                          trigger: `blackout "${schedule.name}"`,
                          reason: blackoutMsg,
                          session,
                        };
                        try {
                          await client.terminateSession(session.sessionId, blackoutMsg);
                          tick.recordTerminated(server.id, session.sessionId);
                          logTermination(termination);
                        } catch (error) {
                          logger.error(TERMINATION_SOURCE, terminationFailureMessage(termination, String(error)), {
                            error: String(error),
                          });
                        }
                      }
                    }
                  }
                }
              } catch (error) {
                logger.debug(
                  "Enforcer",
                  `Blackout "${schedule.name}": could not reach server`,
                  { error: String(error) }
                );
              }
            }));
          } else {
            // Blackout not active — drop every server's snapshot so the next
            // activation re-grandfathers whatever is playing then.
            clearBlackoutSnapshots(blackoutKey);
          }
        } catch (error) {
          logger.error(
            "Enforcer",
            `Error processing blackout schedule "${schedule.name}"`,
            { error: String(error) }
          );
        }
      }

      // Clean up snapshots for schedules (or servers) that no longer exist.
      // Keys are `${blackoutKey}:${serverId}`, so compare on the prefix.
      for (const key of knownBlackoutSessions.keys()) {
        const blackoutKey = key.slice(0, key.lastIndexOf(":"));
        if (!activeBlackoutKeys.has(blackoutKey)) {
          knownBlackoutSessions.delete(key);
        }
      }

      // Prune warn_then_terminate pending entries for sessions no longer seen
      // under an active blackout (ended session, inactive/deleted schedule).
      for (const key of pendingTerminations.keys()) {
        if (!key.startsWith("blackout:")) continue;
        // "blackout:<scheduleId>:<userId>:<serverId>:<sessionId>".
        const [, scheduleId, , serverId] = key.split(":");

        // Blackout window closed, or the schedule was disabled or deleted.
        if (!activeBlackoutScheduleIds.has(scheduleId)) {
          pendingTerminations.delete(key);
          continue;
        }

        // Server unreachable this tick — keep the entry so the warning period
        // doesn't restart when it comes back.
        if (!polledBlackoutServers.has(`${scheduleId}:${serverId}`)) continue;

        if (!activeBlackoutSessionKeys.has(key)) pendingTerminations.delete(key);
      }

    } catch (error) {
      logger.error("Enforcer", "Error in enforcer", { error: String(error) });
    }
}

let prerollInitialized = false;

export function initializePrerollEnforcer() {
  if (prerollInitialized) return;
  prerollInitialized = true;

  setInterval(processPrerollSchedules, 30000);

  logger.info("Enforcer", "Preroll enforcer initialized — polling every 30 seconds");
}

export function initializeMaintenanceEnforcer() {
  if (initialized) return;
  initialized = true;

  setInterval(() => void runEnforcerTick({ catchUp: false }), 30000);

  logger.info("Enforcer", "Maintenance enforcer initialized — polling every 30 seconds");
}

/** Reset module-level state between tests. */
export function _resetForTesting() {
  initialized = false;
  prerollInitialized = false;
  isRunning = false;
  tickRequested = false;
  prerollRunning = false;
  pendingTerminations.clear();
  knownBlackoutSessions.clear();
  lastPrerollPath.clear();
}
