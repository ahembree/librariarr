import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  BACKFILL_CARRY_TTL_MS,
  beginTracearrImport,
  endTracearrImport,
  getTracearrImportActivity,
  recordTracearrImportPage,
  restartTracearrImportReadout,
  type TracearrImportHandle,
} from "@/lib/sync/tracearr-import-activity";

describe("tracearr import activity", () => {
  const live: TracearrImportHandle[] = [];
  const begin = (serverId: string) => {
    const handle = beginTracearrImport(serverId, "user-1");
    live.push(handle);
    return handle;
  };

  beforeEach(() => {
    for (const handle of live.splice(0)) endTracearrImport(handle);
  });

  it("reports nothing for a server with no import running", () => {
    expect(getTracearrImportActivity("srv-1")).toBeNull();
  });

  it("reports a started import before its first page, with no pass yet", () => {
    const before = Date.now();
    begin("srv-1");
    const activity = getTracearrImportActivity("srv-1");
    expect(Date.parse(activity!.startedAt)).toBeGreaterThanOrEqual(before);
    expect(activity).toMatchObject({
      pass: null,
      pages: 0,
      imported: 0,
      oldestReached: null,
    });
  });

  it("carries the latest committed page's figures", () => {
    const run = begin("srv-1");
    recordTracearrImportPage(run, {
      pass: "backfill",
      pages: 3,
      imported: 250,
      oldestReached: new Date("2022-03-04T00:00:00.000Z"),
    });
    expect(getTracearrImportActivity("srv-1")).toMatchObject({
      pass: "backfill",
      pages: 3,
      imported: 250,
      oldestReached: "2022-03-04T00:00:00.000Z",
    });
  });

  it("never exposes the owner — that is for the cleanup path only", () => {
    begin("srv-1");
    expect(getTracearrImportActivity("srv-1")).not.toHaveProperty("userId");
  });

  it("ignores a page reported after the run ended", () => {
    const run = begin("srv-1");
    endTracearrImport(run);
    recordTracearrImportPage(run, { pass: "forward", pages: 1, imported: 1, oldestReached: null });
    expect(getTracearrImportActivity("srv-1")).toBeNull();
  });

  it("ends with the owner returned once, then nothing", () => {
    const run = begin("srv-1");
    expect(endTracearrImport(run)).toEqual({ userId: "user-1" });
    expect(endTracearrImport(run)).toBeUndefined();
    expect(getTracearrImportActivity("srv-1")).toBeNull();
  });

  it("keeps servers independent", () => {
    const first = begin("srv-1");
    const second = begin("srv-2");
    recordTracearrImportPage(first, { pass: "backfill", pages: 9, imported: 800, oldestReached: null });
    recordTracearrImportPage(second, { pass: "forward", pages: 2, imported: 30, oldestReached: null });
    endTracearrImport(first);
    expect(getTracearrImportActivity("srv-1")).toBeNull();
    expect(getTracearrImportActivity("srv-2")).toMatchObject({ pass: "forward", pages: 2, imported: 30 });
  });

  describe("two runs of the same server at once", () => {
    // A History-page Refresh runs in a request, outside the MAIN_QUEUE a
    // backfill slice runs on, so one server can have two imports in flight.

    it("keeps each run's figures to itself and shows the newest", () => {
      const backfill = begin("srv-1");
      const refresh = begin("srv-1");
      recordTracearrImportPage(backfill, { pass: "backfill", pages: 40, imported: 3900, oldestReached: null });
      recordTracearrImportPage(refresh, { pass: "forward", pages: 1, imported: 12, oldestReached: null });
      expect(getTracearrImportActivity("srv-1")).toMatchObject({ pass: "forward", pages: 1, imported: 12 });
    });

    it("still reports the other run when one finishes first", () => {
      const backfill = begin("srv-1");
      const refresh = begin("srv-1");
      recordTracearrImportPage(backfill, { pass: "backfill", pages: 40, imported: 3900, oldestReached: null });
      endTracearrImport(refresh);
      expect(getTracearrImportActivity("srv-1")).toMatchObject({ pass: "backfill", pages: 40, imported: 3900 });
    });

    it("does not let the older run's end remove the newer one", () => {
      const backfill = begin("srv-1");
      const refresh = begin("srv-1");
      recordTracearrImportPage(backfill, { pass: "backfill", pages: 40, imported: 3900, oldestReached: null });
      recordTracearrImportPage(refresh, { pass: "forward", pages: 1, imported: 12, oldestReached: null });
      expect(endTracearrImport(backfill)).toEqual({ userId: "user-1" });
      expect(getTracearrImportActivity("srv-1")).toMatchObject({ pass: "forward", pages: 1, imported: 12 });
    });
  });

  describe("a backfill walk across slices", () => {
    const slice = (serverId: string) => {
      const handle = beginTracearrImport(serverId, "user-1", { continuesBackfill: true });
      live.push(handle);
      return handle;
    };

    afterEach(() => {
      vi.useRealTimers();
      // Drop any carry a test left behind.
      endTracearrImport(slice("srv-1"));
      endTracearrImport(slice("srv-2"));
    });

    it("continues the previous slice's figures instead of starting from zero", () => {
      const first = slice("srv-1");
      const startedAt = getTracearrImportActivity("srv-1")!.startedAt;
      recordTracearrImportPage(first, {
        pass: "backfill",
        pages: 40,
        imported: 3900,
        oldestReached: new Date("2022-01-01T00:00:00.000Z"),
      });
      endTracearrImport(first, { backfillContinues: true });

      const second = slice("srv-1");
      // Before its first page: still the walk's figures, not "Preparing…".
      expect(getTracearrImportActivity("srv-1")).toEqual({
        pass: "backfill",
        startedAt,
        pages: 40,
        imported: 3900,
        oldestReached: "2022-01-01T00:00:00.000Z",
      });

      recordTracearrImportPage(second, {
        pass: "backfill",
        pages: 2,
        imported: 150,
        oldestReached: new Date("2021-06-01T00:00:00.000Z"),
      });
      expect(getTracearrImportActivity("srv-1")).toMatchObject({
        pages: 42,
        imported: 4050,
        oldestReached: "2021-06-01T00:00:00.000Z",
      });
    });

    it("starts from zero once the walk finished", () => {
      const first = slice("srv-1");
      recordTracearrImportPage(first, { pass: "backfill", pages: 40, imported: 3900, oldestReached: null });
      endTracearrImport(first, { backfillContinues: false });
      slice("srv-1");
      expect(getTracearrImportActivity("srv-1")).toMatchObject({ pass: null, pages: 0, imported: 0 });
    });

    it("starts from zero after a slice that ended without saying the walk continues (a throw)", () => {
      const first = slice("srv-1");
      recordTracearrImportPage(first, { pass: "backfill", pages: 40, imported: 3900, oldestReached: null });
      endTracearrImport(first);
      slice("srv-1");
      expect(getTracearrImportActivity("srv-1")).toMatchObject({ pages: 0, imported: 0 });
    });

    it("starts from zero when the next slice comes too late", () => {
      vi.useFakeTimers();
      const first = slice("srv-1");
      recordTracearrImportPage(first, { pass: "backfill", pages: 40, imported: 3900, oldestReached: null });
      endTracearrImport(first, { backfillContinues: true });
      vi.advanceTimersByTime(BACKFILL_CARRY_TTL_MS + 1);
      slice("srv-1");
      expect(getTracearrImportActivity("srv-1")).toMatchObject({ pass: null, pages: 0, imported: 0 });
    });

    it("does not hand the walk's figures to a forward run, nor lose them to one", () => {
      const first = slice("srv-1");
      recordTracearrImportPage(first, { pass: "backfill", pages: 40, imported: 3900, oldestReached: null });
      endTracearrImport(first, { backfillContinues: true });

      const forward = begin("srv-1");
      expect(getTracearrImportActivity("srv-1")).toMatchObject({ pass: null, pages: 0, imported: 0 });
      endTracearrImport(forward, { backfillContinues: false });

      slice("srv-1");
      expect(getTracearrImportActivity("srv-1")).toMatchObject({ pages: 40, imported: 3900 });
    });

    it("keeps showing the walk while a Refresh overlaps it", () => {
      const walk = slice("srv-1");
      recordTracearrImportPage(walk, { pass: "backfill", pages: 40, imported: 3900, oldestReached: null });
      const refresh = begin("srv-1");
      expect(getTracearrImportActivity("srv-1")).toMatchObject({ pass: "backfill", pages: 40, imported: 3900 });
      recordTracearrImportPage(refresh, { pass: "forward", pages: 1, imported: 12, oldestReached: null });
      expect(getTracearrImportActivity("srv-1")).toMatchObject({ pass: "backfill", pages: 40, imported: 3900 });
      endTracearrImport(refresh);
      expect(getTracearrImportActivity("srv-1")).toMatchObject({ pass: "backfill", pages: 40, imported: 3900 });
      endTracearrImport(walk);
      expect(getTracearrImportActivity("srv-1")).toBeNull();
    });

    it("shows a Refresh that overlaps nothing but another forward run as the newest", () => {
      const walk = slice("srv-1");
      endTracearrImport(walk, { backfillContinues: true });
      begin("srv-1");
      const second = begin("srv-1");
      recordTracearrImportPage(second, { pass: "forward", pages: 1, imported: 5, oldestReached: null });
      expect(getTracearrImportActivity("srv-1")).toMatchObject({ pass: "forward", imported: 5 });
    });

    it("keeps servers' walks apart", () => {
      const first = slice("srv-1");
      recordTracearrImportPage(first, { pass: "backfill", pages: 40, imported: 3900, oldestReached: null });
      endTracearrImport(first, { backfillContinues: true });
      slice("srv-2");
      expect(getTracearrImportActivity("srv-2")).toMatchObject({ pages: 0, imported: 0 });
    });
  });

  describe("a walk that is restarted", () => {
    const slice = (serverId: string) => {
      const handle = beginTracearrImport(serverId, "user-1", { continuesBackfill: true });
      live.push(handle);
      return handle;
    };

    afterEach(() => {
      endTracearrImport(slice("srv-1"));
    });

    it("does not carry the old walk's figures into the new one", () => {
      const old = slice("srv-1");
      recordTracearrImportPage(old, {
        pass: "backfill",
        pages: 40,
        imported: 3900,
        oldestReached: new Date("2019-01-01T00:00:00.000Z"),
      });
      endTracearrImport(old, { backfillContinues: true });

      restartTracearrImportReadout("srv-1");
      slice("srv-1");
      expect(getTracearrImportActivity("srv-1")).toMatchObject({
        pass: null,
        pages: 0,
        imported: 0,
        oldestReached: null,
      });
    });

    it("takes the carried part off a slice running across the restart, and carries nothing from it", () => {
      const first = slice("srv-1");
      recordTracearrImportPage(first, {
        pass: "backfill",
        pages: 40,
        imported: 3900,
        oldestReached: new Date("2019-01-01T00:00:00.000Z"),
      });
      endTracearrImport(first, { backfillContinues: true });

      const running = slice("srv-1");
      recordTracearrImportPage(running, { pass: "backfill", pages: 2, imported: 100, oldestReached: null });
      expect(getTracearrImportActivity("srv-1")).toMatchObject({ pages: 42, imported: 4000 });

      restartTracearrImportReadout("srv-1");
      expect(getTracearrImportActivity("srv-1")).toMatchObject({ pages: 2, imported: 100, oldestReached: null });

      // It belonged to the replaced walk: ending it carries nothing forward.
      endTracearrImport(running, { backfillContinues: true });
      const next = slice("srv-1");
      recordTracearrImportPage(next, { pass: "backfill", pages: 1, imported: 1, oldestReached: null });
      expect(getTracearrImportActivity("srv-1")).toMatchObject({ pages: 1, imported: 1 });
    });

    it("leaves other servers' walks alone", () => {
      const other = beginTracearrImport("srv-2", "user-1", { continuesBackfill: true });
      recordTracearrImportPage(other, { pass: "backfill", pages: 5, imported: 50, oldestReached: null });
      endTracearrImport(other, { backfillContinues: true });
      restartTracearrImportReadout("srv-1");
      const next = beginTracearrImport("srv-2", "user-1", { continuesBackfill: true });
      expect(getTracearrImportActivity("srv-2")).toMatchObject({ pages: 5, imported: 50 });
      endTracearrImport(next);
    });
  });

  it("does not let a backfill run that has shown nothing hide a Refresh", () => {
    // Once the walk is complete the backfill task still runs one, for the
    // re-added-item recovery; it never walks a page.
    begin("srv-3");
    const recovery = beginTracearrImport("srv-3", "user-1", { continuesBackfill: true });
    live.push(recovery);
    const refresh = live[live.length - 2];
    recordTracearrImportPage(refresh, { pass: "forward", pages: 1, imported: 12, oldestReached: null });
    expect(getTracearrImportActivity("srv-3")).toMatchObject({ pass: "forward", imported: 12 });
  });
});
