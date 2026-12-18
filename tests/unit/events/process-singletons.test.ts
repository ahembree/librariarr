import { describe, it, expect, vi, afterEach } from "vitest";

// The job worker and the realtime manager are started from instrumentation and
// load their own copy of every module they import; the route handlers load
// another. A singleton that only those two sides share must therefore live on
// globalThis in a PRODUCTION build — pinning it only in development (the usual
// HMR idiom) left the browser event stream, the sessions stream and the
// self-write registry each looking at an instance nothing else wrote to.
// `NODE_ENV` is stubbed to "production" because under "test" the old,
// development-only pin passed too.

const GLOBAL_KEYS = [
  "eventBus",
  "realtimeBus",
  "realtimeSelfWrites",
  "mediaServerFailures",
  "liveSyncRuns",
  "__librariarrEncryptionKey",
  "__librariarrSecretStatus",
  "tracearrImportRuns",
  "tracearrBackfillCarries",
  "tracearrWalkGenerations",
] as const;

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadTwice<T>(load: () => Promise<T>): Promise<[T, T]> {
  vi.stubEnv("NODE_ENV", "production");
  for (const key of GLOBAL_KEYS) delete (globalThis as Record<string, unknown>)[key];
  vi.resetModules();
  const first = await load();
  vi.resetModules();
  const second = await load();
  return [first, second];
}

describe("singletons shared between instrumentation and routes", () => {
  it("eventBus: an event emitted by one copy reaches a subscriber on another", async () => {
    const [worker, route] = await loadTwice(async () => (await import("@/lib/events/event-bus")).eventBus);
    expect(route).toBe(worker);

    const received: string[] = [];
    const unsubscribe = route.subscribe((event) => received.push(event.type));
    worker.emit({ type: "server-status", userId: "u1", meta: { serverId: "s1", connected: false } });
    unsubscribe();
    expect(received).toEqual(["server-status"]);
  });

  it("realtimeBus: one instance however many times the module is loaded", async () => {
    const [manager, route] = await loadTwice(
      async () => (await import("@/lib/media-server/realtime/bus")).realtimeBus,
    );
    expect(route).toBe(manager);
  });

  it("self-write registry: a mark made through one copy is seen through another", async () => {
    const [writer, reader] = await loadTwice(() => import("@/lib/media-server/realtime/self-writes"));
    writer.markSelfWrites("server-1", ["rk-1"]);
    expect(reader.isSelfWrite("server-1", "rk-1")).toBe(true);
  });

  it("live sync runs: a run the worker registered is live for the sync and cancel routes", async () => {
    const [worker, route] = await loadTwice(() => import("@/lib/sync/live-sync-runs"));
    worker.beginSyncRun("job-1");
    expect(route.isSyncRunLive("job-1")).toBe(true);
    worker.endSyncRun("job-1");
    expect(route.isSyncRunLive("job-1")).toBe(false);
  });

  it("tracearr import readout: a run and a walk's carried figures the worker recorded are read by the status route", async () => {
    const [worker, route] = await loadTwice(() => import("@/lib/sync/tracearr-import-activity"));
    const slice = worker.beginTracearrImport("server-1", "u1", { continuesBackfill: true });
    worker.recordTracearrImportPage(slice, { pass: "backfill", pages: 4, imported: 40, oldestReached: null });
    expect(route.getTracearrImportActivity("server-1")).toMatchObject({ pages: 4, imported: 40 });
    worker.endTracearrImport(slice, { backfillContinues: true });

    // A restart the route records reaches the walk's carry the worker kept.
    route.restartTracearrImportReadout("server-1");
    const next = worker.beginTracearrImport("server-1", "u1", { continuesBackfill: true });
    worker.recordTracearrImportPage(next, { pass: "backfill", pages: 1, imported: 1, oldestReached: null });
    expect(route.getTracearrImportActivity("server-1")).toMatchObject({ pages: 1, imported: 1 });
    worker.endTracearrImport(next);
  });

  it("encryption key: resolved once, so the worker and the routes encrypt with the same one", async () => {
    vi.stubEnv("ENCRYPTION_KEY", "process-singleton-test-key-of-32-chars!");
    const [worker, route] = await loadTwice(() => import("@/lib/secrets/key"));
    const first = worker.getEncryptionKey();
    // A copy loaded later, even under another environment, uses the key already resolved.
    vi.stubEnv("ENCRYPTION_KEY", "another-process-singleton-test-key-32!");
    expect(route.getEncryptionKey()).toBe(first);
    route.resetEncryptionKeyForTests();
  });

  it("stored-secret status: an unreadable credential the worker met shows in the routes' banner", async () => {
    const [worker, route] = await loadTwice(() => import("@/lib/secrets/stored-secrets"));
    expect(route.secretEncryptionStatus().unreadable).toBe(false);
    worker.markSecretsUnreadable(true);
    expect(route.secretEncryptionStatus().unreadable).toBe(true);
    route.markSecretsUnreadable(false);
    (await import("@/lib/secrets/key")).resetEncryptionKeyForTests();
  });

  it("server health: a server the worker found down is down for the routes too", async () => {
    const [worker, route] = await loadTwice(() => import("@/lib/media-server/health-cache"));
    worker.markUnreachable("http://plex.lan:32400", new Error("ECONNREFUSED"));
    expect(route.isUnreachable("http://plex.lan:32400/")).toBe(true);
    route.clearUnreachable("http://plex.lan:32400");
    expect(worker.isUnreachable("http://plex.lan:32400")).toBe(false);
  });
});
