import { describe, it, expect, vi, beforeEach } from "vitest";

const pgState = vi.hoisted(() => ({
  locked: true,
  connectError: null as Error | null,
  clients: [] as Array<{ query: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn> }>,
}));
vi.mock("pg", () => {
  const Client = vi.fn(function (this: Record<string, unknown>) {
    this.connect = vi.fn(async () => {
      if (pgState.connectError) throw pgState.connectError;
    });
    this.query = vi.fn(async () => ({ rows: [{ locked: pgState.locked }] }));
    this.end = vi.fn(async () => {});
    this.on = vi.fn();
    pgState.clients.push(this as never);
  });
  return { default: { Client } };
});

import {
  RESTORE_LEASE_LOCK_KEY,
  tryAcquireRestoreLease,
  tryAcquireRestoreLock,
} from "@/lib/backup/restore-lock";

beforeEach(() => {
  pgState.locked = true;
  pgState.connectError = null;
  pgState.clients.length = 0;
});

describe("tryAcquireRestoreLock", () => {
  it("hands the lock to one holder at a time", () => {
    const release = tryAcquireRestoreLock();
    expect(release).toBeTypeOf("function");
    expect(tryAcquireRestoreLock()).toBeNull();
    release!();
    const again = tryAcquireRestoreLock();
    expect(again).toBeTypeOf("function");
    again!();
  });

  it("ignores a second release of the same hold", () => {
    const first = tryAcquireRestoreLock()!;
    first();
    const second = tryAcquireRestoreLock()!;
    first(); // must not free the second holder's lock
    expect(tryAcquireRestoreLock()).toBeNull();
    second();
  });

  it("is one lock per process, whatever copy of the module took it", async () => {
    const release = tryAcquireRestoreLock()!;
    vi.resetModules();
    const fresh = await import("@/lib/backup/restore-lock");
    expect(fresh.tryAcquireRestoreLock()).toBeNull();
    release();
  });
});

describe("tryAcquireRestoreLease", () => {
  it("holds the session advisory lock on its own connection until released", async () => {
    const lease = await tryAcquireRestoreLease();
    expect(lease).not.toBeNull();
    const [client] = pgState.clients;
    expect(client.query).toHaveBeenCalledWith("SELECT pg_try_advisory_lock($1::bigint) AS locked", [
      RESTORE_LEASE_LOCK_KEY.toString(),
    ]);
    // A dropped connection must not crash the process.
    expect(client.on).toHaveBeenCalledWith("error", expect.any(Function));
    expect(client.end).not.toHaveBeenCalled();
    // The in-process lock is held too.
    expect(await tryAcquireRestoreLease()).toBeNull();

    await lease!.release();
    await lease!.release();
    expect(client.end).toHaveBeenCalledOnce();
    const next = await tryAcquireRestoreLease();
    expect(next).not.toBeNull();
    await next!.release();
  });

  it("is refused, closing its connection and freeing the in-process lock, when another instance holds it", async () => {
    pgState.locked = false;
    expect(await tryAcquireRestoreLease()).toBeNull();
    expect(pgState.clients[0].end).toHaveBeenCalledOnce();
    const release = tryAcquireRestoreLock();
    expect(release).not.toBeNull();
    release!();
  });

  it("frees the in-process lock when the database cannot be reached", async () => {
    pgState.connectError = new Error("ECONNREFUSED");
    await expect(tryAcquireRestoreLease()).rejects.toThrow("ECONNREFUSED");
    expect(pgState.clients[0].end).toHaveBeenCalledOnce();
    const release = tryAcquireRestoreLock();
    expect(release).not.toBeNull();
    release!();
  });
});
