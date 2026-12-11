import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { enqueueJob } from "@/lib/jobs/client";
import { MAIN_QUEUE, TASK_SYNC_SERVER, TASK_SYNC_WATCH_HISTORY, TASK_SYNC_INCREMENTAL } from "@/lib/jobs/constants";
import { runEnforcerTick } from "@/lib/maintenance/enforcer";
import type { MediaServerType } from "@/generated/prisma/client";
import { eventBus } from "@/lib/events/event-bus";
import { realtimeBus } from "./bus";
import { Debouncer } from "./debounce";
import { Throttle } from "./throttle";
import { ServerRealtimeConnection } from "./connection";
import { wsSocketFactory, type SocketFactory } from "./socket";
import type { RealtimeEvent, RealtimeServerConfig, RealtimeConnectionStatus, LibraryChangeDetail } from "./types";
import { isSelfWrite } from "./self-writes";

// A library scan emits a burst of change events; coalesce them into one sync
// after it goes quiet, but never wait longer than the max. The quiet window is
// short so an isolated add/remove shows up in the UI within a few seconds; a
// continuous scan (events closer than the quiet window) is still governed by the
// max cap, so shortening this doesn't increase load during a big scan.
const LIBRARY_SYNC_QUIET_MS = 5_000;
const LIBRARY_SYNC_MAX_MS = 5 * 60_000;
// Above this many accumulated changed/removed items, a full library listing is
// cheaper than fetching each item, so enqueue a full sync instead of incremental.
const INCREMENTAL_MAX_ITEMS = 100;
const WATCH_SYNC_QUIET_MS = 30_000;
const WATCH_SYNC_MAX_MS = 5 * 60_000;
// New sessions must be *seen* fast (so their termination delay starts promptly).
// A leading-edge throttle runs the enforcer immediately on the first change, then
// floors subsequent runs to once per interval — so a server that keeps pushing
// session frames (Plex progress notifications, or a not-yet-suppressed frame)
// can't drive the enforcer (which calls getSessions on every server) in a loop.
const ENFORCER_MIN_INTERVAL_MS = 2_000;
// Floor for the browser-facing `session-changed` bridge. Each bridged event
// costs every listening tab one `/api/tools/sessions` query, and that route
// fans out to every media server — so this is deliberately the same 2s floor
// the Tracearr import progress uses.
const SESSION_BRIDGE_THROTTLE_MS = 2_000;

/** Identity of a server's connection config — a change forces a reconnect. */
function connectionSignature(s: RealtimeServerConfig): string {
  return `${s.type}|${s.url}|${s.accessToken}|${s.tlsSkipVerify}`;
}

interface ManagedConnection {
  conn: ServerRealtimeConnection;
  signature: string;
  status: RealtimeConnectionStatus;
  config: RealtimeServerConfig;
  /**
   * Last connected/disconnected state forwarded to the browser, so a repeated
   * `server-status` (e.g. a reconnect attempt that fails again) does not emit
   * a duplicate app event. Undefined until the first bridge.
   */
  lastBridgedConnected?: boolean;
}

interface RealtimeStatusEntry {
  serverId: string;
  name: string;
  type: MediaServerType;
  status: RealtimeConnectionStatus;
}

/**
 * Owns one {@link ServerRealtimeConnection} per enabled media server and routes
 * their normalized events to debounced side effects (enforcer tick, incremental
 * sync, watch-history refresh) plus the in-process {@link realtimeBus}.
 *
 * Connections are keyed by `MediaServer.id`, so several servers of the same
 * type (multiple Plex / Jellyfin / Emby instances) each get an independent
 * connection. `reconcile()` diffs the DB's enabled-server set against the live
 * connections and opens/closes/recycles as needed; it also honors the
 * `AppSettings.realtimeSync` master switch.
 */
export class RealtimeManager {
  private readonly connections = new Map<string, ManagedConnection>();
  private readonly syncDebouncers = new Map<string, Debouncer>();
  private readonly watchDebouncers = new Map<string, Debouncer>();
  private readonly sessionBridges = new Map<string, Throttle>();
  // Accumulated changed/removed ratingKeys per server, applied on the sync
  // debounce fire. An event carrying no ids contributes nothing: "something
  // changed but we don't know what" is not actionable, and treating it as
  // "resync everything" would make a single library event cost a full server
  // sync. Reconciliation for anything the push channel never reports belongs
  // to the scheduled full sync.
  private readonly pendingChanges = new Map<string, { changed: Set<string>; removed: Set<string> }>();
  // Per-server count of library changes dropped as the echo of librariarr's
  // own collection writes, and the debouncer that logs it once per burst —
  // Plex emits one frame per tagged member, so a line per frame would be noise.
  private readonly suppressedSelfWrites = new Map<string, number>();
  private readonly selfWriteLogDebouncers = new Map<string, Debouncer>();
  private readonly enforcerThrottle: Throttle;
  private readonly socketFactory: SocketFactory;
  private reconciling = false;
  private reconcileRequested = false;

  constructor(socketFactory: SocketFactory = wsSocketFactory) {
    this.socketFactory = socketFactory;
    this.enforcerThrottle = new Throttle(() => {
      runEnforcerTick().catch((error) =>
        logger.debug("Realtime", "Enforcer tick failed", { error: String(error) }),
      );
    }, ENFORCER_MIN_INTERVAL_MS);
  }

  /**
   * Bring the live connection set in line with the DB. Idempotent. Concurrent
   * calls are coalesced: a request that arrives during an in-flight run isn't
   * dropped — it's marked pending and the loop runs one more pass with fresh DB
   * state, so a server/settings change mid-reconcile takes effect immediately
   * instead of waiting for the 60s safety pass.
   */
  async reconcile(): Promise<void> {
    this.reconcileRequested = true;
    if (this.reconciling) return;
    this.reconciling = true;
    try {
      while (this.reconcileRequested) {
        this.reconcileRequested = false;
        await this.runReconcile();
      }
    } finally {
      this.reconciling = false;
    }
  }

  private async runReconcile(): Promise<void> {
    // What the DB wants. A read that fails says nothing about it, so this pass
    // changes nothing: tearing down on an unreadable setting would stop every
    // connection and dispose every debouncer with its pending work —
    // including library changes just handed back after a refused enqueue — so
    // a database outage longer than one 60 s tick would lose them for good. Only an
    // explicit `realtimeSync: false`, or a server the list no longer holds
    // enabled, tears anything down. The next pass reads again.
    let servers: RealtimeServerConfig[];
    try {
      servers = (await this.isRealtimeEnabled()) ? await this.loadServers() : [];
    } catch (error) {
      logger.warn(
        "Realtime",
        `Could not read the realtime setting or the server list — keeping ${this.connections.size} ` +
          `connection(s) and their pending work as they are; the next reconcile tries again`,
        { error: String(error) },
      );
      return;
    }

    try {
      const wanted = new Map(servers.map((s) => [s.id, s]));

      // Drop connections that are gone, disabled, or whose config changed.
      for (const [id, managed] of this.connections) {
        const want = wanted.get(id);
        if (!want || connectionSignature(want) !== managed.signature) {
          // Only its connection changed: the library changes it already
          // reported, and a watch refresh already armed, are still owed —
          // apply them now rather than cancel them with their debouncers.
          // They are dropped only for a server that is removed or disabled.
          if (want) this.flushPendingWork(id);
          managed.conn.stop();
          this.connections.delete(id);
          this.disposeDebouncers(id);
        } else {
          // Kept connection: refresh non-identity fields (e.g. a rename that
          // didn't change the signature) so the status API reflects the current
          // name without needlessly tearing down the socket.
          managed.config = want;
        }
      }

      // Open connections for newly-wanted servers.
      for (const server of servers) {
        if (this.connections.has(server.id)) continue;
        const conn = new ServerRealtimeConnection(
          server,
          {
            onEvent: (event) => this.handleEvent(event),
            onStatus: (serverId, status) => {
              const managed = this.connections.get(serverId);
              if (managed) managed.status = status;
            },
          },
          this.socketFactory,
        );
        this.connections.set(server.id, {
          conn,
          signature: connectionSignature(server),
          status: "connecting",
          config: server,
        });
        conn.start();
      }
    } catch (error) {
      logger.error("Realtime", "Reconcile failed", { error: String(error) });
    }
  }

  /** Current per-server connection status (for the status API / UI indicator). */
  getStatuses(): RealtimeStatusEntry[] {
    return [...this.connections.values()].map((m) => ({
      serverId: m.config.id,
      name: m.config.name,
      type: m.config.type,
      status: m.status,
    }));
  }

  /** Tear down every connection and pending side effect (shutdown / tests). */
  stopAll(): void {
    for (const [id, managed] of this.connections) {
      managed.conn.stop();
      this.disposeDebouncers(id);
    }
    this.connections.clear();
    this.enforcerThrottle.cancel();
  }

  private handleEvent(event: RealtimeEvent): void {
    realtimeBus.emit(event);

    switch (event.kind) {
      case "session-changed":
        // Run the maintenance/blackout/transcode enforcer so a new stream is
        // seen (and its termination clock started) promptly instead of after
        // ~30s. Leading-edge throttle: immediate on a real change, floored so a
        // server that keeps pushing session frames can't drive it in a loop.
        this.enforcerThrottle.trigger();
        // Tell the browser too, so the sidebar's stream badge updates on a push.
        // Its session poll (round-trips to every media server) is a 5-minute
        // fallback that runs only while the event stream is not delivering.
        this.getSessionBridge(event.serverId).trigger();
        break;
      case "library-changed":
        // Only an event that actually named items may (re)arm the debouncer. An
        // id-less one contributes nothing, so letting it call trigger() would
        // reset the 5s quiet window and hold real accumulated ids hostage until
        // the 5-minute ceiling — a Jellyfin scan emitting periodic empty
        // LibraryChanged frames could delay an add by minutes.
        if (this.accumulateLibraryChange(event)) {
          this.getSyncDebouncer(event.serverId).trigger();
        }
        break;
      case "watch-changed":
        this.getWatchDebouncer(event.serverId).trigger();
        break;
      case "server-status":
        this.bridgeServerStatus(event);
        break;
    }
  }

  /**
   * Forward a media-server connection state change to the browser.
   *
   * `realtimeBus` is server-side only, so without this the UI could learn a
   * server had dropped only by watching the sidebar's session poll fail — a
   * 5-minute fallback poll (`useFallbackPoll`, only while the event stream is
   * not delivering) that round-trips to every server to find out something
   * this layer already knew instantly.
   *
   * Only emitted on an actual transition. `server-status` can repeat the same
   * state (a reconnect attempt that fails again), and a browser event per
   * attempt would be noise on a server that is simply down.
   */
  private bridgeServerStatus(event: RealtimeEvent): void {
    const managed = this.connections.get(event.serverId);
    if (!managed) return;

    // Only terminal states reach the browser. "connecting" is emitted on the
    // way into every connect AND every reconnect attempt, so bridging it would
    // flash the shell's "server unreachable" banner each time the socket
    // retried — including once on normal startup, before it had ever failed.
    if (event.status !== "connected" && event.status !== "disconnected") return;

    const connected = event.status === "connected";
    if (managed.lastBridgedConnected === connected) return;
    managed.lastBridgedConnected = connected;

    eventBus.emit({
      type: "server-status",
      userId: managed.config.userId,
      meta: {
        serverId: event.serverId,
        serverName: managed.config.name,
        connected,
      },
    });
  }

  /** @returns true when the event contributed at least one id. */
  private accumulateLibraryChange(event: RealtimeEvent): boolean {
    const detail = event.detail as LibraryChangeDetail | undefined;
    const removed = detail?.removedIds ?? [];
    // Drop the echo of librariarr's own writes. Plex reports a collection write
    // back as a metadata change on the collection AND on every member it
    // tagged, so a detection run that syncs a 150-item collection arrives
    // here as 150 changed movies — and past the incremental limit that would
    // be a whole-server sync caused by nothing but the app's own bookkeeping.
    // A deletion is never dropped, marked or not: nothing librariarr writes
    // deletes media, and a row left alive for media that is gone is the worse
    // failure. `removedIds` (Jellyfin's `ItemsRemoved`) are kept for the same
    // reason.
    const deleted = new Set(detail?.deletedIds ?? []);
    const changed: string[] = [];
    let ownEchoes = 0;
    for (const id of detail?.changedIds ?? []) {
      if (!deleted.has(id) && isSelfWrite(event.serverId, id)) {
        ownEchoes++;
        continue;
      }
      changed.push(id);
    }
    if (ownEchoes > 0) this.noteSuppressedSelfWrites(event.serverId, ownEchoes);
    // An id-less event (a Jellyfin `LibraryChanged` whose arrays are all empty)
    // contributes nothing rather than escalating the window to a full sync.
    if (changed.length === 0 && removed.length === 0) return false;

    this.addPendingChanges(event.serverId, changed, removed);
    return true;
  }

  private addPendingChanges(serverId: string, changed: Iterable<string>, removed: Iterable<string>): void {
    let pending = this.pendingChanges.get(serverId);
    if (!pending) {
      pending = { changed: new Set(), removed: new Set() };
      this.pendingChanges.set(serverId, pending);
    }
    for (const id of changed) pending.changed.add(id);
    for (const id of removed) pending.removed.add(id);
  }

  /**
   * Hand a library sync the queue did not take back to the debouncer.
   *
   * `enqueueJob` never throws: a queue or database error comes back as
   * `false` so the caller can retry, and dropping the batch there would lose
   * every add and delete it named. The ids go back into the accumulator, merged
   * with any that arrived meanwhile, and the debouncer is re-armed, so the
   * retry waits a quiet window rather than looping hot. A server removed or
   * disabled meanwhile is no longer managed and has nothing left to sync.
   */
  private requeueLibraryChanges(serverId: string, changedIds: string[], removedIds: string[]): void {
    if (!this.connections.has(serverId)) return;
    this.addPendingChanges(serverId, changedIds, removedIds);
    this.getSyncDebouncer(serverId).trigger();
  }

  /**
   * Count a dropped self-write echo and arm the once-per-burst summary log.
   *
   * Deliberately NOT the sync debouncer: an echo contributes nothing, so
   * letting it re-arm that quiet window would hold real accumulated ids
   * hostage for as long as a collection sync keeps writing.
   */
  private noteSuppressedSelfWrites(serverId: string, count: number): void {
    this.suppressedSelfWrites.set(serverId, (this.suppressedSelfWrites.get(serverId) ?? 0) + count);
    let debouncer = this.selfWriteLogDebouncers.get(serverId);
    if (!debouncer) {
      debouncer = new Debouncer(
        () => {
          const total = this.suppressedSelfWrites.get(serverId) ?? 0;
          this.suppressedSelfWrites.delete(serverId);
          if (total === 0) return;
          logger.info(
            "Realtime",
            `Ignored ${total} library change(s) on server ${this.serverLabel(serverId)} that echo ` +
              `librariarr's own Plex collection writes — not a media change, nothing to sync`,
          );
        },
        { quietMs: LIBRARY_SYNC_QUIET_MS, maxWaitMs: LIBRARY_SYNC_MAX_MS },
      );
      this.selfWriteLogDebouncers.set(serverId, debouncer);
    }
    debouncer.trigger();
  }

  /** `"Name"` while the server is connected, else the bare id — for log lines. */
  private serverLabel(serverId: string): string {
    const name = this.connections.get(serverId)?.config.name;
    return name ? `"${name}"` : serverId;
  }

  private getSyncDebouncer(serverId: string): Debouncer {
    let debouncer = this.syncDebouncers.get(serverId);
    if (!debouncer) {
      debouncer = new Debouncer(() => this.flushLibraryChanges(serverId), {
        quietMs: LIBRARY_SYNC_QUIET_MS,
        maxWaitMs: LIBRARY_SYNC_MAX_MS,
      });
      this.syncDebouncers.set(serverId, debouncer);
    }
    return debouncer;
  }

  private flushLibraryChanges(serverId: string): void {
    // Snapshot + clear synchronously so events arriving during the async enqueue
    // start a fresh accumulator (no lost ids). A batch the queue does not take
    // is merged back into it (`requeueLibraryChanges`).
    const pending = this.pendingChanges.get(serverId);
    this.pendingChanges.delete(serverId);

    const changedIds = pending ? [...pending.changed] : [];
    const removedIds = pending ? [...pending.removed] : [];
    const total = changedIds.length + removedIds.length;

    const label = this.serverLabel(serverId);

    if (total === 0) {
      // Nothing actionable accumulated. `accumulateLibraryChange` drops id-less
      // events, so this is either a debounce fire that raced an empty window or
      // a server that reported a change without naming anything. Either way a
      // full sync would be a guess; the scheduled sync reconciles.
      logger.debug("Realtime", `Library change for server ${label} named no items — nothing to sync`);
      return;
    }

    if (total > INCREMENTAL_MAX_ITEMS) {
      // Genuinely bulk — listing the libraries beats fetching each item.
      // Same jobKey as the scheduler so it dedupes. The trigger travels with
      // the job so the sync itself logs WHY it ran: an off-schedule full sync
      // with no stated cause is indistinguishable from a bug.
      const trigger =
        `realtime library change: ${total} changed item(s) exceeds the ` +
        `${INCREMENTAL_MAX_ITEMS}-item incremental limit`;
      void enqueueJob(
        TASK_SYNC_SERVER,
        { serverId, trigger },
        { jobKey: `sync:${serverId}`, queueName: MAIN_QUEUE, maxAttempts: 3 },
      ).then((ok) => {
        if (ok) logger.info("Realtime", `Enqueued full sync for server ${label} (${trigger})`);
        else this.requeueLibraryChanges(serverId, changedIds, removedIds);
      });
      return;
    }

    // Incremental — apply just the changed/removed items. No jobKey: each fire
    // carries a distinct id set (the accumulator already coalesced the burst),
    // and the incremental task skips itself if a full sync is already queued.
    void enqueueJob(
      TASK_SYNC_INCREMENTAL,
      { serverId, changedIds, removedIds },
      { queueName: MAIN_QUEUE, maxAttempts: 3 },
    ).then((ok) => {
      if (ok) {
        logger.info(
          "Realtime",
          `Enqueued incremental sync for server ${label} (${changedIds.length} changed, ${removedIds.length} removed)`,
        );
      } else {
        this.requeueLibraryChanges(serverId, changedIds, removedIds);
      }
    });
  }

  /**
   * Per-server throttle for the browser-facing `session-changed` bridge.
   *
   * The connection layer already collapses the Jellyfin/Emby `Sessions`
   * firehose (a frame every ~1.5s) to real changes only, but a busy server can
   * still produce a burst — someone scrubbing a timeline changes session state
   * continuously. Each event costs every listening tab one `/api/tools/sessions`
   * query, which fans out to every media server, so this is floored at the same
   * 2s the Tracearr import progress uses.
   */
  private getSessionBridge(serverId: string): Throttle {
    let throttle = this.sessionBridges.get(serverId);
    if (!throttle) {
      throttle = new Throttle(() => {
        const managed = this.connections.get(serverId);
        if (!managed) return;
        // Carries no session data: the receiver refetches the route that owns
        // it, so there is only ever one place the count is computed.
        eventBus.emit({
          type: "session-changed",
          userId: managed.config.userId,
          meta: { serverId },
        });
      }, SESSION_BRIDGE_THROTTLE_MS);
      this.sessionBridges.set(serverId, throttle);
    }
    return throttle;
  }

  private getWatchDebouncer(serverId: string): Debouncer {
    let debouncer = this.watchDebouncers.get(serverId);
    if (!debouncer) {
      debouncer = new Debouncer(
        () => {
          void enqueueJob(
            TASK_SYNC_WATCH_HISTORY,
            // One finished playback: append the new plays, never re-import
            // the server's whole history (see `SyncWatchHistoryPayload`).
            { serverId, incremental: true },
            { jobKey: `watch-history:${serverId}`, queueName: MAIN_QUEUE, maxAttempts: 3 },
          ).then((ok) => {
            if (ok) {
              logger.info(
                "Realtime",
                `Enqueued watch-history refresh for server ${this.serverLabel(serverId)} (watch state changed)`,
              );
            } else if (this.connections.has(serverId)) {
              // Not queued (a queue or database error): re-arm, so the refresh
              // is retried after a quiet window instead of lost. Not for a
              // server removed or disabled meanwhile.
              this.getWatchDebouncer(serverId).trigger();
            }
          });
        },
        { quietMs: WATCH_SYNC_QUIET_MS, maxWaitMs: WATCH_SYNC_MAX_MS },
      );
      this.watchDebouncers.set(serverId, debouncer);
    }
    return debouncer;
  }

  /** Fire the server's armed library sync and watch refresh now. */
  private flushPendingWork(serverId: string): void {
    this.syncDebouncers.get(serverId)?.flush();
    this.watchDebouncers.get(serverId)?.flush();
  }

  private disposeDebouncers(serverId: string): void {
    this.syncDebouncers.get(serverId)?.cancel();
    this.syncDebouncers.delete(serverId);
    this.watchDebouncers.get(serverId)?.cancel();
    this.watchDebouncers.delete(serverId);
    this.sessionBridges.get(serverId)?.cancel();
    this.sessionBridges.delete(serverId);
    this.pendingChanges.delete(serverId);
    this.selfWriteLogDebouncers.get(serverId)?.cancel();
    this.selfWriteLogDebouncers.delete(serverId);
    this.suppressedSelfWrites.delete(serverId);
  }

  /** Throws when the setting cannot be read — never "disabled" (see `runReconcile`). */
  private async isRealtimeEnabled(): Promise<boolean> {
    const settings = await prisma.appSettings.findFirst({ select: { realtimeSync: true } });
    // Default on when no settings row exists yet (pre-setup: no servers anyway).
    return settings?.realtimeSync ?? true;
  }

  private async loadServers(): Promise<RealtimeServerConfig[]> {
    return prisma.mediaServer.findMany({
      where: { enabled: true },
      select: {
        id: true,
        name: true,
        type: true,
        url: true,
        accessToken: true,
        tlsSkipVerify: true,
        userId: true,
      },
    });
  }
}
