import { describe, it, expect, vi, beforeEach } from "vitest";

const { queryRaw } = vi.hoisted(() => ({ queryRaw: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { $queryRaw: queryRaw } }));

import {
  isRestoreRunningElsewhere,
  RESTORE_ADVISORY_LOCK_KEY,
  tryAcquireRestoreLock,
} from "@/lib/backup/restore-lock";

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

describe("isRestoreRunningElsewhere", () => {
  beforeEach(() => queryRaw.mockReset());

  it("is false when the advisory lock is free", async () => {
    queryRaw.mockResolvedValue([{ locked: true }]);
    expect(await isRestoreRunningElsewhere()).toBe(false);
    // Tagged template: the key is the one bound value.
    expect(queryRaw.mock.calls[0].slice(1)).toEqual([RESTORE_ADVISORY_LOCK_KEY]);
    expect(queryRaw.mock.calls[0][0].join("?")).toMatch(/pg_try_advisory_xact_lock\(\?\)/);
  });

  it("is true when another session holds it", async () => {
    queryRaw.mockResolvedValue([{ locked: false }]);
    expect(await isRestoreRunningElsewhere()).toBe(true);
  });
});
