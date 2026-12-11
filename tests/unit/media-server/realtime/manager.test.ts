import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const h = vi.hoisted(() => ({
  appSettings: { findFirst: vi.fn() },
  mediaServer: { findMany: vi.fn() },
  enqueueJob: vi.fn(),
  runEnforcerTick: vi.fn(),
  appEmit: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: { appSettings: h.appSettings, mediaServer: h.mediaServer } }));
vi.mock("@/lib/jobs/client", () => ({ enqueueJob: h.enqueueJob }));
vi.mock("@/lib/maintenance/enforcer", () => ({ runEnforcerTick: h.runEnforcerTick }));
vi.mock("@/lib/events/event-bus", () => ({ eventBus: { emit: h.appEmit } }));
vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { logger } from "@/lib/logger";
import { RealtimeManager } from "@/lib/media-server/realtime/manager";
import {
  markSelfWrites,
  SELF_WRITE_TTL_MS,
  _resetSelfWritesForTesting,
} from "@/lib/media-server/realtime/self-writes";
import { MAIN_QUEUE, TASK_SYNC_SERVER, TASK_SYNC_WATCH_HISTORY, TASK_SYNC_INCREMENTAL } from "@/lib/jobs/constants";
import type { RealtimeSocket, SocketFactory } from "@/lib/media-server/realtime/socket";
import type { RealtimeEvent, RealtimeServerConfig } from "@/lib/media-server/realtime/types";

class FakeSocket implements RealtimeSocket {
  sent: string[] = [];
  pings = 0;
  closed = false;
  private openCb: (() => void) | null = null;
  private msgCb: ((d: string) => void) | null = null;
  private closeCb: ((c: number, r: string) => void) | null = null;
  send(d: string) {
    this.sent.push(d);
  }
  close() {
    this.closed = true;
  }
  ping() {
    this.pings++;
  }
  onOpen(cb: () => void) {
    this.openCb = cb;
  }
  onMessage(cb: (d: string) => void) {
    this.msgCb = cb;
  }
  onClose(cb: (c: number, r: string) => void) {
    this.closeCb = cb;
  }
  onError() {}
  fireOpen() {
    this.openCb?.();
  }
  fireMessage(obj: unknown) {
    this.msgCb?.(typeof obj === "string" ? obj : JSON.stringify(obj));
  }
  fireClose(code = 1006) {
    this.closeCb?.(code, "gone");
  }
}

function makeFactory() {
  const sockets: FakeSocket[] = [];
  const factory: SocketFactory = () => {
    const s = new FakeSocket();
    sockets.push(s);
    return s;
  };
  return { factory, sockets };
}

type ServerRow = RealtimeServerConfig;

const jfServer: ServerRow = { id: "j1", name: "JF", type: "JELLYFIN", url: "http://jf", accessToken: "t", tlsSkipVerify: false, userId: "user-1" };
const plexServer: ServerRow = { id: "p1", name: "Plex", type: "PLEX", url: "http://plex", accessToken: "t", tlsSkipVerify: false, userId: "user-1" };

// Every manager a test builds, so its connections and timers are torn down
// before the fake clock goes away.
const managers: RealtimeManager[] = [];

async function setup(servers: ServerRow[], enabled = true) {
  h.appSettings.findFirst.mockResolvedValue({ realtimeSync: enabled });
  h.mediaServer.findMany.mockResolvedValue(servers);
  const { factory, sockets } = makeFactory();
  const mgr = new RealtimeManager(factory);
  managers.push(mgr);
  await mgr.reconcile();
  return { mgr, sockets };
}

describe("RealtimeManager", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    _resetSelfWritesForTesting();
    h.enqueueJob.mockResolvedValue(true);
    h.runEnforcerTick.mockResolvedValue(undefined);
  });
  afterEach(() => {
    for (const mgr of managers.splice(0)) mgr.stopAll();
    vi.useRealTimers();
  });

  it("opens one connection per enabled server, including multiple of the same type", async () => {
    const { mgr, sockets } = await setup([
      { id: "p1", name: "Plex A", type: "PLEX", url: "http://a", accessToken: "t", tlsSkipVerify: false, userId: "user-1" },
      { id: "p2", name: "Plex B", type: "PLEX", url: "http://b", accessToken: "t", tlsSkipVerify: false, userId: "user-1" },
      { id: "j1", name: "JF", type: "JELLYFIN", url: "http://j", accessToken: "t", tlsSkipVerify: false, userId: "user-1" },
    ]);
    expect(sockets).toHaveLength(3);
    expect(mgr.getStatuses().map((s) => s.serverId).sort()).toEqual(["j1", "p1", "p2"]);
  });

  it("does not reopen existing connections on a repeat reconcile", async () => {
    const { mgr, sockets } = await setup([jfServer]);
    await mgr.reconcile();
    expect(sockets).toHaveLength(1);
  });

  it("closes a connection when its server is removed", async () => {
    const { mgr, sockets } = await setup([jfServer, plexServer]);
    expect(sockets).toHaveLength(2);
    h.mediaServer.findMany.mockResolvedValue([jfServer]);
    await mgr.reconcile();
    expect(sockets[1].closed).toBe(true); // plex socket
    expect(mgr.getStatuses().map((s) => s.serverId)).toEqual(["j1"]);
  });

  it("refreshes the reported server name on a rename without reconnecting", async () => {
    const { mgr, sockets } = await setup([jfServer]);
    expect(mgr.getStatuses()[0].name).toBe("JF");
    // Only the name changed → signature unchanged → connection kept, name refreshed.
    h.mediaServer.findMany.mockResolvedValue([{ ...jfServer, name: "Renamed JF" }]);
    await mgr.reconcile();
    expect(sockets).toHaveLength(1);
    expect(mgr.getStatuses()[0].name).toBe("Renamed JF");
  });

  it("recycles a connection when the server config changes (new token)", async () => {
    const { mgr, sockets } = await setup([jfServer]);
    h.mediaServer.findMany.mockResolvedValue([{ ...jfServer, accessToken: "new-token" }]);
    await mgr.reconcile();
    expect(sockets[0].closed).toBe(true);
    expect(sockets).toHaveLength(2);
  });

  it("applies queued library changes and an armed watch refresh when only the connection changes", async () => {
    const { mgr, sockets } = await setup([jfServer]);
    sockets[0].fireMessage({ MessageType: "LibraryChanged", Data: { ItemsAdded: ["a"], ItemsRemoved: ["r"] } });
    sockets[0].fireMessage({ MessageType: "UserDataChanged" });
    expect(h.enqueueJob).not.toHaveBeenCalled();

    // A new token recycles the socket inside both debounce windows. Disposing
    // the debouncers used to throw the add, the delete and the refresh away.
    h.mediaServer.findMany.mockResolvedValue([{ ...jfServer, accessToken: "new-token" }]);
    await mgr.reconcile();

    expect(h.enqueueJob.mock.calls.map((c) => [c[0], c[1]])).toEqual([
      [TASK_SYNC_INCREMENTAL, { serverId: "j1", changedIds: ["a"], removedIds: ["r"] }],
      [TASK_SYNC_WATCH_HISTORY, { serverId: "j1", incremental: true }],
    ]);
    // Applied once, not again when the old windows would have closed.
    vi.advanceTimersByTime(10 * 60_000);
    expect(h.enqueueJob).toHaveBeenCalledTimes(2);
    expect(sockets).toHaveLength(2);
  });

  it("drops queued changes for a server that is removed or disabled", async () => {
    const jf2: ServerRow = { ...jfServer, id: "j2", name: "JF2", url: "http://jf2" };
    const { mgr, sockets } = await setup([jfServer, jf2]);
    for (const socket of sockets) socket.fireMessage({ MessageType: "UserDataChanged" });
    sockets[0].fireMessage({ MessageType: "LibraryChanged", Data: { ItemsAdded: ["a"] } });

    h.mediaServer.findMany.mockResolvedValue([jf2]); // j1 removed or disabled
    await mgr.reconcile();
    vi.advanceTimersByTime(10 * 60_000);
    // Only the server still wanted keeps its refresh.
    expect(h.enqueueJob.mock.calls.map((c) => c[1])).toEqual([{ serverId: "j2", incremental: true }]);
  });

  it("closes all connections when realtime is disabled", async () => {
    const { mgr, sockets } = await setup([jfServer, plexServer]);
    h.appSettings.findFirst.mockResolvedValue({ realtimeSync: false });
    await mgr.reconcile();
    expect(mgr.getStatuses()).toHaveLength(0);
    expect(sockets.every((s) => s.closed)).toBe(true);
  });

  it("runs the enforcer immediately on a session change (leading edge)", async () => {
    const { sockets } = await setup([jfServer]);
    sockets[0].fireOpen(); // emits an initial session-changed refresh
    expect(h.runEnforcerTick).toHaveBeenCalledOnce();
  });

  it("floors repeated session changes to one enforcer run per interval", async () => {
    const { sockets } = await setup([jfServer]);
    sockets[0].fireOpen(); // leading-edge run
    expect(h.runEnforcerTick).toHaveBeenCalledTimes(1);
    // Rapid follow-ups within the throttle interval are coalesced.
    sockets[0].fireMessage({ MessageType: "PlaybackProgress" });
    sockets[0].fireMessage({ MessageType: "PlaybackProgress" });
    expect(h.runEnforcerTick).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2000);
    expect(h.runEnforcerTick).toHaveBeenCalledTimes(2); // single trailing run
  });

  it("enqueues a debounced incremental sync with the changed/removed ids", async () => {
    const { sockets } = await setup([jfServer]);
    sockets[0].fireMessage({
      MessageType: "LibraryChanged",
      Data: { ItemsAdded: ["x"], ItemsUpdated: ["y"], ItemsRemoved: ["z"] },
    });
    expect(h.enqueueJob).not.toHaveBeenCalled();
    vi.advanceTimersByTime(30_000);
    expect(h.enqueueJob).toHaveBeenCalledWith(
      TASK_SYNC_INCREMENTAL,
      { serverId: "j1", changedIds: ["x", "y"], removedIds: ["z"] },
      expect.objectContaining({ queueName: MAIN_QUEUE }),
    );
  });

  it("enqueues nothing when a change carries no item ids", async () => {
    const { sockets } = await setup([jfServer]);
    // Empty LibraryChanged (no specific items). "Something changed but we don't
    // know what" is not actionable — treating it as a full reconcile is what
    // made a single library event cost a whole-server sync. The scheduled sync
    // remains the reconciliation backstop.
    sockets[0].fireMessage({ MessageType: "LibraryChanged", Data: {} });
    vi.advanceTimersByTime(30_000);
    expect(h.enqueueJob).not.toHaveBeenCalled();
  });

  it("does not let an id-less change discard ids accumulated in the same window", async () => {
    const { sockets } = await setup([jfServer]);
    sockets[0].fireMessage({ MessageType: "LibraryChanged", Data: { ItemsAdded: ["x"] } });
    // An id-less event landing in the same debounce window used to latch
    // `forceFull` and throw away every ratingKey collected beside it.
    sockets[0].fireMessage({ MessageType: "LibraryChanged", Data: {} });
    vi.advanceTimersByTime(30_000);
    expect(h.enqueueJob).toHaveBeenCalledWith(
      TASK_SYNC_INCREMENTAL,
      { serverId: "j1", changedIds: ["x"], removedIds: [] },
      expect.objectContaining({ queueName: MAIN_QUEUE }),
    );
    expect(h.enqueueJob.mock.calls.some((c) => c[0] === TASK_SYNC_SERVER)).toBe(false);
  });

  it("an id-less event does not reset the quiet window of accumulated ids", async () => {
    const { sockets } = await setup([jfServer]);
    // A Jellyfin scan can emit LibraryChanged frames whose Items* arrays are all
    // empty (e.g. only FoldersAddedTo). Those contribute nothing, so if they
    // re-armed the 5s debounce the real id beside them would be held until the
    // 5-minute ceiling instead of syncing "within a few seconds".
    sockets[0].fireMessage({ MessageType: "LibraryChanged", Data: { ItemsAdded: ["a"] } });
    vi.advanceTimersByTime(2_000);             // t=2s
    sockets[0].fireMessage({ MessageType: "LibraryChanged", Data: {} });
    vi.advanceTimersByTime(2_000);             // t=4s
    sockets[0].fireMessage({ MessageType: "LibraryChanged", Data: {} });
    expect(h.enqueueJob).not.toHaveBeenCalled();

    // t=5.5s — past the window measured from the FIRST (id-carrying) event.
    // If an id-less event re-armed the debouncer this would still be pending.
    vi.advanceTimersByTime(1_500);
    expect(h.enqueueJob).toHaveBeenCalledWith(
      TASK_SYNC_INCREMENTAL,
      { serverId: "j1", changedIds: ["a"], removedIds: [] },
      expect.objectContaining({ queueName: MAIN_QUEUE }),
    );
  });

  it("falls back to a full sync when the change set exceeds the threshold", async () => {
    const { sockets } = await setup([jfServer]);
    const many = Array.from({ length: 150 }, (_, i) => `m${i}`);
    sockets[0].fireMessage({ MessageType: "LibraryChanged", Data: { ItemsAdded: many } });
    vi.advanceTimersByTime(30_000);
    // The payload names the trigger, so the full sync it starts logs WHY it ran.
    expect(h.enqueueJob).toHaveBeenCalledExactlyOnceWith(
      TASK_SYNC_SERVER,
      { serverId: "j1", trigger: "realtime library change: 150 changed item(s) exceeds the 100-item incremental limit" },
      // The scheduler's jobKey, so a realtime full sync dedupes with a queued one.
      { jobKey: "sync:j1", queueName: MAIN_QUEUE, maxAttempts: 3 },
    );
    expect(h.enqueueJob.mock.calls.some((c) => c[0] === TASK_SYNC_INCREMENTAL)).toBe(false);
  });

  it("enqueues a debounced watch-history refresh on a watch change", async () => {
    const { sockets } = await setup([jfServer]);
    sockets[0].fireMessage({ MessageType: "UserDataChanged" });
    vi.advanceTimersByTime(30_000);
    expect(h.enqueueJob).toHaveBeenCalledWith(
      TASK_SYNC_WATCH_HISTORY,
      // One finished playback appends the new plays; it must never be the
      // full re-import the by-type sync's deferred refresh runs.
      { serverId: "j1", incremental: true },
      expect.objectContaining({ jobKey: "watch-history:j1", queueName: MAIN_QUEUE }),
    );
  });

  it("coalesces a burst of library changes into a single incremental sync with all ids", async () => {
    const { sockets } = await setup([jfServer]);
    for (let i = 0; i < 10; i++) {
      sockets[0].fireMessage({ MessageType: "LibraryChanged", Data: { ItemsAdded: [`x${i}`] } });
      vi.advanceTimersByTime(1000);
    }
    vi.advanceTimersByTime(30_000);
    const syncCalls = h.enqueueJob.mock.calls.filter((c) => c[0] === TASK_SYNC_INCREMENTAL);
    expect(syncCalls).toHaveLength(1);
    expect(syncCalls[0][1]).toEqual({
      serverId: "j1",
      changedIds: Array.from({ length: 10 }, (_, i) => `x${i}`),
      removedIds: [],
    });
  });

  it("stopAll closes every connection", async () => {
    const { mgr, sockets } = await setup([jfServer, plexServer]);
    mgr.stopAll();
    expect(sockets.every((s) => s.closed)).toBe(true);
    expect(mgr.getStatuses()).toHaveLength(0);
  });
  // realtimeBus -> app eventBus bridge
  // realtimeBus is server-side only; these are the only events that reach the
  // browser, and they are what let the sidebar and shell stop polling.

  it("bridges session-changed to the app bus so the browser can drop its 30s poll", async () => {
    const { sockets } = await setup([jfServer]);
    sockets[0].fireOpen();

    const sessionEvents = h.appEmit.mock.calls
      .map((c) => c[0])
      .filter((e) => e.type === "session-changed");
    expect(sessionEvents).toHaveLength(1);
    expect(sessionEvents[0]).toEqual({
      type: "session-changed",
      userId: "user-1",
      meta: { serverId: "j1" },
    });
  });

  it("carries no session data on the bridged event, even when the frame had some", async () => {
    const { sockets } = await setup([plexServer]);
    sockets[0].fireOpen();
    vi.advanceTimersByTime(2000); // past the bridge's floor, so the next change bridges at once
    h.appEmit.mockClear();

    sockets[0].fireMessage({
      NotificationContainer: {
        type: "playing",
        PlaySessionStateNotification: [
          { sessionKey: "7", ratingKey: "12345", key: "/library/metadata/12345", viewOffset: 61000, state: "paused" },
        ],
      },
    });

    const sessionEvents = h.appEmit.mock.calls.map((c) => c[0]).filter((e) => e.type === "session-changed");
    expect(sessionEvents).toEqual([{ type: "session-changed", userId: "user-1", meta: { serverId: "p1" } }]);
  });

  it("throttles bridged session changes, so a busy server cannot flood open tabs", async () => {
    // Each bridged event costs every listening tab one /api/tools/sessions
    // query, and that route fans out to every media server.
    const { sockets } = await setup([jfServer]);
    sockets[0].fireOpen();
    sockets[0].fireMessage({ MessageType: "PlaybackProgress" });
    sockets[0].fireMessage({ MessageType: "PlaybackProgress" });

    const count = () =>
      h.appEmit.mock.calls.map((c) => c[0]).filter((e) => e.type === "session-changed").length;
    expect(count()).toBe(1);

    vi.advanceTimersByTime(2000);
    expect(count()).toBe(2); // single trailing fire
  });

  it("bridges a server-status transition to the app bus", async () => {
    const { sockets } = await setup([jfServer]);
    sockets[0].fireOpen();

    const statusEvents = h.appEmit.mock.calls
      .map((c) => c[0])
      .filter((e) => e.type === "server-status");
    // "connecting" (emitted on the way in) is never bridged — only the
    // terminal state is.
    expect(statusEvents).toEqual([
      { type: "server-status", userId: "user-1", meta: { serverId: "j1", serverName: "JF", connected: true } },
    ]);
  });

  it("does not re-emit server-status for a repeated identical state", async () => {
    // A server that is simply down produces a status event per failed reconnect
    // attempt; the browser must not get one event per attempt.
    const { sockets } = await setup([jfServer]);
    sockets[0].fireOpen(); // connected
    sockets[0].fireClose(); // disconnected
    // Two failed reconnect attempts (1s, then 2s backoff), each going
    // connecting → disconnected on the connection.
    vi.advanceTimersByTime(1_000);
    sockets[1].fireClose();
    vi.advanceTimersByTime(2_000);
    sockets[2].fireClose();
    expect(sockets).toHaveLength(3);

    const bridged = h.appEmit.mock.calls
      .map((c) => c[0])
      .filter((e) => e.type === "server-status")
      .map((e) => e.meta.connected);
    expect(bridged).toEqual([true, false]);
  });

  // Self-write suppression
  // Plex reports librariarr's own collection writes back as timeline entries
  // for the collection and every member it tagged. Those must never become a
  // sync: a manual detection run that synced a 150-item collection used to
  // enqueue an off-schedule whole-server sync.

  const plexTimeline = (entries: Array<Record<string, unknown>>) => ({
    NotificationContainer: { type: "timeline", TimelineEntry: entries },
  });

  it("ignores library changes that echo librariarr's own collection writes", async () => {
    const { sockets } = await setup([plexServer]);
    markSelfWrites("p1", ["300000", "200001", "200002"]);
    sockets[0].fireMessage(plexTimeline([
      { sectionID: "1", itemID: "300000", type: 18, state: 5 },
      { sectionID: "1", itemID: "200001", type: 1, state: 5 },
      { sectionID: "1", itemID: "200002", type: 1, state: 5 },
      // A real change arriving in the same window is still applied.
      { sectionID: "1", itemID: "200003", type: 1, state: 5 },
    ]));
    vi.advanceTimersByTime(30_000);
    expect(h.enqueueJob).toHaveBeenCalledTimes(1);
    expect(h.enqueueJob).toHaveBeenCalledWith(
      TASK_SYNC_INCREMENTAL,
      { serverId: "p1", changedIds: ["200003"], removedIds: [] },
      expect.objectContaining({ queueName: MAIN_QUEUE }),
    );
  });

  it("a collection write larger than the incremental limit does not escalate to a full sync", async () => {
    // The user-visible bug: detection → collection sync → 150 tagged members →
    // "150 changed items exceeds 100" → whole-server sync, off schedule.
    const { sockets } = await setup([plexServer]);
    const members = Array.from({ length: 150 }, (_, i) => String(200_000 + i));
    markSelfWrites("p1", ["300000", ...members]);
    sockets[0].fireMessage(plexTimeline([
      { sectionID: "1", itemID: "300000", type: 18, state: 5 },
      ...members.map((id) => ({ sectionID: "1", itemID: id, type: 1, state: 5 })),
    ]));
    vi.advanceTimersByTime(30_000);
    expect(h.enqueueJob).not.toHaveBeenCalled();
  });

  it("logs one summary line for a burst of suppressed echoes, not one per frame", async () => {
    const { sockets } = await setup([plexServer]);
    markSelfWrites("p1", ["200001", "200002", "200003"]);
    // Plex sends one frame per tagged member.
    for (const id of ["200001", "200002", "200003"]) {
      sockets[0].fireMessage(plexTimeline([{ sectionID: "1", itemID: id, type: 1, state: 5 }]));
    }
    vi.advanceTimersByTime(30_000);
    const lines = vi
      .mocked(logger.info)
      .mock.calls.map((c) => String(c[1]))
      .filter((m) => m.includes("echo"));
    expect(lines).toEqual([
      'Ignored 3 library change(s) on server "Plex" that echo librariarr\'s own Plex collection writes — ' +
        "not a media change, nothing to sync",
    ]);
  });

  it("never suppresses a deletion, even for a marked item", async () => {
    // Nothing librariarr writes deletes media, and a row left alive for media
    // that is gone is the worse failure — so a deletion frame always goes through.
    const { sockets } = await setup([plexServer]);
    markSelfWrites("p1", ["200001"]);
    sockets[0].fireMessage(plexTimeline([
      { sectionID: "1", itemID: "200001", type: 1, state: 9, metadataState: "deleted" },
    ]));
    vi.advanceTimersByTime(30_000);
    expect(h.enqueueJob).toHaveBeenCalledWith(
      TASK_SYNC_INCREMENTAL,
      { serverId: "p1", changedIds: ["200001"], removedIds: [] },
      expect.objectContaining({ queueName: MAIN_QUEUE }),
    );
  });

  it("a mark is scoped to its server", async () => {
    // Rating keys are per-server rowids: the same key on another server is a
    // different item, and its change is real.
    const { sockets } = await setup([
      plexServer,
      { id: "p2", name: "Plex B", type: "PLEX", url: "http://b", accessToken: "t", tlsSkipVerify: false, userId: "user-1" },
    ]);
    markSelfWrites("p1", ["200001"]);
    sockets[1].fireMessage(plexTimeline([{ sectionID: "1", itemID: "200001", type: 1, state: 5 }]));
    vi.advanceTimersByTime(30_000);
    expect(h.enqueueJob).toHaveBeenCalledWith(
      TASK_SYNC_INCREMENTAL,
      { serverId: "p2", changedIds: ["200001"], removedIds: [] },
      expect.objectContaining({ queueName: MAIN_QUEUE }),
    );
  });

  it("a suppressed echo does not re-arm the quiet window of real accumulated ids", async () => {
    // Same rule as an id-less event: an echo contributes nothing, so it must
    // not hold a real change hostage for as long as a collection sync writes.
    const { sockets } = await setup([plexServer]);
    markSelfWrites("p1", ["200001"]);
    sockets[0].fireMessage(plexTimeline([{ sectionID: "1", itemID: "200100", type: 1, state: 5 }]));
    vi.advanceTimersByTime(4_000);
    sockets[0].fireMessage(plexTimeline([{ sectionID: "1", itemID: "200001", type: 1, state: 5 }]));
    vi.advanceTimersByTime(1_500); // 5.5s after the real change
    expect(h.enqueueJob).toHaveBeenCalledWith(
      TASK_SYNC_INCREMENTAL,
      { serverId: "p1", changedIds: ["200100"], removedIds: [] },
      expect.objectContaining({ queueName: MAIN_QUEUE }),
    );
  });

  it("a mark expires, so a later real change to the same item is applied", async () => {
    const { sockets } = await setup([plexServer]);
    markSelfWrites("p1", ["200001"]);
    vi.advanceTimersByTime(SELF_WRITE_TTL_MS + 1);
    sockets[0].fireMessage(plexTimeline([{ sectionID: "1", itemID: "200001", type: 1, state: 5 }]));
    vi.advanceTimersByTime(30_000);
    expect(h.enqueueJob).toHaveBeenCalledWith(
      TASK_SYNC_INCREMENTAL,
      { serverId: "p1", changedIds: ["200001"], removedIds: [] },
      expect.objectContaining({ queueName: MAIN_QUEUE }),
    );
  });
});

/** The manager's private event entry point, for events no socket can produce in order. */
function handle(mgr: RealtimeManager, event: Partial<RealtimeEvent> & Pick<RealtimeEvent, "kind" | "serverId">) {
  (mgr as unknown as { handleEvent(e: RealtimeEvent): void }).handleEvent({
    serverType: "JELLYFIN",
    at: Date.now(),
    ...event,
  });
}

// Failing settings / server reads, a reconcile requested mid-reconcile, a failed
// enforcer tick, events for a server that has since gone, and enqueues that
// report failure.
describe("RealtimeManager — failures and servers that have gone", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    _resetSelfWritesForTesting();
    h.enqueueJob.mockResolvedValue(true);
    h.runEnforcerTick.mockResolvedValue(undefined);
    h.appSettings.findFirst.mockResolvedValue({ realtimeSync: true });
    h.mediaServer.findMany.mockResolvedValue([jfServer]);
  });
  afterEach(() => vi.useRealTimers());

  describe("settings and reconcile failures", () => {
    it("treats realtime as ON when no settings row exists yet", async () => {
      h.appSettings.findFirst.mockResolvedValue(null);
      const { factory: f, sockets } = makeFactory();
      const mgr = new RealtimeManager(f);
      await mgr.reconcile();
      expect(sockets).toHaveLength(1);
      mgr.stopAll();
    });

    // An unreadable setting used to read as "disabled": the pass stopped every
    // connection and disposed every debouncer with its pending work — library
    // changes handed back after a refused enqueue included — so a database
    // outage longer than one 60 s tick lost them for good. A read that fails
    // says nothing about what the DB wants, so the pass changes nothing; only an
    // explicit `realtimeSync: false` or a removed/disabled server tears down.
    it("keeps live connections when the setting cannot be read, and tries again next pass", async () => {
      const { factory: f, sockets } = makeFactory();
      const mgr = new RealtimeManager(f);
      await mgr.reconcile();
      expect(sockets).toHaveLength(1);

      h.appSettings.findFirst.mockRejectedValue(new Error("db down"));
      await expect(mgr.reconcile()).resolves.toBeUndefined();
      expect(sockets[0].closed).toBe(false);
      expect(mgr.getStatuses().map((s) => s.serverId)).toEqual(["j1"]);
      expect(logger.warn).toHaveBeenCalledWith(
        "Realtime",
        "Could not read the realtime setting or the server list — keeping 1 connection(s) and " +
          "their pending work as they are; the next reconcile tries again",
        { error: "Error: db down" },
      );

      // The next pass reads again, and an explicit "off" still tears down.
      h.appSettings.findFirst.mockResolvedValue({ realtimeSync: false });
      await mgr.reconcile();
      expect(sockets[0].closed).toBe(true);
      expect(mgr.getStatuses()).toEqual([]);
    });

    it("logs and keeps existing connections when the server list cannot be read", async () => {
      const { factory: f, sockets } = makeFactory();
      const mgr = new RealtimeManager(f);
      await mgr.reconcile();

      h.mediaServer.findMany.mockRejectedValue(new Error("boom"));
      await expect(mgr.reconcile()).resolves.toBeUndefined();
      expect(logger.warn).toHaveBeenCalledWith(
        "Realtime",
        expect.stringContaining("Could not read the realtime setting or the server list"),
        { error: "Error: boom" },
      );
      expect(sockets[0].closed).toBe(false);
      expect(mgr.getStatuses()).toHaveLength(1);
      mgr.stopAll();
    });

    it("delivers a refused batch once the database is back, across a reconcile during the outage", async () => {
      const { factory: f, sockets } = makeFactory();
      const mgr = new RealtimeManager(f);
      await mgr.reconcile();

      // The outage begins: the queue refuses the batch, which goes back to the
      // accumulator with its debouncer re-armed.
      h.enqueueJob.mockResolvedValue(false);
      sockets[0].fireMessage({ MessageType: "LibraryChanged", Data: { ItemsAdded: ["a"], ItemsRemoved: ["gone"] } });
      sockets[0].fireMessage({ MessageType: "UserDataChanged" });
      vi.advanceTimersByTime(30_000);
      await Promise.all(h.enqueueJob.mock.results.map((r) => r.value));
      expect(h.enqueueJob.mock.calls.map((c) => c[0]).sort()).toEqual(
        [TASK_SYNC_INCREMENTAL, TASK_SYNC_WATCH_HISTORY].sort(),
      );

      // The 60 s reconcile tick lands while the database is still down.
      h.appSettings.findFirst.mockRejectedValue(new Error("db down"));
      await mgr.reconcile();
      expect(sockets[0].closed).toBe(false);

      // The database is back: the next retries are queued, ids and refresh intact.
      h.appSettings.findFirst.mockResolvedValue({ realtimeSync: true });
      h.enqueueJob.mockClear();
      h.enqueueJob.mockResolvedValue(true);
      vi.advanceTimersByTime(30_000);
      expect(h.enqueueJob).toHaveBeenCalledWith(
        TASK_SYNC_INCREMENTAL,
        { serverId: "j1", changedIds: ["a"], removedIds: ["gone"] },
        { queueName: MAIN_QUEUE, maxAttempts: 3 },
      );
      expect(h.enqueueJob).toHaveBeenCalledWith(
        TASK_SYNC_WATCH_HISTORY,
        { serverId: "j1", incremental: true },
        { jobKey: "watch-history:j1", queueName: MAIN_QUEUE, maxAttempts: 3 },
      );
      await mgr.reconcile();
      expect(sockets[0].closed).toBe(false);
      mgr.stopAll();
    });

    it("runs one more pass with fresh state for a reconcile requested mid-run", async () => {
      let release!: (v: RealtimeServerConfig[]) => void;
      h.mediaServer.findMany.mockImplementationOnce(() => new Promise((r) => (release = r)));
      h.mediaServer.findMany.mockResolvedValue([jfServer, { ...jfServer, id: "j2", name: "JF2", url: "http://jf2" }]);
      const { factory: f, sockets } = makeFactory();
      const mgr = new RealtimeManager(f);

      const first = mgr.reconcile();
      await vi.waitFor(() => expect(h.mediaServer.findMany).toHaveBeenCalledTimes(1));
      // Coalesced: returns at once rather than running a second loop.
      await mgr.reconcile();
      release([jfServer]);
      await first;

      expect(h.mediaServer.findMany).toHaveBeenCalledTimes(2);
      expect(mgr.getStatuses().map((s) => s.serverId).sort()).toEqual(["j1", "j2"]);
      expect(sockets).toHaveLength(2);
      mgr.stopAll();
    });
  });

  describe("unmanaged servers and refused enqueues", () => {
    it("logs a failed enforcer tick instead of throwing", async () => {
      h.runEnforcerTick.mockRejectedValue(new Error("enforcer broke"));
      const { factory: f } = makeFactory();
      const mgr = new RealtimeManager(f);
      await mgr.reconcile();
      handle(mgr, { kind: "session-changed", serverId: "j1" });
      await vi.waitFor(() =>
        expect(logger.debug).toHaveBeenCalledWith("Realtime", "Enforcer tick failed", {
          error: "Error: enforcer broke",
        }),
      );
      mgr.stopAll();
    });

    it("ignores a server-status for a server it no longer manages, and a connecting state", async () => {
      const { factory: f } = makeFactory();
      const mgr = new RealtimeManager(f);
      await mgr.reconcile();
      handle(mgr, { kind: "server-status", serverId: "gone", status: "disconnected" });
      handle(mgr, { kind: "server-status", serverId: "j1", status: "connecting" });
      expect(h.appEmit).not.toHaveBeenCalled();

      handle(mgr, { kind: "server-status", serverId: "j1", status: "disconnected" });
      handle(mgr, { kind: "server-status", serverId: "j1", status: "connected" });
      expect(h.appEmit.mock.calls.map((c) => c[0].meta.connected)).toEqual([false, true]);
      mgr.stopAll();
    });

    it("bridges no session change for a server it does not manage", async () => {
      const { factory: f } = makeFactory();
      const mgr = new RealtimeManager(f);
      await mgr.reconcile();
      // Neither the leading-edge run nor the trailing one has a connection to
      // name the owner from, so neither reaches the browser.
      handle(mgr, { kind: "session-changed", serverId: "orphan" });
      handle(mgr, { kind: "session-changed", serverId: "orphan" });
      vi.advanceTimersByTime(5_000);
      expect(h.appEmit).not.toHaveBeenCalled();
      mgr.stopAll();
    });

    it("treats a library-changed event without detail as contributing nothing", async () => {
      const { factory: f } = makeFactory();
      const mgr = new RealtimeManager(f);
      await mgr.reconcile();
      handle(mgr, { kind: "library-changed", serverId: "j1" });
      vi.advanceTimersByTime(10 * 60_000);
      expect(h.enqueueJob).not.toHaveBeenCalled();
      mgr.stopAll();
    });

    it("labels a server that is not connected by its id, and keeps removed-only changes", async () => {
      const { factory: f } = makeFactory();
      const mgr = new RealtimeManager(f);
      await mgr.reconcile();
      handle(mgr, { kind: "library-changed", serverId: "other", detail: { removedIds: ["r1"] } });
      vi.advanceTimersByTime(6_000);
      await vi.waitFor(() =>
        expect(logger.info).toHaveBeenCalledWith(
          "Realtime",
          "Enqueued incremental sync for server other (0 changed, 1 removed)",
        ),
      );
      expect(h.enqueueJob).toHaveBeenCalledWith(
        TASK_SYNC_INCREMENTAL,
        { serverId: "other", changedIds: [], removedIds: ["r1"] },
        { queueName: MAIN_QUEUE, maxAttempts: 3 },
      );
      mgr.stopAll();
    });

    it("logs nothing when an enqueue reports it did not queue, and retries after a quiet window", async () => {
      h.enqueueJob.mockResolvedValue(false);
      const { factory: f, sockets } = makeFactory();
      const mgr = new RealtimeManager(f);
      await mgr.reconcile();

      sockets[0].fireMessage({ MessageType: "LibraryChanged", Data: { ItemsAdded: ["a"] } });
      sockets[0].fireMessage({ MessageType: "LibraryChanged", Data: { ItemsAdded: Array.from({ length: 150 }, (_, i) => `b${i}`) } });
      sockets[0].fireMessage({ MessageType: "UserDataChanged" });
      vi.advanceTimersByTime(6 * 60_000);
      expect(h.enqueueJob.mock.calls.map((c) => c[0]).sort()).toEqual(
        [TASK_SYNC_SERVER, TASK_SYNC_WATCH_HISTORY].sort(),
      );
      // The manager's `.then` was attached to each of these promises first, so
      // once they have all settled here its handlers have run.
      await Promise.all(h.enqueueJob.mock.results.map((r) => r.value));
      expect(logger.info).not.toHaveBeenCalledWith("Realtime", expect.stringContaining("Enqueued"));

      // Neither batch was dropped: each is retried once its quiet window passes.
      h.enqueueJob.mockClear();
      h.enqueueJob.mockResolvedValue(true);
      vi.advanceTimersByTime(5_000);
      expect(h.enqueueJob).toHaveBeenCalledExactlyOnceWith(
        TASK_SYNC_SERVER,
        { serverId: "j1", trigger: "realtime library change: 151 changed item(s) exceeds the 100-item incremental limit" },
        { jobKey: "sync:j1", queueName: MAIN_QUEUE, maxAttempts: 3 },
      );
      vi.advanceTimersByTime(25_000);
      expect(h.enqueueJob).toHaveBeenLastCalledWith(
        TASK_SYNC_WATCH_HISTORY,
        { serverId: "j1", incremental: true },
        { jobKey: "watch-history:j1", queueName: MAIN_QUEUE, maxAttempts: 3 },
      );
      expect(h.enqueueJob).toHaveBeenCalledTimes(2);
      mgr.stopAll();
    });

    it("merges a refused batch with the ids that arrived meanwhile, and waits a quiet window to retry", async () => {
      let refuse!: (ok: boolean) => void;
      h.enqueueJob.mockReturnValueOnce(new Promise<boolean>((r) => (refuse = r)));
      const { factory: f, sockets } = makeFactory();
      const mgr = new RealtimeManager(f);
      await mgr.reconcile();

      sockets[0].fireMessage({ MessageType: "LibraryChanged", Data: { ItemsAdded: ["a"], ItemsRemoved: ["gone"] } });
      vi.advanceTimersByTime(5_000);
      expect(h.enqueueJob).toHaveBeenCalledTimes(1);
      // A new change arrives while the enqueue is still out.
      sockets[0].fireMessage({ MessageType: "LibraryChanged", Data: { ItemsAdded: ["b"] } });
      refuse(false);
      await h.enqueueJob.mock.results[0].value;

      // No hot loop: nothing is retried before the quiet window closes.
      vi.advanceTimersByTime(4_999);
      expect(h.enqueueJob).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1);
      expect(h.enqueueJob).toHaveBeenCalledTimes(2);
      const [task, payload] = h.enqueueJob.mock.calls[1];
      expect(task).toBe(TASK_SYNC_INCREMENTAL);
      expect({ ...payload, changedIds: [...payload.changedIds].sort() }).toEqual({
        serverId: "j1",
        changedIds: ["a", "b"],
        removedIds: ["gone"],
      });
      mgr.stopAll();
    });

    it("does not retry a refused batch or refresh for a server removed meanwhile", async () => {
      let refuseSync!: (ok: boolean) => void;
      let refuseWatch!: (ok: boolean) => void;
      h.enqueueJob
        .mockReturnValueOnce(new Promise<boolean>((r) => (refuseSync = r)))
        .mockReturnValueOnce(new Promise<boolean>((r) => (refuseWatch = r)));
      const { factory: f, sockets } = makeFactory();
      const mgr = new RealtimeManager(f);
      await mgr.reconcile();

      sockets[0].fireMessage({ MessageType: "LibraryChanged", Data: { ItemsAdded: ["a"] } });
      sockets[0].fireMessage({ MessageType: "UserDataChanged" });
      vi.advanceTimersByTime(30_000);
      expect(h.enqueueJob).toHaveBeenCalledTimes(2);

      h.mediaServer.findMany.mockResolvedValue([]);
      await mgr.reconcile();
      refuseSync(false);
      refuseWatch(false);
      await Promise.all(h.enqueueJob.mock.results.map((r) => r.value));
      vi.advanceTimersByTime(10 * 60_000);
      expect(h.enqueueJob).toHaveBeenCalledTimes(2);
      mgr.stopAll();
    });

    it("closes a server's connection when only its TLS setting changes", async () => {
      const { factory: f, sockets } = makeFactory();
      const mgr = new RealtimeManager(f);
      await mgr.reconcile();
      h.mediaServer.findMany.mockResolvedValue([{ ...jfServer, tlsSkipVerify: true }]);
      await mgr.reconcile();
      expect(sockets[0].closed).toBe(true);
      expect(sockets).toHaveLength(2);
      mgr.stopAll();
    });
  });
});
